// Crawling, analysis and leads, as an agent meets them.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { buildSync } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { analyze } from "../src/analysis.js";
import { clientBlock } from "../src/server.js";
import { classify } from "../src/classify.js";
import type { Constructor } from "../src/constructor.js";
import { listen } from "../src/http.js";
import { generalise, Leads, pattern } from "../src/leads.js";
import type { Exchange } from "../src/recorder.js";
import { readResponse } from "../src/responses.js";
import { config, started, testServer, type TestServer } from "./app.js";

const HTML = "text/html";
const JS = "text/javascript";
const JSON_ = "application/json";
const html = (body: string) => `<!doctype html><title>Page</title>${body}`;
const admin = buildSync({ stdin: { contents: "// a comment\n\nexport function setRole(id, role) {\n  return fetch(`/rest/users/${id}/role`, { method: 'PUT', body: JSON.stringify({ role }) });\n}", sourcefile: "../../../../etc/passwd" }, minify: true, sourcemap: "external", write: false, outdir: "/x", format: "esm" }).outputFiles;

const PAGES: Record<string, [number, string, string]> = {
  "/shop": [200, HTML, html(`<a href="/item/1">1</a><a href="/item/2">2</a><a href="/item/3">3</a><a href="/item/4">4</a><a href="/item/5">5</a><a href="/about#team">About</a><a href="/logout">Leave</a><a href="/items/delete/3">Delete</a><a href="https://elsewhere.test/">Out</a><a href="javascript:alert(1)">x</a>
    <form action="/search"><input name="q"></form><form method="post" action="/feedback"><input name="text"><input name="rating"></form><script type="module" src="/main.js"></script>`)],
  "/main.js": [200, JS, `const call = (m, p, b) => fetch("/rest" + p, { method: m, body: b && JSON.stringify(b) });
    call("GET", "/cart"); call("POST", "/visits", { page: 1 });
    window.checkout = (c) => call("POST", "/checkout", { items: c, coupon: c.code });
    window.report = () => call("GET", "/reports/sales");
    window.profile = () => { location.href = "/profile" };
    window.leave = () => location.assign("/auth/sign-off");
    window.drop = () => location.assign("/z.php?action=host.delete");
    window.end = () => location.assign("/logout/all");
    window.list = () => window.open("/catalog-out");
    window.attach = () => new FileUploader({ url: "/rest/attachments", paramName: "doc" });
    if (window.isAdmin) import("./admin.js");`],
  "/admin.js": [200, JS, `${admin.find((f) => f.path.endsWith(".js"))!.text}\n//# sourceMappingURL=admin.js.map`],
  "/admin.js.map": [200, JSON_, admin.find((f) => f.path.endsWith(".map"))!.text],
  "/profile": [200, HTML, html(`<a href="/profile/keys">Keys</a>`)],
  "/profile/keys": [200, HTML, html("keys")],
  "/about": [200, HTML, html(`<a href="/shop">Shop</a>`)],
  "/rest/cart": [200, JSON_, `{"items":[],"next":"/rest/cart/recommended"}`],
  "/rest/reports/sales": [403, JSON_, "{}"],
};
for (let i = 1; i < 6; i++) PAGES[`/item/${i}`] = [200, HTML, html("item")];

let app: TestServer;
let c: Constructor;
let http: Awaited<ReturnType<typeof listen>>;
let agent: Client;
const call = async (name: string, args: Record<string, unknown> = {}) => ((await agent.callTool({ name, arguments: args })) as { content: Array<{ text: string }> }).content.map((x) => x.text).join("\n");
const lead = (url: string, method?: string) => c.leads.all.find((l) => l.url === app.origin + url && (!method || l.method === method) && l.kind !== "fields")!;
const hit = (path: string) => app.hits.filter((h) => h.url.split("?")[0] === path).map((h) => h.method);

beforeAll(async () => {
  app = await testServer(PAGES);
  PAGES["/robots.txt"] = [200, "text/plain", "User-agent: *\nDisallow: /internal/\n"];
  // A rule by address, as many engagements have. It says nothing of /auth/sign-off, which the crawl then leaves out itself.
  const own = config(app);
  own.rules.find((r) => r.match.signOut)!.match = { path: "/logout|/signout" };
  c = await started(own);
  http = await listen(c, 0);
  agent = new Client({ name: "test", version: "1" });
  await agent.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${http.port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${c.tokens.agent}` } } }));
});
afterAll(async () => {
  await agent?.close();
  await http?.close();
  await c?.stop();
  await app?.close();
});

describe("the tools", () => {
  it("crawls links without changing anything, and goes on where it stopped", async () => {
    const first = await call("crawl", { state: "Anonymous", pages: 2, start: "/shop" });
    expect(first).toMatch(/^2 pages opened, \d links waiting, \d of them unlike any page so far. Call crawl again/);
    expect(first).toContain("/logout: keep sessions alive");
    expect(first).toMatch(/\/items\/delete\/3: reads that look like actions/);
    expect(await call("crawl", { state: "Anonymous" })).toMatch(/0 links waiting/);
    // Three pages of a kind are enough.
    expect(app.hits.filter((h) => h.url.startsWith("/item/"))).toHaveLength(3);
    expect(hit("/about")).toEqual(["GET"]);
    expect([...hit("/logout"), ...hit("/items/delete/3"), ...hit("/search"), ...hit("/feedback")]).toEqual([]);
    // The page itself tries to write.
    expect(hit("/rest/visits")).toEqual([]);
    expect(c.policy.refusals.map((r) => r.rule)).toContain("the State is read-only during a crawl");
    expect(await call("send_request", { state: "Anonymous", method: "POST", url: "/rest/visits", body: "{}" })).toMatch(/^Status: 200/);
  });

  it("finds what the traffic does not show, also in a script that was never loaded", async () => {
    await call("send_request", { state: "Anonymous", method: "GET", url: "/robots.txt" });
    expect(hit("/admin.js")).toEqual([]);
    const text = await call("analyze", { state: "Anonymous" });
    expect(text).toMatch(/^\d+ new leads/);
    expect(hit("/admin.js")).toEqual(["GET"]);
    expect(lead("/rest/checkout")).toMatchObject({ kind: "request", method: "POST", body: ["items", "coupon"], status: "open", states: ["Anonymous"] });
    // The source map says where it was written. Its name for the file is text.
    expect(c.leads.all.find((l) => l.url.endsWith("/role"))!.from[0]!.where).toMatch(/^\/admin\.js:1:\d+ \(.*etc\/passwd:4\)$/);
    expect(lead("/rest/cart")).toMatchObject({ status: "confirmed" });
    expect(lead("/feedback")).toMatchObject({ method: "POST", body: ["text", "rating"] });
    expect(lead("/internal/")).toMatchObject({ kind: "page" });
    expect(lead("/rest/cart/recommended")).toMatchObject({ kind: "path" });
    expect(c.leads.all.find((l) => l.kind === "fields")).toMatchObject({ url: `${app.origin}/rest/visits`, body: ["page"] });
    const { client } = JSON.parse(readFileSync(join(c.folder, "client.json"), "utf8"));
    expect(client.bundles.map((b: { url: string }) => b.url)).toContain(`${app.origin}/admin.js`);
    // The agent cannot read the run folder, so the answer holds the block itself, without the lists that are empty.
    const block = JSON.parse(/client block of the page's Interface[^\n]*\n<from-application-\w+>\n(.*)\n<\/from-application/.exec(text)![1]!);
    expect(block).toEqual(Object.fromEntries(Object.entries(client as Record<string, unknown[]>).filter(([, v]) => v.length)));
    expect(text).not.toContain(c.folder);
  });

  it("opens the pages that only a script opens, and leaves what may end the session", async () => {
    expect(lead("/profile")).toMatchObject({ kind: "page", status: "open", note: "opened by a script" });
    expect(lead("/rest/attachments")).toMatchObject({ kind: "request", method: "POST", body: ["doc"], note: expect.stringContaining("sends a file") });
    // An answer that settles nothing changes the note of the lead, and not where it came from.
    c.leads.observe({ id: "1", state: "Anonymous", method: "GET", url: `${app.origin}/auth/sign-off`, status: 302, type: "text/html", operations: [] });
    const text = await call("crawl", { state: "Anonymous" });
    expect(text).toMatch(/\/auth\/sign-off: it looks like a sign-out/);
    // It would be a GET, but may delete all the same.
    expect(lead("/z.php?action=host.delete")).toMatchObject({ kind: "page", status: "open" });
    expect(text).toMatch(/action=host\.delete: only a script names it/);
    // A rule comes first, and says so.
    expect(text).toMatch(/\/logout\/all: keep sessions alive/);
    expect(lead("/logout/all").status).toBe("blocked");
    expect(hit("/catalog-out")).toEqual(["GET"]);
    expect(await call("crawl", { state: "Anonymous" })).not.toContain("sign-off");
    expect([hit("/profile"), hit("/profile/keys"), hit("/auth/sign-off")]).toEqual([["GET"], ["GET"], []]);
    expect(lead("/profile").status).toBe("confirmed");
    expect(hit("/z.php")).toEqual([]);
    c.policy.protect({ readOnlyCrawl: false });
    await call("crawl", { state: "Anonymous" });
    c.policy.protect({ readOnlyCrawl: true });
    expect(hit("/z.php")).toEqual(["GET"]);
    expect(lead("/auth/sign-off").status).toBe("open");
  });

  it("lists leads and says which ones a rule would refuse", async () => {
    const text = await call("leads", { kind: "request", text: "role" });
    expect(text).toMatch(/1 open leads[\s\S]*PUT .*\/role[\s\S]*body: role[\s\S]*it would be refused: no identity changes/);
  });

  it("says how many leads there are when an offset is behind the last one", async () => {
    expect(await call("leads", { kind: "request", text: "role", offset: 1 })).toBe("1 open leads, and no more from offset 1 on. The last one is at offset 0.");
    expect(await call("leads", { kind: "request", text: "role", offset: 150 })).toBe("1 open leads, and no more from offset 150 on. The last one is at offset 0.");
    expect(await call("leads", { text: "no address has this in it" })).toBe("0 open leads");
  });

  it("settles leads from traffic, and tries a made-up path for a 403", async () => {
    const checkout = lead("/rest/checkout");
    await call("send_request", { state: "Anonymous", method: "POST", url: "/rest/checkout", body: "{}", lead: checkout.id });
    expect(c.leads.get(checkout.id)).toMatchObject({ status: "confirmed" });
    // The application answers 200 for paths it does not have, so its 403 says something.
    const sales = lead("/rest/reports/sales");
    expect(await call("send_request", { state: "Anonymous", method: "GET", url: "/rest/reports/sales", lead: sales.id })).toContain("so the route exists");
    expect(c.leads.get(sales.id).status).toBe("confirmed");
    const made = app.hits.find((h) => h.url.includes("no-such-"))!;
    expect(made.url).toMatch(/^\/rest\/reports\/no-such-[0-9a-f]{8}$/);
    // The same where a parameter of the first page chooses.
    const { lead: root } = c.leads.add({ kind: "request", method: "GET", url: `${app.origin}/?action=host.edit`, from: [{ how: "agent", where: "" }] });
    PAGES["/"] = [403, HTML, ""];
    await call("send_request", { state: "Anonymous", method: "GET", url: "/?action=host.edit", lead: root.id });
    delete PAGES["/"];
    expect(app.hits.at(-1)!.url).toMatch(/^\/\?action=no-such-[0-9a-f]{8}$/);
  });

  it("marks a lead that a rule refuses, and takes the agent's word for the rest", async () => {
    const role = c.leads.all.find((l) => l.url.endsWith("/role"))!;
    await call("send_request", { state: "Anonymous", method: "PUT", url: "/rest/users/3/role", body: '{"role":"admin"}', lead: role.id });
    expect(c.leads.get(role.id)).toMatchObject({ status: "blocked", by: expect.stringContaining("rule: no identity changes") });
    const added = await call("leads", { action: "add", method: "get", url: "/rest/guess/{id}", reason: "server/routes.js:10" });
    const id = /Added: (\w+)/.exec(added)![1]!;
    expect(await call("leads", { action: "settle", id, status: "refuted", reason: "commented out" })).toContain("refuted request GET");
    expect(new Leads(c.folder).get(id)).toMatchObject({ status: "refuted", from: [{ how: "agent", where: "server/routes.js:10" }] });
    expect(new Leads(c.folder).all).toHaveLength(c.leads.all.length);
  });

  it("does not send a request whose path still has the gap of a lead, and names the gap", async () => {
    const role = c.leads.all.find((l) => l.url.endsWith("/role"))!;
    const before = app.hits.length;
    expect(role.url).toContain("/{}/");
    expect(await call("send_request", { state: "Anonymous", method: "GET", url: role.url, lead: role.id })).toMatch(/^Refused:[\s\S]*the path still has the gap \{\}\. Put a real value in its place/);
    expect(await call("send_request", { state: "Anonymous", method: "GET", url: "/rest/guess/{id}/items/{}" })).toMatch(/^Refused:[\s\S]*the gap \{id\}/);
    expect(app.hits).toHaveLength(before);
    // Braces in a query are a value, and those that are written out belong to the path.
    expect(await call("send_request", { state: "Anonymous", method: "GET", url: "/rest/products?filter={}" })).toMatch(/^Status: /);
    expect(await call("send_request", { state: "Anonymous", method: "GET", url: "/rest/guess/%7Bid%7D" })).toMatch(/^Status: /);
  });

  it("offers the guide", async () => {
    const { messages } = await agent.getPrompt({ name: "guide" });
    expect(JSON.stringify(messages)).toContain("Settling a lead");
    expect(await call("guide", {})).toContain("Settling a lead");
  });

  it("bounds the client block of a large application, and says what is left out", () => {
    const client = { routes: Array.from({ length: 5000 }, (_, i) => ({ path: `/r/${i}` })), storage: [], messageListeners: [], sinks: [{ type: "innerHTML", description: "x".repeat(50_000) }], bundles: [{ url: "http://a/m.js" }] };
    const { block, left } = clientBlock(client);
    expect(JSON.stringify(block).length).toBeLessThan(16_000);
    expect(block).toMatchObject({ routes: expect.any(Array), bundles: client.bundles });
    expect(left).toEqual(["1 sinks", `${5000 - block.routes!.length} routes`]);
  });

  it("analyzes a recording without the application", async () => {
    const saved = await call("save_capture", { state: "Anonymous" });
    const out = mkdtempSync(join(tmpdir(), "leads-"));
    const text = execFileSync("node", ["dist/cli.js", "analyze", /HAR: (.*)/.exec(saved)![1]!, "--out", out], { encoding: "utf8" });
    expect(text).toContain("new leads");
    expect(new Leads(out).all.some((l) => l.method === "PUT" && l.url.endsWith("/role"))).toBe(true);
  });
});

describe("leads", () => {
  it("fits addresses to templates", () => {
    expect("http://a/x/1/y").toMatch(pattern({ url: "http://a/x/{id}/y?z" }));
    expect("http://a/x/1/2/y").not.toMatch(pattern({ url: "http://a/x/{id}/y" }));
    expect("/rest/users/9").toMatch(pattern({ url: "/users/{}", baseUnknown: true }));
    expect(generalise("/orders/1042/lines/ORD-1234/3f2b8c1e-aaaa-bbbb-cccc-1234567890ab/v1")).toBe("/orders/{id}/lines/{id}/{id}/v1");
  });

  it("keeps the routes of one target apart from another's, and moves those that began too long", async () => {
    const leads = new Leads(mkdtempSync(join(tmpdir(), "leads-")));
    const route = (url: string) => leads.add({ kind: "page", method: "GET", url, note: "client-side route", from: [{ how: "script", where: "a.js" }] }).lead;
    route("http://a/#/other");
    route("http://long.test/no/such#/orders");
    leads.settle(route("http://long.test/no/such#/users").id, "confirmed", "the page");
    const urls = () => leads.all.map((l) => l.url).sort();
    const read = (routeBase?: string) => analyze({ scripts: [], exchanges: [], origin: "http://long.test", isTarget: () => true, leads, routeBase });
    await read();
    expect(urls()).toEqual(["http://a/#/other", "http://long.test/no/such#/orders", "http://long.test/no/such#/users"]);
    await read("http://long.test/#");
    expect(urls()).toEqual(["http://a/#/other", "http://long.test/#/orders", "http://long.test/no/such#/users"]);
  });

  it("puts the routes of a script below `#` only where one page is the whole application", async () => {
    const source = `import { createRouter, createWebHashHistory } from "vue-router"; createRouter({ history: createWebHashHistory(), routes: [{ path: "/issues/:iid", component: A }, { path: "/:id", component: B }, { path: "/new", component: C }] });`;
    const page = (path: string, title: string): Exchange => ({ id: path, state: "Alice", by: "page", how: "crawl", started: 0, method: "GET", url: `http://a${path}`, requestHeaders: [], response: { status: 200, statusText: "", headers: [{ name: "content-type", value: HTML }], body: Buffer.from(`<title>${title}</title>`), ended: 1 } });
    const routes = async (titles: number) => {
      const leads = new Leads(mkdtempSync(join(tmpdir(), "leads-")));
      const exchanges = [page("/new", "New"), ...Array.from({ length: 12 }, (_, i) => page(`/p/page-${i}`, `Page ${i % titles}`))];
      await analyze({ scripts: [{ url: "http://a/m.js", source, states: ["Alice"] }], exchanges, origin: "http://a", isTarget: (u) => u.host === "a", leads, routeBase: "http://a/app#" });
      return leads.all.filter((l) => l.note === "client-side route" || l.note?.startsWith("200")).map((l) => `${l.baseUnknown ? "..." : ""}${l.url}`).sort();
    };
    expect(await routes(1)).toEqual(["http://a/app#/issues/{iid}", "http://a/app#/new", "http://a/app#/{id}"]);
    // Each of many pages has routes of its own, and nothing says behind which address these begin. `/{id}` could be anything.
    expect(await routes(12)).toEqual([".../issues/{iid}", "http://a/new"]);
  });

  it("confirms a route whose beginning is not known when a page shows it behind `#`", () => {
    const leads = new Leads(mkdtempSync(join(tmpdir(), "leads-")));
    const add = (url: string) => leads.add({ kind: "page", method: "GET", url, baseUnknown: true, note: "client-side route", from: [{ how: "script", where: "a.js" }] }).lead.id;
    const [issue, board] = [add("/issues/{iid}"), add("/board")];
    leads.opened("http://a/shop/web/-/boards#/issues/42?tab=1", "Alice");
    expect([leads.get(issue!).status, leads.get(board!).status]).toEqual(["confirmed", "open"]);
  });

  it("tells operations at one address apart", () => {
    const leads = new Leads(mkdtempSync(join(tmpdir(), "leads-")));
    const add = (url: string, method = "POST") => leads.add({ kind: "request", method, url, from: [{ how: "script", where: "a.js" }] }).lead.id;
    const ids = { edit: add("http://a/z.php?action=host.edit"), del: add("http://a/z.php?action=host.delete"), any: add("http://a/z.php?id=1") };
    const status = () => Object.entries(ids).filter(([, id]) => leads.get(id).status === "confirmed").map(([name]) => name);
    const seen = { id: "1", state: "Alice", method: "POST", status: 200, type: "application/json", operations: [] };
    leads.observe({ ...seen, url: "http://a/z.php?action=host.edit&id=4" });
    expect(status()).toEqual(["edit", "any"]);
    // A form can name the operation in its body.
    const sent = (body: string) => classify({ method: "POST", url: new URL("http://a/z.php"), headers: { "content-type": "application/x-www-form-urlencoded" }, body: Buffer.from(body) }).chosen;
    leads.observe({ ...seen, url: "http://a/z.php", chosen: sent("action=host.delete&id=4") });
    expect(status()).toEqual(["edit", "del", "any"]);
    const users = add("http://a/z.php?page=users");
    leads.refused({ ...seen, url: "http://a/z.php", chosen: sent("page=hosts") }, "no");
    expect(leads.get(users).status).toBe("open");
    leads.refused({ ...seen, url: "http://a/z.php", chosen: sent("page=users") }, "no");
    expect(leads.get(users).status).toBe("blocked");
    const html = '<form method="post" action="/z.php"><input type="hidden" name="action" value="user.update"><input name="action_note" value="x"></form><form method="post" action="/maps.php"><button name="action" value="map.export">E</button><button name="action" value="map.delete">D</button></form><a href="/z.php?action=user.list&page=2&sort=name">x</a><button data-url="/z.php?action=user.csv" data-other="a?b">x</button>';
    expect(readResponse("http://a/", "text/html", html, () => true).map((l) => `${l.method} ${l.url}`)).toEqual(["GET http://a/z.php?action=user.list", "undefined http://a/z.php?action=user.csv", "POST http://a/z.php?action=user.update", "POST http://a/maps.php?action=map.export", "POST http://a/maps.php?action=map.delete"]);
  });

  it("keeps what a form or a script chooses together", () => {
    const html = '<form method="post" action="/i.php"><input type="hidden" name="module" value="users"><input type="hidden" name="action" value="edit"><button name="op" value="save">S</button><button name="action" value="drop">D</button></form><form method="post" action="/j.php"><input type="hidden" name="module" value="users"><input type="hidden" name="action" value="edit"></form>';
    expect(readResponse("http://a/", "text/html", html, () => true).map((l) => l.url)).toEqual(["http://a/i.php?action=edit&module=users&op=save", "http://a/i.php?action=drop&module=users", "http://a/j.php?action=edit&module=users"]);
  });

  it("does not take the page of a single-page application for a confirmation", () => {
    const leads = new Leads(mkdtempSync(join(tmpdir(), "leads-")));
    const { lead } = leads.add({ kind: "request", method: "GET", url: "http://a/api/x", from: [{ how: "script", where: "a.js" }] });
    const seen = { id: "1", state: "Alice", method: "GET", url: "http://a/api/x", operations: [] };
    leads.observe({ ...seen, status: 200, type: "text/html" });
    expect(leads.get(lead.id)).toMatchObject({ status: "open", note: "answered 200 with HTML to Alice" });
    leads.observe({ ...seen, status: 404, type: "application/json" });
    expect(leads.get(lead.id).status).toBe("open");
    leads.observe({ ...seen, status: 400, type: "application/json" });
    expect(leads.get(lead.id).status).toBe("confirmed");
  });
});

it("does not take a read for a write without a token", async () => {
  const exchange = (path: string) => ({ id: path, state: "Alice", by: "page", how: "page", scope: "", started: 0, method: "POST", url: `http://a${path}`, requestHeaders: [], response: { status: 200, headers: [] } }) as unknown as Exchange;
  const { csrf } = await analyze({ scripts: [], exchanges: [exchange("/poll"), exchange("/save")], origin: "http://a", isTarget: () => true, leads: new Leads(mkdtempSync(join(tmpdir(), "leads-"))), reads: [{ path: "^/poll$" }] });
  expect(csrf.without).toEqual([{ request: "POST /save", status: 200 }]);
});

describe("scripts that stand in pages", () => {
  const answer = (url: string, type: string, body: string, state = "Alice", asked = "") => ({ id: url + state, state, by: "page", how: "page", started: 0, method: asked ? "POST" : "GET", url, requestHeaders: asked ? [{ name: "content-type", value: "application/x-www-form-urlencoded" }] : [], ...(asked ? { requestBody: Buffer.from(asked) } : {}), response: { status: 200, statusText: "OK", headers: [{ name: "content-type", value: type }], body: Buffer.from(body), ended: 1 } });

  it("are read, also from attributes and from dialogs that come as JSON", async () => {
    const leads = new Leads(mkdtempSync(join(tmpdir(), "leads-")));
    const page = (id: number) => `<button onclick="return api('/stop/' + ${id}, 'POST')">x</button><script type="application/json">{"a":"(1)"}</script><script>const id = ${id}; function rename(n) { api('/rename', 'PUT', { n, token: '${"ab12".repeat(8)}${id}' }) }</script>`;
    const result = await analyze({
      origin: "http://a", isTarget: () => true, leads,
      scripts: [{ url: "http://a/app.js", states: ["Alice"], source: "function api(path, method, data) { return fetch('/api' + path, { method, body: JSON.stringify(data) }) }" }],
      exchanges: [
        answer("http://a/item?id=1", "text/html", page(1)),
        answer("http://a/item?id=2", "text/html", page(2), "Bob"),
        answer("http://a/z.php", "application/json", JSON.stringify({ body: '<form method="post" action="/z.php"><input type="hidden" name="action" value="host.update"></form>', script_inline: "api('/hosts', 'POST', { name: 1 })" }), "Alice", "action=host.edit"),
      ],
    });
    const found = Object.fromEntries(leads.all.map((l) => [`${l.method} ${l.url}`, l]));
    expect(Object.keys(found).sort()).toEqual(["POST http://a/api/hosts", "POST http://a/api/stop/{}", "POST http://a/z.php?action=host.update", "PUT http://a/api/rename"]);
    expect(found["PUT http://a/api/rename"]).toMatchObject({ states: ["Alice", "Bob"], body: ["n", "token"] });
    expect(found["POST http://a/api/hosts"]!.from[0]!.where).toBe("/z.php?action=host.edit (script 1):1:1");
    expect([result.client.bundles, result.skipped]).toEqual([[{ url: "http://a/app.js" }], []]);
  });
});

describe("documents that describe an application", () => {
  const read = (type: string, text: string, path = "/doc") => readResponse(`http://a.test${path}`, type, text, (u) => u.hostname === "a.test").map((f) => `${f.kind} ${f.method ?? "?"} ${f.url}${f.operation ? ` ${f.operation}` : ""}${f.query?.length ? ` ?${f.query}` : ""}${f.body?.length ? ` {${f.body}}` : ""}`);
  it.each<[string, string, string, string[]]>([
    ["OpenAPI 3", JSON_, JSON.stringify({ openapi: "3.0.0", servers: [{ url: "/v1" }], paths: { "/users/{id}": { parameters: [{ $ref: "#/components/parameters/Full" }], patch: { requestBody: { content: { [JSON_]: { schema: { $ref: "#/components/schemas/User" } } } } } } }, components: { parameters: { Full: { name: "full", in: "query" } }, schemas: { User: { properties: { role: {} } } } } }), ["request PATCH http://a.test/v1/users/{id} ?full {role}"]],
    ["Swagger 2 in YAML", "application/yaml", "swagger: '2.0'\nbasePath: /api\npaths:\n  /pets:\n    post:\n      parameters: [{ name: body, in: body, schema: { properties: { name: {} } } }]", ["request POST http://a.test/api/pets {name}"]],
    ["another host's OpenAPI", JSON_, JSON.stringify({ openapi: "3.0.0", servers: [{ url: "https://b.test" }], paths: { "/x": { get: {} } } }), []],
    ["introspection", JSON_, JSON.stringify({ data: { __schema: { queryType: { name: "Q" }, types: [{ name: "Q", fields: [{ name: "me" }] }] } } }), ["operation POST http://a.test/doc me"]],
    ["WSDL", "text/xml", '<definitions><portType><operation name="GetUser"/></portType><service><port><soap:address location="http://a.test/soap"/></port></service></definitions>', ["operation POST http://a.test/soap GetUser"]],
    ["a sitemap", "application/xml", "<urlset><url><loc>http://a.test/p?a=1&amp;b=2</loc></url><url><loc>http://b.test/</loc></url></urlset>", ["page GET http://a.test/p ?a,b"]],
    ["broken JSON", JSON_, '{"a":', []],
  ])("reads %s", (_, type, text, expected) => expect(read(type, text)).toEqual(expected));

  it("reads a page that is nested very deeply", () => {
    expect(read(HTML, `${"<div>".repeat(20_000)}<a href="/deep">x</a>`)).toEqual(["page GET http://a.test/deep"]);
  });
});
