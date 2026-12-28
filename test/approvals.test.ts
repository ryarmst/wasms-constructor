// What one approval covers. Whatever a server could read differently must be asked again.
import { describe, expect, it } from "vitest";
import { Approvals, type Asked, type Outcome } from "../src/approvals.js";
import { classify, classifyMessage } from "../src/classify.js";
import { parseConfig, withRule } from "../src/config.js";
import { decide } from "../src/rules.js";

interface Sent {
  state?: string;
  method?: string;
  url?: string;
  type?: string;
  body?: string;
  headers?: Record<string, string>;
}
function asked({ state = "Alice", method = "POST", url = "/users/7", type = "application/json", body = "", headers = {} }: Sent): Asked {
  const full = { "content-type": type, ...headers };
  const address = new URL(url, "http://x.example");
  const data = Buffer.from(body);
  return { state, method, url: address, headers: full, body: data, classified: method === "MESSAGE" ? classifyMessage(data, false) : classify({ method, url: address, headers: full, body: data }), rule: "r", how: "test" };
}
const queue = () => new Approvals(() => {}, () => {}, 200);
const passes = async (approved: Sent, sent: Sent) => {
  const q = queue();
  await q.ask(asked(approved), true);
  q.decide([q.open[0]!.id], "run");
  return (await q.ask(asked(sent), true)).allowed;
};

const EDITOR = { body: '{"role":"editor","csrfToken":"a"}' };
const FORM = "application/x-www-form-urlencoded";
const part = (name: string, value: string) => `--b\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;

describe("an approval covers", () => {
  it.each<[string, Sent, Sent]>([
    ["the same request", EDITOR, EDITOR],
    ["another token and other spacing", EDITOR, { body: '{ "role": "editor", "csrfToken": "b" }' }],
    ["a token in a header", { headers: { "x-csrf-token": "1", "idempotency-key": "1" } }, { headers: { "x-csrf-token": "2", "idempotency-key": "2" } }],
    ["a token in a form", { type: FORM, body: "role=editor&_csrf=1" }, { type: FORM, body: "role=editor&_csrf=2" }],
    ["another boundary", { type: "multipart/form-data; boundary=b", body: `${part("role", "editor")}--b--` }, { type: "multipart/form-data; boundary=cc", body: `${part("role", "editor")}--b--`.replaceAll("--b", "--cc") }],
    ["another number of a GraphQL message", { method: "MESSAGE", body: '{"id":"1","type":"subscribe","payload":{"query":"mutation { a }"}}' }, { method: "MESSAGE", body: '{"id":"2","type":"subscribe","payload":{"query":"mutation { a }"}}' }],
  ])("%s", async (_name, a, b) => expect(await passes(a, b)).toBe(true));
});

describe("an approval does not cover", () => {
  it.each<[string, Sent, Sent]>([
    ["another value", EDITOR, { body: '{"role":"admin","csrfToken":"a"}' }],
    ["one more member", EDITOR, { body: '{"role":"editor","csrfToken":"a","isAdmin":true}' }],
    ["a member that is there twice", EDITOR, { body: '{"role":"admin","role":"editor","csrfToken":"a"}' }],
    ["an object where a token was", EDITOR, { body: '{"role":"editor","csrfToken":{"$ne":1}}' }],
    ["another State", EDITOR, { ...EDITOR, state: "Bob" }],
    ["another path", EDITOR, { ...EDITOR, url: "/users/8" }],
    ["another spelling of the path", EDITOR, { ...EDITOR, url: "/users/%37" }],
    ["another query", { url: "/a?x=1" }, { url: "/a?x=2" }],
    ["another method", { method: "PUT" }, { method: "PATCH" }],
    ["another method in a header", EDITOR, { ...EDITOR, headers: { "x-http-method-override": "DELETE" } }],
    ["a header that was not shown", EDITOR, { ...EDITOR, headers: { "x-act-as": "admin" } }],
    ["another type", EDITOR, { ...EDITOR, type: "text/plain" }],
    ["another form value", { type: FORM, body: "role=editor" }, { type: FORM, body: "role=editor&role=admin" }],
    ["another date", { body: '{"date":"2027-01-01"}' }, { body: '{"date":"2027-01-02"}' }],
    ["another record in an ordinary body", { body: '{"id":7,"payload":{"role":"x"}}' }, { body: '{"id":8,"payload":{"role":"x"}}' }],
    ["another record in a message", { method: "MESSAGE", body: '{"id":7,"payload":{"role":"x"}}' }, { method: "MESSAGE", body: '{"id":8,"payload":{"role":"x"}}' }],
    ["other bytes that do not parse", { type: "application/octet-stream", body: "a\u0001" }, { type: "application/octet-stream", body: "a\u0002" }],
  ])("%s", async (_name, a, b) => {
    expect(await passes(a, a)).toBe(true);
    expect(await passes(a, b)).toBe(false);
  });
});

describe("the queue", () => {
  it("allows once, gives it back when nothing was sent, and asks again after", async () => {
    const q = queue();
    const ask = () => q.ask(asked(EDITOR), true);
    expect(await ask()).toEqual({ allowed: false, rule: "r (needs a person's approval)" });
    q.decide([q.open[0]!.id], "once");
    const first = (await ask()) as Extract<Outcome, { allowed: true }>;
    expect(first.allowed).toBe(true);
    expect((await ask()).allowed).toBe(false);
    q.decide([q.open[0]!.id], "once");
    ((await ask()) as typeof first).undo();
    expect((await ask()).allowed).toBe(true);
    expect((await ask()).allowed).toBe(false);
    expect(q.all).toHaveLength(1);
  });

  it("tells about a request again when it needs a new decision", async () => {
    const told: string[] = [];
    const logged: string[] = [];
    const q = new Approvals((type) => void logged.push(type), (a) => void told.push(a.status), 200);
    const ask = () => q.ask(asked(EDITOR), true);
    await ask();
    await ask();
    expect(told).toHaveLength(1);
    for (const choice of ["once", "always"] as const) {
      q.decide([q.all[0]!.id], choice);
      if (choice === "once") await ask();
      told.length = logged.length = 0;
      expect((await ask()).allowed).toBe(false);
      expect([told, logged]).toEqual([["open"], ["approval-asked"]]);
    }
  });

  it("holds a request only while someone is watching", async () => {
    const q = queue();
    const time = async () => {
      const start = performance.now();
      const { allowed } = await q.ask(asked(EDITOR), true);
      return [allowed, performance.now() - start > 150];
    };
    expect(await time()).toEqual([false, false]);
    q.watchers = 1;
    expect(await time()).toEqual([false, true]);
    const held = Promise.all([q.ask(asked(EDITOR), true), q.ask(asked(EDITOR), true)]);
    expect(q.held("Alice")).toBe(2);
    q.decide([q.open[0]!.id], "once");
    expect((await held).map((o) => o.allowed)).toEqual([true, false]);
    expect(q.held("Alice")).toBe(0);
  });

  it("remembers a refusal, and does not offer what it cannot show", async () => {
    const q = queue();
    await q.ask(asked(EDITOR), true);
    q.decide([q.open[0]!.id], "refuse");
    expect(await q.ask(asked(EDITOR), true)).toEqual({ allowed: false, rule: "r (a person refused it)" });
    expect((await q.ask({ ...asked(EDITOR), body: undefined }, true)).rule).toMatch(/too large to show/);
    expect(q.open).toEqual([]);
  });

  it("stops at 200 open requests", async () => {
    const q = queue();
    for (let i = 0; i < 205; i++) await q.ask(asked({ url: `/a?i=${i}` }), true);
    expect(q.open).toHaveLength(200);
  });
});

describe("always", () => {
  const rule = async (sent: Sent) => {
    const q = queue();
    await q.ask(asked(sent), true);
    return q.open[0]!.always;
  };
  const covers = async (approved: Sent, sent: Sent) => {
    const { method, url, classified } = asked(sent);
    return decide([(await rule(approved))!], { method, url, classified }).action === "allow";
  };

  it("covers the same kind of request and no more", async () => {
    expect(await rule({ method: "DELETE", url: "/orders/1042/lines" })).toEqual({ name: "approved: DELETE /orders/{id}/lines", match: { method: "DELETE", host: "x.example", port: 80, path: "^/orders/[^/]+/lines$", kind: "destructive" }, then: "allow" });
    expect(await covers({ url: "/orders/1" }, { url: "/orders/2" })).toBe(true);
    expect(await covers({ url: "/orders/1" }, { url: "/orders/2/refund" })).toBe(false);
    expect(await covers({ url: "/orders/1" }, { url: "/orders/x/../../admin" })).toBe(false);
    expect(await covers({ url: "/orders/1" }, { url: "/orders/1", headers: { "x-http-method-override": "DELETE" } })).toBe(false);
    expect(await covers({ url: "http://x.example:8081/a" }, { url: "http://x.example:8082/a" })).toBe(false);
    expect(await covers({ url: "http://x.example/a" }, { url: "https://x.example/a" })).toBe(false);
    const gql = (query: string) => ({ url: "/graphql", body: JSON.stringify({ query }) });
    expect(await covers(gql("mutation { addTea }"), gql("mutation { addTea dropAll }"))).toBe(false);
  });

  it("is not offered for what cannot be read", async () => {
    expect(await rule({ type: "text/plain", body: "@@" })).toBeUndefined();
    const q = queue();
    await q.ask(asked({ type: "text/plain", body: "@@" }), true);
    expect(q.decide([q.open[0]!.id], "always")).toMatch(/no rule can say/);
  });

  it("goes first in the engagement file and leaves the rest alone", async () => {
    const text = '# Ours\nname: t\nscope: { targets: [{ origin: "http://x.example" }] }\nrules:\n  # Keep this\n  - { name: old, match: {}, then: ask }\nstates: [{ name: A }] # one\n';
    const next = withRule(text, (await rule({ url: "/orders/1" }))!, "e.yaml");
    expect(parseConfig(next).rules.map((r) => r.name)).toEqual(["approved: POST /orders/{id}", "old"]);
    for (const kept of ["# Ours", "# Keep this", "- { name: old, match: {}, then: ask }", "# one"]) expect(next).toContain(kept);
    expect(parseConfig(withRule(text.replace(/rules:[\s\S]*ask }\n/, ""), (await rule({ url: "/a" }))!, "e.yaml")).rules).toHaveLength(1);
  });
});
