// Limits for everything that a host gets, and leaving a host alone that says it gets too much.
import { existsSync, mkdtempSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { likeness } from "../src/approvals.js";
import { BackOff, retryAfter } from "../src/budget.js";
import { classify } from "../src/classify.js";
import { parseConfig } from "../src/config.js";
import { Policy } from "../src/policy.js";
import { Recorder } from "../src/recorder.js";
import { config, RULES, started, testServer, until } from "./app.js";

const HOST = "http://shop.test";
const configOf = (limits: string, scope = "") => parseConfig(`name: test\nscope: { targets: [{ origin: "${HOST}" }, { origin: "http://api.test" }]${scope} }\n${RULES}\nstates: [{ name: A }]\nlimits: ${limits}`);
const most = (times: number[], ms: number) => Math.max(0, ...times.map((t, i) => times.slice(i).filter((x) => x < t + ms).length));

describe("a limit for everything", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  const run = (limits: string) => {
    const policy = new Policy(configOf(limits), new Recorder(mkdtempSync(join(tmpdir(), "limits-"))));
    const sent: Array<{ at: number; kind: string; host: string }> = [];
    const refused: string[] = [];
    const go = (kind: "request" | "file" | "sign-in", origin = HOST) => {
      const url = new URL(origin);
      return policy.spend(classify({ method: "GET", url, headers: {}, body: Buffer.alloc(0) }), () => undefined, url, kind).then((why) => void (why ? refused.push(why) : sent.push({ at: Date.now(), kind, host: url.hostname })));
    };
    const times = (kind?: string) => sent.filter((s) => !kind || s.kind === kind).map((s) => s.at);
    return { policy, sent, refused, go, times };
  };

  it("loads a page with 50 files at 30 requests a minute, and lets other requests through", async () => {
    const { go, times, refused, policy } = run("{ hosts: { '*': { perSecond: 1, perMinute: 30 } } }");
    const files = Promise.all(Array.from({ length: 50 }, () => go("file")));
    // Something else every 10 seconds, for as long as the files take.
    for (let i = 0; i < 24; i++) {
      void go("request");
      await vi.advanceTimersByTimeAsync(10_000);
    }
    await files;
    expect(refused).toEqual([]);
    expect([times("file").length, times("request").length]).toEqual([50, 24]);
    expect([most(times(), 60_000) <= 30, most(times(), 1000)]).toEqual([true, 1]);
    // Not slower than it has to be: three minutes have room for 90.
    expect(times("file").at(-1)! - times()[0]!).toBeLessThan(180_000);
    expect(policy.used).toMatchObject({ files: 50, total: 24 });
  });

  it("lets a request go before the files that wait for the same second", async () => {
    const { go, sent } = run("{ all: { perSecond: 1 } }");
    for (let i = 0; i < 10; i++) void go("file");
    await vi.advanceTimersByTimeAsync(1500);
    void go("request");
    await vi.advanceTimersByTimeAsync(3000);
    expect(sent.slice(0, 4).map((s) => s.kind)).toEqual(["file", "file", "request", "file"]);
  });

  it("holds for each host by itself, and `all` for them together", async () => {
    const { go, sent, refused } = run("{ all: { perMinute: 10 }, hosts: { api.test: { perMinute: 2 }, '*': { perMinute: 6 } } }");
    for (let i = 0; i < 8; i++) for (const h of [HOST, "http://api.test", "http://cdn.test"]) void go("request", h);
    await vi.advanceTimersByTimeAsync(100);
    const count = (host: string) => sent.filter((s) => s.host === host).length;
    expect([sent.length, count("api.test"), count("shop.test") <= 6]).toEqual([10, 2, true]);
    expect(refused).toContain("limit of 2 requests a minute to api.test reached; try again in 61 seconds");
    expect(refused).toContain("limit of 10 requests a minute in all reached; try again in 61 seconds");
  });

  it("slows a sign-in host only if its limit names it, and never refuses there", async () => {
    const free = run("{ hosts: { '*': { perMinute: 1 } } }");
    for (let i = 0; i < 5; i++) void free.go("sign-in", "http://idp.test");
    await vi.advanceTimersByTimeAsync(10);
    expect(free.sent).toHaveLength(5);
    const named = new Policy(configOf("{ hosts: { idp.test: { perMinute: 1 } } }", ", signIn: [idp.test]"), new Recorder(mkdtempSync(join(tmpdir(), "limits-"))));
    const url = new URL("http://idp.test");
    const facts = classify({ method: "GET", url, headers: {}, body: Buffer.alloc(0) });
    let done = 0;
    for (let i = 0; i < 2; i++) void named.spend(facts, () => undefined, url, "sign-in").then((why) => void (why === undefined && done++));
    await vi.advanceTimersByTimeAsync(59_000);
    expect(done).toBe(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect([done, named.used.total]).toEqual([2, 0]);
  });

  it("doesn't hold up files of other hosts for a request that waits only for its own host", async () => {
    const { go, policy, times } = run("{ all: { perSecond: 5 }, hosts: { api.test: { perMinute: 1 } } }");
    policy.answered(new URL(HOST), 429, "15");
    void go("request", HOST);
    void go("request", "http://api.test");
    void go("request", "http://api.test");
    for (let i = 0; i < 10; i++) void go("file", "http://cdn.test");
    await vi.advanceTimersByTimeAsync(3500);
    expect(times("file")).toHaveLength(10);
  });

  it("refuses at a sign-in host that wants to be left alone for long, since a person waits there", async () => {
    const { go, policy, sent, refused } = run("{}");
    policy.answered(new URL("http://idp.test"), 429, "5");
    const soon = go("sign-in", "http://idp.test");
    await vi.advanceTimersByTimeAsync(5100);
    await soon;
    expect(sent).toHaveLength(1);
    policy.answered(new URL("http://idp.test"), 429, "120");
    await go("sign-in", "http://idp.test");
    expect(refused).toEqual(["limit of the application: idp.test answered 429 and is left alone; try again in 120 seconds"]);
  });

  it("notices a pause while a file waits", async () => {
    const { go, policy, refused } = run("{ all: { perMinute: 1 } }");
    void go("file");
    void go("file");
    await vi.advanceTimersByTimeAsync(5000);
    policy.paused = true;
    await vi.advanceTimersByTimeAsync(1100);
    expect(refused).toEqual(["the run is paused"]);
  });

  it("leaves a host alone after a 429, and no other", async () => {
    const { go, policy, sent, refused } = run("{}");
    policy.answered(new URL(HOST), 429, "15");
    void go("request");
    void go("request", "http://api.test");
    await vi.advanceTimersByTimeAsync(14_000);
    expect(sent.map((s) => s.host)).toEqual(["api.test"]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(sent.map((s) => s.host)).toEqual(["api.test", "shop.test"]);
    policy.answered(new URL(HOST), 429, "120");
    await go("request");
    expect(refused).toEqual(["limit of the application: shop.test answered 429 and is left alone; try again in 120 seconds"]);
    const off = run("{ backOff: false }");
    off.policy.answered(new URL(HOST), 429, "120");
    await off.go("request");
    expect(off.sent).toHaveLength(1);
  });
});

describe("writes that pages send when they are only opened", () => {
  const policy = new Policy(configOf("{ writes: 3 }"), new Recorder(mkdtempSync(join(tmpdir(), "limits-"))));
  const send = async (how: string, path: string, body: string, type = "application/json") => {
    const url = new URL(path, HOST);
    const classified = classify({ method: "POST", url, headers: { "content-type": type }, body: Buffer.from(body) });
    return policy.spend(classified, () => undefined, url, "request", policy.routineOf("A", how, classified, () => likeness("POST", url, Buffer.from(body), type)));
  };

  it("count once, and what follows a click counts each time", async () => {
    for (let id = 1; id < 20; id++) expect(await send("page", "/rpc", `{"jsonrpc":"2.0","method":"zabbix.status","params":{},"id":${id}}`)).toBeUndefined();
    expect(policy.used).toMatchObject({ total: 19, writes: 1 });
    // A click that sends the same counts too.
    await send("browser_click", "/rpc", '{"jsonrpc":"2.0","method":"zabbix.status","params":{},"id":20}');
    await send("browser_click", "/buy", '{"item":1}');
    expect(await send("browser_click", "/buy", '{"item":1}')).toBe("limit of 3 writes reached");
    expect(await send("page", "/rpc", '{"jsonrpc":"2.0","method":"zabbix.status","params":{},"id":99}')).toBeUndefined();
    // A person who clicks in the window.
    expect(await send("person", "/buy", '{"item":1}')).toBe("limit of 3 writes reached");
    expect(await send("person", "/buy", '{"item":1}')).toBe("limit of 3 writes reached");
  });
});

it("learns nothing from a write that was refused", async () => {
  const policy = new Policy(configOf("{ writes: 0 }"), new Recorder(mkdtempSync(join(tmpdir(), "limits-"))));
  const url = new URL("/news", HOST);
  const classified = classify({ method: "POST", url, headers: {}, body: Buffer.alloc(0) });
  const send = () => policy.spend(classified, () => undefined, url, "request", policy.routineOf("A", "page", classified, () => "news"));
  expect([await send(), await send()]).toEqual(["limit of 0 writes reached", "limit of 0 writes reached"]);
});

describe("Retry-After", () => {
  const now = Date.parse("2026-12-31T00:00:00Z");
  it.each([
    ["30", 30_000],
    ["0", 1000],
    ["Thu, 31 Dec 2026 00:02:00 GMT", 120_000],
    ["Wed, 30 Dec 2026 00:00:00 GMT", 1000],
    ["99999999", 3_600_000],
    ["-5", undefined],
    ["1.5", undefined],
    ["soon", undefined],
    ["", undefined],
    [undefined, undefined],
  ])("%s", (value, ms) => expect(retryAfter(value, now)).toBe(ms));

  it("without it, waits longer each time, and again from the start after a good answer", () => {
    const b = new BackOff();
    let at = 0;
    const next = (status: number) => {
      const wait = b.answered("h", status, undefined, at);
      at += (wait ?? 0) + 1;
      return wait;
    };
    expect([429, 429, 429, 200, 429].map(next)).toEqual([10_000, 20_000, 40_000, undefined, 10_000]);
    for (let i = 0; i < 10; i++) next(429);
    expect(next(429)).toBe(300_000);
  });

  it("takes three 503 in a row, or one that says for how long", () => {
    const b = new BackOff();
    expect([503, 503, 200, 503, 503, 503].map((s, i) => b.answered("h", s, undefined, i))).toEqual([undefined, undefined, undefined, undefined, undefined, 10_000]);
    expect(new BackOff().answered("h", 503, "7", 0)).toBe(7000);
  });

  it("counts 503 apart from 429", () => {
    const from = (...all: number[]) => {
      const b = new BackOff();
      let at = 0;
      return all.map((s) => {
        const wait = b.answered("h", s, undefined, at);
        at += (wait ?? 0) + 1;
        return wait;
      });
    };
    expect(from(503, 503, 429)).toEqual([undefined, undefined, 10_000]);
    expect(from(429, 503, 503, 503, 503)).toEqual([10_000, undefined, undefined, 20_000, 40_000]);
  });

  it("counts several that were on their way together as one", () => {
    const b = new BackOff();
    expect([1, 2, 3].map((t) => b.answered("h", 429, undefined, t))).toEqual([10_000, undefined, undefined]);
    // A good answer to an earlier request doesn't end the wait, and a longer one asked for counts.
    b.answered("h", 200, undefined, 4);
    b.answered("h", 429, "60", 5);
    expect(b.wait("h", 6)).toEqual({ ms: 59_999, status: 429 });
  });
});

describe("in the configuration", () => {
  it("a host that isn't in the scope is an error, unless pages may ask for others", () => {
    expect(() => configOf("{ hosts: { shop.tset: { perMinute: 5 } } }", ", unlistedAssets: refuse")).toThrow(/limits\.hosts\.shop\.tset: this host is not in the scope/);
    expect(() => configOf("{ hosts: { cdn.test: { perMinute: 5 } } }", ", unlistedAssets: ask")).not.toThrow();
    expect(configOf("{ hosts: { SHOP.test: { perMinute: 5 } } }").limits.hosts).toEqual({ "shop.test": { perMinute: 5 } });
    expect(() => configOf("{ all: {} }")).toThrow(/give perSecond, perMinute or both/);
  });
});

describe("in a run", () => {
  it("notices 429 from a sign-in host", async () => {
    const app = await testServer();
    const idp = createServer((_, response) => void response.writeHead(429, { "retry-after": "30" }).end("x"));
    await new Promise<void>((done) => idp.listen(0, "127.0.0.1", done));
    const login = `http://idp.test:${(idp.address() as AddressInfo).port}/login`;
    const c = await started(config(app, "", `states: [{ name: Alice, signIn: form, secret: alice, loginUrl: "${login}" }]`, `targets: [{ origin: "${app.origin}" }], localSignIn: [idp.test]`), { alice: { username: "alice", password: "x" } }, { lookup: async () => ["127.0.0.1"] });
    try {
      expect(await c.signIn("Alice")).toMatchObject({ ok: false });
      expect(c.policy.backOff.list()).toMatchObject([{ host: "idp.test", status: 429 }]);
    } finally {
      await c.stop();
      idp.closeAllConnections();
      idp.close();
      await app.close();
    }
  });

  it("forgets the files of a page that was left", async () => {
    const files = Array.from({ length: 30 }, (_, i) => `/f${i}.js`);
    const app = await testServer({ "/many": [200, "text/html", files.map((f) => `<script async src="${f}"></script>`).join("")], ...Object.fromEntries(files.map((f) => [f, [200, "text/javascript", "1"]])) });
    const c = await started(config(app, "limits: { all: { perSecond: 4 } }"));
    try {
      // Within one step, since a step waits for the files that a limit holds back.
      await c.inPage("Anonymous", "test", async (p) => {
        await p.goto(`${app.origin}/many`, { waitUntil: "commit" });
        await until(() => app.hits.some((h) => h.url.startsWith("/f")));
        await p.goto(`${app.origin}/blank`, { waitUntil: "load" });
      });
      await new Promise((r) => setTimeout(r, 1500));
      const before = app.hits.length;
      await new Promise((r) => setTimeout(r, 1500));
      expect(app.hits.length).toBe(before);
      expect(app.hits.filter((h) => h.url.startsWith("/f")).length).toBeLessThan(30);
      expect(c.policy.refusals).toEqual([]);
    } finally {
      await c.stop();
      await app.close();
    }
  });

  it("notices 429 from pages, scripts, direct requests and WebSockets of any State", async () => {
    let status = 429;
    const busy = createServer((request, response) => void response.writeHead(request.url === "/busy" ? status : 200, { "content-type": "text/plain", ...(request.url === "/busy" && { "retry-after": "2" }) }).end("x"));
    busy.on("upgrade", (_, socket) => void socket.end("HTTP/1.1 429 Too Many Requests\r\nRetry-After: 3\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"));
    await new Promise<void>((done) => busy.listen(0, "127.0.0.1", done));
    const origin = `http://127.0.0.1:${(busy.address() as AddressInfo).port}`;
    const c = await started(config({ origin } as never, "", "states: [{ name: One }, { name: Two }]"));
    const send = (state: string, path: string) => c.send({ state, method: "GET", url: path });
    try {
      expect(await send("One", "/busy")).toMatchObject({ status: 429 });
      expect(c.policy.backOff.list()).toMatchObject([{ host: "127.0.0.1", status: 429 }]);
      const at = Date.now();
      expect(await send("Two", "/ok")).toMatchObject({ status: 200 });
      expect(Date.now() - at).toBeGreaterThan(1500);
      status = 503;
      await c.inPage("One", "test", async (p) => void (await p.goto(origin)));
      await c.inPage("One", "test", async (p) => void (await p.evaluate(() => fetch("/busy").then((r) => r.status))));
      expect(c.policy.backOff.list()).toMatchObject([{ status: 503 }]);
      await until(() => !c.policy.backOff.list().length);
      await c.inPage("One", "test", async (p) => void (await p.evaluate((u) => new Promise((done) => (new WebSocket(u).onerror = done)), `${origin.replace("http", "ws")}/ws`)));
      expect(c.policy.backOff.list()).toMatchObject([{ status: 429, seconds: 3 }]);
    } finally {
      await c.stop();
      busy.closeAllConnections();
      busy.close();
    }
  });
});

describe("the captures folder", () => {
  it("is there from the start of a run, so that wasms mcp --captures can start before the first save", () => {
    const { folder } = new Recorder(join(mkdtempSync(join(tmpdir(), "wc-captures-")), "run"));
    expect(existsSync(join(folder, "captures"))).toBe(true);
    expect(statSync(join(folder, "captures")).mode & 0o777).toBe(0o700);
  });
});

describe("a page with more scripts than a second has room for", () => {
  const LIMITS = 'limits: { hosts: { "*": { perSecond: 1 } } }';
  /** The last script to run adds a link, as an application that draws itself does. */
  const pageWith = async (count: number, attribute: string) => {
    const hits: string[] = [];
    const server = createServer((q, r) => {
      hits.push(q.url!);
      if (q.url!.endsWith(".js")) return void r.writeHead(200, { "content-type": "text/javascript" }).end(`window.n = (window.n || 0) + 1; if (n === ${count}) { const a = document.createElement("a"); a.href = "/late"; a.textContent = "late"; document.body.append(a); }`);
      const scripts = q.url === "/" || q.url === "/other" ? Array.from({ length: count }, (_, i) => `<script ${attribute} src="${q.url === "/" ? "" : q.url}/${i}.js"></script>`) : [];
      r.writeHead(200, { "content-type": "text/html" }).end(`<head><title>Slow</title>${scripts.join("")}</head><body><a href="/first">first</a></body>`);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const scripts = () => new Set(hits.filter((h) => h.endsWith(".js"))).size;
    return { origin, scripts, config: parseConfig(`name: test\nscope: { targets: [{ origin: "${origin}" }] }\n${RULES}\nstates: [{ name: A }]\n${LIMITS}`), close: () => server.close() };
  };

  it.each(["defer", "async"])("is waited for by a crawl, with scripts marked %s", async (attribute) => {
    const site = await pageWith(10, attribute);
    const c = await started(site.config);
    try {
      const r = await c.crawl("A", 10);
      expect(r.pages.map((p) => [p.url, p.status])).toEqual(["/", "/first", "/late"].map((p) => [`${site.origin}${p}`, 200]));
      expect([r.notOpened, r.waiting, site.scripts()]).toEqual([[], 0, 10]);
    } finally {
      await c.stop();
      site.close();
    }
  });

  it("is waited for by a sign-in, whose form the last script draws", async () => {
    const posted: string[] = [];
    const server = createServer((q, r) => {
      if (q.method === "POST") return void q.on("data", (d) => posted.push(String(d))).on("end", () => r.writeHead(303, { location: "/home", "set-cookie": "sid=1; Path=/" }).end());
      if (q.url!.endsWith(".js")) return void r.writeHead(200, { "content-type": "text/javascript" }).end(`window.n = (window.n || 0) + 1; if (n === 13) document.body.innerHTML = '<form method="post" action="/login"><input name="username"><input name="password" type="password"><button>Sign in</button></form>';`);
      const scripts = q.url === "/login" ? Array.from({ length: 13 }, (_, i) => `<script defer src="/${i}.js"></script>`) : [];
      r.writeHead(200, { "content-type": "text/html" }).end(`<head><title>Slow</title>${scripts.join("")}</head><body>${q.url}</body>`);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    // Thirteen scripts at one a second take longer than the ten seconds that a form has to appear.
    const c = await started(parseConfig(`name: test\nscope: { targets: [{ origin: "${origin}" }] }\n${RULES}\nstates: [{ name: A, signIn: form, secret: a, loginUrl: /login }]\n${LIMITS}`), { a: { username: "alice", password: "pw" } });
    try {
      expect(await c.signIn("A")).toMatchObject({ ok: true });
      expect(posted).toEqual(["username=alice&password=pw"]);
    } finally {
      await c.stop();
      server.close();
    }
  }, 60_000);

  it("is waited for by a sign-in whose form is there before the script that sends it", async () => {
    const posted: string[] = [];
    const server = createServer((q, r) => {
      if (q.method === "POST") return void q.on("data", () => {}).on("end", () => (posted.push(q.url!), q.url === "/api/signin" ? r.writeHead(200, { "set-cookie": "sid=1; Path=/" }).end("{}") : r.writeHead(400).end("no")));
      // The handler is in the last of three scripts, which the limit holds back for two seconds.
      if (q.url!.endsWith(".js")) return void r.writeHead(200, { "content-type": "text/javascript" }).end(q.url === "/2.js" ? `document.forms[0].addEventListener("submit", (e) => { e.preventDefault(); fetch("/api/signin", { method: "POST", body: "{}" }).then(() => (location.href = "/home")); });` : "");
      const form = q.url === "/login" ? `<form method="post" action="/login"><input name="username"><input name="password" type="password"><button>Sign in</button></form>${[0, 1, 2].map((i) => `<script defer src="/${i}.js"></script>`).join("")}` : "";
      r.writeHead(200, { "content-type": "text/html" }).end(`<head><title>Early</title></head><body>${form}</body>`);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const c = await started(parseConfig(`name: test\nscope: { targets: [{ origin: "${origin}" }] }\n${RULES}\nstates: [{ name: A, signIn: form, secret: a, loginUrl: /login }]\n${LIMITS}`), { a: { username: "alice", password: "pw" } });
    try {
      expect(await c.signIn("A")).toMatchObject({ ok: true });
      expect(posted).toEqual(["/api/signin"]);
    } finally {
      await c.stop();
      server.close();
    }
  }, 60_000);

  it("is waited for by a sign-in whose form the scripts take over after the document is ready", async () => {
    const posted: string[] = [];
    const server = createServer((q, r) => {
      if (q.method === "POST") return void q.on("data", (d) => posted.push(String(d))).on("end", () => (posted.at(-1) === '{"username":"alice","password":"pw"}' ? r.writeHead(200, { "set-cookie": "sid=1; Path=/" }).end("{}") : r.writeHead(401).end("{}")));
      // As an application that the server draws and that loads its parts afterwards: the part empties the fields and handles the form.
      if (q.url === "/late.js")
        return void setTimeout(
          () =>
            r.writeHead(200, { "content-type": "text/javascript" }).end(
              `const [u, p] = document.querySelectorAll("input"); u.value = p.value = ""; document.forms[0].addEventListener("submit", (e) => { e.preventDefault(); fetch("/api/signin", { method: "POST", body: JSON.stringify({ username: u.value, password: p.value }) }).then((a) => a.ok && (location.href = "/home")); });`,
            ),
          1500,
        );
      const form = q.url === "/login" ? `<form method="post" action="/login"><input name="username"><input name="password" type="password"><button>Sign in</button></form><script>import("/late.js")</script>` : "";
      r.writeHead(200, { "content-type": "text/html" }).end(`<head><title>Drawn twice</title></head><body>${form}</body>`);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const c = await started(parseConfig(`name: test\nscope: { targets: [{ origin: "${origin}" }] }\n${RULES}\nstates: [{ name: A, signIn: form, secret: a, loginUrl: /login }]`), { a: { username: "alice", password: "pw" } });
    try {
      expect(await c.signIn("A")).toMatchObject({ ok: true });
      expect(posted).toEqual(['{"username":"alice","password":"pw"}']);
    } finally {
      await c.stop();
      server.close();
    }
  }, 60_000);

  it("is opened again by the next crawl when one call is too short, without asking for its scripts twice", async () => {
    const site = await pageWith(12, "defer");
    const c = await started(site.config, {}, { crawlFor: 12_000 });
    try {
      const first = await c.crawl("A", 10);
      expect(first).toMatchObject({ pages: [], waiting: 1, fresh: 1, notOpened: [{ url: `${site.origin}/`, why: expect.stringMatching(/^still loading, because \d+ of its requests wait for the limits/) }] });
      const before = site.scripts();
      expect(before).toBeGreaterThan(4);
      const second = await c.crawl("A", 1);
      expect(second.pages).toMatchObject([{ url: `${site.origin}/`, status: 200 }]);
      expect([second.waiting, site.scripts()]).toEqual([2, 12]);
    } finally {
      await c.stop();
      site.close();
    }
  });

  it("is not forgotten when another page that is named meanwhile loads as slowly", async () => {
    const site = await pageWith(30, "defer");
    const c = await started(site.config, {}, { crawlFor: 9000 });
    const loading = (path: string) => ({ pages: [], notOpened: [{ url: `${site.origin}${path}`, why: expect.stringContaining("still loading") }] });
    try {
      expect(await c.crawl("A", 10)).toMatchObject({ ...loading("/"), waiting: 1 });
      expect(await c.crawl("A", 10, "/other")).toMatchObject({ ...loading("/other"), waiting: 2, fresh: 2 });
      // Named again, it is the same page and not one more.
      expect(await c.crawl("A", 10, "/")).toMatchObject({ ...loading("/"), waiting: 2 });
    } finally {
      await c.stop();
      site.close();
    }
  });
});
