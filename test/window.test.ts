// The test of step 5 of phase C3: a person signs in at an identity provider, in a window, and takes States over.
import { existsSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { chromium } from "playwright";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hasDisplay, StateBrowser } from "../src/browser.js";
import type { Constructor, Options } from "../src/constructor.js";
import { listen } from "../src/http.js";
import type { Lent, Loan } from "../src/loans.js";
import { config, memory, started, until } from "./app.js";

/** An application that knows no passwords, and the identity provider it trusts. One server, two hosts. */
async function withProvider() {
  const sessions = new Map<string, string>();
  const codes = new Map<string, string>();
  const app = { port: 0, origin: "", idp: "", hits: [] as Array<{ host: string; method: string; path: string; cookie: string; body: string }>, expire: () => sessions.clear(), close: async () => {} };
  const server: Server = createServer((request, response) => {
    let body = "";
    request.on("data", (d) => (body += d));
    request.on("end", () => {
      const { method = "", headers } = request;
      const url = new URL(request.url!, `http://${headers.host}`);
      const cookie = headers.cookie ?? "";
      const path = url.pathname;
      app.hits.push({ host: url.hostname, method, path, cookie, body });
      const send = (status: number, text: string, more: Record<string, string | string[]> = {}) => void response.writeHead(status, { "content-type": "text/html", ...more }).end(text);
      if (url.hostname === "idp.test") {
        // The password, then a push message that has to be approved, then back to the application.
        if (path === "/authorize") return send(200, '<form method="post" action="/password"><input name="user"><input name="password" type="password"><button>Next</button></form><script src="http://cdn.test/widget.js"></script>');
        if (path === "/password") return send(200, `<form method="post" action="/push"><input type="hidden" name="user" value="${new URLSearchParams(body).get("user")}"><button>I approved it on my phone</button></form>`, { "set-cookie": "idp=private; Path=/; HttpOnly" });
        const code = Math.random().toString(36).slice(2);
        codes.set(code, new URLSearchParams(body).get("user")!);
        return send(302, "", { location: `${app.origin}/callback?code=${code}` });
      }
      if (path === "/callback") {
        const user = codes.get(url.searchParams.get("code")!);
        if (!user) return send(400, "no");
        const id = `${user}-${Math.random().toString(36).slice(2)}`;
        sessions.set(id, user);
        return send(302, "", { location: "/", "set-cookie": [`sid=${id}; Path=/; HttpOnly`] });
      }
      const user = sessions.get(/sid=([\w-]+)/.exec(cookie)?.[1] ?? "");
      if (path === "/api/me") return user ? send(200, user) : send(401, "no");
      if (path === "/open") return send(200, `<p id="tab"></p><button onclick="fetch('/api/items/1', { method: 'DELETE' })">Delete</button><button id="ask" onclick="document.title = confirm('Sure?')">Ask</button><script>sessionStorage.step ??= "one"; localStorage.cart ??= "tea"; tab.textContent = sessionStorage.step + localStorage.cart</script>`, { "set-cookie": "seen=1; Path=/" });
      if (path === "/sandboxed") return send(200, "<p>closed off</p>", { "content-security-policy": "sandbox allow-scripts" });
      if (path === "/away") return send(200, `<a href="${app.idp}/authorize">sign in</a>`);
      if (path.startsWith("/api/") || path === "/approve/7") return send(200, "{}");
      return user ? send(200, `<h1>Hello ${user}</h1>`) : send(302, "", { location: `${app.idp}/authorize` });
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  app.port = (server.address() as AddressInfo).port;
  app.origin = `http://shop.test:${app.port}`;
  app.idp = `http://idp.test:${app.port}`;
  app.close = async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  };
  return app;
}

interface Answer {
  status: number;
  error?: string;
  loan: Loan;
  session?: Lent;
  valid?: boolean;
  state: { requests: Array<{ id: string; kind: string; question: string; blocked: string[] }> };
}

let app: Awaited<ReturnType<typeof withProvider>>;
let c: Constructor;
let http: Awaited<ReturnType<typeof listen>>;

// Run it with xvfb-run or on a desktop, and the windows are real ones.
const OPTIONS: Options = { hiddenWindows: !hasDisplay(), lookup: async () => ["127.0.0.1"] };
const scope = () => `targets: [{ origin: "${app.origin}" }], localSignIn: [idp.test]`;
async function open(sam = "checkUrl: /api/me", more: Options = {}) {
  c = await started(config({ ...app, hits: [], messages: [], code: "" }, "", `states: [{ name: Sam, signIn: person, ${sam} }, { name: Anonymous }]`, scope()), memory({}), { ...OPTIONS, ...more });
  http = await listen(c, 0);
}
const api = async (path: string, body?: unknown): Promise<Answer> => {
  const r = await fetch(`http://127.0.0.1:${http.port}${path}`, { headers: { authorization: `Bearer ${c.tokens.operator}` }, ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }) });
  return { ...((await r.json()) as Omit<Answer, "status">), status: r.status };
};
const [sam, anonymous] = [() => c.sessions[0]!, () => c.sessions[1]!];
const asked = () => c.people.open[0]!;
const reached = (host: string) => app.hits.filter((h) => h.host === host);
const log = () => readFileSync(join(c.folder, "log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);

/** What the person does in the window, up to the application's first page. */
async function atProvider(user = "sam") {
  const page = await c.personsPage("Sam");
  await page.fill("[name=user]", user);
  await page.fill("[name=password]", "the person's own password");
  await page.click("button");
  await page.click("text=I approved it");
  await page.waitForSelector("h1");
}
const done = (id = asked().id) => api("/requests", { id });

beforeEach(async () => void (app = await withProvider()));
afterEach(async () => {
  await http?.close();
  await c?.stop();
  await app.close();
});

describe("a sign-in by a person", () => {
  it("goes through an identity provider, and the agent goes on with the session", async () => {
    await open();
    expect(await c.signIn("Sam")).toMatchObject({ done: false, request: { kind: "sign-in", state: "Sam" } });
    await expect(c.inPage("Sam", "test", async () => {})).rejects.toThrow("it is signing in");
    await atProvider();
    expect((await api("/state") as unknown as Answer["state"]).requests[0]!.blocked).toEqual(["cdn.test"]);
    await done();
    await until(() => sam().owner === "agent");
    expect(sam()).toMatchObject({ session: "signed in", window: false });
    expect(await c.send({ state: "Sam", method: "GET", url: "/api/me" })).toMatchObject({ status: 200 });
    expect(await (await c.inPage("Sam", "test", (p) => p.goto(`${app.origin}/`))).page.textContent("h1")).toBe("Hello sam");
    // Neither the password nor the provider's traffic is in the records.
    c.recorder.save();
    expect(JSON.stringify(c.recorder.exchanges().map((e) => ({ ...e, requestBody: e.requestBody?.toString() })))).not.toMatch(/person's own|idp=private|idp\.test\S*\/password/);
    expect(JSON.stringify(log())).not.toContain("own password");
  }, 30_000);

  it("keeps the provider closed when nobody is signing in", async () => {
    await open();
    const { refused } = await c.inPage("Anonymous", "test", (p) => p.goto(`${app.origin}/`));
    expect(refused.join()).toContain("is not in scope");
    expect(reached("idp.test")).toEqual([]);
  }, 20_000);

  it("asks again while the application does not know the person", async () => {
    await open();
    await c.signIn("Sam");
    const first = asked().id;
    await done(first);
    await until(() => c.people.open.some((r) => r.id !== first));
    expect(asked().question).toContain("not signed in yet: the check got 401");
    expect(sam().owner).toBe("sign-in");
    await atProvider();
    await done();
    await until(() => sam().owner === "agent");
    expect(sam().session).toBe("signed in");
  }, 30_000);

  it("notices without a checkUrl that the window still shows the provider", async () => {
    await open("lend: { cookies: [] }");
    await c.signIn("Sam");
    await (await c.personsPage("Sam")).waitForSelector("[name=user]");
    const first = asked().id;
    await done(first);
    await until(() => c.people.open.some((r) => r.id !== first));
    expect(asked().question).toContain("the window still shows idp.test");
  }, 30_000);

  it("asks nobody while the session is good, unless a person wants to sign in again", async () => {
    await open();
    await c.signIn("Sam");
    await atProvider();
    await done();
    await until(() => sam().owner === "agent");
    expect(await c.signIn("Sam")).toMatchObject({ done: true, ok: true, detail: expect.stringContaining("still good") });
    await api("/sign-in", { state: "Sam" });
    await until(() => c.people.open.length === 1);
    // The window starts without the old session.
    await (await c.personsPage("Sam")).waitForSelector("[name=user]");
    expect(reached("idp.test").at(-1)!.cookie).toBe("");
    await api("/requests", { id: asked().id, refuse: true });
    await until(() => sam().owner === "agent");
    expect(sam()).toMatchObject({ session: "failed", detail: "the person request was refused", window: false });
    expect(existsSync(join(c.folder, "sessions", "sam.json"))).toBe(false);
  }, 40_000);

  it("ends when the person quits the browser, and can be started again", async () => {
    await open();
    await c.signIn("Sam");
    await (await c.personsPage("Sam")).context().browser()!.close();
    await until(() => sam().owner === "agent");
    expect(sam()).toMatchObject({ session: "failed", detail: "the person request was cancelled" });
    await c.signIn("Sam");
    // Closing only the window is no harm: it can be shown again.
    await (await c.personsPage("Sam")).close();
    expect(await api("/window", { state: "Sam" })).toMatchObject({ status: 200 });
    await atProvider();
    await done();
    await until(() => sam().owner === "agent");
    expect(sam().session).toBe("signed in");
  }, 40_000);

  it("ends with the run", async () => {
    await open();
    await c.signIn("Sam");
    const start = Date.now();
    await c.stop();
    expect(Date.now() - start).toBeLessThan(5000);
    expect(existsSync(join(c.folder, "sessions", "sam.json"))).toBe(false);
    await http.close();
    await open();
  }, 20_000);

  it("needs a display, and says so at the start", async () => {
    await open();
    const { DISPLAY, WAYLAND_DISPLAY } = process.env;
    delete process.env.DISPLAY;
    delete process.env.WAYLAND_DISPLAY;
    try {
      const states = "states: [{ name: Sam, signIn: person }]";
      if (process.platform === "linux") await expect(started(config({ ...app, hits: [], messages: [], code: "" }, "", states, scope()))).rejects.toThrow("Sam is signed in by a person: a window needs a display");
    } finally {
      if (DISPLAY) process.env.DISPLAY = DISPLAY;
      if (WAYLAND_DISPLAY) process.env.WAYLAND_DISPLAY = WAYLAND_DISPLAY;
    }
  });

  it("refuses a sign-in host with a private address unless it is named as one", async () => {
    c = await started(config({ ...app, hits: [], messages: [], code: "" }, "", "states: [{ name: Sam, signIn: person }]", `targets: [{ origin: "${app.origin}" }], signIn: [idp.test]`), memory({}), OPTIONS);
    http = await listen(c, 0);
    await c.signIn("Sam");
    await until(() => log().some((l) => l.type === "connection-refused"));
    expect(log().find((l) => l.type === "connection-refused")).toMatchObject({ host: "idp.test", why: "127.0.0.1 is not a public address" });
    expect(reached("idp.test")).toEqual([]);
  }, 20_000);
});

describe("a loan of such a session", () => {
  it("waits for the person, leaves out the provider's cookies, and is renewed the same way", async () => {
    await open();
    const waiting = await api("/loans", { state: "Sam" });
    expect(waiting).toMatchObject({ status: 200, loan: { status: "waiting" } });
    expect(waiting.session).toBeUndefined();
    const lent = async () => {
      await atProvider();
      await done();
      await until(() => c.loans.get(waiting.loan.id).loan.status === "lent");
      return (await api(`/loans/${waiting.loan.id}`)).session!;
    };
    const first = await lent();
    expect(first.cookies.map((x) => [x.name, x.domain])).toEqual([["sid", "shop.test"]]);
    expect(JSON.stringify(first)).not.toContain("private");
    app.expire();
    expect(await api("/loans/renew", { id: waiting.loan.id })).toMatchObject({ loan: { status: "waiting", renewals: 1 } });
    const second = await lent();
    expect(second.cookies[0]!.value).not.toBe(first.cookies[0]!.value);
    expect(await api("/loans/return", { id: waiting.loan.id, session: { cookies: second.cookies } })).toMatchObject({ valid: true });
    expect(sam()).toMatchObject({ owner: "agent", session: "signed in" });
  }, 40_000);

  it("is taken back while the person is still asked", async () => {
    await open();
    const { loan } = await api("/loans", { state: "Sam" });
    expect(await api("/loans/return", { id: loan.id, drop: true })).toMatchObject({ status: 200, valid: false });
    expect(c.people.open).toEqual([]);
    expect(sam()).toMatchObject({ owner: "agent", window: false });
  }, 20_000);
});

describe("taking a State over", () => {
  it("moves its page into a window, lets the person do what a rule asks about, and tells the agent", async () => {
    await open();
    await c.inPage("Anonymous", "test", async (p) => {
      await p.goto(`${app.origin}/open`);
      await p.evaluate(() => ((sessionStorage.step = "two"), (localStorage.cart = "coffee")));
    });
    expect(await api("/take-over", { state: "Anonymous" })).toMatchObject({ status: 200 });
    expect(anonymous()).toMatchObject({ owner: "person", window: true });
    const { files } = anonymous();
    await expect(c.inPage("Anonymous", "test", async () => {})).rejects.toThrow("a person has it");
    expect(await api("/loans", { state: "Anonymous" })).toMatchObject({ status: 409 });
    const page = await c.personsPage("Anonymous");
    await page.waitForFunction(() => document.getElementById("tab")?.textContent === "twocoffee");
    expect(reached("shop.test").at(-1)!.cookie).toContain("seen=1");
    await page.click("text=Delete");
    await until(() => app.hits.some((h) => h.method === "DELETE"));
    // A dialog is the person's to answer. One that they leave open does not hold up the State.
    void page.click("#ask").catch(() => {});
    await new Promise((r) => setTimeout(r, 400));
    expect(await api("/hand-back", { state: "Anonymous" })).toMatchObject({ status: 200 });
    expect(anonymous()).toMatchObject({ owner: "agent", window: false });
    // The person may have changed who is signed in.
    expect(anonymous().files).not.toBe(files);
    expect(await page.title()).toBe("false");
    expect(anonymous().handedBack!.requests).toContain("DELETE /api/items/1 200");
    expect(log().find((l) => l.type === "request" && l.method === "DELETE")).toMatchObject({ rule: "destructive, sent by a person" });
    expect(c.recorder.exchanges().find((e) => e.method === "DELETE")!.by).toBe("person");
    // The agent needs approval as before, in the same page.
    const again = await c.inPage("Anonymous", "test", (p) => p.click("text=Delete"));
    expect(again.refused.join()).toContain("destructive");
    expect(app.hits.filter((h) => h.method === "DELETE")).toHaveLength(1);
  }, 40_000);

  it("does not send what a rule held back from the agent", async () => {
    await open();
    await c.inPage("Anonymous", "test", (p) => p.goto(`${app.origin}/approve/7`));
    await api("/take-over", { state: "Anonymous" });
    await new Promise((r) => setTimeout(r, 500));
    expect(app.hits.some((h) => h.path === "/approve/7")).toBe(false);
  }, 20_000);

  it("keeps the scope, and the provider stays closed", async () => {
    await open();
    await api("/take-over", { state: "Anonymous" });
    const page = await c.personsPage("Anonymous");
    await page.goto(`${app.origin}/away`);
    await page.click("text=sign in");
    await until(() => c.policy.refusals.some((r) => r.url.includes("idp.test")));
    expect(reached("idp.test")).toEqual([]);
  }, 20_000);

  it("checks the session when it is handed back, also during a pause", async () => {
    await open();
    await c.signIn("Sam");
    await atProvider();
    await done();
    await until(() => sam().owner === "agent");
    await api("/take-over", { state: "Sam" });
    await api("/run", { action: "pause" });
    expect(await api("/hand-back", { state: "Sam" })).toMatchObject({ status: 200 });
    expect(sam()).toMatchObject({ owner: "agent", session: "signed in" });
    await api("/run", { action: "resume" });
    await api("/take-over", { state: "Sam" });
    app.expire();
    await api("/hand-back", { state: "Sam" });
    expect(sam()).toMatchObject({ owner: "agent", session: "none", detail: "not good any more after a person had it: the check got 401" });
    expect(await api("/hand-back", { state: "Sam" })).toMatchObject({ status: 409, error: "Sam was not taken over" });
  }, 40_000);

  it("opens the page for something the agent asked for, and hands it back with the answer", async () => {
    await open();
    await c.inPage("Anonymous", "test", (p) => p.goto(`${app.origin}/open`));
    expect(await api("/window", { state: "Anonymous" })).toMatchObject({ status: 409, error: expect.stringContaining("Take it over first") });
    const request = await c.askPerson("Anonymous", "act", "Solve the puzzle");
    // Two clicks open one window.
    expect((await Promise.all([api("/window", { state: "Anonymous" }), api("/window", { state: "Anonymous" })])).map((r) => r.status)).toEqual([200, 200]);
    await (await c.personsPage("Anonymous")).click("text=Delete");
    await until(() => app.hits.some((h) => h.method === "DELETE"));
    expect(await api("/hand-back", { state: "Anonymous" })).toMatchObject({ status: 409, error: expect.stringContaining("answer the request") });
    await done(request.id);
    await until(() => anonymous().owner === "agent");
    expect(anonymous()).toMatchObject({ window: false });
    expect(anonymous().handedBack!.requests).toContain("DELETE /api/items/1 200");
    // An answer while the window is still opening does not leave the State in between.
    const second = await c.askPerson("Anonymous", "act", "Once more");
    const opening = api("/window", { state: "Anonymous" });
    await done(second.id);
    await opening;
    await until(() => anonymous().owner === "agent");
    expect(anonymous().window).toBe(false);
  }, 40_000);
});

describe("what the review of the window found", () => {
  const signedIn = async () => {
    await c.signIn("Sam");
    await atProvider();
    await done();
    await until(() => sam().owner === "agent");
  };
  const quit = async (state: string) => (await c.personsPage(state)).context().browser()!.close();

  it("hands back once, however often it is asked", async () => {
    await open();
    await api("/take-over", { state: "Anonymous" });
    const first = api("/hand-back", { state: "Anonymous" });
    await new Promise((r) => setTimeout(r, 150));
    const second = api("/hand-back", { state: "Anonymous" });
    let taken = false;
    const release = anonymous().release.bind(anonymous());
    let releases = 0;
    anonymous().release = () => {
      releases++;
      release();
      // Someone else takes it at once.
      if (!taken) {
        taken = true;
        void anonymous().take("engine");
      }
    };
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
    expect(releases).toBe(1);
    expect(anonymous().owner).toBe("engine");
    release();
  }, 20_000);

  it("hands a State back when its person quits the browser", async () => {
    await open();
    await signedIn();
    await api("/take-over", { state: "Sam" });
    await quit("Sam");
    await until(() => sam().owner === "agent");
    expect(sam()).toMatchObject({ window: false, session: "signed in" });
    expect(await c.send({ state: "Sam", method: "GET", url: "/api/me" })).toMatchObject({ status: 200 });
    // What the agent asked for stays open: the window can be shown again, or the request answered.
    await c.inPage("Anonymous", "test", (p) => p.goto(`${app.origin}/open`));
    const request = await c.askPerson("Anonymous", "act", "Solve the puzzle");
    await api("/window", { state: "Anonymous" });
    await quit("Anonymous");
    await new Promise((r) => setTimeout(r, 600));
    expect(c.people.open.map((r) => r.id)).toEqual([request.id]);
    expect(await api("/window", { state: "Anonymous" })).toMatchObject({ status: 200 });
    await done(request.id);
    await until(() => anonymous().owner === "agent");
  }, 40_000);

  it.runIf(hasDisplay())("goes on after the only browser was quit, as with --show-browser", async () => {
    await open("checkUrl: /api/me", { headless: false });
    await c.inPage("Anonymous", "test", (p) => p.goto(`${app.origin}/open`));
    await c.signIn("Sam");
    await quit("Sam");
    await until(() => sam().owner === "agent");
    expect(sam()).toMatchObject({ session: "failed", detail: "the person request was cancelled" });
    expect((await c.inPage("Anonymous", "test", (p) => p.goto(`${app.origin}/open`))).requests).toContain("GET /open 200");
  }, 30_000);

  it("keeps the State and its page when the window cannot be opened", async () => {
    await open();
    await c.inPage("Anonymous", "test", async (p) => {
      await p.goto(`${app.origin}/open`);
      await p.evaluate(() => (sessionStorage.step = "two"));
    });
    const real = StateBrowser.open;
    StateBrowser.open = async () => Promise.reject(new Error("no more windows"));
    try {
      expect(await api("/take-over", { state: "Anonymous" })).toMatchObject({ status: 409, error: expect.stringContaining("could not be opened") });
      // The first use of Sam's browser fails as well.
      await expect(c.send({ state: "Sam", method: "GET", url: "/api/me" })).rejects.toThrow("no more windows");
    } finally {
      StateBrowser.open = real;
    }
    expect(anonymous()).toMatchObject({ owner: "agent", window: false, lent: false });
    const { page } = await c.inPage("Anonymous", "test", (p) => p.goto(`${app.origin}/open`));
    expect(await page.textContent("#tab")).toBe("twotea");
    expect(await c.send({ state: "Sam", method: "GET", url: "/api/me" })).toMatchObject({ status: 401 });
  }, 30_000);

  it("sends and refuses no check while the run is paused", async () => {
    await open();
    await signedIn();
    await api("/take-over", { state: "Sam" });
    await api("/run", { action: "pause" });
    await api("/hand-back", { state: "Sam" });
    expect(c.policy.refusals.filter((r) => r.url.includes("/api/me"))).toEqual([]);
  }, 30_000);

  it("takes a State over although one of its tabs cannot be read", async () => {
    await open();
    await c.inPage("Anonymous", "test", async (p) => {
      await p.goto(`${app.origin}/sandboxed`);
    });
    expect(await api("/take-over", { state: "Anonymous" })).toMatchObject({ status: 200 });
    expect(log().some((l) => l.type === "storage-unread")).toBe(true);
  }, 20_000);

  it("names the hosts that were blocked before the person was asked again", async () => {
    await open();
    await c.signIn("Sam");
    await (await c.personsPage("Sam")).waitForSelector("[name=user]");
    const blocked = async () => ((await api("/state")) as unknown as Answer["state"]).requests[0]!.blocked;
    expect(await blocked()).toEqual(["cdn.test"]);
    const first = asked().id;
    await done(first);
    await until(() => c.people.open.some((r) => r.id !== first));
    expect(await blocked()).toEqual(["cdn.test"]);
  }, 20_000);
});

it("offers all of it on the web page", async () => {
  await open();
  const executablePath = process.env.WASMS_CONSTRUCTOR_CHROMIUM;
  const browser = await chromium.launch(executablePath ? { executablePath } : {});
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${http.port}/#token=${c.tokens.operator}`);
    const row = (name: string) => page.locator("#states tr", { hasText: name });
    await row("Sam").getByRole("button", { name: "Sign in" }).click();
    await page.getByText("Blocked in the window: cdn.test").waitFor();
    await page.locator("#requests").getByRole("button", { name: "Show the window" }).click();
    await atProvider();
    await page.getByRole("button", { name: "I am signed in" }).click();
    await until(() => sam().session === "signed in");
    await row("Anonymous").getByRole("button", { name: "Take over" }).click();
    await row("Anonymous").getByText("you, in its window").waitFor();
    expect(anonymous().owner).toBe("person");
    await row("Anonymous").getByRole("button", { name: "Hand back" }).click();
    await row("Anonymous").getByRole("button", { name: "Take over" }).waitFor();
    expect(anonymous().owner).toBe("agent");
  } finally {
    await browser.close();
  }
}, 40_000);
