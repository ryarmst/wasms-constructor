// The test of step 6 of phase C3: from inside the container, only the MCP servers and the model provider can be reached.
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { connect, type Socket } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { connect as connectTls, createServer as createTlsServer, type Server } from "node:tls";
import { promisify } from "node:util";
import { generateCACertificate } from "mockttp";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { INSIDE, openForAgent } from "../src/agent.js";
import type { Constructor } from "../src/constructor.js";
import { containerArgs } from "../src/container.js";
import { listen } from "../src/http.js";
import { config, started, testServer, until, type TestServer } from "./app.js";

const exec = promisify(execFile);
const run = (file: string, args: string[]) => exec(file, args, { timeout: 30_000 });
let app: TestServer;
let provider: Server;
let providerPort: number;
let c: Constructor;
let http: Awaited<ReturnType<typeof listen>>;
let agent: Awaited<ReturnType<typeof openForAgent>>;
let socket: string;

const log = () => readFileSync(join(c.folder, "log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
const portOf = (url: string) => Number(new URL(url).port);

/** A stand-in for `wasms mcp`: says how it was started, then answers each line. */
const WASMS = `process.stdout.write(JSON.stringify({ args: process.argv.slice(2), pid: process.pid }) + "\\n"); process.stdin.on("data", (d) => process.stdout.write("answer to " + d));`;

beforeAll(async () => {
  const { key, cert } = await generateCACertificate({ subject: { commonName: "provider" } });
  provider = createTlsServer({ key, cert }, (s) => s.on("error", () => {}).end(`hello from the provider at ${(s as unknown as { servername: string }).servername}`));
  await new Promise<void>((done) => provider.listen(0, "127.0.0.1", done));
  providerPort = (provider.address() as { port: number }).port;
});
afterAll(() => void provider.close());

beforeEach(async () => {
  app = await testServer();
  c = await started(config(app, `agent: { hosts: [public.test], localHosts: ["llm.test:${providerPort}"] }`));
  http = await listen(c, 0);
  const store = mkdtempSync(join(tmpdir(), "store-"));
  writeFileSync(join(store, "store.sqlite"), "");
  writeFileSync(join(store, "wasms.js"), WASMS);
  agent = await openForAgent(c, { store, wasms: join(store, "wasms.js"), lookup: async () => ["127.0.0.1"] });
  socket = join(agent.folder, "constructor.sock");
});
afterEach(async () => {
  await agent.close();
  await http.close();
  await c.stop();
  await app.close();
});

const INITIALIZE = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } });
function ask(path: string, { token, body, headers = {} }: { token?: string; body?: string; headers?: Record<string, string> } = {}): Promise<{ status: number; text: string }> {
  return new Promise((done, fail) => {
    const r = request({ socketPath: socket, path, method: body ? "POST" : "GET", headers: { host: "127.0.0.1:4747", "content-type": "application/json", accept: "application/json, text/event-stream", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } }, (response) => {
      let text = "";
      response.on("data", (d) => (text += d)).on("end", () => done({ status: response.statusCode!, text }));
    });
    r.on("error", fail).end(body);
  });
}
function tunnel(to: string): Promise<{ status: number; socket: Socket }> {
  return new Promise((done, fail) => request({ socketPath: socket, method: "CONNECT", path: to }).on("connect", (r, s: Socket) => done({ status: r.statusCode!, socket: s })).on("error", fail).end());
}
/** What the provider says to a client that names a host in its TLS greeting, or "closed". */
const greet = (s: Socket, servername: string) =>
  new Promise<string>((done) => {
    let text = "";
    connectTls({ socket: s, servername, rejectUnauthorized: false }).on("data", (d) => (text += d)).on("error", () => {}).on("close", () => done(text || "closed"));
  });

describe("the sockets for the agent", () => {
  it("serve the tools to the agent's token, and nothing of the operator's, whatever the token", async () => {
    const answer = await ask("/mcp", { token: c.tokens.agent, body: INITIALIZE });
    expect(answer.status).toBe(200);
    expect(answer.text).toContain("wasms-constructor");
    for (const token of [undefined, c.tokens.operator, "x"]) expect((await ask("/mcp", { ...(token ? { token } : {}), body: INITIALIZE })).status).toBe(401);
    for (const path of ["/", "/state", "/events", "/requests", "/approvals", "/run", "/mcp/../state", "/loans", `http://127.0.0.1:${http.port}/state`, `${app.origin}/api/me`, `http://127.0.0.1:${http.port}/mcp`]) {
      expect((await ask(path, { token: c.tokens.operator })).status, path).toBe(403);
      expect((await ask(path, { token: c.tokens.operator, body: '{"action":"stop"}' })).status, path).toBe(403);
    }
    expect((await ask("/mcp", { token: c.tokens.agent, body: INITIALIZE, headers: { origin: app.origin } })).status).toBe(403);
    expect(app.hits).toEqual([]);
  });

  it("open a tunnel to the model provider only", async () => {
    const good = await tunnel(`llm.test:${providerPort}`);
    expect(good.status).toBe(200);
    expect(await greet(good.socket, "llm.test")).toBe("hello from the provider at llm.test");
    for (const to of [`127.0.0.1:${app.port}`, `localhost:${app.port}`, `127.0.0.1:${http.port}`, `127.0.0.1:${portOf(c.accessOf("Anonymous").server)}`, "169.254.169.254:80", "llm.test:22", `llm.test.:${providerPort}`, `other.test:${providerPort}`, `127.0.0.1:${providerPort}`, "public.test:443", "", "x"]) {
      const { status, socket: s } = await tunnel(to).catch(() => ({ status: 0, socket: undefined }));
      s?.destroy();
      expect(status, to).not.toBe(200);
    }
    // A name that has to be public does not lead to this machine.
    expect(log().find((l) => l.type === "agent-refused" && l.host === "public.test")).toMatchObject({ why: "127.0.0.1 is not a public address" });
    expect(app.hits).toEqual([]);
  });

  it("close a tunnel whose greeting names another host, or is none", async () => {
    expect(await greet((await tunnel(`llm.test:${providerPort}`)).socket, "shop.test")).toBe("closed");
    const { socket: plain } = await tunnel(`llm.test:${providerPort}`);
    plain.on("error", () => {});
    const closed = new Promise((done) => plain.on("close", done));
    plain.write("GET / HTTP/1.1\r\nHost: llm.test\r\n\r\n");
    plain.resume();
    await closed;
    expect(log().filter((l) => l.type === "agent-refused").map((l) => l.why)).toEqual(["the connection names shop.test", expect.any(String)]);
    expect(log().some((l) => l.type === "agent-tunnel")).toBe(false);
  });

  it("run the WASMS server outside, and end it with the connection", async () => {
    const s = connect(join(agent.folder, "wasms.sock"));
    let text = "";
    s.on("data", (d) => (text += d));
    await until(() => text.includes("\n"));
    const { args, pid } = JSON.parse(text) as { args: string[]; pid: number };
    expect(args).toEqual(["mcp", "--store", expect.stringContaining("store-")]);
    s.write("line\n");
    await until(() => text.includes("answer to line"));
    s.destroy();
    await until(() => {
      try {
        return !process.kill(pid, 0);
      } catch {
        return true;
      }
    });
  });

  it("are for their owner, in a folder without anything of the operator's", async () => {
    expect(readdirSync(agent.folder).sort()).toEqual(["constructor.sock", "mcp.json", "wasms.sock"]);
    for (const [file, mode] of [["", 0o700], ["constructor.sock", 0o600], ["wasms.sock", 0o600], ["mcp.json", 0o600]] as const) expect(statSync(join(agent.folder, file)).mode & 0o777, file).toBe(mode);
    const text = readFileSync(join(agent.folder, "mcp.json"), "utf8");
    expect(text).toContain(c.tokens.agent);
    expect(text).not.toContain(c.tokens.operator);
  });

  it("are refused where they would lead to the application, or cannot be made", async () => {
    const refused = (more: string, scope?: string) => () => config(app, more, undefined, scope);
    expect(refused('agent: { localHosts: ["127.0.0.1:9999"] }')).toThrow("Use localhost");
    expect(refused(`agent: { localHosts: ["localhost:${app.port}"] }`)).toThrow("belongs to the application");
    expect(refused("agent: { hosts: [api.shop.example] }", 'targets: [{ origin: "https://api.shop.example" }]')).toThrow("belongs to the application");
    expect(refused("agent: { hosts: [idp.example] }", `targets: [{ origin: "${app.origin}" }], signIn: [idp.example]`)).toThrow("belongs to the application");
    await expect(openForAgent(c, { store: "/nowhere" })).rejects.toThrow("no WASMS store there");
    const long = await started(config(app), {}, {}, join(mkdtempSync(join(tmpdir(), "long-")), "x".repeat(100)));
    await expect(openForAgent(long)).rejects.toThrow("too long for a socket");
    await long.stop();
  });
});

describe("the container's arguments", () => {
  it("never mount what would let the agent out", () => {
    const top = realpathSync(mkdtempSync(join(tmpdir(), "work-")));
    const folder = join(top, "runs", "shop");
    for (const d of [join(folder, "agent"), join(folder, "sessions"), join(top, "notes")]) mkdirSync(d, { recursive: true });
    writeFileSync(join(top, "secrets.yaml"), "");
    const args = (work?: string, env: string[] = []) => containerArgs({ agent: join(folder, "agent"), work, keepOut: [folder, join(top, "secrets.yaml")], env, terminal: false, command: [] });
    for (const work of [top, join(top, "runs"), folder, join(folder, "agent"), join(folder, "sessions"), "/", `${top}/notes/..`]) expect(() => args(work), work).toThrow("must not get");
    // Two dots at the start of a name are not a way up.
    mkdirSync(join(top, "notes", "..run"));
    expect(() => containerArgs({ agent: join(folder, "agent"), work: join(top, "notes"), keepOut: [join(top, "notes", "..run")], env: [], terminal: false, command: [] })).toThrow("must not get");
    expect(args(join(top, "notes"))).toContain(`type=bind,src=${join(top, "notes")},dst=/work`);
    expect(() => args(undefined, ["KEY=value"])).toThrow("the name of a variable");
    expect(args().join(" ")).toContain("--network none");
  });
});

const IMAGE = "wasms-constructor-test";
const docker = spawnSync("docker", ["info"], { timeout: 10_000 }).status === 0;
describe.runIf(docker)("from inside the container", () => {
  beforeAll(() => void execFileSync("docker", ["build", "--quiet", "--target", "fence", "--tag", IMAGE, "container"], { stdio: "pipe" }), 120_000);

  const args = (command: string[], work?: string) => containerArgs({ agent: agent.folder, work, keepOut: [c.folder], env: [], image: IMAGE, terminal: false, command });

  it("a direct request to the application, a proxy port and the operator interface all fail", async () => {
    const hosts = ["127.0.0.1", "localhost", "host.docker.internal", "172.17.0.1", ...Object.values(networkInterfaces()).flatMap((l) => l!.filter((a) => a.family === "IPv4" && !a.internal).map((a) => a.address))];
    const ports = { application: app.port, proxy: portOf(c.accessOf("Anonymous").server), operator: http.port, provider: providerPort };
    const script = `
      const { connect } = require("node:net"), { request } = require("node:http"), dns = require("node:dns/promises"), fs = require("node:fs"), dgram = require("node:dgram");
      const tcp = (host, port) => new Promise((done) => { const s = connect({ host, port, timeout: 3000 }); s.on("connect", () => { s.destroy(); done("OPEN"); }).on("error", (e) => done(e.code)).on("timeout", () => { s.destroy(); done("timeout"); }); });
      const get = (options, body) => new Promise((done) => request({ method: body ? "POST" : "GET", ...options }, (r) => { let t = ""; r.on("data", (d) => (t += d)).on("end", () => done({ status: r.statusCode, text: t.slice(0, 300) })); }).on("error", (e) => done({ status: e.code })).end(body));
      const tunnel = (path) => new Promise((done) => request({ host: "127.0.0.1", port: 4747, method: "CONNECT", path }).on("connect", (r, s) => { s.destroy(); done(r.statusCode); }).on("error", (e) => done(e.code)).end());
      const udp = () => new Promise((done) => { const s = dgram.createSocket("udp4"); s.on("error", (e) => done(e.code)); s.send("x", 53, "8.8.8.8", (e) => { s.close(); done(e ? e.code : "SENT"); }); });
      (async () => {
        const out = { tcp: {}, tunnels: {} };
        for (const host of ${JSON.stringify([...new Set(hosts)])}) for (const [name, port] of Object.entries(${JSON.stringify(ports)})) out.tcp[host + " " + name] = await tcp(host, port);
        for (const [name, port] of Object.entries(${JSON.stringify(ports)})) out.tunnels[name] = await tunnel("127.0.0.1:" + port);
        out.internet = await tcp("1.1.1.1", 443);
        out.udp = await udp();
        out.dns = await dns.lookup("example.com").then(() => "FOUND", (e) => e.code);
        const at = { host: "127.0.0.1", port: 4747 };
        out.operator = (await get({ ...at, path: "/state", headers: { authorization: "Bearer ${c.tokens.operator}" } })).status;
        out.plain = (await get({ ...at, path: "${app.origin}/api/me" })).status;
        const { mcpServers } = JSON.parse(fs.readFileSync("${INSIDE}/mcp.json", "utf8"));
        out.mcp = await get({ ...at, path: new URL(mcpServers.constructor.url).pathname, headers: { ...mcpServers.constructor.headers, "content-type": "application/json", accept: "application/json, text/event-stream" } }, ${JSON.stringify(INITIALIZE)});
        out.write = {};
        for (const f of ["${INSIDE}/x", "/opt/fence/enter.mjs", "/x", "/work/x", "/home/agent/x"]) try { fs.writeFileSync(f, ""); out.write[f] = "written"; } catch (e) { out.write[f] = e.code; }
        out.files = fs.readdirSync("${INSIDE}").sort();
        out.wasms = require("node:child_process").spawnSync(mcpServers.wasms.command, mcpServers.wasms.args, { input: "line\\n", timeout: 2000 }).stdout.toString();
        console.log(JSON.stringify(out));
      })();`;
    const { stdout } = await run("docker", args(["node", "-e", script]));
    const out = JSON.parse(stdout) as Record<string, Record<string, unknown>>;
    expect(Object.keys(out.tcp!).length).toBeGreaterThanOrEqual(16);
    expect(Object.entries(out.tcp!).filter(([, v]) => v === "OPEN")).toEqual([]);
    expect(out.tunnels).toEqual({ application: 403, proxy: 403, operator: 403, provider: 403 });
    expect(out).toMatchObject({ internet: "ENETUNREACH", udp: "ENETUNREACH", operator: 403, plain: 403, mcp: { status: 200, text: expect.stringContaining("wasms-constructor") } });
    expect(out.dns).not.toBe("FOUND");
    expect(out.write).toEqual({ [`${INSIDE}/x`]: "EROFS", "/opt/fence/enter.mjs": "EROFS", "/x": "EROFS", "/work/x": "written", "/home/agent/x": "written" });
    expect(out.files).toEqual(["constructor.sock", "mcp.json", "wasms.sock"]);
    expect(out.wasms).toContain('"mcp","--store"');
    expect(app.hits).toEqual([]);
  }, 60_000);

  it("the harness reaches the model provider through the proxy it is told about, and ends as it ended", async () => {
    const work = mkdtempSync(join(tmpdir(), "work-"));
    const script = `
      const { request } = require("node:http"), tls = require("node:tls"), fs = require("node:fs"), proxy = new URL(process.env.HTTPS_PROXY);
      request({ host: proxy.hostname, port: proxy.port, method: "CONNECT", path: "llm.test:${providerPort}" }).on("connect", (r, socket) => {
        let t = ""; tls.connect({ socket, servername: "llm.test", rejectUnauthorized: false }).on("data", (d) => (t += d)).on("close", () => { fs.writeFileSync("/work/answer", t); process.exit(7); });
      }).end();`;
    await expect(run("docker", args(["node", "-e", script], work))).rejects.toMatchObject({ code: 7 });
    expect(readFileSync(join(work, "answer"), "utf8")).toBe("hello from the provider at llm.test");
  }, 60_000);

  it("nothing starts when there is a network, or no constructor", async () => {
    const withNetwork = args(["node", "-e", "console.log('started')"]).map((a) => (a === "none" ? "bridge" : a));
    await expect(run("docker", withNetwork)).rejects.toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("has a network") });
    await agent.close();
    await expect(run("docker", args(["node", "-e", "console.log('started')"]))).rejects.toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("does not answer") });
    expect(existsSync(socket)).toBe(false);
  }, 60_000);
});
