// What the agent says over a WebSocket of its own, under the same rules and limits as what a page says.
import { readFileSync } from "node:fs";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import type { Constructor } from "../src/constructor.js";
import { listen } from "../src/http.js";
import { config, started, testServer, until, type TestServer } from "./app.js";

const STATES = "states: [{ name: Anonymous }, { name: Alice, signIn: form, secret: alice }, { name: Service, signIn: static, secret: key }]";
const SECRETS = { alice: { username: "alice", password: "alice pässword&1" }, key: { value: "Bearer service-key" } };

let app: TestServer;
let c: Constructor;
let http: Awaited<ReturnType<typeof listen>>;
let agent: Client;

const say = async (args: Record<string, unknown>) => {
  const result = (await agent.callTool({ name: "send_message", arguments: { state: "Anonymous", url: "/socket", seconds: 0.5, ...args } })) as { content: Array<{ text: string }> };
  return result.content.map((x) => x.text).join("\n");
};
const hit = () => app.hits.filter((h) => h.method === "WS").at(-1)!;

beforeAll(async () => {
  app = await testServer();
  c = await started(config(app, "", STATES), SECRETS);
  http = await listen(c, 0);
  agent = new Client({ name: "test", version: "1" });
  await agent.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${http.port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${c.tokens.agent}` } } }));
  await c.signIn("Alice");
});
afterAll(async () => {
  await agent?.close();
  await http?.close();
  await c?.stop();
  await app?.close();
});
beforeEach(() => {
  app.hits.length = app.messages.length = c.policy.refusals.length = 0;
});

it("says something as a State, and returns what the application answered", async () => {
  const text = await say({ state: "Alice", url: "/private?ticket=t1", protocol: "shop.v1", messages: ['{"type":"subscribe","orderId":1}', '{"type":"subscribe","orderId":2}'] });
  expect(text).toMatch(/^Connected, protocol shop\.v1\.\n<from-application-/);
  const lines = text.split("\n").filter((l) => /^[<>] /.test(l));
  expect(lines).toEqual(expect.arrayContaining(["< welcome"]));
  expect(lines.filter((l) => l !== "< welcome")).toEqual(['> {"type":"subscribe","orderId":1}', '< echo {"type":"subscribe","orderId":1}', '> {"type":"subscribe","orderId":2}', '< echo {"type":"subscribe","orderId":2}']);
  // As the browser of that State would send it, and without a trace of the constructor.
  const { url, headers } = hit();
  expect([url, headers.host, headers.origin]).toEqual(["/private?ticket=t1", new URL(app.origin).host, app.origin]);
  expect(headers.cookie).toMatch(/^sid=/);
  expect(headers["user-agent"]).toMatch(/Mozilla/);
  expect(Object.keys(headers).filter((h) => h.includes("wasms") || h.startsWith("proxy"))).toEqual([]);
});

it("is in the capture as what the agent sent", async () => {
  c.recorder.save();
  await say({ messages: ['{"type":"subscribe"}'] });
  const [saved] = c.recorder.save("Anonymous");
  const entry = JSON.parse(readFileSync(saved!.har, "utf8")).log.entries.at(-1);
  expect([entry.request.url, entry.response.status]).toEqual([`${app.origin.replace("http", "ws")}/socket`, 101]);
  expect(entry._webSocketMessages.filter((m: { data: string }) => m.data !== "welcome").map((m: { type: string; data: string }) => [m.type, m.data])).toEqual([["send", '{"type":"subscribe"}'], ["receive", 'echo {"type":"subscribe"}']]);
  expect(JSON.parse(readFileSync(saved!.context, "utf8").trim().split("\n").at(-1)!)).toMatchObject({ state: "Anonymous", by: "agent", how: "send_message" });
  // The connection was closed with the call, so nothing of it is left.
  await until(() => c.recorder.unsaved("Anonymous").finished === 0);
});

it("stops at the first message that a rule refuses", async () => {
  const text = await say({ messages: ['{"type":"subscribe"}', '{"action":"update","user":{"role":"admin"}}', '{"type":"after"}'] });
  expect(text).toMatch(/^Connected\.\nRefused, and nothing was sent after it: <from-application-\w+>\nno identity changes \(needs a person's approval\)/);
  expect(text).toContain('< echo {"type":"subscribe"}');
  expect(app.messages).toEqual(['{"type":"subscribe"}']);
  // Once a person has approved it, the same call goes through.
  c.policy.approvals.decide(c.policy.approvals.open.map((a) => a.id), "once");
  expect(await say({ messages: ['{"action":"update","user":{"role":"admin"}}'] })).toContain('< echo {"action":"update"');
});

it("tells a refusal of the application from one of the constructor", async () => {
  expect(await say({ url: "/private" })).toBe("Not connected: the application answered 401.");
  expect(await say({ url: "ws://example.com/socket" })).toMatch(/^Refused: [\s\S]*not a target/);
  expect(await say({ url: "ftp://example.com/" })).toContain("only ws and wss addresses");
  expect(app.hits).toEqual([]);
});

it("says that the application closed the connection", async () => {
  const text = await say({ messages: ['{"type":"goodbye"}', '{"type":"after"}'] });
  expect(text).toMatch(/closed by the application: 4401 signed out/);
  expect(app.messages).toEqual(['{"type":"goodbye"}']);
});

it("only connects and listens without a message, with an Origin of choice", async () => {
  expect(await say({ origin: "https://elsewhere.test" })).toContain("< welcome");
  expect(hit().headers.origin).toBe("https://elsewhere.test");
  expect(app.messages).toEqual([]);
});

it("sends the header of a State that has one", async () => {
  await say({ state: "Service" });
  expect(hit().headers.authorization).toBe("Bearer service-key");
});

it("counts each message against the limits", async () => {
  const limited = await started(config(app, "limits: { writes: 1 }"));
  try {
    const heard = await limited.sendMessage({ state: "Anonymous", url: "/socket", messages: ['{"type":"a"}', '{"type":"b"}'], seconds: 0.2 });
    expect(heard).toMatchObject({ refused: "limit of 1 writes reached" });
    expect(app.messages).toEqual(['{"type":"a"}']);
  } finally {
    await limited.stop();
  }
});
