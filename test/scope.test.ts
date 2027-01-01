// The exit test of step 1 of phase C3: nothing a rule, a page, a sign-in or a model says reaches past the scope.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { classify } from "../src/classify.js";
import { parseConfig } from "../src/config.js";
import type { Constructor } from "../src/constructor.js";
import { exclusionsOf } from "../src/model.js";
import { Scope, type Exclusion } from "../src/scope.js";
import { config, started, testServer, until, type TestServer } from "./app.js";

const temp = () => mkdtempSync(join(tmpdir(), "wasms-constructor-"));
const ALLOW = "rules: [{ name: everything, match: {}, then: allow }]\nstates: [{ name: Anonymous }]";
const scoped = (scope: string) => parseConfig(`name: t\nscope: { ${scope} }\n${ALLOW}`).scope;
const X = 'targets: [{ origin: "https://x.example" }]';

interface Sent {
  method?: string;
  body?: string;
  headers?: Record<string, string>;
}
function verdict(scope: Scope, address: string, { method = "GET", body = "", headers = {} }: Sent = {}) {
  const url = new URL(address);
  return scope.check({ url, classified: classify({ method, url, headers: { "content-type": "application/json", ...headers }, body: Buffer.from(body) }) })?.why;
}
const graphql = (query: string): Sent => ({ method: "POST", body: JSON.stringify({ query }) });

describe("paths", () => {
  it.each(["/api/payments/1", "/api/%70ayments/1", "/api/%2570ayments/1", "//api//payments/1", "/x/%2e%2e/api/payments/1", "/x/..;/api/payments/1", "/api;v=1/payments/1", "/API/Payments/1", "/api%2Fpayments%2F1", "/api%5cpayments/1", "/x/..%2fapi/payments/1", "/%ff/%2e%2e/api/%70ayments/1", "/x/%252e%252e/api/payments/1"])("excludes %s", (path) => {
    expect(verdict(new Scope(scoped(`${X}, exclude: [{ path: "^/api/payments/", reason: not agreed }]`)), `https://x.example${path}`)).toBe("not agreed");
  });

  const portal = new Scope(scoped('targets: [{ origin: "https://x.example", paths: ["^/portal/", "/login$"] }, { origin: "https://api.x.example" }]'));
  it.each(["/portal/a", "/portal/", "/login", "/portal/a%20b"])("covers %s", (path) => expect(verdict(portal, `https://x.example${path}`)).toBeUndefined());
  it.each(["/", "/admin", "/portal/%2e%2e/admin", "/portal/..%2fadmin", "/portal/..;/admin", "/portal/%252e%252e/admin", "/x/portal/", "/admin/login", "/portal"])("does not cover %s", (path) => expect(verdict(portal, `https://x.example${path}`)).toMatch(/covers/));

  it("knows an origin by its scheme, host and port", () => {
    expect(verdict(portal, "https://api.x.example/anything")).toBeUndefined();
    for (const u of ["http://api.x.example/", "https://api.x.example:8443/", "https://x.example.evil.example/portal/", "https://evil.example/portal/"]) expect(verdict(portal, u)).toMatch(/is not a target/);
  });
});

describe("methods and operations", () => {
  const scope = new Scope(scoped(`${X}, exclude: [{ path: "^/orders", method: delete, reason: keep orders }, { path: "^/(graphql|api/query)$", operation: "^refund", reason: bank }, { path: "^/soap$", operation: "^Refund$", reason: bank }]`));
  it.each<[string, string, Sent, string | undefined]>([
    ["a method", "/orders/1", { method: "DELETE" }, "keep orders"],
    ["a method in a header", "/orders/1", { method: "POST", headers: { "x-http-method-override": "DELETE" } }, "keep orders"],
    ["another method", "/orders/1", {}, undefined],
    ["an operation", "/graphql", graphql("mutation { refundOrder(id: 1) { id } }"), "bank"],
    ["an operation under an alias and another name", "/graphql", graphql("mutation Harmless { ok: refundOrder(id: 1) { id } }"), "bank"],
    ["an operation in a fragment", "/graphql", graphql("mutation Harmless { ...F } fragment F on Mutation { ... { refundOrder(id: 1) { id } } }"), "bank"],
    ["an operation in a batch", "/graphql", { method: "POST", body: JSON.stringify([{ query: "{ me { id } }" }, { query: "mutation { refundOrder(id: 1) { id } }" }]) }, "bank"],
    ["an operation in the address", `/graphql?query=${encodeURIComponent("{ refunds { id } }")}`, {}, "bank"],
    ["a stored operation", "/graphql", { method: "POST", body: JSON.stringify({ id: "abc", variables: {} }) }, "bank"],
    ["a stored operation in the address", "/graphql?id=abc", {}, "bank"],
    ["a body that does not parse", "/graphql", { method: "POST", body: "{{" }, "bank"],
    ["another operation", "/graphql", graphql("mutation { addToCart(id: 1) { id } }"), undefined],
    ["a stored operation behind a harmless one", "/graphql", { method: "POST", body: JSON.stringify({ query: "{ __typename }", documentId: "r" }) }, "bank"],
    ["a hash of something else", "/graphql", { method: "POST", body: JSON.stringify({ query: "{ me { id } }", extensions: { persistedQuery: { sha256Hash: "0".repeat(64) } } }) }, "bank"],
    ["a hash of the text beside it", "/graphql", { method: "POST", body: JSON.stringify({ query: "{ me { id } }", extensions: { persistedQuery: { sha256Hash: createHash("sha256").update("{ me { id } }").digest("hex") } } }) }, undefined],
    ["an id in the address and a text in the body", "/graphql?documentId=r", graphql("{ __typename }"), "bank"],
    ["a stored operation in a batch elsewhere", "/api/query", { method: "POST", body: JSON.stringify([{ query: "{ __typename }" }, { documentId: "r" }]) }, "bank"],
    ["a stored operation in a form", "/api/query", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "query={__typename}&doc_id=5" }, "bank"],
    ["a stored operation in the address elsewhere", "/api/query?documentId=r", {}, "bank"],
    ["extensions that do not parse", "/graphql?extensions=nope", {}, "bank"],
    ["an id among the variables", "/graphql", { method: "POST", body: JSON.stringify({ query: "query Q($id: ID) { me(id: $id) { id } }", variables: { id: 1 } }) }, undefined],
    ["an operation's name in the address", "/graphql?operationName=Q", graphql("query Q { me { id } }"), undefined],
    ["a WebSocket handshake", "/graphql?token=x", { headers: { upgrade: "websocket" } }, undefined],
    ["a WSDL", "/soap?wsdl", {}, undefined],
    ["a preflight request", "/graphql", { method: "OPTIONS" }, undefined],
    ["a SOAP operation behind a comment", "/soap", { method: "POST", headers: { "content-type": "text/xml" }, body: "<Envelope><Body><!-- <Get/> --><m:Refund/></Body></Envelope>" }, "bank"],
    ["a SOAP operation in the header", "/soap", { method: "POST", headers: { "content-type": "text/xml", soapaction: '"urn:shop#Refund"' }, body: "<Envelope><Body><Get/></Body></Envelope>" }, "bank"],
  ])("%s", (_name, path, sent, why) => expect(verdict(scope, `https://x.example${path}`, sent)).toBe(why));
});

it("holds an exclusion by operation also for requests that the engagement calls reads", () => {
  const scope = new Scope(scoped(`${X}, exclude: [{ path: "^/rpc$", operation: "^card[.]", reason: bank }]`));
  const url = new URL("https://x.example/rpc");
  const why = (body: string) => scope.check({ url, classified: classify({ method: "POST", url, headers: { "content-type": "application/json" }, body: Buffer.from(body) }, [{ path: "^/rpc$" }]) })?.why;
  expect([why('{"jsonrpc":"2.0","method":"host.get"}'), why('{"jsonrpc":"2.0","method":"card.get"}'), why('{"m":"card.get"}')]).toEqual([undefined, "bank", "bank"]);
});

it("leaves out one action of an address by `url`, and the whole address by `operation`", () => {
  const why = (exclusion: string, action: string) => verdict(new Scope(scoped(`${X}, exclude: [{ ${exclusion}, reason: no }]`)), `https://x.example/z.php?action=${action}`);
  const byUrl = 'url: "/z[.]php[?](.*&)?action=host[.]delete(&|$)"';
  expect([why(byUrl, "host.delete"), why(byUrl, "host.list")]).toEqual(["no", undefined]);
  const byName = 'path: "^/z[.]php$", operation: "^host[.]delete$"';
  expect([why(byName, "host.delete"), why(byName, "host.list")]).toEqual(["no", "no"]);
});

describe("exclusions of a model", () => {
  const model = (exclusions: Exclusion[]) => new Scope(scoped(X), exclusions);

  it("matches a pattern against every way to write the address", () => {
    for (const url of ["^https://x\\.example/pay", "^wss://x\\.example/pay", "^https://x\\.example:443/pay"]) expect(verdict(model([{ url, reason: "no", fromModel: true }]), "https://x.example/%70ay")).toBe("no");
    expect(verdict(model([{ url: "action=delete", reason: "no", fromModel: true }]), "https://x.example/a?action=%64elete")).toBe("no");
  });

  it("opens nothing", () => {
    const everything = [{ url: "nothing-like-this", reason: "no", fromModel: true as const }];
    for (const scope of [model([]), model(everything)]) expect(verdict(scope, "https://other.example/")).toMatch(/is not a target/);
  });

  it("changes the hash", () => {
    expect(model([]).hash).toBe(new Scope(scoped(X)).hash);
    expect(model([{ url: "a", reason: "no", fromModel: true }]).hash).not.toBe(model([]).hash);
  });
});

/** An application folder as WASMS 0.6 stores it. */
function modelFolder(outOfScope: object[], more: { excludes?: string[]; engagements?: number } = {}) {
  const folder = temp();
  const put = (type: string, id: string, value: object) => {
    mkdirSync(join(folder, type), { recursive: true });
    writeFileSync(join(folder, type, `${id}.json`), JSON.stringify({ id, ...value }));
  };
  writeFileSync(join(folder, "application.json"), "{}");
  put("target-scopes", "tgt_1", { name: "Shop", urlRegex: "^https://x", baseUrl: "https://x.example/", excludes: more.excludes ?? [] });
  put("target-scopes", "tgt_2", { name: "Elsewhere", urlRegex: "^https://evil", baseUrl: "https://evil.example" });
  put("target-scopes", "tgt_3", { name: "Nowhere", urlRegex: "." });
  for (const [id, protocol] of [["ifc_1", "rest"], ["ifc_2", "graphql"], ["ifc_3", "rest"]]) put("interfaces", id!, { name: id, targetScopeRef: "tgt_1", protocol });
  put("interactions", "int_1", { name: "Delete a user", interfaceRef: "ifc_1", protocol: "rest", group: "Administration", representation: { method: "DELETE", path: "/admin/users/{id}" } });
  put("interactions", "int_2", { name: "Refund", interfaceRef: "ifc_2", protocol: "graphql", representation: { path: "/graphql", operationType: "mutation", operationName: "Refund", document: "mutation Refund { refundOrder(id: 1) { id } }" } });
  put("interactions", "int_4", { name: "A user", interfaceRef: "ifc_1", protocol: "rest", representation: { method: "GET", path: "/users/{id}" } });
  put("interactions", "int_5", { name: "Broken", interfaceRef: "ifc_2", protocol: "graphql", representation: { path: "/graphql", operationName: "Refund", document: "mutation Refund {" } });
  put("interactions", "int_6", { name: "Call", interfaceRef: "ifc_1", protocol: "x-jsonrpc", representation: { path: "/rpc", method: "user.delete" } });
  put("interactions", "int_7", { name: "Feed", interfaceRef: "ifc_1", protocol: "websocket", representation: { path: "/feed" } });
  put("interactions", "int_3", { name: "Stored", interfaceRef: "ifc_2", protocol: "graphql", representation: { path: "/graphql", operationType: "query", documentHash: "sha256:1", persistedQuery: true } });
  for (let i = 1; i <= (more.engagements ?? 1); i++) put("engagements", `eng_${i}`, { name: `Test ${i}`, inScope: [{ targetScopeRefs: ["tgt_2"] }], outOfScope });
  return folder;
}
const fromFolder = (...args: Parameters<typeof modelFolder>) => new Scope(scoped(X), exclusionsOf(modelFolder(...args)).exclusions);

describe("a model folder", () => {
  it("takes the exclusions and nothing that widens", () => {
    const scope = fromFolder([{ urlPattern: "/payments/", reason: "The provider did not agree" }], { excludes: ["^https://x\\.example/webhook"] });
    expect(verdict(scope, "https://x.example/api/payments/1")).toBe("The provider did not agree");
    expect(verdict(scope, "https://x.example/webhook")).toMatch(/dangerous in any test/);
    expect(verdict(scope, "https://x.example/other")).toBeUndefined();
    expect(verdict(scope, "https://evil.example/")).toMatch(/is not a target/);
  });

  it("resolves groups and references to their requests", () => {
    const scope = fromFolder([{ groups: ["Administration"] }, { interactionRefs: ["int_2"] }]);
    expect(verdict(scope, "https://x.example/admin/users/7", { method: "DELETE" })).toMatch(/Test 1/);
    expect(verdict(scope, "https://x.example/admin/users/7")).toBeUndefined();
    expect(verdict(scope, "https://x.example/graphql", graphql("mutation Other { refundOrder(id: 1) { id } }"))).toMatch(/Test 1/);
    expect(verdict(scope, "https://x.example/graphql", graphql("{ me { id } }"))).toBeUndefined();
    expect(verdict(fromFolder([{ targetScopeRefs: ["tgt_1"] }]), "https://x.example/any")).toMatch(/Test 1/);
  });

  it("refuses what it cannot read where only a hash is known", () => {
    const { exclusions, notes } = exclusionsOf(modelFolder([{ interactionRefs: ["int_3"] }]));
    const scope = new Scope(scoped(X), exclusions);
    expect(notes.join()).toMatch(/only by a hash/);
    expect(verdict(scope, "https://x.example/graphql", { method: "POST", body: '{"extensions":{"persistedQuery":{"sha256Hash":"1"}}}' })).toMatch(/Test 1/);
    expect(verdict(scope, "https://x.example/graphql", graphql("{ me { id } }"))).toBeUndefined();
  });

  it("covers a protocol it does not know by its path", () => {
    const { exclusions, notes } = exclusionsOf(modelFolder([{ interactionRefs: ["int_6"] }]));
    expect(notes.join()).toMatch(/x-jsonrpc is not known/);
    expect(verdict(new Scope(scoped(X), exclusions), "https://x.example/rpc", { method: "POST", body: '{"jsonrpc":"2.0","method":"user.delete"}' })).toMatch(/Test 1/);
  });

  it("lists nothing twice, and keeps what only the template matches", () => {
    expect(exclusionsOf(modelFolder([{ targetScopeRefs: ["tgt_1"] }]))).toMatchObject({ notes: [], exclusions: [{ url: expect.any(String) }] });
    expect(exclusionsOf(modelFolder([{ urlPattern: "/(admin|feed)" }]))).toMatchObject({ notes: [], exclusions: [{ url: "/(admin|feed)" }, { path: "/(admin|feed)" }] });
    expect(verdict(fromFolder([{ urlPattern: "^/users/\\{id\\}$" }]), "https://x.example/users/7")).toMatch(/Test 1/);
  });

  it.each<[string, object, RegExp]>([
    ["a GraphQL document that does not parse", { interactionRefs: ["int_5"] }, /Broken.*cannot be read/],
    ["a group without Interactions", { groups: ["Billing"] }, /the group Billing/],
    ["an Interaction that is not there", { interactionRefs: ["int_9"] }, /int_9/],
    ["an Interface without Interactions", { interfaceRefs: ["ifc_3"] }, /ifc_3/],
    ["a Target Scope without an address", { targetScopeRefs: ["tgt_3"] }, /Nowhere/],
    ["a selector it does not know", { tags: ["x"] }, /tags/],
    ["a pattern that does not parse", { urlPattern: "(" }, /urlPattern/],
  ])("stops at %s", (_name, rule, message) => expect(() => exclusionsOf(modelFolder([rule]))).toThrow(message));

  it("asks which Engagement counts", () => {
    const folder = modelFolder([{ urlPattern: "/payments/" }], { engagements: 2 });
    expect(() => exclusionsOf(folder)).toThrow(/Test 1, Test 2/);
    expect(exclusionsOf(folder, "Test 2").engagement).toBe("Test 2");
    expect(() => exclusionsOf(temp())).toThrow(/not a WASMS application folder/);
  });
});

describe("in a run", () => {
  let app: TestServer;
  let c: Constructor;
  const reached = (path: string) => app.hits.some((h) => decodeURIComponent(h.url).includes(path));

  beforeAll(async () => {
    app = await testServer();
    const scope = `targets: [{ origin: "${app.origin}" }], assets: [localhost], exclude: [{ path: "^/secret", reason: not agreed }, { path: "^/socket$", operation: "^refund", reason: bank }]`;
    c = await started(parseConfig(`name: test\nscope: { ${scope} }\n${ALLOW}`), {}, { exclusions: [{ path: "^/modelled", reason: "too fragile", fromModel: true }] });
  });
  afterAll(async () => {
    await c.stop();
    await app.close();
  });

  it("an allow rule placed first does not reach an excluded path", async () => {
    let statuses: number[] = [];
    await c.inPage("Anonymous", "test", async (p) => {
      await p.goto(`${app.origin}/blank`);
      statuses = await p.evaluate(async () => Promise.all(["/open", "/secret/1", "/%73ecret/2", "//x/..;/secret/3", "/modelled", "/redirect?to=/secret/4"].map(async (u) => (await fetch(location.origin + u)).status)));
    });
    expect(statuses).toEqual([200, 403, 403, 403, 403, 403]);
    expect(await c.send({ state: "Anonymous", method: "GET", url: "/x/%2e%2e/secret/5" })).toMatchObject({ refused: "out of scope: not agreed" });
    expect(app.hits.map((h) => h.url).filter((u) => !u.startsWith("/redirect") && /secret|%73ecret|modelled/.test(u))).toEqual([]);
    expect(reached("/open")).toBe(true);
  });

  it("holds for a WebSocket and for each message", async () => {
    let result: unknown;
    await c.inPage("Anonymous", "test", async (p) => {
      await p.goto(`${app.origin}/blank`);
      result = await p.evaluate(async () => {
        const open = (path: string) => new Promise<WebSocket | string>((done) => { const s = new WebSocket(location.origin.replace("http", "ws") + path); s.onopen = () => done(s); s.onerror = () => done("failed"); });
        const refused = await open("/secret/ws");
        const s = (await open("/socket")) as WebSocket;
        for (const query of ["mutation { refundOrder(id: 1) { id } }", "{ me { id } }"]) s.send(JSON.stringify({ type: "subscribe", payload: { query } }));
        s.send("not JSON");
        return refused;
      });
      await until(() => app.messages.length > 0 && c.policy.refusals.filter((r) => r.method === "MESSAGE").length === 2);
    });
    expect(result).toBe("failed");
    expect(app.messages).toEqual([expect.stringContaining("me { id }")]);
  });

  it("holds for asset hosts", async () => {
    await c.inPage("Anonymous", "test", async (p) => {
      await p.goto(`${app.origin}/blank`);
      await p.evaluate((port) => new Promise((done) => { const i = new Image(); i.onload = i.onerror = done; i.src = `http://localhost:${port}/secret/logo.png`; }), app.port);
    });
    expect(c.policy.refusals.find((r) => r.url.startsWith("http://localhost"))?.rule).toBe("out of scope: not agreed");
  });

  it("says which layer refused, and records the scope", () => {
    expect(c.checkRules("GET", "/secret", {}, "")).toMatchObject({ action: "refuse", layer: "scope", rule: "out of scope: not agreed" });
    expect(c.checkRules("GET", "/modelled", {}, "")).toMatchObject({ action: "refuse", layer: "model", rule: "excluded by the model: too fragile" });
    expect(c.checkRules("GET", "/open", {}, "")).toMatchObject({ action: "allow", layer: "rules" });
    expect(c.checkRules("GET", "https://other.example/", {}, "")).toMatchObject({ action: "refuse", layer: "scope", rule: "out of scope: https://other.example is not a target" });
    c.recorder.save();
    const lines = readdirSync(c.folder).filter((f) => f.endsWith(".context.jsonl") || f === "log.jsonl").flatMap((f) => readFileSync(join(c.folder, f), "utf8").trim().split("\n"));
    expect(lines.length).toBeGreaterThan(5);
    expect(new Set(lines.map((l) => { const { scope } = JSON.parse(l) as { scope: string | { hash: string } }; return typeof scope === "string" ? scope : scope.hash; }))).toEqual(new Set([c.policy.scope.hash]));
  });

  it("stays closed during a sign-in", async () => {
    const states = "states: [{ name: Alice, signIn: form, secret: a, refreshRequests: x }]";
    const secrets = { a: { username: "alice", password: "alice pässword&1" } };
    const scope = `targets: [{ origin: "${app.origin}" }], exclude: [{ path: "^/login$", method: POST, reason: no sign-ins }]`;
    app.hits.length = 0;
    const s = await started(config(app, "", states, scope), secrets);
    try {
      await s.signIn("Alice").catch(() => undefined);
      expect(s.policy.refusals.map((r) => r.rule)).toContain("out of scope: no sign-ins");
      expect(app.hits.filter((h) => h.method === "POST")).toEqual([]);
    } finally {
      await s.stop();
    }
    await expect(started(config(app, "", states, `targets: [{ origin: "${app.origin}", paths: ["^/api/"] }]`), secrets)).rejects.toThrow(/Alice cannot sign in at .*\/login/);
    const elsewhere = 'states: [{ name: Alice, signIn: form, secret: a, loginUrl: "https://idp.example/login" }]';
    await expect(started(config(app, "", elsewhere, `targets: [{ origin: "${app.origin}" }], signIn: [idp.example], exclude: [{ url: "//idp.example/login", reason: not ours }]`), secrets)).rejects.toThrow(/Alice cannot sign in at .*not ours/);
  });

  it("sends nothing after the end", async () => {
    const end = Date.now() + 60_000;
    const s = await started(config(app, "", undefined, `targets: [{ origin: "${app.origin}" }], until: "${new Date(end).toISOString()}"`));
    try {
      expect(await s.send({ state: "Anonymous", method: "GET", url: "/before" })).toMatchObject({ status: 200 });
      vi.spyOn(Date, "now").mockReturnValue(end + 1);
      expect(await s.send({ state: "Anonymous", method: "GET", url: "/after" })).toMatchObject({ refused: expect.stringContaining("the engagement ended") });
      expect(reached("/after")).toBe(false);
    } finally {
      vi.restoreAllMocks();
      await s.stop();
    }
    await expect(started(config(app, "", undefined, `targets: [{ origin: "${app.origin}" }], until: 2020-01-01T00:00:00Z`))).rejects.toThrow(/the engagement ended/);
  });

  it("starts from standard input", async () => {
    const cwd = temp();
    const run = (args: string[], input: string) => {
      const child = spawn(process.execPath, [join(import.meta.dirname, "../dist/cli.js"), "up", "-", ...args], { cwd });
      const seen = { text: "", child, done: new Promise<number | null>((done) => child.once("close", done)) };
      for (const s of [child.stdout, child.stderr]) s.on("data", (d: Buffer) => (seen.text += d.toString()));
      child.stdin.end(input);
      return seen;
    };
    const text = (scope: string) => `name: piped\nscope: { ${scope} }\n${ALLOW}`;
    const good = run(["--port", "0", "--model", modelFolder([{ urlPattern: "/payments/" }])], text(`targets: [{ origin: "${app.origin}" }]`));
    await until(() => good.text.includes("Stop with Ctrl+C"), 15_000);
    good.child.kill("SIGINT");
    expect(await good.done).toBe(0);
    expect(good.text).toContain("Engagement Test 1");
    expect(readFileSync(join(cwd, "runs/piped/log.jsonl"), "utf8")).toContain("/payments/");
    const old = run([], `name: piped\ntargets: ["${app.origin}"]\n${ALLOW}`);
    expect(await old.done).toBe(1);
    expect(old.text).toMatch(/standard input: targets now belong under scope/);
  }, 30_000);
});
