import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { ConfigError } from "./config.js";
import type { Constructor } from "./constructor.js";
import { act, isAction, snapshot, type OperatorOptions } from "./operator.js";
import { createServer } from "./server.js";

export const LOCAL = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;
/** The page itself holds nothing secret. What it shows comes from the interface, with the token. */
const PAGE: Record<string, [file: string, type: string]> = { "/": ["index.html", "text/html"], "/page.js": ["page.js", "text/javascript"], "/page.css": ["page.css", "text/css"] };
const GUARD = {
  "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cross-origin-resource-policy": "same-origin",
  "cross-origin-opener-policy": "same-origin",
  "cache-control": "no-store",
};
const MAX_BEHIND = 5_000_000;

/** The agent's tools over HTTP. */
export const mcpOf = (c: Constructor) => toNodeHandler(createMcpHandler(() => createServer(c)));

export function holds(request: IncomingMessage, token: string): boolean {
  const given = Buffer.from(request.headers.authorization ?? "");
  const wanted = Buffer.from(`Bearer ${token}`);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

const json = (response: ServerResponse, status: number, value: unknown) => void response.writeHead(status, { "content-type": "application/json", ...GUARD }).end(JSON.stringify(value));

async function readJson(request: IncomingMessage): Promise<unknown> {
  let text = "";
  for await (const chunk of request) if ((text += chunk).length > 200_000) throw new ConfigError("too large");
  return JSON.parse(text);
}

/**
 * /mcp for the agent, and the operator interface with its page for people and
 * the Orchestrator. Each has its own token. A request that a browser marks with
 * an Origin is refused, unless it comes from the page served here.
 */
export async function listen(c: Constructor, port: number, options: OperatorOptions = {}): Promise<{ port: number; close: () => Promise<void> }> {
  const mcp = mcpOf(c);

  /** One JSON object per line: the state whenever something changed, and each line of the log. */
  const watchers = new Set<{ log: (entry: unknown) => void; state: () => void }>();
  const recent: unknown[] = [];
  let due: NodeJS.Timeout | undefined;
  const tellSoon = () => {
    due ??= setTimeout(() => {
      due = undefined;
      for (const w of watchers) w.state();
    }, 100);
  };
  c.recorder.onLog = (entry) => {
    if (recent.push(entry) > 300) recent.shift();
    for (const w of watchers) w.log(entry);
    if (watchers.size) tellSoon();
  };
  const watch = (request: IncomingMessage, response: ServerResponse) => {
    response.writeHead(200, { "content-type": "application/x-ndjson", ...GUARD });
    const send = (value: unknown) => {
      // A client that stopped reading must not fill the memory.
      if (response.writableLength > MAX_BEHIND) response.destroy();
      else if (!response.destroyed) response.write(`${JSON.stringify(value)}\n`);
    };
    const watcher = { log: (entry: unknown) => send({ type: "log", entry }), state: () => send({ type: "state", state: snapshot(c) }) };
    const beat = setInterval(() => response.destroyed || response.write("\n"), 10_000);
    watchers.add(watcher);
    // Only a client that says a person is looking makes requests wait for one.
    const attended = new URL(request.url!, "http://x").searchParams.has("attended");
    if (attended) c.policy.approvals.watchers++;
    response.once("close", () => {
      clearInterval(beat);
      watchers.delete(watcher);
      if (attended) c.policy.approvals.watchers--;
    });
    for (const entry of recent) watcher.log(entry);
    watcher.state();
  };

  const server: Server = createHttpServer((request, response) => {
    void (async () => {
      const { host = "", origin } = request.headers;
      const path = request.url?.split("?")[0] ?? "";
      if (!LOCAL.test(host) || (origin && (path === "/mcp" || origin !== `http://${host}`))) return json(response, 403, { error: "local clients only" });
      if (path === "/mcp") return holds(request, c.tokens.agent) ? await mcp(request, response) : json(response, 401, { error: "the agent token is needed" });
      const file = PAGE[path];
      if (file && request.method === "GET") return void response.writeHead(200, { "content-type": `${file[1]}; charset=utf-8`, ...GUARD }).end(readFileSync(new URL(`../web/${file[0]}`, import.meta.url)));
      if (!holds(request, c.tokens.operator)) return json(response, 401, { error: "the operator token is needed" });
      if (request.method === "POST") return isAction(path) ? json(response, 200, await act(c, path, await readJson(request), options)) : json(response, 404, { error: "not found" });
      if (request.method !== "GET") return json(response, 405, { error: "GET or POST" });
      if (path === "/state") return json(response, 200, snapshot(c));
      if (path === "/requests") return json(response, 200, c.people.open);
      if (path === "/events") return watch(request, response);
      const loan = /^\/loans\/(\w+)$/.exec(path)?.[1];
      if (loan) return json(response, 200, c.loans.get(loan));
      const picture = /^\/pictures\/(\w+)$/.exec(path)?.[1];
      const shown = picture && c.people.all.find((r) => r.id === picture)?.picture;
      if (shown) return void response.writeHead(200, { "content-type": "image/png", ...GUARD }).end(readFileSync(shown));
      return json(response, 404, { error: "not found" });
    })().catch((err: Error) => (response.headersSent ? response.destroy() : json(response, err instanceof ConfigError ? 409 : 400, { error: err instanceof ConfigError ? err.message : "bad request" })));
  });
  await new Promise<void>((done, fail) => server.once("error", fail).listen(port, "127.0.0.1", done));
  return {
    port: (server.address() as AddressInfo).port,
    close: async () => {
      clearTimeout(due);
      c.recorder.onLog = () => {};
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}
