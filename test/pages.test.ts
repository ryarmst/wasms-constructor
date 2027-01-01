// An application that answers with pages: forms, a session before the sign-in, tokens against forged requests, and lists that can be sorted.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Analysis } from "../src/analysis.js";
import { goTo } from "../src/browser.js";
import type { Constructor } from "../src/constructor.js";
import { addToken, cookieHeader, crlf, hasToken, pageToken } from "../src/csrf.js";
import { config, started, type TestServer } from "./app.js";

interface Hit {
  method: string;
  url: string;
  body: string;
  headers: Record<string, unknown>;
}
const hits: Hit[] = [];
let release: (() => void) | undefined;
const sessions = new Map<string, { user?: string; token: string }>();
let server: Server;
let origin: string;
let c: Constructor;

const list = ["name", "price", "date", "size"].flatMap((s) => ["asc", "desc"].flatMap((d) => [`sort=${s}&dir=${d}`, `sort=${s}&dir=${d}&open=1`, `sort=${s}&dir=${d}&mine=1`, `sort=${s}&dir=${d}&mine=1&open=1`]));

beforeAll(async () => {
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (d) => chunks.push(d));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("latin1");
      const { method = "", url = "", headers } = request;
      hits.push({ method, url, body, headers });
      let id = /_app=(\w+)/.exec(headers.cookie ?? "")?.[1] ?? "";
      const cookie: Record<string, string> = {};
      const fresh = () => {
        id = randomBytes(6).toString("hex");
        sessions.set(id, { token: randomBytes(8).toString("base64") });
        cookie["set-cookie"] = `_app=${id}; Path=/; HttpOnly; SameSite=Lax`;
      };
      if (!sessions.has(id)) fresh();
      const session = sessions.get(id)!;
      const path = url.split("?")[0]!;
      const answer = (status: number, text: string, more: Record<string, string> = {}) => void response.writeHead(status, { "content-type": "text/html; charset=utf-8", ...cookie, ...more }).end(text);
      const page = (inner: string) => answer(200, `<!doctype html><html><head><meta name="csrf-param" content="authenticity_token" /><meta name="csrf-token" content="${session.token}" /><title>${path}</title></head><body>${inner}</body></html>`);
      if (method !== "GET") {
        const form = new URLSearchParams(body);
        if (headers["x-csrf-token"] !== session.token && form.get("authenticity_token") !== session.token && !body.includes(session.token)) {
          sessions.delete(id);
          fresh();
          return answer(422, "Invalid form authenticity token.");
        }
        if (path === "/login") {
          fresh();
          sessions.get(id)!.user = form.get("username")!;
          return answer(302, "", { location: "/" });
        }
        return answer(302, "", { location: "/" });
      }
      if (path === "/login") return page(`<form method="post" action="/login"><input type="hidden" name="authenticity_token" value="${session.token}"><label>User <input name="username"></label><label>Password <input name="password" type="password"></label><button>Sign in</button></form>`);
      if (path === "/me") return session.user ? page(session.user) : answer(302, "", { location: "/login" });
      if (path === "/export") return answer(200, "a,b", { "content-type": "application/octet-stream", "content-disposition": "attachment; filename=x.csv" });
      if (path === "/") return page(`<a href="/export">Export</a><a href="/gone">Gone</a><a href="/gone/2">Gone</a><a href="/gone/3">Gone</a><a href="/after">After</a><a href="/logout">Leave</a><a href="/list">List</a>${["orders", "users", "reports", "files"].map((a) => `<a href="/index.php?action=${a}">${a}</a>`).join("")}<a href="/last">Last</a>`);
      if (path === "/slow") return void (release = () => page("slow"));
      if (path.startsWith("/gone")) return void response.writeHead(404, cookie).end();
      if (path === "/list") return page(list.map((q) => `<a href="/list?${q}">x</a>`).join(""));
      if (path === "/last") return page(`<form method="post" action="/posts/7"><input type="hidden" name="_method" value="patch"><input type="hidden" name="authenticity_token" value="x"><input name="title"></form><form method="post" action="/posts/7"><input type="hidden" name="_method" value="delete"><button>x</button></form><form method="post" action="/posts"><input name="title"></form><a data-method="delete" data-confirm="Sure?" href="/links/7">Delete</a><a data-method="put" data-remote="true" href="/links/7?done=1">Done</a><a data-method="get" data-remote="true" href="/links/new">New</a><a data-turbo-method="patch" href="/links/7/move">Move</a><button hx-post="/links/7/like">Like</button><select name="by" data-remote="true" data-method="post" data-url="/links/sort"></select>`);
      return page("page");
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  c = await started(config({ origin } as TestServer, "", "states: [{ name: Anonymous }, { name: Max, signIn: form, secret: max, checkUrl: /me }]"), { max: { username: "max", password: "pw-of-max" } });
});
afterAll(async () => {
  await c?.stop();
  server?.closeAllConnections();
  await new Promise((done) => server?.close(done));
});
beforeEach(() => void (hits.length = 0));

const FORM = { "Content-Type": "application/x-www-form-urlencoded" };
const writes = () => hits.filter((h) => h.method !== "GET");

describe("a crawl", () => {
  it("opens what is new first, and comes to an end although a list can be sorted in many ways", async () => {
    const { pages, waiting } = await c.crawl("Anonymous", 200);
    const paths = pages.map((p) => p.url.slice(origin.length));
    expect(waiting).toBe(0);
    // Every page of index.php, since its parameter says which one it is.
    // A link that a script turns into a write is none.
    expect(paths.filter((p) => p.startsWith("/links"))).toEqual(["/links/new"]);
    for (const p of ["/after", "/last", "/index.php?action=orders", "/index.php?action=users", "/index.php?action=reports", "/index.php?action=files"]) expect(paths).toContain(p);
    const sorted = paths.filter((p) => p.startsWith("/list?"));
    expect(sorted.length).toBeLessThanOrEqual(8);
    expect(sorted.length).toBeGreaterThan(3);
    expect(paths.indexOf("/last")).toBeLessThan(paths.indexOf(sorted[1]!));
  });

  it("goes on with the next page after a download and after errors without a body", async () => {
    const { pages, notOpened } = await c.crawl("Max", 200);
    // Chrome shows a page of its own for an empty error, and Playwright's headless shell the empty one. Either way nothing else is lost.
    const gone = ["/gone", "/gone/2", "/gone/3"];
    const opened = pages.filter((p) => p.status === 404).map((p) => p.url.slice(origin.length));
    expect([[], gone]).toContainEqual(opened.sort());
    expect(notOpened.map((n) => n.url.slice(origin.length)).sort()).toEqual(["/export", ...(opened.length ? [] : gone), "/logout"]);
    expect(pages.map((p) => p.url)).toContain(`${origin}/after`);
  });

  it("opens a page also when the browser is late with its own page for the error before", async () => {
    const page = await c.personsPage("Anonymous");
    for (const path of ["/gone", "/gone/2"]) expect(await goTo(page, origin + path, {}, 0).then((r) => r?.status(), (err: Error) => err.message)).toSatisfy((r) => r === 404 || /net::ERR_|interrupted/.test(String(r)));
    expect((await goTo(page, `${origin}/after`, {}, 0))?.status()).toBe(200);
    expect(page.url()).toBe(`${origin}/after`);
  });
});

describe("a crawl of an application with many projects", () => {
  let site: Server;
  let forge: Constructor;
  let at: string;
  const KINDS = ["tree/main", "commits/main", "issues", "wiki", "settings/ci", "members"];
  beforeAll(async () => {
    site = createServer((request, response) => {
      const path = request.url!.split("?")[0]!;
      const page = (links: string[]) => void response.writeHead(200, { "content-type": "text/html" }).end(`<title>${path}</title>${links.map((l) => `<a href="${l}">x</a>`).join("")}`);
      if (path.startsWith("/docs/")) return void response.writeHead(302, { location: `http://docs.elsewhere.test${path}` }).end();
      if (path === "/old") return void response.writeHead(302, { location: "/teams" }).end();
      if (path === "/") return page([..."abcdef"].map((x) => `/docs/${x}`).concat([..."abcdef"].map((x) => `/team/project-${x}`), "/old", "/teams"));
      if (path === "/more") return page(["/go", "/teams", "/aaa", "/b/-/board", ..."abcd".split("").map((x) => `/inner/${x}`), "/zzz"]);
      if (path === "/go") return void response.writeHead(302, { location: "/teams#overview" }).end();
      if (path === "/aaa") return void response.writeHead(302, { location: "/a/-/board" }).end();
      if (path.startsWith("/inner/")) return void response.writeHead(302, { location: `/private${path}` }).end();
      const project = /^\/team\/project-\w/.exec(path)?.[0];
      page(project ? KINDS.map((k) => `${project}/-/${k}`) : []);
    });
    await new Promise<void>((done) => site.listen(0, "127.0.0.1", done));
    at = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
    forge = await started(config({ origin: at } as TestServer, "", "states: [{ name: Anonymous }, { name: Max }]"));
  });
  afterAll(async () => {
    await forge?.stop();
    site?.closeAllConnections();
    await new Promise((done) => site?.close(done));
  });

  it("opens every kind of page before the same kinds of the next project, and help that leads elsewhere last", async () => {
    const { pages, notOpened, waiting, fresh } = await forge.crawl("Anonymous", 15);
    const paths = pages.map((p) => p.url.slice(at.length));
    for (const kind of KINDS) expect(paths.filter((p) => p.endsWith(`/-/${kind}`)).length, kind).toBeGreaterThan(0);
    // After three that left, the rest wait until nothing else does.
    expect(notOpened).toEqual(["a", "b", "c"].map((x) => ({ url: `${at}/docs/${x}`, why: "it leads to http://docs.elsewhere.test, which is not in the scope" })));
    // One of the two is a redirect to the other.
    expect(paths.filter((p) => p === "/teams")).toHaveLength(1);
    expect(waiting).toBeGreaterThan(0);
    expect(fresh).toBe(0);
  });

  it("counts the page that a redirect leads to, and names one that leads out of the scope on the same host", async () => {
    const own = await started(config({ origin: at } as TestServer, "", "states: [{ name: Anonymous }]", `targets: [{ origin: "${at}" }], exclude: [{ path: "^/private/", reason: agreed }]`));
    try {
      const { pages, notOpened } = await own.crawl("Anonymous", 20, "/more");
      const paths = pages.map((p) => p.url.slice(at.length));
      expect(paths.filter((p) => p.startsWith("/teams"))).toEqual(["/teams#overview"]);
      // `/b/-/board` is the kind of page that `/aaa` led to already.
      expect(paths.indexOf("/zzz")).toBeLessThan(paths.indexOf("/b/-/board"));
      expect(paths.filter((p) => p.startsWith("/private"))).toEqual([]);
      expect(notOpened.map((n) => n.url.slice(at.length))).toEqual(["/inner/a", "/inner/b", "/inner/c", "/inner/d"]);
      expect(notOpened[0]!.why).toMatch(/^it leads to \/private\/inner\/a: /);
      expect(paths.indexOf("/zzz")).toBeGreaterThan(0);
    } finally {
      await own.stop();
    }
  });

  it("opens the page it was told to first, also one that waits or was opened", async () => {
    const first = async (start: string) => (await forge.crawl("Max", 1, start)).pages.map((p) => p.url.slice(at.length));
    expect(await first("/")).toEqual(["/"]);
    expect(await first("/team/project-e/-/settings/ci")).toEqual(["/team/project-e/-/settings/ci"]);
    expect(await first("/team/project-c")).toEqual(["/team/project-c"]);
    expect(await first("/team/project-c")).toEqual(["/team/project-c"]);
  });

  it("hands over an analysis that took longer than the call that began it", async () => {
    const ends: Array<{ done: (a: Analysis) => void; fail: (err: Error) => void }> = [];
    const run = vi.spyOn(forge as unknown as { runAnalysis: () => Promise<Analysis> }, "runAnalysis").mockImplementation(() => new Promise((done, fail) => ends.push({ done, fail })));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const late = async () => {
        const answer = forge.analyze("Anonymous");
        await vi.advanceTimersByTimeAsync(40_000);
        expect(await answer).toBeUndefined();
      };
      await late();
      await late();
      expect([run.mock.calls.length, forge.analyzing, forge.hasAnalysis]).toEqual([1, true, false]);
      ends[0]!.done({ added: 7 } as Analysis);
      await vi.advanceTimersByTimeAsync(0);
      expect([forge.analyzing, forge.hasAnalysis]).toEqual([false, true]);
      expect(await forge.analyze("Anonymous")).toEqual({ added: 7 });
      expect([run.mock.calls.length, forge.hasAnalysis]).toEqual([1, false]);
      // One that is read at once is not kept, and an error is told as well.
      const quick = forge.analyze("Anonymous");
      ends[1]!.done({ added: 1 } as Analysis);
      expect(await quick).toEqual({ added: 1 });
      expect(forge.hasAnalysis).toBe(false);
      await late();
      ends[2]!.fail(new Error("no memory"));
      await vi.advanceTimersByTimeAsync(0);
      await expect(forge.analyze("Anonymous")).rejects.toThrow("no memory");
      expect([run.mock.calls.length, forge.hasAnalysis]).toEqual([3, false]);
    } finally {
      vi.useRealTimers();
      run.mockRestore();
    }
  });
});

it("takes a form that asks for another method as that method", async () => {
  await c.analyze("Anonymous");
  const found = c.leads.all.filter((l) => l.kind === "request" && l.url.includes("/posts")).map((l) => `${l.method} ${l.url.slice(origin.length)} ${l.sentAs ?? ""}`);
  expect(found.sort()).toEqual(["DELETE /posts/{id} POST", "PATCH /posts/{id} POST", "POST /posts "]);
  expect(c.leads.all.filter((l) => l.kind === "request" && l.url.includes("/links")).map((l) => [l.method, l.url.slice(origin.length), l.sentAs ?? "", ...l.query, ...l.body, l.example!.slice(origin.length)].join(" ")).sort()).toEqual([
    "DELETE /links/{id} POST _method /links/7",
    "PATCH /links/{id}/move  /links/7/move",
    "POST /links/sort  by /links/sort",
    "POST /links/{id}/like  /links/7/like",
    "PUT /links/{id}  done /links/7?done=1",
  ]);
  // The traffic is read in the same way.
  await c.send({ state: "Anonymous", method: "POST", url: "/posts/7", headers: FORM, body: "_method=patch&title=x" });
  const of = (method: string) => c.leads.all.find((l) => l.kind === "request" && l.method === method && l.url.includes("/posts/"))!;
  expect([of("PATCH").note, of("DELETE").note]).toEqual([`answered 302, which leads to ${origin}/, to Anonymous`, undefined]);
  await c.send({ state: "Anonymous", method: "POST", url: "/posts/7", headers: FORM, body: "_method=delete" });
  expect([of("PATCH").status, of("DELETE").status]).toEqual(["open", "blocked"]);
});

describe("tokens against forged requests", () => {
  it("adds the one of the session, also right after a sign-in", async () => {
    expect(await c.signIn("Max")).toMatchObject({ ok: true });
    const answer = await c.send({ state: "Max", method: "POST", url: "/posts", headers: FORM, body: "title=x" });
    expect(answer).toMatchObject({ status: 302, note: expect.stringMatching(/token against forged requests was added: header X-CSRF-Token, field authenticity_token/) });
    expect(writes().at(-1)!.body).toMatch(/^title=x&authenticity_token=/);
    expect(await c.send({ state: "Max", method: "PUT", url: "/api/x", headers: { "content-type": "application/json" }, body: "{}" })).toMatchObject({ status: 302 });
    expect(writes().at(-1)!.body).toBe("{}");
    expect(await c.send({ state: "Max", method: "GET", url: "/me" })).toMatchObject({ status: 200 });
  });

  it("asks for a page first when it has seen none", async () => {
    const { session } = (c as unknown as { runtime: (s: string) => { session: { pageTokens: Map<string, unknown> } } }).runtime("Max");
    session.pageTokens.clear();
    expect(await c.send({ state: "Max", method: "POST", url: "/posts", headers: FORM, body: "title=y" })).toMatchObject({ status: 302 });
    expect(hits.map((h) => `${h.method} ${h.url}`)).toEqual(["GET /", "POST /posts"]);
    // Nothing is asked for a write that the scope leaves out.
    session.pageTokens.clear();
    hits.length = 0;
    const { scope } = c.policy;
    c.policy.scope = scope.narrow({ exclude: [{ path: "^/posts", reason: "not ours" }] });
    try {
      expect(await c.send({ state: "Max", method: "POST", url: "/posts", headers: FORM, body: "title=y" })).toMatchObject({ refused: expect.stringContaining("not ours") });
    } finally {
      c.policy.scope = scope;
    }
    expect(hits).toEqual([]);
  });

  it("records a page that arrives when the run was paused meanwhile", async () => {
    const answer = c.send({ state: "Max", method: "GET", url: "/slow" });
    await expect.poll(() => release).toBeDefined();
    c.policy.paused = true;
    try {
      release!();
      await answer.catch(() => {});
    } finally {
      c.policy.paused = false;
    }
    expect(await answer).toMatchObject({ status: 200 });
    expect(c.recorder.recent.at(-1)!.line).toBe("GET /slow 200");
  });

  it("leaves it out when told to, and says in the analysis what such a write got", async () => {
    expect(await c.send({ state: "Max", method: "POST", url: "/posts", headers: FORM, body: "title=z", csrf: false })).toMatchObject({ status: 422 });
    // The application ended the session.
    expect(await c.send({ state: "Max", method: "GET", url: "/me" })).toMatchObject({ status: 302 });
    const { csrf } = (await c.analyze("Max"))!;
    expect(csrf).toEqual({
      tokens: [{ name: "authenticity_token", issuedIn: { location: "body", regex: expect.any(String) }, sendAs: [{ location: "body", name: "authenticity_token" }, { location: "header", name: "X-CSRF-Token" }], seenOn: expect.stringMatching(/^GET /) }],
      without: [{ request: "POST /posts", status: 422 }],
      sameSite: { _app: "Lax" },
    });
    expect(new RegExp((csrf.tokens[0]!.issuedIn as { regex: string }).regex).exec('<meta name="csrf-param" content="p" /><meta name="csrf-token" content="t" />')?.[1]).toBe("t");
    expect(JSON.parse(readFileSync(join(c.folder, "client.json"), "utf8")).csrf).toEqual(csrf);
  });

  it("leaves a token alone that the request brings", async () => {
    await c.send({ state: "Anonymous", method: "POST", url: "/posts", headers: { ...FORM, "x-csrf-token": "mine" }, body: "title=x" });
    expect(writes()[0]).toMatchObject({ body: "title=x", headers: { "x-csrf-token": "mine" } });
  });

  it.each([
    ["Django", '<input type="hidden" name="csrfmiddlewaretoken" value="a1">', "a1", "csrfmiddlewaretoken", "X-CSRFToken"],
    ["Laravel", "<meta name='csrf-token' content='a2'>", "a2", "_token", "X-CSRF-Token"],
    ["Spring", '<meta name="_csrf" content="a3"/><meta name="_csrf_header" content="X-XSRF"/><meta name="_csrf_parameter" content="_c"/>', "a3", "_c", "X-XSRF"],
    ["ASP.NET", '<input name="__RequestVerificationToken" type="hidden" value="a4" />', "a4", "__RequestVerificationToken", "RequestVerificationToken"],
    ["the value before the name", '<meta content="_t" name="csrf-param"/><meta content="a5" name="csrf-token"/>', "a5", "_t", "X-CSRF-Token"],
    ["no quotes", "<meta name=_csrf_header content=X-H><meta name=_csrf content=a6>", "a6", "_token", "X-H"],
    ["a hidden field with the value first", "<input type='hidden' value='a7' name='_token'>", "a7", "_token", "X-CSRF-Token"],
    ["spaces around the equals signs", '<meta name = "csrf-token" content = "a8">', "a8", "_token", "X-CSRF-Token"],
    ["capitals", '<META NAME="CSRF-Token" CONTENT="a9">', "a9", "_token", "X-CSRF-Token"],
    ["single quotes over lines", "<input type='hidden'\n value = 'a10'\n name = '_token'/>", "a10", "_token", "X-CSRF-Token"],
    ["an escaped value", '<input name=_csrf type=hidden value="a&#43;b&amp;c">', "a+b&c", "_csrf", "X-CSRF-Token"],
  ])("reads the page of %s", (_, html, value, field, header) => {
    const token = pageToken(html)!;
    expect(token).toMatchObject({ value, field, header });
    if (!value.includes("&")) expect(new RegExp(token.regex).exec(html)?.[1]).toBe(value);
  });

  it("sees what is no token", () => {
    expect(pageToken('<input type="hidden" name="token" value="x"><input name="csrf_token" value="typed"><meta name="viewport" content="x">')).toBeUndefined();
    const at = (body: string, url = "http://a.test/") => hasToken({ method: "POST", url: new URL(url), headers: {}, body });
    expect([at("a=1&token=2"), at("a=1&_token=2"), at('{"csrf":"x"}'), at("", "http://a.test/?_csrf=1")]).toEqual([false, true, true, true]);
  });

  it("repeats a cookie in the header that belongs to it", () => {
    expect(["XSRF-TOKEN", "csrftoken", "__Host-csrf-token", "session", "_csrf"].map(cookieHeader)).toEqual(["X-XSRF-TOKEN", "X-CSRFToken", "X-CSRF-Token", undefined, undefined]);
    expect(addToken({ method: "POST", url: new URL("http://a.test"), headers: {} }, undefined, [{ name: "XSRF-TOKEN", value: "a%3D" }]).headers).toEqual({ "X-XSRF-TOKEN": "a=" });
  });
});

describe("a multipart body", () => {
  const lines = (end: string) => ["--x1", 'Content-Disposition: form-data; name="note"', "", "one\ntwo", "--x1", 'Content-Disposition: form-data; name="f"; filename="a.txt"', "Content-Type: text/plain", "", "text\n", "--x1--", ""].join(end);

  it("gets the line ends that it needs, and what a part holds stays", () => {
    expect(crlf(lines("\n"), "x1")).toBe(lines("\r\n"));
    expect(crlf(lines("\r\n"), "x1")).toBe(lines("\r\n"));
    // Only what stands between the boundaries has the wrong ones.
    expect(crlf(lines("\n").replace(/\n(?=--x1)|(?<=--x1)\n/g, "\r\n"), "x1")).toBe(lines("\r\n"));
    expect(crlf('--x1\nContent-Disposition: form-data; name="empty"\n\n\n--x1--\n', "x1")).toBe('--x1\r\nContent-Disposition: form-data; name="empty"\r\n\r\n\r\n--x1--\r\n');
  });

  it("is sent like that, and needs no approval", async () => {
    await c.crawl("Anonymous", 1, "/me");
    expect(await c.send({ state: "Anonymous", method: "POST", url: "/files", headers: { "Content-Type": "multipart/form-data; boundary=x1" }, body: lines("\n") })).toMatchObject({ status: 302 });
    expect(writes()[0]!.body).toBe(lines("\r\n"));
  });
});

describe("protections", () => {
  it("can be turned off and on, and leave the scope and what a rule refuses", async () => {
    const del = () => c.send({ state: "Anonymous", method: "POST", url: "/posts/1/destroy" });
    expect(await del()).toEqual({ refused: "destructive (needs a person's approval)" });
    c.policy.protect({ approvals: false });
    // The one that waited is approved, and new ones are not asked about.
    expect(c.policy.approvals.open).toEqual([]);
    expect(await del()).toMatchObject({ status: 302 });
    expect(await c.send({ state: "Anonymous", method: "DELETE", url: "/posts/2" })).toMatchObject({ status: 302 });
    expect(await c.send({ state: "Anonymous", method: "GET", url: "http://127.0.0.1:1/" })).toMatchObject({ refused: expect.stringContaining("not a target") });
    c.policy.changeRules([{ name: "never", match: { path: "^/posts/3$" }, then: "refuse" }, ...c.policy.rules]);
    expect(await c.send({ state: "Anonymous", method: "DELETE", url: "/posts/3" })).toEqual({ refused: "never" });
    // A crawl would sign itself out where a rule does not hold it back any more.
    const left = await c.crawl("Anonymous", 5, "/logout?now");
    expect(left.notOpened).toContainEqual({ url: `${origin}/logout?now`, why: "it looks like a sign-out" });
    // The rules here do not know this one, and a page can link to it as well.
    expect((await c.crawl("Anonymous", 5, "/auth/sign-off")).notOpened).toContainEqual({ url: `${origin}/auth/sign-off`, why: "it looks like a sign-out" });
    expect((await c.crawl("Anonymous", 5, "/connect/endsession")).notOpened).toContainEqual({ url: `${origin}/connect/endsession`, why: "it looks like a sign-out" });
    c.policy.protect({ signOut: false });
    expect((await c.crawl("Anonymous", 5, "/logout?again")).pages.map((p) => p.url)).toContain(`${origin}/logout?again`);
    c.policy.protect({ approvals: true, signOut: true });
    expect(await c.send({ state: "Anonymous", method: "DELETE", url: "/posts/4" })).toMatchObject({ refused: expect.stringContaining("needs a person") });
  });
});
