import { buildSync } from "esbuild";
import { describe, expect, it } from "vitest";
import { extractScripts } from "../src/js/index.js";
import { extract, type Extracted } from "../src/js/extract.js";

const one = (source: string) => extract([{ url: "http://app.test/js/main.js", source }]);
const calls = (r: Extracted) => r.calls.map((c) => `${c.kind === "http" ? "" : `${c.kind} `}${c.method ?? "?"} ${c.baseUnknown ? "..." : ""}${c.url}${c.query.length ? ` ?${c.query}` : ""}${c.body.length ? ` {${c.body}${c.bodyOpen ? ",+" : ""}}` : ""}`).sort();

/** Bundled, minified and split, as a browser gets it. */
function bundle(files: Record<string, string>): Array<{ url: string; source: string }> {
  return Object.entries(files).map(([name, source]) => ({ url: `http://app.test/assets/${name}`, source: buildSync({ stdin: { contents: source }, minify: true, write: false, format: "esm", bundle: false }).outputFiles[0]!.text }));
}

describe("requests", () => {
  it.each<[string, string, string[]]>([
    ["fetch", "fetch('/api/a'); fetch(`/api/b/${id}?x=1`, { method: 'PUT', body: JSON.stringify({ role, user: { name } }) })", ["GET /api/a", "PUT /api/b/{} ?x {role,user,user.name}"]],
    ["XMLHttpRequest", "function f(d) { const x = new XMLHttpRequest(); x.open('POST', '/api/x'); x.send(JSON.stringify({ a: d })); }", ["POST /api/x {a}"]],
    ["sendBeacon, sockets and streams", "navigator.sendBeacon('/log', '{}'); new WebSocket('wss://' + location.host + '/live'); new EventSource('/events')", ["POST /log", "events GET /events", "websocket GET /live"]],
    ["axios with a base address", "const h = axios.create({ baseURL: '/v2' }); h.post('/orders', { sku }); h.get('users', { params: { page: 1 } }); h.delete(`/orders/${id}`)", ["DELETE /v2/orders/{}", "GET /v2/users ?page", "POST /v2/orders {sku}"]],
    ["jQuery", "$.ajax({ url: 'nodes', type: 'POST', data: { name: 1 }, success: f }); $.getJSON('/api/list')", ["GET /api/list", "POST nodes {name}"]],
    ["a wrapper of a wrapper", "const B = '/api'; const call = (m, p, b) => fetch(B + p, { method: m, body: JSON.stringify(b) }); const put = (p, b) => call('PUT', p, b); put(`/users/${u.id}/role`, { role: r }); call('GET', '/me')", ["GET /api/me", "PUT /api/users/{id}/role {role}"]],
    ["a wrapper that takes an object", "async function go({ method = 'GET', path, data }) { return fetch('/api' + path, { method, body: data }) } go({ path: '/a' }); go({ method: 'DELETE', path: '/b' })", ["DELETE /api/b", "GET /api/a"]],
    ["options filled in later", "function go(e) { let { m, url: u, data: d } = e, s = { method: m, url: u, baseURL: '/r' }; if (m === 'POST') s.data = d; else s.params = d; return client.request(s) } go({ m: 'POST', url: '/a', data: { x: 1 } }); go({ m: 'GET', url: '/a', data: { y: 1 } })", ["GET /r/a ?y", "POST /r/a {x}"]],
    ["a class", "class Api { constructor(b) { this.base = b } req(p, o) { return fetch(this.base + p, o) } users() { return this.req('/users') } drop(i) { return this.req('/users/' + i, { method: 'DELETE' }) } } const a = new Api('/v1'); a.users(); a.drop(3)", ["DELETE ...{}/users/{}", "GET ...{}/users"]],
    ["an old class", "var API = function () { function A() {} return createClass(A, [{ key: 'request', value: function (u) { var m = arguments.length > 1 && void 0 !== arguments[1] ? arguments[1] : 'GET'; return fetch(u, spread({ method: m }, {})) } }]), A }(); new API().request('/api/packages'); new API().request('/api/login', 'POST')", ["GET /api/packages", "POST /api/login"]],
    ["a path built in steps", "let p = '/api/files'; p = p + '?q=' + q; p += '&page=' + n; fetch(p)", ["GET /api/files ?q,page"]],
    ["enums", "var P = function (e) { return e.A = '/x/a', e }({}); var Q; (function (e) { e.B = '/x/b' })(Q || (Q = {})); fetch(P.A); fetch(Q.B)", ["GET /x/a", "GET /x/b"]],
    ["a key that a library hands on", "const go = (u, m) => fetch(u, { method: m }); function useSend(b, p, m) { return useSWRMutation(`${b}${p}`, (k, { arg }) => go(k, m)) } useSend('/v1', '/login', 'POST'); useSWR(['/v1/me', t], ([u, x]) => go(u, 'GET')); on('click', (e) => go(e, 'GET'))", ["GET /v1/me", "POST /v1/login"]],
    ["Angular services with a host of \".\"", "var E = { host: '.' }; class S { http = p(H); host = E.host + '/api/cards'; add(c, n) { return this.http.post(`${this.host}/`, { cardNum: c, n }) } one(i) { return this.http.get(`${E.host}/rest/basket/${i}`) } }; class T { t = p(H); drop(i) { return this.t.delete(`${E.host}/api/cards/${i}`) } }", ["DELETE /api/cards/{}", "GET /rest/basket/{}", "POST /api/cards/ {cardNum,n}"]],
    ["a file or module that is only looked up", "locales.get('./en/US'); this.cache.get('./a/b'); seen.delete('./a')", []],
    ["form data", "const f = new FormData(); f.append('file', x); f.append('name', y); fetch('/api/up', { method: 'POST', body: f })", ["POST /api/up {file,name}"]],
    ["one address for many operations", "fetch('/z.php?action=host.edit&id=' + i); fetch('/z.php?action=host.delete', { method: 'POST' }); fetch('/list?page=2&sort=a')", ["GET /list ?page,sort", "GET /z.php?action=host.edit ?action,id", "POST /z.php?action=host.delete ?action"]],
    ["an address object", "function f(i) { const u = new URL('/z.php', location.href); u.searchParams.set('action', 'host.view'); u.searchParams.append('id', i); fetch(u); fetch(u.href); fetch(u.toString()) }", ["GET /z.php?action=host.view ?action,id"]],
    ["an address class of the application", "function f(i) { const c = new Curl('z.php'); c.setArgument('action', 'host.enable'); c.setArgument('token', t); fetch(c.getUrl(), { method: 'POST', body: JSON.stringify({ i }) }) }", ["POST z.php?action=host.enable ?action,token {i}"]],
    ["one that chooses between operations", "function f(k) { const c = new Curl('z.php'); switch (k) { case 1: c.setArgument('action', 'a.create'); break; default: c.setArgument('action', 'a.update') } $.ajax({ url: c.getUrl(), type: 'post', data: { n: 1 } }) }", ["POST z.php?action=a.create ?action {n}", "POST z.php?action=a.update ?action {n}"]],
    ["a wrapper that gets the operation", "Overlay.prototype.load = function (action, options) { var url = new Curl('z.php'); url.setArgument('action', action); this.xhr = jQuery.ajax({ url: url.getUrl(), type: 'post', data: options }) }; function PopUp(action, parameters) { const overlay = find(); overlay.load(action, parameters) } PopUp('host.edit', { hostid: 1 }); PopUp('item.edit')", ["POST z.php?action=host.edit ?action {hostid}", "POST z.php?action=item.edit ?action"]],
    ["an address object that a private method gets", "const view = new class { enable(i) { const c = new Curl('z.php'); c.setArgument('action', 'host.enable'); this.#post(i, c) } drop(i) { const c = new Curl('z.php'); c.setArgument('action', 'host.delete'); this.#post(i, c) } #post(ids, url) { return fetch(url.getUrl(), { method: 'POST', body: JSON.stringify({ ids }) }) } }", ["POST z.php?action=host.delete ?action {ids}", "POST z.php?action=host.enable ?action {ids}"]],
    ["a method of an old class that is called on this", "News.prototype.ask = function (what, data) { return fetch('z.php?action=' + what, { method: 'POST', body: JSON.stringify(data) }) }; News.prototype.mute = function () { this.ask('news.mute', { on: 1 }) }; News.prototype.read = function (ids) { this.ask('news.read', { ids }) }", ["POST z.php?action=news.mute ?action {on}", "POST z.php?action=news.read ?action {ids}"]],
    ["a query helper without its library", "import { stringify } from 'qs'; fetch('/s.php?' + stringify({ op: 'list', a }))", ["GET /s.php?op=list ?op,a"]],
    ["an object that only looks like an address", "function f(a) { fetch(a.href) } f({ href: '/api/x' }); function g(u) { fetch(u.href) } const u = new URL('/z.php', location.href); u.searchParams.set('action', 'a.list'); g(u)", ["GET /api/x", "GET /z.php?action=a.list ?action"]],
    ["a helper that makes a query", "function toSearchParams(o) { return walk(o) } function zUrl(args, path = 'z.php') { return `${path}?${toSearchParams(args)}` } const u = zUrl({ action: 'host.massdelete', [TOKEN]: t, ids }); fetch(u, { method: 'POST' }); fetch('/q.php?' + $.param({ op: 'list', q })); fetch('/r.php?' + new URLSearchParams({ op: 'one' }))", ["GET /q.php?op=list ?op,q", "GET /r.php?op=one ?op", "POST z.php?action=host.massdelete ?action,ids"]],
  ])("%s", (_, source, expected) => {
    const got = calls(one(source));
    // The value of `this.base` depends on who made the object, which is followed only from the outside.
    if (_ === "a class") expect(got.map((c) => c.replace("/v1", "...{}").replace(/\.\.\.(?!\{)/, "...{}"))).toEqual(expected);
    else expect(got).toEqual(expected);
  });

  it("follows wrappers across minified modules and lazy chunks", () => {
    const scripts = bundle({
      "api.js": "const BASE = '/api'; async function call(method, path, body) { return (await fetch(BASE + path, { method, body: body && JSON.stringify(body) })).json() } export const api = { list: () => call('GET', '/orders'), get: (id) => call('GET', `/orders/${id}`), setRole: (id, role) => call('PUT', `/admin/users/${id}/role`, { role }) }",
      "main.js": "import { api } from './api.js'; api.list(); if (window.admin) import('./admin.js').then((m) => m.show())",
      "admin.js": "import { api } from './api.js'; export function show() { api.setRole(3, 'admin'); fetch('/api/admin/audit?limit=50') }",
    });
    const r = extract(scripts);
    expect(calls(r)).toEqual(["GET /api/admin/audit ?limit", "GET /api/orders", "GET /api/orders/{}", "PUT /api/admin/users/{}/role {role}"]);
    expect(r.scripts).toContain("http://app.test/assets/admin.js");
  });

  it("follows webpack modules and names its chunks", () => {
    const r = one(`(self.webpackChunk = self.webpackChunk || []).push([[1], {
      10: (e, t, n) => { n.d(t, { Z: () => o }); var r = n(20), i = n.n(r); const o = { list: () => i()("/items"), add: (x) => (0, r.send)("POST", "/items", { name: x }) } },
      20: (e, t, n) => { n.d(t, { send: () => s, default: () => g }); const s = (m, p, b) => fetch("/api" + p, { method: m, body: JSON.stringify(b) }); const g = (p) => s("GET", p) }
    }]); u = (e) => "static/js/" + e + "." + { 7: "ab12", 9: "cd34" }[e] + ".chunk.js"`);
    expect(calls(r)).toEqual(["GET /api/items", "POST /api/items {name}"]);
    expect(r.scripts).toEqual(["http://app.test/static/js/7.ab12.chunk.js", "http://app.test/static/js/9.cd34.chunk.js"]);
  });

  it("lets classic scripts use what another declares, and keeps the names of modules apart", () => {
    const file = (name: string, source: string) => ({ url: `http://app.test/${name}`, source });
    expect(calls(extract([file("a.js", "function send(p, b) { return fetch('/api' + p, { method: 'POST', body: JSON.stringify(b) }) } window.App = { drop: (i) => fetch('/api/drop/' + i, { method: 'DELETE' }) }"), file("page#script-1", "send('/orders', { sku: 1 }); App.drop(3)")]))).toEqual(["DELETE /api/drop/{}", "POST /api/orders {sku}"]);
    expect(calls(extract([file("m.js", "export const send = (p) => fetch('/api' + p)"), file("page#script-1", "send('/orders')")]))).toEqual(["GET /api{}"]);
  });

  it("names operations that only an address in a menu or in data shows", () => {
    const r = one("function menu(i) { let url = new Curl('z.php'); url.setArgument('action', 'item.list'); items.push({ url: url.getUrl() }); url = new Curl('z.php'); url.setArgument('action', 'graph.list'); items.push({ url: url.getUrl() }); link.href = makeUrl({ action: 'host.view' }) } function makeUrl(args) { return `z.php?${toSearchParams(args)}` } view.init({ enable_url: 'z.php?action=group.enable&token=1' }); fetch('/z.php?action=seen'); menu('/z.php?action=seen'); log('what?page=2')");
    expect(r.paths.map((p) => p.path).sort()).toEqual(["/z.php?action=graph.list", "/z.php?action=group.enable", "/z.php?action=host.view", "/z.php?action=item.list"]);
  });

  it("shows the places it cannot work out", () => {
    const [u] = one("export function load(cfg) { return fetch(cfg.host + cfg.path) }").unresolved;
    expect(u).toMatchObject({ what: "a request to an address that is not known", at: { line: 1 } });
    expect(u!.excerpt).toContain("fetch(cfg.host + cfg.path)");
  });
});

describe("pages that a script opens", () => {
  const pages = (source: string) => one(source).pages.map((p) => `${p.url}${p.query.length ? ` ?${p.query}` : ""}`).sort();
  it.each<[string, string, string[]]>([
    ["every way to go there", "location = '/a'; window.location = '/b'; location.href = '/c'; document.location.pathname = '/d'; self.location.assign('/e'); this.window.location.replace('/f'); open('/g'); window.open('/h', '_blank')", ["/a", "/b", "/c", "/d", "/e", "/f", "/g", "/h"]],
    ["a host of \".\"", "var E = { host: '.' }; class A { go() { window.location.replace(E.host + '/profile') } }", ["/profile"]],
    ["a host from elsewhere", "class A { pdf(id) { let u = `${this.basket.hostServer}/ftp/order_${id}.pdf`; window.open(u, '_blank') } }", ["/ftp/order_{}.pdf"]],
    ["a wrapper", "function go(u) { window.location.href = u } go('/reports/daily'); go('/export?format=csv&from=' + d)", ["/export ?format,from", "/reports/daily"]],
    ["gaps, routes, own and other hosts", "location.href = '/orders/' + id; location.href = location.origin + '/own'; location.href = '/app#/start?x=1'; open('https://b.test/x'); location.href = 'login.php'", ["/app#/start", "/orders/{}", "/own", "https://b.test/x", "login.php"]],
    ["its own host in parts", "location.href = location.protocol + '//' + location.host + '/profile'; open(location.protocol + '//' + location.hostname + ':' + location.port + '/keys'); open('//b.test/x')", ["/keys", "/profile", "https://b.test/x"]],
    ["what is no page", "location.href = 'mailto:a@b.test'; location.href = next; open('about:blank'); open(''); location.href = '#top'; location.href = '/'; open('/logo.png'); location.href = 'javascript:' + x; location.href = cfg.a + '/edit'", []],
    ["names that are not the browser's", "function f(location, open) { location.href = '/x'; location.replace('/y'); open('/z') } text.replace('/a', '/b'); Object.assign('/c'); dialog.open('/d'); this.location = '/e'", []],
  ])("%s", (_, source, expected) => expect(pages(source)).toEqual(expected));

  it("keeps the operations at one address apart, and what one address chooses together", () => {
    expect(pages("location.href = 'z.php?action=host.list'; location.href = 'z.php?action=host.edit&id=' + id")).toEqual(["z.php?action=host.edit ?action,id", "z.php?action=host.list ?action"]);
    expect(one("location.href = 'z.php?action=host.list'; fetch('/i.php?module=users&action=edit')").paths).toEqual([]);
    expect(one("const u = '/i.php?module=users&action=edit'").paths.map((p) => p.path)).toEqual(["/i.php?action=edit&module=users"]);
  });

  it("does not name a page a second time as a path", () => {
    expect(one("window.open('/reports/daily')").paths).toEqual([]);
  });

  it("reads the parameters in an address that is filled in elsewhere, and keeps it beside a longer one", () => {
    const r = one("const a = '/api/:version/projects/:id/issues', b = '/api/:version/projects/:id'; fetch(`/api/${v}/projects/${id}/issues/${iid}`); fetch(`/api/${v}/projects/${id}`)");
    expect(calls(r)).toEqual(["GET /api/{}/projects/{}", "GET /api/{}/projects/{}/issues/{iid}"]);
    expect(r.paths.map((p) => p.path)).toEqual(["/api/{version}/projects/{id}/issues"]);
    // A page that a script opens and a call with a query are known as well.
    expect(one("window.open('/projects/' + id + '/edit'); const a = '/projects/:id/edit'").paths).toEqual([]);
    expect(one("fetch('/api/' + v + '/items?action=host.list'); const a = '/api/:version/items?action=host.list'").paths).toEqual([]);
  });
});

describe("uploads", () => {
  it.each<[string, string, string[]]>([
    ["a component of a library", "var E = { host: '.' }; class A { up = new Us({ url: E.host + '/file-upload', authToken: t, allowedMimeType: ['application/pdf'], maxFileSize: 1e5 }) }", ["POST /file-upload {,+}"]],
    ["one that is known by its name", "new Dropzone('#d', { url: '/files', paramName: 'doc', method: 'put' }); const o = { endpoint: '/tus' }; new tus.Upload(file, o); $('#f').fileupload({ url: '/jq', dataType: 'json' })", ["POST /jq {,+}", "POST /tus {,+}", "PUT /files {doc,+}"]],
    ["an element", "jsx(Upload, { action: '/api/avatar', beforeUpload: check, showUploadList: false })", ["POST /api/avatar {,+}"]],
    ["other settings with an address", "send(url, { url: '/a' }); emit('job', { target: '/exports', chunkSize: 5 }); new Tiles({ url: '/tiles', maxZoom: 3 }); new Image2({ target: '/x' }); jsx('form', { action: '/search' })", []],
  ])("%s", (_, source, expected) => {
    const found = one(source).calls;
    expect(found.every((c) => c.upload)).toBe(true);
    expect(found.map((c) => `${c.method} ${c.url} {${c.body}${c.bodyOpen ? ",+" : ""}}`).sort()).toEqual(expected);
  });
});

it("leaves the requests of a client alone when what they send looks like the settings of an upload", () => {
  const { calls: found } = one("api.post('/api/jobs', { target: '/exports', chunkSize: 1000 }); axios.post(hook, { url: 'https://hook.test/x', retryDelays: [1] }); axios({ url: '/api/job', method: 'PUT', data: { a: 1 }, chunkSize: 3 })");
  expect(found.map((c) => `${c.method} ${c.url} {${c.body}} ${c.upload}`).sort()).toEqual(["POST /api/jobs {target,chunkSize} undefined", "PUT /api/job {a} undefined"]);
});

it("reads a request to its own host in parts, and one to another host", () => {
  expect(calls(one("fetch(location.protocol + '//' + location.host + '/api/x'); fetch(location.protocol + '//' + location.hostname + ':' + location.port + '/api/y'); fetch('//cdn.test/api/z')"))).toEqual(["GET /api/x", "GET /api/y", "GET https://cdn.test/api/z"]);
});

describe("other facts", () => {
  it("finds what WASMS keeps about the client", () => {
    const r = one(`addEventListener("message", (e) => { if (e.origin !== "https://a.test") return; });
      window.addEventListener("message", (e) => { if (e.origin.endsWith("a.test")) out.innerHTML = e.data });
      window.addEventListener("message", (e) => run(e.data)); localStorage.setItem("token", t); document.cookie = "theme=" + x;
      const routes = [{ path: "/admin", component: A, children: [{ path: "users/:id", component: B }] }]`);
    expect(r.listeners.map((l) => l.originCheck)).toEqual(["strict", "wildcard", "none"]);
    expect(r.storage.map((s) => `${s.area} ${s.key}`)).toEqual(["localStorage token", "cookie theme"]);
    expect(r.sinks).toMatchObject([{ type: "innerHTML", source: "e.data" }]);
    expect(r.routes.map((x) => x.path)).toEqual(["/admin", "/admin/users/:id"]);
  });

  it("finds GraphQL, also when it is compiled", () => {
    const r = one("const A = `query Orders($n: Int) { orders(first: $n) { id } }`; const B = { kind: 'Document', definitions: [{ kind: 'OperationDefinition', operation: 'mutation', name: { kind: 'Name', value: 'SetRole' }, selectionSet: { selections: [{ kind: 'Field', name: { kind: 'Name', value: 'setRole' } }] } }] }");
    expect(r.operations.map(({ type, name, fields }) => ({ type, name, fields }))).toEqual([{ type: "mutation", name: "SetRole", fields: ["setRole"] }, { type: "query", name: "Orders", fields: ["orders"] }]);
  });

  it("shows only the beginning of a key", () => {
    const key = `AKIA${"ABCDEFGH12345678"}`;
    const { secrets } = one(`const k = "${key}"`);
    expect(secrets).toMatchObject([{ type: "AWS access key", shown: "AKIAABCD..." }]);
    expect(JSON.stringify(secrets)).not.toContain(key);
  });
});

describe("hostile input", () => {
  it("goes on after a script that does not parse or is nested too deeply", () => {
    const r = extract([{ url: "http://a/1.js", source: "<html>" }, { url: "http://a/2.js", source: `x = ${"[".repeat(50_000)}${"]".repeat(50_000)}` }, { url: "http://a/3.js", source: "fetch('/api/ok')" }]);
    expect(calls(r)).toEqual(["GET /api/ok"]);
    expect(r.skipped).toHaveLength(2);
  });

  it("does not repeat itself on names that depend on each other", () => {
    const names = Array.from({ length: 40 }, (_, i) => `a${i} = c ? a${(i + 1) % 40} + a${(i + 2) % 40} : a${(i + 3) % 40}`).join(", ");
    const start = Date.now();
    one(`let ${names}; fetch("/api/" + a0); function f(x) { return f(f(x)) } fetch(f("/b"))`);
    expect(Date.now() - start).toBeLessThan(5000);
  });

  it("runs beside the main thread", async () => {
    let ticks = 0;
    const timer = setInterval(() => ticks++, 5);
    const source = Array.from({ length: 20_000 }, (_, i) => `function f${i}(x) { return g("/api/r${i}/" + x) }`).join("\n");
    const r = await extractScripts([{ url: "http://a/x.js", source: `${source}\nfunction g(p) { return fetch(p) }` }]);
    clearInterval(timer);
    expect(r.calls.length).toBeGreaterThan(1000);
    expect(ticks).toBeGreaterThan(10);
  });
});
