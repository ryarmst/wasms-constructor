// The test of step 2 of phase C3: when a secret is read, by whom, and where its value does not appear.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ConfigError, parseConfig } from "../src/config.js";
import { FileSecrets, StateSecrets, type SecretProvider } from "../src/secrets.js";
import { StateSession } from "../src/state.js";
import { config, memory, started, testServer, until, type TestServer } from "./app.js";

const ALICE = { username: "alice", password: "alice pässword&1" };
const STATES = `states:
  - { name: Anonymous }
  - { name: Alice, signIn: form, secret: shop/alice }
  - { name: Service, signIn: static, secret: shop/key }`;

const file = (text: string) => {
  const path = join(mkdtempSync(join(tmpdir(), "wasms-constructor-")), "secrets.yaml");
  writeFileSync(path, text, { mode: 0o600 });
  return path;
};

describe("a State's secrets", () => {
  it("are its own and no other State's", async () => {
    const provider = memory({ "shop/alice": ALICE, "shop/bob": { username: "bob", password: "bob-pw" } });
    const lines: Array<[string, Record<string, unknown>]> = [];
    const alice = new StateSecrets("Alice", ["shop/alice"], provider, (type, data) => lines.push([type, data]));
    await expect(alice.get("shop/bob", "recipe")).rejects.toThrow("the secret shop/bob does not belong to Alice");
    expect(provider.asked).toEqual([]);
    expect(await alice.get("shop/alice", "recipe")).toEqual(ALICE);
    expect(lines).toEqual([
      ["secret-refused", { state: "Alice", handle: "shop/bob", use: "recipe" }],
      ["secret", { state: "Alice", handle: "shop/alice", use: "recipe" }],
    ]);
  });

  it("do not leak through a provider's error", async () => {
    const failing = (err: Error): SecretProvider => ({ missing: async () => [], get: () => Promise.reject(err) });
    const get = (err: Error) => new StateSecrets("Alice", ["a"], failing(err), () => {}).get("a", "sign-in");
    await expect(get(new Error("bad answer: hunter2"))).rejects.toThrow(/^the secret a could not be fetched: its provider failed$/);
    await expect(get(new ConfigError("vault: sealed"))).rejects.toThrow("the secret a could not be fetched: vault: sealed");
  });
});

describe("a static State's value", () => {
  it("survives a late failure of an earlier request for it", async () => {
    const waiting: Array<{ done: (s: { value: string }) => void; fail: (e: Error) => void }> = [];
    const provider: SecretProvider = { missing: async () => [], get: () => new Promise((done, fail) => waiting.push({ done, fail })) };
    const { states } = parseConfig('name: t\nscope: { targets: [{ origin: "http://x" }] }\nstates: [{ name: S, signIn: static, secret: k }]');
    const s = new StateSession(states[0]!, new StateSecrets("S", ["k"], provider, () => {}));
    const early = s.staticHeader().catch(() => "failed");
    s.forget();
    const late = s.staticHeader();
    waiting[1]!.done({ value: "v" });
    waiting[0]!.fail(new Error("too late"));
    expect(await Promise.all([early, late, s.staticHeader()])).toEqual(["failed", "v", "v"]);
    expect(waiting).toHaveLength(2);
  });
});

describe("the file", () => {
  it("names what is missing", async () => {
    expect(await new FileSecrets(file("a: { value: x }")).missing(["a", "b", "constructor"])).toEqual(["b", "constructor"]);
    await expect(new FileSecrets("/nowhere/secrets.yaml").missing(["a"])).rejects.toThrow(/not found/);
  });

  it.each([
    ["an open bracket", "a: { password: hunter2"],
    ["a reserved character", "a:\n  password: @hunter2"],
    ["a tag", "a:\n  password: !hunter2"],
    ["the same handle twice", "a: { password: x }\na: { password: hunter2 }"],
    ["a missing space", "a: { username: b, password:hunter2 }"],
    ["a line that lost its indent", "a:\n  username: b\npassword:hunter2:"],
    ["no fields", "a: hunter2"],
    ["only text", "hunter2"],
  ])("does not quote a value at %s", async (_name, text) => {
    const message = await new FileSecrets(file(text)).missing(["a"]).then(() => "it was accepted", (err: Error) => (err instanceof ConfigError ? err.message : `not explained: ${err.message}`));
    expect(message).toMatch(/secrets\.yaml: (not valid YAML near line \d+|(a|an entry that was not asked for) may hold only|it needs one entry)/);
    expect(message).not.toContain("hunter2");
  });
});

describe("in a run", () => {
  let app: TestServer;
  beforeAll(async () => void (app = await testServer()));
  afterAll(() => app.close());

  it("reads no value before a State needs it, and logs each time without the value", async () => {
    const provider = memory({ "shop/alice": ALICE, "shop/key": { value: "Bearer service-key" } });
    const c = await started(config(app, "", STATES), provider);
    try {
      await c.send({ state: "Anonymous", method: "GET", url: "/api/products" });
      await c.send({ state: "Service", method: "DELETE", url: "/api/orders/1" });
      expect(provider.asked).toEqual([]);

      expect(await c.signIn("Alice")).toMatchObject({ ok: true });
      expect(await c.signIn("Alice")).toMatchObject({ ok: true });
      expect(provider.asked).toEqual(["shop/alice", "shop/alice"]);

      provider.asked.length = 0;
      await Promise.all(["/api/a", "/api/b"].map((url) => c.send({ state: "Service", method: "GET", url })));
      await c.send({ state: "Service", method: "GET", url: "/api/c" });
      await c.inPage("Service", "test", async (p) => {
        await p.goto(`${app.origin}/blank`);
        await p.evaluate(() => new Promise((done) => { const s = new WebSocket(`${location.origin.replace("http", "ws")}/feed`); s.onopen = s.onerror = done; }));
      });
      expect(app.hits.find((h) => h.method === "WS")?.headers.authorization).toBe("Bearer service-key");
      expect(provider.asked).toEqual(["shop/key"]);
      expect(app.hits.filter((h) => /^\/api\/[abc]$/.test(h.url)).map((h) => h.headers.authorization)).toEqual(Array(3).fill("Bearer service-key"));
    } finally {
      await c.stop();
    }
    const log = readFileSync(join(c.folder, "log.jsonl"), "utf8");
    const lines = log.trim().split("\n").map((l) => JSON.parse(l) as Record<string, string>);
    expect(lines.filter((l) => l.type === "secret").map((l) => [l.state, l.handle, l.use])).toEqual([["Alice", "shop/alice", "sign-in"], ["Alice", "shop/alice", "sign-in"], ["Service", "shop/key", "header"]]);
    for (const value of [ALICE.password, "service-key"]) expect(log).not.toContain(value);
  });

  it("reads the file again, and recovers when it was wrong", async () => {
    const path = file('shop/alice: { username: alice, password: "old" }\nshop/key: { value: Bearer k }');
    const c = await started(config(app, "", STATES), new FileSecrets(path));
    try {
      app.hits.length = 0;
      writeFileSync(path, "shop/alice: { password: hunter2");
      const failed = await c.signIn("Alice");
      expect(failed).toMatchObject({ ok: false, detail: expect.stringMatching(/shop\/alice could not be fetched: .*not valid YAML near line 1/) });
      expect(JSON.stringify(failed)).not.toContain("hunter2");
      expect(await c.signIn("Service")).toMatchObject({ ok: false });
      expect(await c.send({ state: "Service", method: "GET", url: "/api/x" })).toMatchObject({ refused: expect.stringContaining("the secret shop/key could not be fetched") });
      expect(app.hits).toEqual([]);

      writeFileSync(path, `shop/alice: { username: alice, password: "${ALICE.password}" }\nshop/key: { value: Bearer new }`);
      expect(await c.signIn("Alice")).toMatchObject({ ok: true });
      expect(await c.send({ state: "Service", method: "GET", url: "/api/x" })).toMatchObject({ status: 200 });
      expect(app.hits.at(-1)!.headers.authorization).toBe("Bearer new");
    } finally {
      await c.stop();
    }
  });

  it("closes its ports when it cannot start", async () => {
    const ports = () => process.getActiveResourcesInfo().filter((r) => r === "TCPServerWrap").length;
    const before = ports();
    vi.stubEnv("WASMS_CONSTRUCTOR_CHROMIUM", "/nowhere/chromium");
    try {
      await expect(started(config(app))).rejects.toThrow(/chromium/i);
    } finally {
      vi.unstubAllEnvs();
    }
    await until(() => ports() === before);
  });

  it("does not excuse a page's own writes once the form is sent", async () => {
    const rules = "rules: [{ name: reads, match: { kind: read }, then: allow }]\nstates: [{ name: Alice, signIn: form, secret: a }]";
    const shop = await testServer({ "/": [200, "text/html", "<script>fetch('/api/track', { method: 'POST', body: '{\"user\":\"alice\"}' })</script>"] });
    const c = await started(parseConfig(`name: t\nscope: { targets: [{ origin: "${shop.origin}" }] }\n${rules}`), { a: ALICE });
    try {
      expect(await c.signIn("Alice")).toMatchObject({ ok: true });
      expect(c.policy.refusals.map((r) => new URL(r.url).pathname)).toEqual(["/api/track"]);
      expect(shop.hits.filter((h) => h.method === "POST").map((h) => h.url)).toEqual(["/login"]);
    } finally {
      await c.stop();
      await shop.close();
    }
  });

  it("names a missing secret before the run", async () => {
    await expect(started(config(app, "", STATES), { "shop/key": { value: "x" } })).rejects.toThrow("no secret named shop/alice");
  });
});
