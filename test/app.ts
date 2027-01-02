import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { parseConfig, type Config } from "../src/config.js";
import { Constructor, type Options } from "../src/constructor.js";
import type { Secret, SecretProvider } from "../src/secrets.js";

/** The rules of docs/design.md. */
export const RULES = `
rules:
  - { name: no identity changes, match: { writes: true, bodyField: [role, roles, isAdmin, permission, permissions, password, passwd, newPassword] }, then: ask }
  - { name: no identity changes, match: { writes: true, path: "(?<!cont)role|permission|privilege|passw(or)?d" }, then: ask }
  - { name: no identity changes, match: { writes: true, operation: "(?<!cont)role|permission|privilege|passw(or)?d" }, then: ask }
  - { name: accounts stay open, match: { writes: true, path: "/(users?|accounts?|members?|customers?|profiles?|me)(/[^/]+)?/([^/]*[-_])?(deactivate|disable|suspend|close)([-_/]|$)|/(?=[^/]*(deactivate|disable|suspend|close))[^/]*(user|account|member|customer|profile)" }, then: ask }
  - { name: accounts stay open, match: { writes: true, operation: "^(?=.*(deactivate|disable|suspend|close)).*(user|account|member|customer|profile)" }, then: ask }
  - { name: cannot be read, match: { kind: opaque }, then: ask }
  - { name: keep sessions alive, match: { signOut: true }, then: ask }
  - { name: reads that look like actions, match: { kind: read, path: "/(delete|remove|revoke|disable|reset|approve)(/|$)" }, then: ask }
  - { name: destructive, match: { kind: destructive }, then: ask }
  - { name: other writes, match: { writes: true }, then: allow }
  - { name: reads, match: { kind: read }, then: allow }
`;

export interface Hit {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

export interface TestServer {
  origin: string;
  port: number;
  hits: Hit[];
  messages: string[];
  /** The code that the application "sent by SMS" last. */
  code: string;
  close: () => Promise<void>;
}

const page = (body: string) => `<!doctype html><html><head><meta charset="utf-8"><title>Test shop</title></head><body>${body}</body></html>`;
const USERS: Record<string, { password: string; code?: boolean }> = { alice: { password: "alice pässword&1" }, carol: { password: "carol-pw-9", code: true } };

/** A small shop with sessions, a second factor, a WebSocket and an event stream. It records whatever reaches it. */
export async function testServer(more: Record<string, [status: number, type: string, body: string]> = {}): Promise<TestServer> {
  const hits: Hit[] = [];
  const messages: string[] = [];
  const sessions = new Map<string, { user: string; waiting: boolean }>();
  const result: TestServer = { origin: "", port: 0, hits, messages, code: "", close: async () => {} };
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (c) => chunks.push(c));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const { method = "", url = "", headers } = request;
      hits.push({ method, url, headers, body });
      const path = url.split("?")[0]!;
      const sid = /sid=([\w-]+)/.exec(headers.cookie ?? "")?.[1] ?? "";
      const session = sessions.get(sid);
      const user = session && !session.waiting ? session.user : undefined;
      const send = (status: number, type: string, text: string, more: Record<string, string> = {}) => void response.writeHead(status, { "content-type": type, ...more }).end(text);
      const json = (status: number, value: unknown) => send(status, "application/json", JSON.stringify(value));
      if (more[path]) return send(...more[path]);
      if (path === "/redirect") return send(302, "text/plain", "", { location: new URL(url, "http://x").searchParams.get("to")! });
      if (path === "/worker.js") return send(200, "text/javascript", "onmessage = (e) => fetch(e.data.url, { method: e.data.method }).then((r) => postMessage(r.status), () => postMessage('failed'))");
      if (path === "/sw.js")
        return send(200, "text/javascript", "addEventListener('install', () => skipWaiting()); addEventListener('activate', (e) => e.waitUntil(clients.claim())); addEventListener('message', (e) => fetch(e.data.url, { method: e.data.method }).then((r) => e.source.postMessage(r.status), () => e.source.postMessage('failed')))");
      if (path === "/app.js") return send(200, "text/javascript", "function loadProducts() { return fetch('/api/products?page=1').then((r) => r.json()).then((p) => { document.getElementById('list').textContent = p.map((x) => x.name).join(', '); }); }\nloadProducts();\ndocument.getElementById('buy').onclick = () => fetch('/api/orders', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sku: 'tea' }) });\n");
      if (path === "/events") {
        response.writeHead(200, { "content-type": "text/event-stream" });
        return void response.write("data: first\n\n");
      }
      if (path === "/login" && method === "POST") {
        const form = new URLSearchParams(body);
        const known = USERS[form.get("username") ?? ""];
        if (!known || known.password !== form.get("password")) return send(302, "text/plain", "", { location: "/login?failed" });
        const id = `s${sessions.size + 1}-${Math.random().toString(36).slice(2)}`;
        sessions.set(id, { user: form.get("username")!, waiting: Boolean(known.code) });
        if (known.code) result.code = String(100000 + Math.floor(Math.random() * 900000));
        return send(302, "text/plain", "", { location: known.code ? "/code" : "/", "set-cookie": `sid=${id}; Path=/; HttpOnly` });
      }
      if (path === "/login") return send(200, "text/html", page('<form method="post" action="/login"><label>User <input name="username"></label><label>Password <input name="password" type="password"></label><button>Sign in</button></form>'));
      if (path === "/code" && method === "POST") {
        if (session && new URLSearchParams(body).get("code") === result.code) {
          session.waiting = false;
          return send(302, "text/plain", "", { location: "/" });
        }
        return send(302, "text/plain", "", { location: "/code" });
      }
      if (path === "/code") return send(200, "text/html", page('<form method="post" action="/code"><label>Code <input name="code" autocomplete="one-time-code"></label><button>Go on</button></form>'));
      if (path === "/token") return send(200, "text/html", page("<script>fetch('/api/me', { headers: { authorization: 'Bearer page-token' } })</script>"));
      if (path === "/api/me") return user ? json(200, { user }) : json(401, { error: "sign in" });
      if (path === "/api/products") return json(200, [{ name: "Tea" }, { name: "Coffee" }]);
      if (path === "/") return send(200, "text/html", page('<h1>Shop</h1><p id="list"></p><button id="buy">Buy tea</button><script src="/app.js"></script>'));
      if (path === "/blank") return send(200, "text/html", page("blank"));
      return json(200, { ok: true });
    });
  });
  const sockets = new WebSocketServer({
    server,
    handleProtocols: (offered) => [...offered][0] ?? false,
    // Like an application that takes only signed-in users, and closes a connection that says goodbye.
    verifyClient: ({ req }: { req: IncomingMessage }, done: (ok: boolean, status?: number) => void) => done(!req.url!.startsWith("/private") || sessions.has(/sid=([\w-]+)/.exec(req.headers.cookie ?? "")?.[1] ?? ""), 401),
  });
  sockets.on("connection", (socket, request) => {
    hits.push({ method: "WS", url: request.url ?? "", headers: request.headers, body: "" });
    socket.send("welcome");
    socket.on("message", (data) => {
      messages.push(data.toString());
      if (data.toString() === '{"type":"goodbye"}') return socket.close(4401, "signed out");
      socket.send(`echo ${data}`);
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  result.port = (server.address() as AddressInfo).port;
  result.origin = `http://127.0.0.1:${result.port}`;
  result.close = async () => {
    for (const s of sockets.clients) s.terminate();
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  };
  return result;
}

export function config(app: TestServer, more = "", states = "states: [{ name: Anonymous }]", scope = `targets: [{ origin: "${app.origin}" }]`): Config {
  return parseConfig(`name: test\nscope: { ${scope} }\n${RULES}\n${states}\n${more}`);
}

const isProvider = (s: object): s is SecretProvider => "get" in s && typeof s.get === "function";

/** Secrets in memory, and which of them were asked for. */
export function memory(secrets: Record<string, Secret>): SecretProvider & { asked: string[] } {
  const asked: string[] = [];
  return { asked, missing: async (handles) => handles.filter((h) => !(h in secrets)), get: async (h) => (asked.push(h), secrets[h]!) };
}

export async function started(config: Config, secrets: Record<string, Secret> | SecretProvider = {}, options: Options = {}, folder = mkdtempSync(join(tmpdir(), "wasms-constructor-"))): Promise<Constructor> {
  const c = new Constructor(config, isProvider(secrets) ? secrets : memory(secrets), folder, options);
  await c.start();
  return c;
}

export async function until(check: () => boolean, within = 5000): Promise<void> {
  for (const end = Date.now() + within; !check(); await new Promise((r) => setTimeout(r, 20))) if (Date.now() > end) throw new Error("it did not happen in time");
}
