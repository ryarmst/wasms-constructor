// The test of step 4 of phase C3: a stand-in for the scan engine borrows, renews and returns a session.
import { existsSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Constructor } from "../src/constructor.js";
import { listen } from "../src/http.js";
import type { Lent, Loan } from "../src/loans.js";
import { config, memory, started, until } from "./app.js";

/** An application that replaces its session cookie with every answer, and accepts each value once. */
async function rotating() {
  const sessions = new Map<string, string>();
  const app = { origin: "", port: 0, logins: 0, code: "", api: [] as Array<{ path: string; ok: boolean; agent: string; csrf: string }>, expire: () => sessions.clear(), close: async () => {}, extra: [] as string[], needsCode: false, busyPage: false, worker: 0 };
  const fresh = (user: string) => {
    const id = `${user}-${Math.random().toString(36).slice(2)}`;
    sessions.set(id, user);
    return [`sid=${id}; Path=/; HttpOnly; SameSite=Strict`, ...app.extra];
  };
  const server: Server = createServer((request, response) => {
    let body = "";
    request.on("data", (d) => (body += d));
    request.on("end", () => {
      const { url = "", method, headers } = request;
      const sid = /(?:^|; )sid=([^;]+)/.exec(headers.cookie ?? "")?.[1] ?? "";
      const send = (status: number, text: string, more: Record<string, string | string[]> = {}) => void response.writeHead(status, { "content-type": "text/html", ...more }).end(text);
      if (url === "/login" && method === "POST") {
        app.logins++;
        if (app.needsCode) app.code = String(100000 + app.logins);
        return app.needsCode ? send(200, '<form method="post" action="/code"><input name="code" autocomplete="one-time-code"><button>Go</button></form>') : send(302, "", { location: "/", "set-cookie": fresh(new URLSearchParams(body).get("username")!) });
      }
      if (url === "/code") return new URLSearchParams(body).get("code") === app.code ? send(302, "", { location: "/", "set-cookie": fresh("alice") }) : send(400, "wrong");
      if (url === "/login") return send(200, '<form method="post" action="/login"><input name="username"><input name="password" type="password"><button>Go</button></form>');
      if (url === "/sw.js") return send(200, "onactivate = (e) => e.waitUntil(clients.claim()); onmessage = (e) => e.waitUntil((async () => { for (let i = 0; i < 400; i++) { await fetch('/worker').catch(() => {}); await new Promise((r) => setTimeout(r, 5)); } })());", { "content-type": "text/javascript" });
      if (url === "/worker") return app.worker++, send(200, "ok");
      if (url === "/by-header") return headers["x-csrf"] === "csrf-one" ? send(200, "{}") : send(401, "{}");
      const user = sessions.get(sid);
      sessions.delete(sid);
      if (url.startsWith("/api/")) {
        app.api.push({ path: url, ok: Boolean(user), agent: headers["user-agent"] ?? "", csrf: String(headers["x-csrf"] ?? "") });
        const cookie = user ? fresh(user) : [];
        return void setTimeout(() => (user ? send(200, `{"user":"${user}"}`, { "set-cookie": cookie }) : send(401, "{}")), app.busyPage ? 80 : 0);
      }
      if (!user) return send(302, "", { location: "/login" });
      if (app.busyPage) return send(200, `<script>localStorage.csrf = "csrf-one"; const go = () => fetch("/api/poll").then((r) => r.ok || localStorage.removeItem("csrf")).then(go); go();</script>`, { "set-cookie": fresh(user) });
      // The page keeps using the session by itself.
      send(200, `<p>${user}</p><script>localStorage.csrf = "csrf-one"; localStorage.other = "private"; sessionStorage.tab = "tab-one"; const go = () => fetch("/api/poll", { headers: { "x-csrf": localStorage.csrf, authorization: "Bearer page" } }).finally(() => setTimeout(go, 700)); go();</script>`, { "set-cookie": fresh(user) });
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  app.port = (server.address() as AddressInfo).port;
  app.origin = `http://127.0.0.1:${app.port}`;
  app.close = async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  };
  return app;
}

/** What the scan engine does with a session slot: it goes to the application directly and follows its cookies. */
class Engine {
  constructor(private readonly origin: string, readonly session: Lent) {}

  async request(path: string): Promise<number> {
    const { cookies, headers, userAgent } = this.session;
    const r = await fetch(this.origin + path, { redirect: "manual", headers: { ...headers[this.origin], "user-agent": userAgent, cookie: cookies.map((c) => `${c.name}=${c.value}`).join("; ") } });
    for (const line of r.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(line)!;
      const known = cookies.find((c) => c.name === name);
      if (known) known.value = value!;
    }
    return r.status;
  }

  get values() {
    return { cookies: this.session.cookies, headers: this.session.headers, storage: this.session.storage };
  }
}

interface Answer {
  status: number;
  error?: string;
  loan: Loan;
  session?: Lent;
  valid?: boolean;
  ignored?: string[];
}

const SECRETS = { alice: { username: "alice", password: "pw-of-alice" }, key: { value: "Bearer k" } };
let app: Awaited<ReturnType<typeof rotating>>;
let c: Constructor;
let http: Awaited<ReturnType<typeof listen>>;

async function open(alice = "checkUrl: /api/me, lend: { headers: [X-CSRF], localStorage: [csrf], sessionStorage: [tab] }", scope = "", more = "") {
  c = await started(config({ ...app, hits: [], messages: [] }, `serviceWorkers: true\n${more}`, `states: [{ name: Alice, signIn: form, secret: alice, ${alice} }, { name: Service, signIn: static, secret: key }, { name: Anonymous }]`, `targets: [{ origin: "${app.origin}" }]${scope}`), memory(SECRETS));
  http = await listen(c, 0);
}
const api = async (path: string, body?: unknown, token = c.tokens.operator): Promise<Answer> => {
  const r = await fetch(`http://127.0.0.1:${http.port}${path}`, { headers: { authorization: `Bearer ${token}` }, ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }) });
  return { ...((await r.json()) as Omit<Answer, "status">), status: r.status };
};
const me = () => c.send({ state: "Alice", method: "GET", url: "/api/me" });
const alice = () => c.sessions[0]!;
const log = () => readFileSync(join(c.folder, "log.jsonl"), "utf8");
const saved = () => existsSync(join(c.folder, "sessions", "alice.json"));

beforeEach(async () => void (app = await rotating()));
afterEach(async () => {
  await http?.close();
  await c?.stop();
  await app.close();
});

describe("a loan", () => {
  it("carries a session through a scan that sees it expire, and back to the agent", async () => {
    await open();
    expect(await c.signIn("Alice")).toMatchObject({ ok: true });
    const lent = await api("/loans", { state: "alice", for: "scan 7" });
    expect(lent).toMatchObject({ status: 200, loan: { state: "Alice", for: "scan 7", status: "lent" } });
    expect(lent.session).toMatchObject({
      cookies: [{ name: "sid", domain: "127.0.0.1", path: "/", httpOnly: true, secure: false, sameSite: "Strict" }],
      headers: { [app.origin]: { authorization: "Bearer page", "x-csrf": "csrf-one" } },
      leftOut: [],
    });
    expect(lent.session!.storage).toEqual([{ origin: app.origin, area: "local", name: "csrf", value: "csrf-one" }, { origin: app.origin, area: "session", name: "tab", value: "tab-one" }]);
    expect(lent.session!.userAgent).toMatch(/Chrome/);

    // The page polled before. Now it is still, and the agent is told to wait.
    const before = app.api.length;
    await expect(me()).rejects.toThrow(/a scan has borrowed its session/);
    await expect(c.signIn("Alice")).rejects.toThrow(/a scan has borrowed/);
    expect(await c.send({ state: "Anonymous", method: "GET", url: "/login" })).toMatchObject({ status: 200 });
    await new Promise((r) => setTimeout(r, 1000));
    expect(app.api.length).toBe(before);

    let engine = new Engine(app.origin, lent.session!);
    for (let i = 0; i < 3; i++) expect(await engine.request(`/api/scan/${i}`)).toBe(200);
    expect(app.api.at(-1)).toMatchObject({ csrf: "csrf-one", agent: lent.session!.userAgent });

    app.expire();
    expect(await engine.request("/api/scan/4")).toBe(401);
    const { id } = lent.loan;
    const renewed = await api("/loans/renew", { id });
    expect(renewed).toMatchObject({ status: 200, loan: { id, status: "lent", renewals: 1 } });
    expect(app.logins).toBe(2);
    engine = new Engine(app.origin, renewed.session!);
    for (let i = 5; i < 8; i++) expect(await engine.request(`/api/scan/${i}`)).toBe(200);

    expect(await api("/loans/return", { id, session: engine.values })).toMatchObject({ status: 200, valid: true, ignored: [] });
    expect(alice()).toMatchObject({ owner: "agent", session: "signed in", detail: "" });
    expect(await me()).toMatchObject({ status: 200 });
    expect(app.logins).toBe(2);
    expect(saved()).toBe(true);
    expect(await api(`/loans/${id}`)).toMatchObject({ loan: { status: "ended" } });
    expect((await api(`/loans/${id}`)).session).toBeUndefined();
    for (const value of ["csrf-one", "tab-one", "Bearer page", "alice-"]) expect(log()).not.toContain(value);
  }, 40_000);

  it("does not break the session of a page that sends without a pause", async () => {
    app.busyPage = true;
    await open(undefined, undefined, "limits: { perSecond: 5000, perMinute: 5000 }");
    for (let i = 0; i < 3; i++) {
      await c.inPage("Alice", "test", (p) => p.goto(`${app.origin}/login`));
      if (i) await c.inPage("Alice", "test", (p) => p.goto(`${app.origin}/`));
      const { loan, session } = await api("/loans", { state: "Alice" });
      expect(session!.storage).toMatchObject([{ name: "csrf", value: "csrf-one" }]);
      const engine = new Engine(app.origin, session!);
      expect(await engine.request("/api/x")).toBe(200);
      expect(await api("/loans/return", { id: loan.id, session: engine.values })).toMatchObject({ valid: true });
    }
    expect(app.logins).toBe(1);
  }, 40_000);

  it("is out of reach of the agent", async () => {
    await open();
    await c.signIn("Alice");
    expect((await api("/loans", { state: "Alice" }, c.tokens.agent)).status).toBe(401);
    const { loan } = await api("/loans", { state: "Alice" });
    for (const [path, body] of [[`/loans/${loan.id}`, undefined], ["/loans/renew", { id: loan.id }], ["/loans/return", { id: loan.id, drop: true }]] as const) expect((await api(path, body, c.tokens.agent)).status).toBe(401);
    // The state goes to every client that watches, so no value of the session belongs there.
    const state = JSON.stringify(await api("/state"));
    expect(state).toContain(loan.id);
    expect(state).not.toMatch(/alice-|csrf-one|tab-one|Bearer page/);
  });

  it("signs in by itself when there is no session or the old one is dead", async () => {
    await open();
    expect(await api("/loans", { state: "Alice" })).toMatchObject({ status: 200, loan: { status: "lent" } });
    expect(app.logins).toBe(1);
    await api("/loans/return", { id: c.loans.open[0]!.id, drop: true });
    expect(alice()).toMatchObject({ session: "none", owner: "agent" });
    await c.signIn("Alice");
    app.expire();
    const { session } = await api("/loans", { state: "Alice" });
    expect(app.logins).toBe(3);
    expect(await new Engine(app.origin, session!).request("/api/x")).toBe(200);
  }, 30_000);

  it("needs a new sign-in when nothing comes back and the cookie has moved on", async () => {
    await open();
    const { loan, session } = await api("/loans", { state: "Alice" });
    expect(saved()).toBe(false);
    const engine = new Engine(app.origin, session!);
    await engine.request("/api/x");
    session!.cookies = [];
    expect(await api("/loans/return", { id: loan.id })).toMatchObject({ valid: false });
    expect(alice()).toMatchObject({ session: "none", detail: "not good any more after a scan: the check got 401" });
    expect(await me()).toMatchObject({ status: 401 });
  }, 20_000);

  it("keeps the session when nothing comes back and the check says that it is good", async () => {
    await open();
    const { loan } = await api("/loans", { state: "Alice" });
    expect(await api("/loans/return", { id: loan.id })).toMatchObject({ valid: true });
    expect(await me()).toMatchObject({ status: 200 });
    expect(app.logins).toBe(1);
  }, 20_000);

  it("takes back only what was lent, and does not believe an unchecked session without values", async () => {
    await open("");
    const { loan, session } = await api("/loans", { state: "Alice" });
    expect(session!.storage).toEqual([]);
    expect(session!.headers).toEqual({ [app.origin]: { authorization: "Bearer page" } });
    const back = await api("/loans/return", {
      id: loan.id,
      session: {
        cookies: [{ name: "sid", value: session!.cookies[0]!.value, domain: "127.0.0.1" }, { name: "evil", value: "SECRET1", domain: "idp.example" }],
        headers: { "http://other.example": { authorization: "SECRET2" }, [app.origin]: { "x-forwarded-for": "SECRET3" } },
        storage: [{ origin: app.origin, area: "local", name: "other", value: "SECRET4" }],
      },
    });
    expect(back).toMatchObject({ valid: true, ignored: ["cookie evil of idp.example", "header authorization of http://other.example", `header x-forwarded-for of ${app.origin}`, `local storage other of ${app.origin}`] });
    expect(alice().detail).toBe("returned by a scan, not checked");
    expect(log()).not.toContain("SECRET");
    expect(await me()).toMatchObject({ status: 200 });
    const again = await api("/loans", { state: "Alice" });
    expect(await api("/loans/return", { id: again.loan.id })).toMatchObject({ valid: false });
  }, 20_000);

  it("puts returned storage where the page finds it", async () => {
    await open();
    const { loan, session } = await api("/loans", { state: "Alice" });
    const storage = session!.storage.map((s) => ({ ...s, value: `${s.value}-new` }));
    const hits = app.api.length;
    expect(await api("/loans/return", { id: loan.id, session: { cookies: session!.cookies, storage } })).toMatchObject({ valid: true, ignored: [] });
    // Only the check went to the application.
    expect(app.api.length).toBe(hits + 1);
    const seen: string[] = [];
    await c.inPage("Alice", "test", async (p) => {
      await p.goto(`${app.origin}/login`);
      seen.push(...(await p.evaluate(() => [localStorage.csrf, sessionStorage.tab, localStorage.other])));
    });
    expect(seen).toEqual(["csrf-one-new", "tab-one-new", "private"]);
  }, 20_000);

  it("does not lend cookies that a sign-in host gets too, unless they are named", async () => {
    app.extra = ["wide=w; Domain=app.test; Path=/", "own=o; Path=/"];
    const origin = `http://shop.app.test:${app.port}`;
    const scope = `targets: [{ origin: "${origin}" }], signIn: [sso.app.test]`;
    for (const [more, names, leftOut] of [["", ["own", "sid"], ["wide"]], ["lend: { cookies: [wide] }", ["own", "sid", "wide"], []]] as const) {
      const run = await started(config({ ...app, hits: [], messages: [] }, "", `states: [{ name: Alice, signIn: form, secret: alice, ${more} }]`, scope), memory(SECRETS), { lookup: async () => ["127.0.0.1"] });
      const { session } = await run.loans.borrow({ state: "Alice", minutes: 1 });
      expect(session!.cookies.map((x) => x.name).sort()).toEqual(names);
      expect(session!.leftOut).toEqual(leftOut);
      await run.stop();
    }
    await open();
  }, 40_000);

  it("takes values back while the run is paused, and keeps the loan when there are none", async () => {
    await open();
    const { loan, session } = await api("/loans", { state: "Alice" });
    const engine = new Engine(app.origin, session!);
    await engine.request("/api/x");
    await api("/run", { action: "pause" });
    for (const given of [undefined, { cookies: [{ name: "x", value: "1", domain: "other.example" }] }]) expect(await api("/loans/return", { id: loan.id, session: given })).toMatchObject({ status: 409, error: expect.stringContaining("the run is paused") });
    expect(c.loans.open).toMatchObject([{ id: loan.id, status: "lent" }]);
    const before = app.api.length;
    expect(await api("/loans/return", { id: loan.id, session: engine.values })).toMatchObject({ status: 200, valid: true });
    expect(app.api.length).toBe(before);
    expect(alice()).toMatchObject({ owner: "agent", session: "signed in", detail: "returned by a scan, not checked" });
    await api("/run", { action: "resume" });
    expect(await me()).toMatchObject({ status: 200 });
    expect(app.logins).toBe(1);
  }, 20_000);

  it("checks a session with the headers that belong to it", async () => {
    await open("checkUrl: /by-header, lend: { headers: [X-CSRF] }");
    await c.signIn("Alice");
    await until(() => alice().otherHeaders.size > 0);
    alice().detail = "restored from the last run, not checked";
    const { loan, session } = await api("/loans", { state: "Alice" });
    expect(session!.checkedAt).toBeGreaterThan(0);
    expect(alice().detail).toBe("");
    expect(await api("/loans/return", { id: loan.id, session: { cookies: session!.cookies, headers: session!.headers } })).toMatchObject({ valid: true });
    expect(app.logins).toBe(1);
  }, 20_000);

  it("keeps its cookies when none of the returned ones can be used", async () => {
    await open();
    const { loan } = await api("/loans", { state: "Alice" });
    expect(await api("/loans/return", { id: loan.id, session: { cookies: [{ name: "x", value: "1", domain: "other.example" }] } })).toMatchObject({ valid: true, ignored: ["cookie x of other.example"] });
    // This failed once under load, for a reason that was not found. The message shows the answer if it does again.
    const got = await me();
    expect(got, "status" in got ? `${got.status} ${got.body.toString().slice(0, 300)}` : got.refused).toMatchObject({ status: 200 });
    expect(app.logins).toBe(1);
  }, 20_000);

  it("drops a cookie that the scan does not have any more", async () => {
    app.extra = ["old=o; Path=/"];
    await open();
    const { loan, session } = await api("/loans", { state: "Alice" });
    app.extra = [];
    expect(await api("/loans/return", { id: loan.id, session: { cookies: session!.cookies.filter((x) => x.name === "sid") } })).toMatchObject({ valid: true });
    const { cookies } = JSON.parse(readFileSync(join(c.folder, "sessions", "alice.json"), "utf8")) as { cookies: Array<{ name: string }> };
    expect(cookies.map((x) => x.name)).toEqual(["sid"]);
  }, 20_000);

  it("lets nothing of a worker out from the start of a loan to its end", async () => {
    await open(undefined, undefined, "limits: { perSecond: 5000, perMinute: 5000 }");
    await c.signIn("Alice");
    await c.inPage("Alice", "test", (p) => p.evaluate(async () => { await navigator.serviceWorker.register("/sw.js"); (await navigator.serviceWorker.ready).active!.postMessage("go"); }));
    expect(app.worker).toBeGreaterThan(0);
    // The worker is alive, and refused, all the time.
    const refused = () => c.policy.refusals.filter((r) => r.url.endsWith("/worker")).length;
    const { loan, session } = await api("/loans", { state: "Alice" });
    const [seen, before] = [app.worker, refused()];
    const session2 = { cookies: session!.cookies };
    const real = c.people.changed.bind(c.people);
    let atEnd = -1;
    c.people.changed = () => { if (alice().owner === "agent" && atEnd < 0) atEnd = app.worker; real(); };
    expect(await api("/loans/return", { id: loan.id, session: session2 })).toMatchObject({ valid: true });
    expect(refused()).toBeGreaterThan(before);
    expect(atEnd).toBe(seen);
  }, 30_000);

  it("tells the scan how to say whose requests it sends", async () => {
    await open(undefined, undefined, 'identify: { headers: { X-Bug-Bounty: "tester 7" }, userAgent: "bounty/7" }');
    await c.signIn("Alice");
    const { loan, session } = await api("/loans", { state: "Alice" });
    expect(session).toMatchObject({ headers: { [app.origin]: { "x-bug-bounty": "tester 7" } }, userAgent: expect.stringMatching(/^Mozilla.* bounty\/7$/) });
    // It comes back with the rest, and is no part of the session.
    expect(await api("/loans/return", { id: loan.id, session: { cookies: session!.cookies, headers: session!.headers } })).toMatchObject({ valid: true, ignored: [] });
  }, 20_000);

  it("holds back what of a worker waited for a limit when the loan began", async () => {
    await open(undefined, undefined, "limits: { perSecond: 4 }");
    await c.signIn("Alice");
    await c.inPage("Alice", "test", (p) => p.evaluate(async () => { await navigator.serviceWorker.register("/sw.js"); (await navigator.serviceWorker.ready).active!.postMessage("go"); }));
    await until(() => app.worker > 0);
    const borrowing = api("/loans", { state: "Alice" });
    await until(() => alice().lent);
    // Those that were sent, and not those that arrived: one may have been on its way.
    const sent = () => log().split("\n").filter((l) => l.includes('"type":"request"') && l.includes("/worker\"")).length;
    const before = sent();
    expect(before).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 2500));
    expect(sent()).toBe(before);
    expect(c.policy.refusals.at(-1)).toMatchObject({ rule: "the session of this State is lent to a scan" });
    await borrowing;
  }, 30_000);

  it("is over when taking it back is answered", async () => {
    await open();
    await c.signIn("Alice");
    const borrowing = api("/loans", { state: "Alice" });
    await until(() => alice().lent);
    // It was not lent yet, so the agent keeps the session.
    expect(await api("/loans/return", { id: c.loans.open[0]!.id, drop: true })).toMatchObject({ status: 200, valid: true });
    expect(alice()).toMatchObject({ owner: "agent", session: "signed in", lent: false });
    expect(await borrowing).toMatchObject({ status: 409, error: "taken back" });
    expect(saved()).toBe(true);
    expect(await api("/loans", { state: "Alice" })).toMatchObject({ status: 200, loan: { status: "lent" } });
    expect(app.logins).toBe(1);
  }, 20_000);

  it("asks nobody any more once a person took the State back", async () => {
    app.needsCode = true;
    await open("code: { from: person, via: sms }, checkUrl: /api/me");
    const { loan } = await api("/loans", { state: "Alice" });
    expect(c.people.open).toHaveLength(1);
    expect(await api("/loans/return", { id: loan.id, drop: true })).toMatchObject({ status: 200, valid: false });
    expect(c.people.open).toEqual([]);
    expect(alice()).toMatchObject({ owner: "agent", session: "failed", detail: "the person request was cancelled" });
    // The same while the form is being filled in: the code is not asked for.
    const second = await api("/loans", { state: "Alice" });
    c.people.answer(c.people.open[0]!.id, "");
    expect(await api("/loans/return", { id: second.loan.id, drop: true })).toMatchObject({ status: 200, valid: false });
    expect(c.people.open).toEqual([]);
    expect(alice()).toMatchObject({ owner: "agent", detail: "the sign-in was cancelled" });
  }, 40_000);

  it("ends with the run, at every stage", async () => {
    await open();
    for (const wait of [0, 20, 150, 400, 700]) {
      const run = await started(config({ ...app, hits: [], messages: [] }, "", "states: [{ name: Alice, signIn: form, secret: alice, checkUrl: /api/me }]"), memory(SECRETS));
      const borrowing = run.loans.borrow({ state: "Alice", minutes: 5 }).catch((e: Error) => e.message);
      await new Promise((r) => setTimeout(r, wait));
      const start = Date.now();
      await run.stop();
      expect(Date.now() - start).toBeLessThan(3000);
      expect(run.sessions[0]!.owner).toBe("agent");
      expect(await borrowing).toBe("the run stopped");
      expect(readFileSync(join(run.folder, "log.jsonl"), "utf8").trim().split("\n").at(-1)).toContain('"type":"stop"');
    }
  }, 40_000);

  it("runs out, and the State signs in anew instead of sharing the session", async () => {
    await open();
    const { loan } = await api("/loans", { state: "Alice" });
    expect((await api("/loans/extend", { id: loan.id, minutes: 30 })).loan.expires).toBeGreaterThan(Date.now() + 29 * 60_000);
    c.loans.extend(loan.id, 0.01);
    await until(() => alice().owner === "agent");
    expect(alice()).toMatchObject({ session: "none", detail: "the session was lent, and it ran out" });
    expect(await api("/loans/renew", { id: loan.id })).toMatchObject({ status: 409, error: "the loan is ended: it ran out" });
    expect(await c.signIn("Alice")).toMatchObject({ ok: true });
  }, 20_000);

  it("waits for a person without holding up the caller or another State", async () => {
    app.needsCode = true;
    await open("code: { from: person, via: sms }, checkUrl: /api/me");
    const first = await api("/loans", { state: "Alice" });
    expect(first).toMatchObject({ status: 200, loan: { status: "waiting" } });
    expect(first.session).toBeUndefined();
    expect(await c.send({ state: "Anonymous", method: "GET", url: "/login" })).toMatchObject({ status: 200 });
    c.people.answer(c.people.open[0]!.id, "");
    await until(() => c.people.open[0]?.kind === "code", 10_000);
    c.people.answer(c.people.open[0]!.id, app.code);
    await until(() => c.loans.get(first.loan.id).loan.status === "lent", 15_000);
    const { session } = await api(`/loans/${first.loan.id}`);
    expect(await new Engine(app.origin, session!).request("/api/x")).toBe(200);
    // Refusing the next code ends the loan, and the State is free again.
    const renewal = await api("/loans/renew", { id: first.loan.id });
    expect(renewal.loan.status).toBe("waiting");
    c.people.answer(c.people.open[0]!.id, undefined);
    await until(() => alice().owner === "agent");
    expect(await api(`/loans/${first.loan.id}`)).toMatchObject({ loan: { status: "ended", detail: "the person request was refused" } });
    expect(alice().session).toBe("failed");
  }, 40_000);

  it("can be returned while it still waits, and the sign-in then belongs to the agent", async () => {
    app.needsCode = true;
    await open("code: { from: person, via: sms }, checkUrl: /api/me");
    const { loan } = await api("/loans", { state: "Alice" });
    expect(await api("/loans/return", { id: loan.id })).toMatchObject({ status: 200, valid: false });
    expect(alice().owner).toBe("sign-in");
    c.people.answer(c.people.open[0]!.id, "");
    await until(() => c.people.open[0]?.kind === "code", 10_000);
    c.people.answer(c.people.open[0]!.id, app.code);
    await until(() => alice().owner === "agent", 15_000);
    expect(await me()).toMatchObject({ status: 200 });
  }, 30_000);
});

it("says why a State cannot be lent", async () => {
  await open();
  const why = async (body: object) => (await api("/loans", body)).error;
  expect(await why({ state: "Nobody" })).toMatch(/no State named Nobody/);
  expect(await why({ state: "Service" })).toMatch(/fixed header/);
  expect(await why({ state: "Anonymous" })).toMatch(/no session to lend/);
  expect(await why({ state: "Alice", minutes: 9999 })).toMatch(/minutes/);
  await alice().take("person");
  expect(await why({ state: "Alice" })).toMatch(/Alice is busy: a person has it/);
  alice().release();
  await api("/run", { action: "pause" });
  expect(await why({ state: "Alice" })).toMatch(/the run is paused/);
  expect(c.loans.open).toEqual([]);
});

it("never lends beyond the end of the engagement, also when that moves", async () => {
  await open("checkUrl: /api/me", `, until: "${new Date(Date.now() + 3600_000).toISOString()}"`);
  const { loan } = await api("/loans", { state: "Alice", minutes: 120 });
  expect(loan.expires).toBeLessThanOrEqual(Date.now() + 3600_000);
  await api("/scope", { until: new Date(Date.now() + 1500).toISOString() });
  await until(() => c.loans.open.length === 0);
  expect(await api("/loans", { state: "Alice" })).toMatchObject({ status: 409, error: expect.stringContaining("the engagement ended") });
});

it("checks at the start that the session can be checked", async () => {
  await expect(started(config({ ...app, hits: [], messages: [] }, "", "states: [{ name: Alice, signIn: form, secret: alice, checkUrl: /private/me }]", `targets: [{ origin: "${app.origin}" }], exclude: [{ path: "^/private", reason: "no" }]`), memory(SECRETS))).rejects.toThrow(/cannot be checked at .*no/);
  await open();
});
