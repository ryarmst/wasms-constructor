// The test of step 3 of phase C3: what a person sees and decides, on the page and over HTTP.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Constructor } from "../src/constructor.js";
import { listen } from "../src/http.js";
import { config, started, testServer, until, type TestServer } from "./app.js";

const STATES = `states:
  - { name: Anonymous }
  - { name: Alice, signIn: form, secret: alice }
  - { name: Carol, signIn: form, secret: carol, code: { from: person, via: sms } }`;
const SECRETS = { alice: { username: "alice", password: "alice pässword&1" }, carol: { username: "carol", password: "carol-pw-9" } };

let app: TestServer;
let c: Constructor;
let http: Awaited<ReturnType<typeof listen>>;
let browser: Browser;
let page: Page;
const kept: string[] = [];
let stops = 0;

const send = (method: string, url: string, body?: string, state = "Anonymous") => c.send({ state, method, url, ...(body === undefined ? {} : { body, headers: { "content-type": "application/json" } }) });
const api = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
  fetch(`http://127.0.0.1:${http.port}${path}`, { headers: { authorization: `Bearer ${c.tokens.operator}`, ...headers }, ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }) });
const reached = (method: string, path: string) => app.hits.filter((h) => h.method === method && h.url === path).length;
const card = (text: string) => page.locator(".card", { hasText: text });

beforeAll(async () => {
  app = await testServer();
  c = await started(config(app, "", STATES), SECRETS, { hold: 6000 });
  http = await listen(c, 0, { stop: () => void stops++, keepRule: (r) => void kept.push(r.name) });
  const executablePath = process.env.WASMS_CONSTRUCTOR_CHROMIUM;
  browser = await chromium.launch(executablePath ? { executablePath } : {});
  page = await browser.newPage();
  page.on("dialog", (d) => void d.accept());
});
afterAll(async () => {
  await browser?.close();
  await http?.close();
  await c?.stop();
  await app?.close();
});
beforeEach(() => void (app.hits.length = 0));

describe("without anyone watching", () => {
  it("refuses at once, and lets the request through after an approval", async () => {
    expect(await send("DELETE", "/api/orders/1")).toEqual({ refused: "destructive (needs a person's approval)" });
    const { approvals } = (await (await api("/state")).json()) as { approvals: Array<{ id: string; url: string }> };
    expect(approvals).toMatchObject([{ state: "Anonymous", method: "DELETE", url: `${app.origin}/api/orders/1`, rule: "destructive", status: "open" }]);
    expect((await api("/approvals", { ids: [approvals[0]!.id], choice: "once" })).status).toBe(200);
    expect(await send("DELETE", "/api/orders/2")).toMatchObject({ refused: expect.anything() });
    expect(await send("DELETE", "/api/orders/1")).toMatchObject({ status: 200 });
    expect(await send("DELETE", "/api/orders/1")).toMatchObject({ refused: expect.anything() });
    expect(reached("DELETE", "/api/orders/1")).toBe(1);
    c.policy.approvals.decide(c.policy.approvals.open.map((a) => a.id), "refuse");
  });

  it("answers only the operator, and only pages that it serves", async () => {
    const status = async (path: string, headers: Record<string, string>, body?: unknown) => (await api(path, body, headers)).status;
    for (const path of ["/state", "/events", "/requests", "/pictures/x"]) expect(await status(path, { authorization: `Bearer ${c.tokens.agent}` })).toBe(401);
    expect(await status("/run", { authorization: `Bearer ${c.tokens.agent}` }, { action: "pause" })).toBe(401);
    expect(await status("/run", { origin: app.origin }, { action: "pause" })).toBe(403);
    expect(await status("/run", { origin: "null" }, { action: "pause" })).toBe(403);
    expect(await status("/state", { origin: `http://127.0.0.1:${http.port}` })).toBe(200);
    expect(await status("/run", {}, { action: "explode" })).toBe(409);
    expect(await status("/nothing", {}, {})).toBe(404);
    expect(c.policy.paused).toBe(false);
    const shown = await fetch(`http://127.0.0.1:${http.port}/`);
    expect(shown.headers.get("content-security-policy")).toMatch(/default-src 'none'.*frame-ancestors 'none'/);
    expect(await shown.text()).not.toContain(c.tokens.operator);
  });

  it("narrows the scope and never widens it", async () => {
    const before = c.policy.scope.hash;
    expect(await send("GET", "/later/closed")).toMatchObject({ status: 200 });
    expect((await api("/scope", { exclude: [{ path: "^/later/", reason: "asked by phone" }] })).status).toBe(200);
    expect(await send("GET", "/later/closed")).toEqual({ refused: "out of scope: asked by phone" });
    expect((await api("/scope", { targets: [{ origin: "http://other.example" }] })).status).toBe(409);
    await api("/scope", { until: "2099-01-01T00:00:00Z" });
    const later = await api("/scope", { until: "2100-01-01T00:00:00Z", exclude: [{ path: "^/x", reason: "x" }] });
    expect([later.status, await later.json()]).toEqual([409, { error: expect.stringContaining("cannot make that later") }]);
    expect(c.policy.scope.exclusions.map((e) => e.reason)).not.toContain("x");
    expect(readFileSync(join(c.folder, "log.jsonl"), "utf8")).not.toContain("2100-01-01");
    expect(c.policy.scope.config.until).toBe("2099-01-01T00:00:00Z");
    // What was sent before keeps the hash of the scope of that time.
    const [saved] = c.recorder.save("Anonymous");
    const scopes = readFileSync(saved!.context, "utf8").trim().split("\n").map((l) => (JSON.parse(l) as { scope: string }).scope);
    expect(scopes.at(-1)).toBe(before);
    expect(c.policy.scope.hash).not.toBe(before);
  });

  it("does not let an approval outlive the scope", async () => {
    await send("DELETE", "/soon/1");
    c.policy.approvals.decide([c.policy.approvals.open[0]!.id], "run");
    expect(await send("DELETE", "/soon/1")).toMatchObject({ status: 200 });
    await api("/scope", { exclude: [{ path: "^/soon/", reason: "closed" }] });
    expect(await send("DELETE", "/soon/1")).toEqual({ refused: "out of scope: closed" });
  });
});

describe("over HTTP", () => {
  const wrong = async (path: string, body: unknown) => {
    const r = await api(path, body);
    return [r.status, ((await r.json()) as { error?: string }).error];
  };

  it("says at once why a State cannot sign in", async () => {
    expect(await wrong("/sign-in", { state: "Nobody" })).toEqual([409, expect.stringContaining("no State named Nobody")]);
    await api("/run", { action: "pause" });
    expect(await wrong("/sign-in", { state: "Alice" })).toEqual([409, expect.stringContaining("the run is paused")]);
    await api("/run", { action: "resume" });
    const alice = c.sessions.find((s) => s.name === "Alice")!;
    await alice.take("person");
    expect(await wrong("/sign-in", { state: "Alice" })).toEqual([409, expect.stringContaining("Alice is busy")]);
    alice.release();
  });

  it("does not lose a rule to a change made from an old view", async () => {
    const { rules, rulesVersion } = (await (await api("/state")).json()) as { rules: object[]; rulesVersion: number };
    expect(await wrong("/rules", { rules, version: rulesVersion })).toEqual([200, undefined]);
    expect(await wrong("/rules", { rules: [], version: rulesVersion })).toEqual([409, expect.stringContaining("changed in the meantime")]);
    expect(c.policy.rules).toEqual(rules);
  });

  it("applies every rule of a decision even when the file cannot be written", async () => {
    const s = await started(config(app));
    const h = await listen(s, 0, { keepRule: () => { throw new Error("read-only file"); } });
    try {
      for (const url of ["/one/1", "/two/x"]) await s.send({ state: "Anonymous", method: "DELETE", url });
      const r = await fetch(`http://127.0.0.1:${h.port}/approvals`, { method: "POST", headers: { authorization: `Bearer ${s.tokens.operator}` }, body: JSON.stringify({ ids: s.policy.approvals.open.map((a) => a.id), choice: "always" }) });
      expect([r.status, await r.json()]).toEqual([409, { error: "allowed for this run, but not kept for later: read-only file" }]);
      for (const url of ["/one/2", "/two/x"]) expect(await s.send({ state: "Anonymous", method: "DELETE", url })).toMatchObject({ status: 200 });
      expect(s.policy.approvals.alwaysRules).toHaveLength(2);
    } finally {
      await h.close();
      await s.stop();
    }
  });
});

describe("on the page", () => {
  beforeAll(async () => {
    await page.goto(`http://127.0.0.1:${http.port}/#token=${c.tokens.operator}`);
    await page.getByText("Running").waitFor();
  });

  it("does not keep the token in the address", () => expect(page.url()).toBe(`http://127.0.0.1:${http.port}/`));

  it("holds a request until the person decides, and shows what it is", async () => {
    const result = send("POST", "/api/users/7", '{"role":"editor","note":"<img src=x onerror=alert(1)>\u202e"}');
    const c1 = card("no identity changes");
    await c1.waitFor();
    expect(await c1.innerText()).toContain("Anonymous: POST");
    expect(await c1.locator("pre").last().innerText()).toBe('{"role":"editor","note":"<img src=x onerror=alert(1)>\\u202e"}');
    expect(await page.locator("img").count()).toBe(0);
    await c1.getByRole("button", { name: "Allow once" }).click();
    expect(await result).toMatchObject({ status: 200 });
    await c1.waitFor({ state: "detached" });
    const other = send("POST", "/api/users/7", '{"role":"admin"}');
    await card("admin").getByRole("button", { name: "Refuse" }).click();
    expect(await other).toEqual({ refused: "no identity changes (a person refused it)" });
    expect(reached("POST", "/api/users/7")).toBe(1);
  });

  it("shows a held click as part of the step that caused it", async () => {
    const step = c.inPage("Anonymous", "browser_click", async (p) => {
      await p.goto(`${app.origin}/blank`);
      await p.evaluate(() => void fetch("/api/things/5", { method: "DELETE" }));
    });
    await card("/api/things/5").getByRole("button", { name: "Allow for this run" }).click();
    expect((await step).requests).toContain("DELETE /api/things/5 200");
  });

  it("decides similar requests together, and always allows by a rule", async () => {
    const both = Promise.all([send("DELETE", "/api/lines/10"), send("DELETE", "/api/lines/20", undefined, "Alice")]);
    const c1 = card("/api/lines/");
    await c1.locator(".item").nth(1).waitFor();
    expect(await c1.count()).toBe(1);
    await c1.getByRole("button", { name: "Always allow" }).click();
    expect((await both).map((r) => ("status" in r ? r.status : r))).toEqual([200, 200]);
    expect(kept).toEqual(["approved: DELETE /api/lines/{id}"]);
    expect(await send("DELETE", "/api/lines/30")).toMatchObject({ status: 200 });
    expect(c.config.rules.map((r) => r.name)).not.toContain(kept[0]);
    // Taking the rule back makes the same request wait again.
    await page.getByLabel(`What the rule ${kept[0]} does`).selectOption("ask");
    await until(() => c.policy.rules[0]!.then === "ask");
    const again = send("DELETE", "/api/lines/10");
    await card("/api/lines/10").getByRole("button", { name: "Refuse" }).click();
    expect(await again).toMatchObject({ refused: expect.stringContaining("a person refused it") });
  });

  it("holds a WebSocket message", async () => {
    app.messages.length = 0;
    const step = c.inPage("Anonymous", "test", (p) =>
      p.evaluate(() => new Promise<void>((done) => { const s = new WebSocket(`${location.origin.replace("http", "ws")}/live`); s.onopen = () => { s.send('{"role":"owner"}'); s.send('{"after":1}'); done(); }; })),
    );
    await card("owner").getByRole("button", { name: "Allow once" }).click();
    await step;
    await until(() => app.messages.length === 2);
    expect(app.messages).toEqual(['{"role":"owner"}', '{"after":1}']);
  });

  it("asks for a code for one State while the others go on", async () => {
    const waiting = c.signIn("Carol");
    const ready = card("Carol: something to do");
    await ready.waitFor();
    expect(await waiting).toMatchObject({ done: false });
    await expect(send("GET", "/api/me", undefined, "Carol")).rejects.toThrow(/Carol is busy/);
    expect(await send("GET", "/api/products", undefined, "Alice")).toMatchObject({ status: 200 });
    expect(app.code).toBe("");
    await ready.getByRole("button", { name: "Done" }).click();
    const code = page.getByLabel("Code for Carol");
    await code.pressSequentially(await until(() => app.code !== "").then(() => app.code.slice(0, 3)));
    // Other things happen while the person types, and must not empty the field.
    expect(await c.signIn("Alice")).toMatchObject({ ok: true });
    expect(await send("GET", "/api/me", undefined, "Alice")).toMatchObject({ status: 200 });
    await code.pressSequentially(app.code.slice(3));
    expect(await code.inputValue()).toBe(app.code);
    await code.press("Enter");
    await until(() => c.sessions.find((s) => s.name === "Carol")!.session === "signed in", 12_000);
    expect(await send("GET", "/api/me", undefined, "Carol")).toMatchObject({ status: 200 });
    expect(readFileSync(join(c.folder, "log.jsonl"), "utf8")).not.toContain(app.code);
  }, 30_000);

  it("adds an asset host when the person agrees", async () => {
    const load = () =>
      c.inPage("Anonymous", "test", async (p) => {
        await p.goto(`${app.origin}/blank`);
        await p.evaluate((port) => new Promise((done) => { const i = new Image(); i.onload = i.onerror = done; i.src = `http://pics.localhost:${port}/a.png`; }), app.port);
      });
    await load();
    expect(c.policy.refusals.at(-1)!.rule).toMatch(/is not in scope; a person can add it/);
    await card("Load files from pics.localhost").getByRole("button", { name: "Allow for this run" }).click();
    await until(() => c.policy.addedAssets.has("pics.localhost"));
    expect(c.policy.reach("pics.localhost", app.port)).toBe("external");
    expect(await c.send({ state: "Anonymous", method: "GET", url: `http://pics.localhost:${app.port}/x` })).toMatchObject({ refused: expect.stringContaining("is not a target") });
  });

  it("pauses everything, and resumes", async () => {
    const held = send("DELETE", "/api/held/1");
    await card("/api/held/1").waitFor();
    await page.getByRole("button", { name: "Pause" }).click();
    await page.getByText("Paused: nothing is sent").waitFor();
    expect(await held).toMatchObject({ refused: expect.anything() });
    await expect(send("GET", "/api/products")).rejects.toThrow(/the run is paused/);
    app.hits.length = 0;
    const woken = c.people.change(5000);
    await page.getByRole("button", { name: "Resume" }).click();
    expect(await woken).toBe(true);
    expect(app.hits).toEqual([]);
    expect(await send("GET", "/api/products")).toMatchObject({ status: 200 });
  });

  it("turns protections off and on", async () => {
    const box = page.getByRole("checkbox", { name: "approvals:" });
    await box.uncheck();
    await page.getByText("Running without approvals").waitFor();
    expect(c.policy.protections).toEqual({ approvals: false, signOut: true, readOnlyCrawl: true });
    expect(await send("DELETE", "/api/free/1")).toMatchObject({ status: 200 });
    await page.getByRole("button", { name: "Turn all off" }).click();
    await page.getByText("Running without protections").waitFor();
    await page.getByRole("button", { name: "Turn all on" }).click();
    await page.getByText("Running", { exact: true }).waitFor();
    expect(await box.isChecked()).toBe(true);
    expect(c.policy.protections).toEqual({ approvals: true, signOut: true, readOnlyCrawl: true });
    expect((await api("/protections", { scope: false })).status).toBe(409);
  });

  it("changes a rule for this run", async () => {
    await page.getByLabel("What the rule reads does").selectOption("refuse");
    await until(() => c.policy.rules.at(-1)!.then === "refuse");
    expect(await send("GET", "/api/products")).toEqual({ refused: "reads" });
    await page.getByLabel("What the rule reads does").selectOption("allow");
    await until(() => c.policy.rules.at(-1)!.then === "allow");
  });

  it("shows a loan, and takes the State back", async () => {
    await c.loans.borrow({ state: "Alice", minutes: 5, for: "scan 7" });
    const row = page.locator("#states tr", { hasText: "Alice" });
    await row.getByText(/a scan \(scan 7\) until/).waitFor();
    expect(await row.getByRole("button", { name: "Sign in" }).isDisabled()).toBe(true);
    await row.getByRole("button", { name: "Take back" }).click();
    await until(() => c.sessions.find((s) => s.name === "Alice")!.owner === "agent");
    expect(c.loans.open).toEqual([]);
    await row.getByRole("button", { name: "Take back" }).waitFor({ state: "hidden" });
  });

  it("fits a narrow window, without errors", async () => {
    const wrong: string[] = [];
    page.on("console", (m) => void (m.type() === "error" && wrong.push(m.text())));
    page.on("pageerror", (e) => void wrong.push(e.message));
    await page.setViewportSize({ width: 380, height: 800 });
    await page.reload();
    await page.getByText("Running").waitFor();
    expect(await page.locator("#log").innerText()).toMatch(/approval-asked/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(wrong).toEqual([]);
  });

  it("asks for a token when the old one does not fit, and stops the run", async () => {
    await page.getByRole("button", { name: "Stop" }).click();
    await until(() => stops === 1);
    expect(c.policy.paused).toBe(true);
    await page.goto(`http://127.0.0.1:${http.port}/#token=wrong`);
    await page.reload();
    await page.getByText("This token does not fit").waitFor();
    expect(await page.getByRole("button", { name: "Pause" }).isVisible()).toBe(false);
  });
});

it("pauses by itself when nobody is there, if the engagement says so", async () => {
  const s = await started(config(app, "unattended: pause"));
  try {
    await s.send({ state: "Anonymous", method: "DELETE", url: "/api/orders/1" });
    await expect(s.send({ state: "Anonymous", method: "GET", url: "/" })).rejects.toThrow(/the run is paused/);
  } finally {
    await s.stop();
  }
});

it("serves another program: a ready line, the run folder of its choice, approval by command, and a kept rule", async () => {
  const folder = mkdtempSync(join(tmpdir(), "wasms-constructor-"));
  const file = join(folder, "e.yaml");
  writeFileSync(file, `# ours\nname: piped\nscope: { targets: [{ origin: "${app.origin}" }] }\nrules: [{ name: nothing, match: {}, then: ask }]\nstates: [{ name: A }]\n`);
  const run = (...args: string[]) => {
    const child = spawn(process.execPath, [join(import.meta.dirname, "../dist/cli.js"), ...args], { cwd: folder });
    const seen = { out: "", err: "", child, done: new Promise<number | null>((done) => child.once("close", done)) };
    child.stdout.on("data", (d: Buffer) => (seen.out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (seen.err += d.toString()));
    return seen;
  };
  const up = run("up", file, "--port", "0", "--json", "--run-dir", join(folder, "mine"));
  await until(() => up.out.includes("\n"), 15_000);
  const ready = JSON.parse(up.out) as { port: number; folder: string; tokens: string; scope: string };
  expect(ready).toMatchObject({ ready: true, name: "piped", folder: join(folder, "mine"), scope: expect.stringMatching(/^[0-9a-f]{16}$/) });
  expect(statSync(ready.tokens).mode & 0o077).toBe(0);
  const { agent } = JSON.parse(readFileSync(ready.tokens, "utf8")) as { agent: string };
  const tool = (args: object) =>
    fetch(`http://127.0.0.1:${ready.port}/mcp`, { method: "POST", headers: { authorization: `Bearer ${agent}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "send_request", arguments: args } }) }).then((r) => r.text());
  expect(await tool({ state: "A", method: "GET", url: "/piped/1" })).toContain("needs a person's approval");
  const list = run("requests", ready.folder, "--port", String(ready.port));
  await list.done;
  const id = /\[(\w+)\] A wants to send GET/.exec(list.out)![1]!;
  expect(list.out).toContain('--always adds this rule');
  const approve = run("approve", ready.folder, id, "--always", "--port", String(ready.port));
  expect(await approve.done).toBe(0);
  expect(await tool({ state: "A", method: "GET", url: "/piped/1" })).toContain("Status: 200");
  expect(readFileSync(file, "utf8")).toMatch(/^# ours[\s\S]*approved: GET \/piped\/\{id\}[\s\S]*name: nothing/);
  const protections = (...args: string[]) => {
    const r = run("protections", ready.folder, ...args, "--port", String(ready.port));
    return r.done.then((code) => ({ code, out: r.out + r.err }));
  };
  expect((await protections("off", "approvals")).out).toMatch(/approvals +off[\s\S]*signOut +on/);
  expect(await tool({ state: "A", method: "POST", url: "/piped/2" })).toContain("Status: 200");
  expect((await protections("on")).out).not.toMatch(/ off /);
  expect(await protections("off", "scope")).toMatchObject({ code: 1, out: expect.stringContaining("scope: use on or off") });
  const { operator } = JSON.parse(readFileSync(ready.tokens, "utf8")) as { operator: string };
  await fetch(`http://127.0.0.1:${ready.port}/run`, { method: "POST", headers: { authorization: `Bearer ${operator}` }, body: '{"action":"stop"}' });
  expect(await up.done).toBe(0);
  expect(up.out.trim().split("\n")).toHaveLength(1);
  expect(up.err).toMatch(/Saved 2 exchanges of A/);
}, 40_000);
