// What a real application needs: a public address, a name to be known by, files that do not use up the limits, and routes behind `#`.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { StaticCache } from "../src/cache.js";
import { parseConfig } from "../src/config.js";
import type { Constructor } from "../src/constructor.js";
import { config, RULES, started, testServer, until, type TestServer } from "./app.js";

const PUBLIC = "93.184.215.14";
/** Nothing here may reach the internet, so a connection to the public address ends at the test application. */
const dialled: string[] = [];
vi.mock("node:net", async (original) => {
  const net = await original<typeof import("node:net")>();
  const connect = (...args: Parameters<typeof net.connect>) => {
    const [to] = args as unknown[] as [{ host?: string; port: number } | number];
    if (typeof to !== "object" || to.host !== PUBLIC) return net.connect(...args);
    dialled.push(to.host);
    return net.connect({ ...to, host: "127.0.0.1" });
  };
  return { ...net, connect };
});

const html = (body: string): [number, string, string] => [200, "text/html", `<!doctype html><title>t</title><body>${body}</body>`];
const js = (body: string): [number, string, string] => [200, "text/javascript", body];
const OVERLAY = '<div id="greeting" style="position:fixed;inset:0;background:#0008">Welcome!</div>';
const COVERED = `<meta charset="utf-8"><form method="post" action="/login"><input name="username"><input name="password" type="password"><button>Sign in</button></form>${OVERLAY}`;
const SPA = `
const show = () => {
  const route = location.hash.slice(1) || "/home";
  document.getElementById("view").textContent = "route " + route;
  document.getElementById("nav").innerHTML = route.startsWith("/home") ? '<a href="#/orders">o</a><a href="#top">t</a><a href="#/orders/1">1</a><a href="#/logout">out</a><a href="#//logout">2</a><a href="#//evil.test/logout">3</a><a href="#/%5Clogout">4</a><a href="#/x/../logout">5</a>' : "";
  if (route === "/orders") fetch("/api/orders-of-route");
  if (route === "/logout") fetch("/api/left");
};
addEventListener("hashchange", show); show();
const routes = [{ path: "orders", component: A }, { path: "administration", component: B }];
function A() {} function B() {}`;

let app: TestServer;
beforeAll(async () => {
  app = await testServer({
    "/with-file": html(COVERED + '<script src="/a.js"></script>'),
    "/mapped": html('<script src="/mapped.js"></script>'),
    "/mapped.js": js("let a = 1;\n//# sourceMappingURL=/maps/1"),
    "/maps/1": [200, "application/json", '{"version":3,"sources":[],"mappings":""}'],
    "/page": html('<script src="/a.js"></script><img src="/i.png"><img src="/i.svg">'),
    "/a.js": js("fetch('/api/from-page')"),
    "/i.png": [200, "image/png", "png"],
    "/i.svg": [200, "image/svg+xml", "<svg xmlns='http://www.w3.org/2000/svg'/>"],
    // What a single-page application does: it fetches its other parts ahead, with links and with a service worker.
    "/ahead": html('<link rel="prefetch" href="/later.js"><link rel="prefetch" href="/api/later"><script>navigator.serviceWorker?.register("/sw.js")</script>'),
    "/later.js": js("1"),
    "/api/later": [200, "application/json", "{}"],
    "/sw.js": js("addEventListener('install', (e) => e.waitUntil(fetch('/precached.js')))"),
    "/precached.js": js("2"),
    "/covered": html(COVERED),
    // Without a character set the browser sends another password than the right one.
    "/garbled": html(COVERED.replace('<meta charset="utf-8">', "")),
    "/spa": html('<nav id="nav"></nav><p id="view"></p><script src="/spa.js"></script>'),
    "/spa.js": js(SPA),
  });
});
afterAll(() => app.close());
const hits = (path: string) => app.hits.filter((h) => h.url === path);
const open = (c: Constructor, path: string, state = "Anonymous") => c.inPage(state, "test", async (p) => void (await p.goto(path.startsWith("http") ? path : app.origin + path, { waitUntil: "networkidle" })));

describe("a target on the internet", () => {
  const at = (origin: string, more = "") => config(app, "", undefined, `targets: [{ origin: "${origin}"${more} }]`);
  const lookup = async (h: string) => (h === "shop.test" ? [PUBLIC] : h === "inside.test" ? ["127.0.0.1"] : h === "mixed.test" ? ["169.254.169.254", PUBLIC] : h === "metadata.test" ? ["169.254.169.254"] : []);

  it.each([
    ["a public name without the setting", "http://shop.test", "", "add `public: true`"],
    ["a public address without the setting", `http://${PUBLIC}`, "", "add `public: true`"],
    ["a name inside this network with it", "http://inside.test", ", public: true", "is not on the internet"],
    ["an address that is neither", "http://metadata.test", "", "never connected to"],
    ["a public address behind another", "http://mixed.test", "", `(${PUBLIC})`],
  ])("does not start with %s", async (_, origin, more, why) => {
    await expect(started(at(origin, more), {}, { lookup })).rejects.toThrow(why);
  });

  it("is reached at its public address, and not when its name leads into this network", async () => {
    const names = { "shop.test": [PUBLIC] };
    const c = await started(at(`http://shop.test:${app.port}`, ", public: true"), {}, { lookup: async (h) => names[h as "shop.test"] ?? [] });
    try {
      const url = `http://shop.test:${app.port}`;
      expect(await c.send({ state: "Anonymous", method: "GET", url: `${url}/api/public` })).toMatchObject({ status: 200 });
      expect(dialled).toContain(PUBLIC);
      // A browser does not say what a file is for on plain HTTP, so its name decides.
      await open(c, `${url}/page`);
      await open(c, `${url}/page`);
      expect(hits("/a.js")).toHaveLength(1);
      names["shop.test"] = ["127.0.0.1"];
      expect(await c.send({ state: "Anonymous", method: "GET", url: `${url}/api/rebound` })).toMatchObject({ status: 502 });
      expect(hits("/api/rebound")).toEqual([]);
    } finally {
      await c.stop();
    }
  });
});

describe("saying whose requests these are", () => {
  it("adds the headers to every request to a target, and to no other", async () => {
    const files = await testServer({ "/logo.png": [200, "image/png", "png"] });
    app.hits.length = 0;
    const c = await started(config(app, 'identify: { headers: { X-Bug-Bounty: "tester 7" }, userAgent: "bounty/7" }', undefined, `targets: [{ origin: "${app.origin}" }], assets: [files.test]`), {}, { lookup: async () => [PUBLIC] });
    try {
      await open(c, "/page");
      await c.inPage("Anonymous", "test", async (p) => {
        await p.evaluate(() => fetch("/api/own", { headers: { "x-bug-bounty": "someone else" } }));
        await p.evaluate((u) => new Promise((done) => { const s = new WebSocket(u); s.onmessage = done; }), `ws://127.0.0.1:${app.port}/ws`);
        await p.evaluate((u) => new Promise((done) => { const i = new Image(); i.onload = i.onerror = done; i.src = u; }), `http://files.test:${files.port}/logo.png`);
      });
      await c.send({ state: "Anonymous", method: "GET", url: "/api/direct" });
      expect(app.hits.map((h) => h.url)).toEqual(expect.arrayContaining(["/page", "/a.js", "/api/own", "/ws", "/api/direct"]));
      for (const h of app.hits) expect(h.headers, h.url).toMatchObject({ "x-bug-bounty": "tester 7", "user-agent": expect.stringMatching(/^Mozilla.* bounty\/7$/) });
      for (const h of files.hits) expect(JSON.stringify(h.headers)).not.toMatch(/bounty/i);
    } finally {
      await c.stop();
      await files.close();
    }
  });

  it.each(["Cookie", "authorization", "Host", "User-Agent", "Content-Type", "bad name"])("does not take %s", (name) => {
    expect(() => config(app, `identify: { headers: { "${name}": x } }`)).toThrow();
  });
  it("does not take a line break", () => expect(() => config(app, 'identify: { headers: { X-A: "a\\nb" } }')).toThrow());
});

describe("limits", () => {
  it("does not count the files of a page, and does not ask for them again", async () => {
    app.hits.length = 0;
    const c = await started(config(app, "limits: { total: 5 }", "states: [{ name: Anonymous }, { name: Other }]"));
    try {
      await open(c, "/page");
      await open(c, "/page");
      expect(c.policy.used).toMatchObject({ total: 4, writes: 0 }); // two pages, each with one call
      expect(c.policy.used.cached).toBeGreaterThanOrEqual(3);
      expect([hits("/a.js"), hits("/i.png"), hits("/api/from-page")].map((h) => h.length)).toEqual([1, 1, 2]);
      // What another State gets may differ.
      await open(c, "/page", "Other");
      expect(hits("/a.js")).toHaveLength(2);
      expect(c.recorder.scriptIndex().find((s) => s.url.endsWith("/a.js"))!.states.sort()).toEqual(["Anonymous", "Other"]);
      // The agent asked for this one, so it counts, and the limit has been reached.
      expect(await c.send({ state: "Other", method: "GET", url: "/a.js" })).toMatchObject({ refused: "limit of 5 requests reached" });
      c.policy.used.total = 0;
      expect(await c.send({ state: "Anonymous", method: "GET", url: "/a.js" })).toMatchObject({ status: 200 });
      expect(hits("/a.js")).toHaveLength(3);
    } finally {
      await c.stop();
    }
  });

  it("does not count a file that a page fetches ahead, and starts no service worker", async () => {
    app.hits.length = 0;
    const c = await started(config(app, "limits: { total: 5 }"));
    try {
      const { requests } = await open(c, "/ahead");
      await until(() => hits("/api/later").length === 1);
      // The page and what it fetched ahead that is no file. The file counts as one that a page loads.
      expect(c.policy.used).toMatchObject({ total: 2 });
      expect(hits("/later.js")).toHaveLength(1);
      expect([hits("/sw.js"), hits("/precached.js")].map((h) => h.length)).toEqual([0, 0]);
      expect(requests.join()).not.toContain("later.js");
      // The request to the application is in the answers of tools, with its status. The file is not.
      await until(() => c.recorder.recent.some((r) => r.line === "GET /api/later 200"));
      expect(c.recorder.recent.map((r) => r.line).join()).not.toContain("later.js");
    } finally {
      await c.stop();
    }
    // An application that needs its service worker can have it, and then what that fetches counts.
    app.hits.length = 0;
    const allowed = await started(config(app, "serviceWorkers: true"));
    try {
      await open(allowed, "/ahead");
      await until(() => hits("/precached.js").length === 1);
    } finally {
      await allowed.stop();
    }
  });

  it("sends the files again when the cache is off, and none while paused", async () => {
    app.hits.length = 0;
    const c = await started(config(app, "cache: false"));
    try {
      await open(c, "/page");
      await open(c, "/page");
      expect(hits("/a.js")).toHaveLength(2);
      c.policy.paused = true;
      await open(c, "/page").catch(() => {});
      expect(hits("/a.js")).toHaveLength(2);
    } finally {
      await c.stop();
    }
  });

  it("spreads requests over the seconds", async () => {
    const c = await started(config(app, "limits: { perSecond: 3 }"));
    try {
      const at = Date.now();
      const all = await Promise.all(Array.from({ length: 7 }, (_, i) => c.send({ state: "Anonymous", method: "GET", url: `/api/n${i}` })));
      expect(all.every((r) => "status" in r && r.status === 200)).toBe(true);
      expect(Date.now() - at).toBeGreaterThan(1900);
    } finally {
      await c.stop();
    }
  });

  it("does not count what analyze reads, whatever its name", async () => {
    app.hits.length = 0;
    const c = await started(config(app));
    try {
      await open(c, "/mapped");
      const { total } = c.policy.used;
      await c.analyze("Anonymous");
      expect([hits("/maps/1").length, c.policy.used.total]).toEqual([1, total]);
    } finally {
      await c.stop();
    }
  });

  it("slows files down when it is told to, and refuses none", async () => {
    const images = Array.from({ length: 7 }, (_, i) => `/pic${i}.png`);
    const gallery = await testServer({ "/": html(images.map((i) => `<img src="${i}">`).join("")), ...Object.fromEntries(images.map((i) => [i, [200, "image/png", "x"]])) });
    const c = await started(config(gallery, "limits: { filesPerSecond: 3 }"));
    try {
      const at = Date.now();
      await c.inPage("Anonymous", "test", async (p) => void (await p.goto(gallery.origin, { waitUntil: "load" })));
      expect(Date.now() - at).toBeGreaterThan(1900);
      expect(gallery.hits.filter((h) => h.url.includes("pic"))).toHaveLength(7);
      expect(c.policy.used.total).toBe(1);
    } finally {
      await c.stop();
      await gallery.close();
    }
  });
});

describe("what is kept", () => {
  it("is not an answer that was on its way when the session ended", async () => {
    let asked = 0;
    let answer!: () => void;
    const slow = createServer((request, response) => {
      if (request.url !== "/slow.js") return void response.writeHead(200, { "content-type": "text/html" }).end('<script src="/slow.js"></script>');
      asked++;
      const send = () => void response.writeHead(200, { "content-type": "text/javascript" }).end("1");
      if (asked > 1) send();
      else answer = send;
    });
    await new Promise<void>((done) => slow.listen(0, "127.0.0.1", done));
    const origin = `http://127.0.0.1:${(slow.address() as AddressInfo).port}`;
    const c = await started(config(app, "", undefined, `targets: [{ origin: "${origin}" }]`));
    try {
      const first = open(c, origin);
      await until(() => asked === 1);
      c.sessions[0]!.clear();
      answer();
      await first;
      await open(c, origin);
      expect(asked).toBe(2);
    } finally {
      await c.stop();
      slow.closeAllConnections();
      slow.close();
    }
  });


  const kept = (path: string, headers: Record<string, string>, status = 200) => {
    const cache = new StaticCache();
    const url = new URL(path, "http://a.test");
    const key = cache.key(url, {})!;
    cache.put(key, url, status, headers, Buffer.from("x"));
    return cache.get(key) !== undefined;
  };
  it.each<[string, string, Record<string, string>, boolean, number?]>([
    ["a script", "/a.js", { "content-type": "text/javascript" }, true],
    ["a script with the time to check it again", "/a.js", { "cache-control": "public, max-age=0" }, true],
    ["a picture without a file name", "/captcha", { "content-type": "image/png" }, false],
    ["the same when it lasts", "/avatar", { "cache-control": "max-age=60" }, true],
    ["what must not be stored", "/a.png", { "cache-control": "No-Store" }, false],
    ["what depends on the session", "/a.js", { vary: "Accept-Encoding, Cookie" }, false],
    ["what sets a cookie", "/a.js", { "set-cookie": "a=1" }, false],
    ["the page of a single-page application", "/a.js", { "content-type": "text/html" }, false],
    ["an error", "/a.js", {}, false, 404],
  ])("%s", (_, path, headers, expected, status) => expect(kept(path, headers, status)).toBe(expected));

  it("lets go of the oldest when it is full", () => {
    const cache = new StaticCache(100);
    for (let i = 0; i < 6; i++) cache.put(`k${i}`, new URL(`http://a/${i}.js`), 200, {}, Buffer.alloc(24));
    expect([0, 1, 2, 5].map((i) => cache.get(`k${i}`) !== undefined)).toEqual([false, false, true, true]);
  });
});

describe("signing in", () => {
  const form = (path: string) => `states: [{ name: Alice, signIn: form, secret: alice, loginUrl: "${path}" }]`;
  const secrets = { alice: { username: "alice", password: "alice pässword&1" } };

  it("uses a button that something lies over, and leaves that where it is", async () => {
    const c = await started(config(app, "", form("/covered")), secrets);
    try {
      expect(await c.signIn("Alice")).toMatchObject({ done: true, ok: true });
      expect(await c.send({ state: "Alice", method: "GET", url: "/api/me" })).toMatchObject({ status: 200 });
    } finally {
      await c.stop();
    }
  }, 40_000);

  it.each([
    ["the moment between two pages", "/covered", "not-it-at-all", "the login form is still there"],
    ["the page of a refusal", "/garbled", secrets.alice.password, "refused the request of the login form. Refused meanwhile: no identity changes"],
  ])("does not take %s for the end of the form", async (_, path, password, why) => {
    const c = await started(config(app, "", form(path)), { alice: { username: "alice", password } });
    try {
      expect(await c.signIn("Alice")).toMatchObject({ done: true, ok: false, detail: expect.stringContaining(why) });
    } finally {
      await c.stop();
    }
  }, 40_000);

  it.each([
    ["an error page", "", 500, false],
    ["an error page that checkUrl does not vouch for", ", checkUrl: /api/me", 500, false],
    ["a landing page with an error status that checkUrl vouches for", ", checkUrl: /ok", 404, true],
  ])("goes by the status of %s, which has no login form", async (_, check, status, ok) => {
    const shop = await testServer({
      "/broken": html('<form method="post" action="/oops"><input name="username"><input name="password" type="password"><button>Sign in</button></form>'),
      "/oops": [status, "text/html", "<p>Something went wrong.</p>"],
    });
    const c = await started(config(shop, "", `states: [{ name: Alice, signIn: form, secret: alice, loginUrl: /broken, loginRequests: "^/oops$"${check} }]`), secrets);
    try {
      expect(await c.signIn("Alice")).toMatchObject({ done: true, ok, detail: ok ? "" : expect.stringContaining(`has the status ${status}`) });
    } finally {
      await c.stop();
      await shop.close();
    }
  }, 40_000);

  it("takes no notice when the page after the login is refused something at its own address", async () => {
    const shop = await testServer({ "/": html("<script>fetch('/', { method: 'DELETE' })</script>") });
    const c = await started(config(shop, "", form("/login")), secrets);
    try {
      expect(await c.signIn("Alice")).toMatchObject({ done: true, ok: true });
      expect(c.policy.refusals).toContainEqual(expect.objectContaining({ method: "DELETE", url: `${shop.origin}/` }));
    } finally {
      await c.stop();
      await shop.close();
    }
  }, 40_000);

  it("asks again for the files it received before the login", async () => {
    app.hits.length = 0;
    const c = await started(config(app, "", form("/with-file")), secrets);
    try {
      expect(await c.signIn("Alice")).toMatchObject({ ok: true });
      await open(c, "/page", "Alice");
      await open(c, "/page", "Alice");
      expect(hits("/a.js")).toHaveLength(2);
    } finally {
      await c.stop();
    }
  }, 40_000);

  it("says what was refused when it fails", async () => {
    const strict = RULES.replace("rules:\n", 'rules:\n  - { name: no pictures, match: { path: "[.]png$" }, then: refuse }\n');
    const c = await started(parseConfig(`name: t\nscope: { targets: [{ origin: "${app.origin}" }] }\n${strict}\n${form("/page")}`), secrets);
    try {
      const result = await c.signIn("Alice");
      expect(result).toMatchObject({ done: true, ok: false, detail: expect.stringContaining("Refused meanwhile: no pictures") });
    } finally {
      await c.stop();
    }
  }, 40_000);
});

describe("routes behind #", () => {
  it("opens each as a page of its own, but not one that signs out", async () => {
    app.hits.length = 0;
    let c = await started(config(app));
    try {
      const { pages, notOpened } = await c.crawl("Anonymous", 10, "/spa#/home");
      const route = (u: string) => u.slice(app.origin.length);
      expect(pages.map((p) => route(p.url))).toEqual(expect.arrayContaining(["/spa#/home", "/spa#/orders", "/spa#/orders/1"]));
      expect(pages[0]!.status).toBe(200);
      // Nothing was loaded when only the route changed.
      expect(pages.find((p) => p.url.endsWith("#/orders"))!.status).toBe(0);
      expect(notOpened.map((n) => `${route(n.url)} ${n.why}`).sort()).toEqual(["/spa#//evil.test/logout", "/spa#//logout", "/spa#/%5Clogout", "/spa#/logout", "/spa#/x/../logout"].map((r) => `${r} keep sessions alive`).sort());
      expect([hits("/api/orders-of-route").length, hits("/api/left").length]).toEqual([1, 0]);
      await c.analyze("Anonymous");
      const leads = Object.fromEntries(c.leads.all.filter((l) => l.kind === "page").map((l) => [route(l.url), l.status]));
      expect(leads).toMatchObject({ "/spa#/orders": "confirmed", "/spa#/administration": "open" });
      expect(leads).not.toHaveProperty("/administration");
      // The next crawl goes to the routes that only the scripts name.
      expect((await c.crawl("Anonymous", 10)).pages.map((p) => route(p.url))).toContain("/spa#/administration");
      expect(c.leads.all.find((l) => l.url.endsWith("#/administration"))).toMatchObject({ status: "confirmed" });
      // The next run has seen no page yet, and must not take the routes for paths.
      const { folder } = c;
      await c.stop();
      c = await started(config(app), {}, {}, folder);
      const before = c.leads.all.length;
      await c.analyze("Anonymous");
      expect(c.leads.all.filter((l) => l.kind === "page" && !l.url.includes("#")).map((l) => l.url)).not.toContain(`${app.origin}/administration`);
      expect(c.leads.all).toHaveLength(before);
    } finally {
      await c.stop();
    }
  }, 40_000);
});
