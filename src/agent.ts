// The way out for an agent in a container that has no network: a folder of Unix sockets.
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer, type Server as NetServer, type Socket } from "node:net";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getExtensionData, readTlsClientHello } from "read-tls-client-hello";
import { ConfigError } from "./config.js";
import type { Constructor } from "./constructor.js";
import { Dialer, DialError, type Lookup } from "./dialer.js";
import { holds, LOCAL, mcpOf } from "./http.js";
import { shareCaptures } from "./recorder.js";

/** Where the container sees the folder, and where it finds the constructor. */
export const INSIDE = "/run/constructor";
export const PORT = 4747;
/** The longest address of a Unix socket that every system takes. */
const LONGEST = 103;
const HELLO_WITHIN = 10_000;
const SERVER_NAME = 0;
const ENCRYPTED_HELLO = 0xfe0d;
/** How long the last words of a connection to the WASMS server may take. */
const LAST_WORDS = 5000;

export interface AgentOptions {
  /** A WASMS store, which the agent reads and changes through `wasms mcp`. Its changes to what a person wrote wait for a person. */
  store?: string | undefined;
  /** The program that serves it: a command, or a script for Node. */
  wasms?: string | undefined;
  /** What else the agent must not get to change, such as the engagement. */
  keepOut?: string[] | undefined;
  lookup?: Lookup | undefined;
}

export const agentFolder = (runFolder: string) => join(runFolder, "agent");

/** The list that `up` leaves for the start of the container, outside the folder that the container sees. */
export const keepOutFile = (runFolder: string) => join(runFolder, "keep-out.json");

/** The file behind a command. */
const programFile = (name: string) => (name.includes("/") ? resolve(name) : (process.env.PATH ?? "").split(delimiter).map((d) => join(d || ".", name)).find((f) => existsSync(f)));

/**
 * Opens the folder that is mounted into the container. It holds the agent's
 * token and nothing that belongs to the operator. Through constructor.sock go
 * the MCP endpoint and tunnels to the model provider, and nothing else.
 */
export async function openForAgent(c: Constructor, { store, wasms = process.env.WASMS_CLI || "wasms", keepOut = [], lookup }: AgentOptions = {}): Promise<{ folder: string; close: () => Promise<void> }> {
  const { hosts = [], localHosts = [] } = c.config.agent ?? {};
  const folder = agentFolder(c.folder);
  const sockets = { constructor: join(folder, "constructor.sock"), wasms: join(folder, "wasms.sock") };
  if (Buffer.byteLength(sockets.constructor) > LONGEST) throw new ConfigError(`${folder}: this path is too long for a socket. Choose a shorter one with --run-dir.`);
  if (store !== undefined && !existsSync(join(store, "store.sqlite"))) throw new ConfigError(`${store}: no WASMS store there`);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  chmodSync(folder, 0o700);
  for (const s of Object.values(sockets)) rmSync(s, { force: true });

  const has = (list: typeof hosts, host: string, port: number) => list.some((h) => h.host === host && h.port === port);
  const dialer = new Dialer(
    (host, port) => (has(localHosts, host, port) ? "local" : has(hosts, host, port) ? "external" : "refuse"),
    (host, port, why) => c.recorder.log("agent-refused", { host, port, why }),
    lookup,
  );
  const mcp = mcpOf(c);
  const server = createHttpServer((request, response) => {
    const answer = (status: number, error: string) => void response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ error }));
    // A page of the application has no business here, and the operator interface is not served here at all.
    if (request.url !== "/mcp" || !LOCAL.test(request.headers.host ?? "") || request.headers.origin) return answer(403, "only the MCP endpoint can be reached from here");
    if (!holds(request, c.tokens.agent)) return answer(401, "the agent token is needed");
    mcp(request, response).catch(() => (response.headersSent ? response.destroy() : answer(500, "failed")));
  });
  server.on("connect", (request, client: Socket, head: Buffer) => {
    client.on("error", () => client.destroy());
    void tunnel(dialer, request.url ?? "", client, head, (host, why) => c.recorder.log("agent-refused", { host, why }), (host) => c.recorder.log("agent-tunnel", { host }));
  });

  const open: Array<Server | NetServer> = [];
  const children = new Set<() => void>();
  const close = async () => {
    for (const end of children) end();
    server.closeAllConnections();
    await dialer.close();
    await Promise.all(open.map((s) => new Promise<void>((done) => s.close(() => done()))));
  };
  const listen = async (s: Server | NetServer, path: string) => {
    await new Promise<void>((done, fail) => s.once("error", fail).listen(path, done));
    open.push(s);
    chmodSync(path, 0o600);
  };
  try {
    await listen(server, sockets.constructor);
    if (store !== undefined) await listen(createServer({ allowHalfOpen: true }, (client) => serveStore(client, wasms, resolve(store), shareCaptures(c.folder), children, (why) => c.recorder.log("wasms-mcp", { why }))), sockets.wasms);
  } catch (err) {
    await close();
    throw err;
  }
  // Also what runs outside the container for the agent: whoever changes that is outside.
  const program = store === undefined ? undefined : programFile(wasms);
  writeFileSync(keepOutFile(c.folder), JSON.stringify([c.folder, dirname(fileURLToPath(import.meta.url)), ...[...keepOut, ...(store === undefined ? [] : [store]), ...(program ? [program] : [])].map((p) => resolve(p))], null, 2), { mode: 0o600 });
  const servers = {
    constructor: { type: "http", url: `http://127.0.0.1:${PORT}/mcp`, headers: { Authorization: `Bearer ${c.tokens.agent}` } },
    ...(store === undefined ? {} : { wasms: { command: "node", args: ["/opt/fence/connect.mjs", `${INSIDE}/wasms.sock`] } }),
  };
  writeFileSync(join(folder, "mcp.json"), JSON.stringify({ mcpServers: servers }, null, 2), { mode: 0o600 });
  return { folder, close };
}

/**
 * Joins a client with a host of the model provider. The name in the TLS greeting has to be the same one,
 * since a provider behind a shared CDN would otherwise be a way to every other site there.
 */
async function tunnel(dialer: Dialer, to: string, client: Socket, head: Buffer, refused: (host: string, why: string) => void, opened: (host: string) => void) {
  const [, host = "", port = ""] = /^([a-z0-9.-]+):(\d+)$/i.exec(to) ?? [];
  const name = host.toLowerCase();
  let upstream: Socket;
  try {
    if (!name) throw new DialError("no host and port");
    upstream = await dialer.dial(name, Number(port));
  } catch (err) {
    return void client.end(err instanceof DialError ? "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n" : "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
  }
  const end = () => {
    client.destroy();
    upstream.destroy();
  };
  upstream.on("error", end).on("close", end);
  client.on("close", end);
  if (client.destroyed) return end();
  client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
  if (head.length) client.unshift(head);
  const timer = setTimeout(end, HELLO_WITHIN);
  try {
    const hello = await readTlsClientHello(client);
    if (hello.extensions.filter((e) => e.id === SERVER_NAME).length > 1) throw new Error("the connection names more than one host");
    const named = getExtensionData(hello, "server_name")?.serverName;
    if (named?.toLowerCase() !== name) throw new Error(`the connection names ${named ?? "no host"}`);
    if (hello.extensions.some((e) => e.id === ENCRYPTED_HELLO)) throw new Error("the connection hides the name of its host");
  } catch (err) {
    refused(name, (err as Error).message.slice(0, 200));
    return end();
  } finally {
    clearTimeout(timer);
  }
  opened(name);
  client.pipe(upstream);
  upstream.pipe(client);
}

/**
 * Starts `wasms mcp` for one connection, outside the container, so that the agent gets its answers and not its files.
 * It can import the saved captures, and only those: the server reads from the captures folder, not from the run folder.
 */
function serveStore(client: Socket, program: string, store: string, captures: string, children: Set<() => void>, note: (why: string) => void) {
  const [command, first] = /\.m?js$/.test(program) ? [process.execPath, [program]] : [program, []];
  if (children.size >= 8) return void client.destroy();
  const child = spawn(command, [...first, "mcp", "--store", store, "--captures", captures], { stdio: ["pipe", "pipe", "pipe"] });
  let timer: NodeJS.Timeout | undefined;
  const end = () => {
    clearTimeout(timer);
    children.delete(end);
    client.destroy();
    child.kill();
  };
  const endSoon = () => (timer ??= setTimeout(end, LAST_WORDS).unref());
  children.add(end);
  let said = "";
  child.stderr.on("data", (d: Buffer) => (said = (said + d.toString()).slice(-500)));
  child.on("error", (err) => {
    note(err.message);
    end();
  });
  child.on("exit", (code) => {
    if (code) note(`it ended with ${code}: ${said.trim()}`);
  });
  // Its place is free at once. The client may still be reading what it said.
  child.on("close", () => {
    children.delete(end);
    if (client.destroyed) return;
    endSoon();
    client.end(end);
  });
  child.stdin.on("error", end);
  // A client that has said everything still gets its answers. The server ends by itself when its input does.
  client.on("error", end).on("close", end).on("end", endSoon);
  client.pipe(child.stdin);
  child.stdout.pipe(client);
}
