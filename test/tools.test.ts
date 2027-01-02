// The tools as an agent meets them: over HTTP, with sign-in, codes and saving.
import { existsSync, readFileSync, statSync } from "node:fs";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, expect, it } from "vitest";
import { Constructor } from "../src/constructor.js";
import { listen } from "../src/http.js";
import { config, started, testServer, until, type TestServer } from "./app.js";

const STATES = `states:
  - { name: Anonymous }
  - { name: Alice, signIn: form, secret: alice }
  - { name: Carol, signIn: form, secret: carol, code: { from: person, via: sms, channel: phone-1 } }
  - { name: Mallory, signIn: form, secret: wrong }
  - { name: Service, signIn: static, secret: key }`;
const SECRETS = { alice: { username: "alice", password: "alice pässword&1" }, carol: { username: "carol", password: "carol-pw-9" }, wrong: { username: "alice", password: "not-it-at-all" }, key: { value: "Bearer service-key" } };

let app: TestServer;
let c: Constructor;
let http: Awaited<ReturnType<typeof listen>>;
let agent: Client;

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const result = (await agent.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
  return result.content.map((x) => x.text).join("\n");
};
const answer = (token: string, body: unknown) => fetch(`http://127.0.0.1:${http.port}/requests`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
const ref = (snapshot: string, what: RegExp) => new RegExp(`${what.source}[^\\n]*\\[ref=(\\w+)\\]`).exec(snapshot)![1]!;
const log = () => readFileSync(`${c.folder}/log.jsonl`, "utf8");

beforeAll(async () => {
  app = await testServer();
  c = await started(config(app, "", STATES), SECRETS);
  http = await listen(c, 0);
  agent = new Client({ name: "test", version: "1" });
  await agent.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${http.port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${c.tokens.agent}` } } }));
});
afterAll(async () => {
  await agent?.close();
  await http?.close();
  await c?.stop();
  await app?.close();
});

it("lists the tools of C1", async () => {
  const names = (await agent.listTools()).tools.map((t) => t.name);
  expect(names.filter((n) => n.startsWith("browser_"))).toHaveLength(9);
  expect(names).toEqual(expect.arrayContaining(["status", "sign_in", "ask_person", "wait", "send_request", "send_message", "save_capture", "check_rules"]));
});

it("answers only local clients with the right token", async () => {
  const get = (path: string, headers: Record<string, string>) => fetch(`http://127.0.0.1:${http.port}${path}`, { headers }).then((r) => r.status);
  expect(await get("/mcp", {})).toBe(401);
  expect(await get("/requests", { authorization: `Bearer ${c.tokens.agent}` })).toBe(401);
  expect(await get("/requests", { authorization: `Bearer ${c.tokens.operator}` })).toBe(200);
  expect(await get("/requests", { authorization: `Bearer ${c.tokens.operator}`, origin: app.origin })).toBe(403);
});

it("explores a page and records who asked for what, from where", async () => {
  const opened = await call("browser_navigate", { state: "Anonymous", url: "/" });
  expect(opened).toContain("GET /api/products?page=1 200");
  expect(opened).toMatch(/^<from-application-[0-9a-f]{12}>[\s\S]*Tea, Coffee/);
  expect(await call("browser_click", { state: "anonymous", ref: ref(opened, /button "Buy tea"/) })).toContain("POST /api/orders 200");

  const lines = log().trim().split("\n").map((l) => JSON.parse(l));
  const click = lines.find((l) => l.type === "tool" && l.name === "browser_click");
  expect(lines.filter((l) => l.type === "request" && l.call === click.call).map((l) => l.url)).toEqual([`${app.origin}/api/orders`]);

  const saved = await call("save_capture", { state: "Anonymous" });
  // Counts and the files, and no line for each request.
  expect(saved).toMatch(/^Anonymous: \d+ exchanges with \d+ addresses \((\d+ with \d{3}(, )?)+\)\n  HAR: \S+\/001-anonymous\.har\n  Context: \S+\/001-anonymous\.context\.jsonl$/);
  const har = JSON.parse(readFileSync(/HAR: (.*)/.exec(saved)![1]!, "utf8"));
  const context = readFileSync(/Context: (.*)/.exec(saved)![1]!, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(context).toHaveLength(har.log.entries.length);
  const at = har.log.entries.findIndex((e: { request: { url: string } }) => e.request.url.endsWith("/api/orders"));
  expect(har.log.entries[at].request.postData).toEqual({ mimeType: "application/json", text: '{"sku":"tea"}' });
  expect(har.log.entries[at].response.content.text).toBe('{"ok":true}');
  expect(context[at]).toMatchObject({ entry: at, state: "Anonymous", by: "page", how: "browser_click", resource: "fetch" });
  expect(context[at].script[0]).toMatchObject({ url: `${app.origin}/app.js`, line: 3 });
  const products = har.log.entries.findIndex((e: { request: { url: string } }) => e.request.url.includes("/api/products"));
  expect(context[products].script[0]).toMatchObject({ function: "loadProducts", line: 1 });
  const script = JSON.parse(readFileSync(`${c.folder}/scripts/index.jsonl`, "utf8").split("\n")[0]!);
  expect(script).toMatchObject({ url: `${app.origin}/app.js`, state: "Anonymous" });
  expect(readFileSync(`${c.folder}/scripts/${script.hash.slice(7)}.js`, "utf8")).toContain("loadProducts");
  expect(await call("save_capture", { state: "Anonymous" })).toBe("Nothing to save.");
});

it("signs in with a form, although a rule holds back passwords", async () => {
  expect(await call("send_request", { state: "Alice", method: "GET", url: "/api/me" })).toMatch(/^Status: 401/);
  expect(await call("sign_in", { state: "Alice" })).toBe("Alice is signed in.");
  expect(await call("send_request", { state: "Alice", method: "GET", url: "/api/me" })).toMatch(/^Status: 200[\s\S]*alice/);
  // The rule holds again once the sign-in is over.
  expect(await call("send_request", { state: "Alice", method: "POST", url: "/api/profile", body: '{"password":"alice pässword&1"}' })).toMatch(/^Refused:[\s\S]*no identity changes/);
  expect(app.hits.some((h) => h.url === "/api/profile")).toBe(false);
  expect(statSync(`${c.folder}/sessions/alice.json`).mode & 0o077).toBe(0);
});

it("says that a sign-in failed, without the password", async () => {
  const text = await call("sign_in", { state: "Mallory" });
  expect(text).toMatch(/^Sign-in failed/);
  expect(text + log()).not.toContain("not-it-at-all");
  expect(existsSync(`${c.folder}/sessions/mallory.json`)).toBe(false);
}, 30_000);

it("waits for a person before and after an SMS code is sent", async () => {
  expect(await call("sign_in", { state: "Carol" })).toMatch(/^waiting: person request \w+ \(act\)/);
  expect(app.code).toBe("");
  expect(await call("send_request", { state: "Carol", method: "GET", url: "/api/me" })).toContain("Carol is busy: it is signing in");
  expect(await call("send_request", { state: "Anonymous", method: "GET", url: "/api/products" })).toMatch(/^Status: 200/);

  const [ready] = c.people.open;
  expect((await answer(c.tokens.agent, { id: ready!.id, value: "" })).status).toBe(401);
  const changed = call("wait", { seconds: 10 });
  expect((await answer(c.tokens.operator, { id: ready!.id, value: "" })).status).toBe(200);
  expect(await changed).toMatch(/^Something changed/);
  await until(() => c.people.open.some((r) => r.kind === "code"));
  // A wrong code gets one more try.
  await answer(c.tokens.operator, { id: c.people.open[0]!.id, value: "000000" });
  await until(() => c.people.open.some((r) => /not accepted/.test(r.question)), 12_000);
  await answer(c.tokens.operator, { id: c.people.open[0]!.id, value: app.code });
  await until(() => c.sessions.find((s) => s.name === "Carol")!.owner === "agent", 12_000);
  expect(await call("send_request", { state: "Carol", method: "GET", url: "/api/me" })).toMatch(/^Status: 200[\s\S]*carol/);
  expect(log()).not.toContain(app.code);
}, 30_000);

it("types a code for the agent without telling it the value", async () => {
  const code = ref(await call("browser_navigate", { state: "Anonymous", url: "/code" }), /textbox "Code"/);
  expect(await call("ask_person", { state: "Anonymous", kind: "code", ref: code, reason: "The form asks for a code." })).toMatch(/^waiting/);
  expect(await call("browser_snapshot", { state: "Anonymous" })).toContain("a person has it");
  const [request] = c.people.open;
  expect(request).toMatchObject({ raisedBy: "agent", host: new URL(app.origin).host });
  expect(existsSync(request!.picture!)).toBe(true);
  await answer(c.tokens.operator, { id: request!.id, value: "424242" });
  await until(() => c.sessions[0]!.owner === "agent");
  await c.inPage("Anonymous", "test", async (p) => expect(await p.inputValue('input[name="code"]')).toBe("424242"));
  expect(log()).not.toContain("424242");
});

it("reuses a token only from the browser, and only at its origin", async () => {
  const authorization = () => app.hits.filter((h) => h.url === "/api/echo").at(-1)!.headers.authorization;
  const echo = (headers = {}) => call("send_request", { state: "Anonymous", method: "GET", url: "/api/echo", headers });
  await echo({ Authorization: "Bearer typed-by-agent" });
  expect(authorization()).toBe("Bearer typed-by-agent");
  await echo();
  expect(authorization()).toBeUndefined();
  await call("browser_navigate", { state: "Anonymous", url: "/token" });
  await echo();
  expect(authorization()).toBe("Bearer page-token");
  await call("send_request", { state: "Service", method: "GET", url: "/api/echo" });
  expect(authorization()).toBe("Bearer service-key");
  await call("send_request", { state: "Alice", method: "GET", url: "/api/echo", headers: { Cookie: "sid=stolen", "X-Wasms-Constructor-Call": "x" } });
  const { headers } = app.hits.filter((h) => h.url === "/api/echo").at(-1)!;
  expect(headers.cookie).not.toContain("stolen");
  expect(Object.keys(headers).filter((h) => h.includes("wasms") || h.startsWith("proxy"))).toEqual([]);
});

it("holds a sign-in that is asked about outside the sign_in tool", async () => {
  const before = app.hits.length;
  const form = { "content-type": "application/x-www-form-urlencoded" };
  expect(await call("check_rules", { method: "POST", url: "/login", headers: form, body: "username=alice&password=x" })).toMatch(/^Refused: no identity changes/);
  expect(await call("check_rules", { method: "POST", url: "/login", headers: form, body: "username=alice&password=x&newPassword=y" })).toBe("Refused: no identity changes (needs a person's approval)\nKind: write\nLooks like a change of identity: the field password, the field newPassword");
  expect(await call("check_rules", { method: "POST", url: "/api/session", headers: form, body: "username=alice&password=x" })).toMatch(/^Refused: no identity changes/);
  expect(await call("check_rules", { method: "PUT", url: "/login", headers: form, body: "username=alice&password=x" })).toMatch(/^Refused: no identity changes/);
  expect(await call("check_rules", { method: "POST", url: "/login%2Fprofile", headers: form, body: "username=alice&password=x" })).toMatch(/^Refused: no identity changes/);
  expect(app.hits).toHaveLength(before);
});

it("explains rules without sending, and shows refusals in status", async () => {
  const before = app.hits.length;
  expect(await call("check_rules", { method: "DELETE", url: "/api/orders/1" })).toBe("Refused: destructive (needs a person's approval)\nKind: destructive");
  expect(await call("check_rules", { method: "GET", url: "http://example.com/" })).toContain("not a target");
  expect(await call("check_rules", { method: "POST", url: "/api/orders" })).toContain("No body was given");
  // What is refused stays refused with a body.
  for (const [method, url] of [["POST", "http://example.com/"], ["DELETE", "/api/orders/1"]]) expect(await call("check_rules", { method, url })).not.toContain("No body was given");
  expect(await call("check_rules", { method: "POST", url: "/api/orders", body: "{}" })).not.toContain("No body was given");
  expect(app.hits).toHaveLength(before);
  expect(await call("status")).toMatch(/Refused:[\s\S]*POST [^\n]*\/api\/profile \(no identity changes/);
  expect(await call("browser_navigate", { state: "Anonymous", url: "file:///etc/passwd" })).toContain("only http and https");
});

it("stops at the limits", async () => {
  const limited = await started(config(app, "limits: { total: 3, writes: 1 }"));
  try {
    const go = async (method: string) => {
      const r = await limited.send({ state: "Anonymous", method, url: "/api/limited" });
      return "refused" in r ? r.refused : r.status;
    };
    expect([await go("POST"), await go("POST"), await go("GET"), await go("GET"), await go("GET")]).toEqual([200, "limit of 1 writes reached", 200, 200, "limit of 3 requests reached"]);
  } finally {
    await limited.stop();
  }
});

it("does not count what the engagement calls a read as a write", async () => {
  const limited = await started(config(app, 'limits: { writes: 1 }\nreads: [{ path: "^/api/limited$", operation: "\\\\.get$" }]'));
  try {
    const go = async (name: string) => {
      const r = await limited.send({ state: "Anonymous", method: "POST", url: "/api/limited", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", method: name, id: 1 }) });
      return "refused" in r ? r.refused : r.status;
    };
    expect([await go("host.get"), await go("host.update"), await go("host.update"), await go("host.get")]).toEqual([200, 200, "limit of 1 writes reached", 200]);
    expect(limited.checkRules("POST", "/api/limited", { "content-type": "application/json" }, '{"jsonrpc":"2.0","method":"host.get"}')).toMatchObject({ action: "allow", rule: "reads", kinds: ["read"] });
  } finally {
    await limited.stop();
  }
});

it("keeps sessions and tokens over a restart", async () => {
  const again = await started(config(app, "", STATES), SECRETS, {}, c.folder);
  try {
    expect(again.tokens).toEqual(c.tokens);
    expect(await again.send({ state: "Alice", method: "GET", url: "/api/me" })).toMatchObject({ status: 200 });
    expect(again.recorder.save()[0]!.har).toMatch(/\/\d+-alice\.har$/);
  } finally {
    await again.stop();
  }
});

it("leaves the colours of a terminal out of an error", async () => {
  await call("browser_navigate", { state: "Anonymous", url: "/" });
  const result = (await agent.callTool({ name: "browser_type", arguments: { state: "Anonymous", ref: "e1", text: "x" } })) as { content: Array<{ text: string }>; isError?: boolean };
  expect(result.isError).toBe(true);
  expect(result.content[0]!.text).not.toContain("\u001b");
});

it("answers a save of several States with one short entry for each", async () => {
  await call("send_request", { state: "Service", method: "GET", url: "/api/products?page=1" });
  const saved = await call("save_capture");
  const [first, ...files] = saved.split(/\n(?=\S)/);
  expect(files.length).toBeGreaterThan(1);
  expect(first).toBe(`Saved ${files.reduce((sum, f) => sum + Number(/: (\d+) exchanges/.exec(f)![1]), 0)} exchanges in ${files.length} files.`);
  for (const file of files) expect(file).toMatch(/^[A-Z]\w+: \d+ exchanges with \d+ addresses \((\d+ with \d{3}(, )?)+\)\n  HAR: \S+\.har\n  Context: \S+\.context\.jsonl$/);
  expect(saved).not.toContain("/api/");
});
