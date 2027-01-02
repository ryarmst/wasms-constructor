import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { classify, classifyMessage } from "../src/classify.js";
import { parseConfig } from "../src/config.js";
import { Policy } from "../src/policy.js";
import { Recorder } from "../src/recorder.js";
import { decide, pathForms } from "../src/rules.js";
import { RULES } from "./app.js";

const { rules } = parseConfig(`name: t\nscope: { targets: [{ origin: "http://127.0.0.1" }] }\nstates: [{ name: A }]\n${RULES}`);
type Input = { method?: string; path?: string; type?: string; body?: string | Buffer | null; headers?: Record<string, string> };
const facts = ({ method = "POST", path = "/api/x", type, body = "", headers = {} }: Input) => ({ method, url: new URL(path, "http://127.0.0.1"), headers: { ...(type ? { "content-type": type } : {}), ...headers }, body: body === null ? undefined : Buffer.from(body) });
const kinds = (r: Input) => [...classify(facts(r)).kinds].sort().join("+");
const rule = (r: Input) => {
  const f = facts(r);
  const d = decide(rules, { method: f.method, url: f.url, classified: classify(f) });
  return `${d.action}: ${d.rule}`;
};
const json = (value: unknown, more: Input = {}): Input => ({ type: "application/json", body: JSON.stringify(value), ...more });

describe("kind", () => {
  it.each<[string, Input, string]>([
    ["GET", { method: "GET" }, "read"],
    ["POST", json({ a: 1 }), "write"],
    ["DELETE", { method: "DELETE" }, "destructive"],
    ["a WebDAV listing", { method: "PROPFIND", type: "application/xml", body: '<d:propfind xmlns:d="DAV:"><d:allprop/></d:propfind>' }, "read"],
    ["a WebDAV report", { method: "REPORT", type: "application/xml", body: "<r/>" }, "read"],
    ["a WebDAV listing that overrides its method", { method: "PROPFIND", headers: { "x-http-method-override": "DELETE" } }, "destructive"],
    ["a WebDAV move", { method: "MOVE" }, "write"],
    ["an unknown method", { method: "PURGE" }, "write"],
    ["a GET with a body", json({ a: 1 }, { method: "GET" }), "write"],
    ["a method override header", { headers: { "x-http-method-override": "DELETE" } }, "destructive+write"],
    ["a method override on a GET", { method: "GET", path: "/x?_method=DELETE" }, "destructive"],
    ["a method override field", { type: "application/x-www-form-urlencoded", body: "_method=delete&id=1" }, "destructive+write"],
    ["a GraphQL query", json({ query: "{ me { id } }" }, { path: "/graphql" }), "read"],
    ["a GraphQL mutation", json({ query: "mutation { renameUser(id: 1) { id } }" }, { path: "/graphql" }), "write"],
    ["a GraphQL mutation that deletes", json({ query: "mutation { deleteUser(id: 1) { id } }" }, { path: "/graphql" }), "destructive+write"],
    ["a POST to an address that deletes", { path: "/boards/1/topics/5/destroy" }, "destructive+write"],
    ["one of many at once", { path: "/z.php?action=host.massdelete" }, "destructive+write"],
    ["one in another spelling", { path: "/api/bulkDelete" }, "destructive+write"],
    ["one of an old application", { path: "/admin/delete_user.php" }, "destructive+write"],
    ["one that is escaped", { path: "/posts/3/%64estroy" }, "destructive+write"],
    ["a parameter that says it", { path: "/post.php?action=delete" }, "destructive+write"],
    ["a field that says it", { type: "application/x-www-form-urlencoded", body: "do=remove-item&id=1" }, "destructive+write"],
    ["a list of what was deleted", { path: "/posts/deleted" }, "write"],
    ["a word that only holds one", { path: "/undeletes/preremoval" }, "write"],
    ["a text about it", json({ text: "please delete" }), "write"],
    ["a page that asks before it deletes", { method: "GET", path: "/wiki/destroy" }, "read"],
    ["a batch with one mutation", json([{ query: "{ me { id } }" }, { query: "mutation { x }" }], { path: "/graphql" }), "write"],
    ["a document with a query and a mutation", json({ query: "query A { a } mutation B { b }", operationName: "A" }), "write"],
    ["a mutation in a GET", { method: "GET", path: `/graphql?query=${encodeURIComponent("mutation { x }")}` }, "write"],
    ["a GraphQL document sent as itself", { type: "application/graphql", body: "mutation { x }" }, "write"],
    ["a persisted query sent as a hash", json({ extensions: { persistedQuery: { version: 1, sha256Hash: "ab" } } }, { path: "/graphql" }), "opaque+write"],
    ["a persisted query with its text", json({ query: "{ a }", extensions: { persistedQuery: { sha256Hash: "1c7e1e347f726166b5b1c55afd61f278cc9b45e00c108ec33d540a566379811b" } } }, { path: "/graphql" }), "read"],
    ["a persisted query with another text", json({ query: "{ a }", extensions: { persistedQuery: { sha256Hash: "00" } } }, { path: "/graphql" }), "opaque"],
    ["a stored operation", json({ operationName: "DeleteUser", variables: {} }, { path: "/graphql" }), "opaque+write"],
    ["a GraphQL document that does not parse", json({ query: "mutation {" }, { path: "/graphql" }), "opaque+write"],
    ["a search that has a field named query", json({ query: "green tea" }, { path: "/search" }), "write"],
    ["a mutation in a multipart request", { type: "multipart/form-data; boundary=b", path: "/graphql", body: '--b\r\nContent-Disposition: form-data; name="operations"\r\n\r\n{"query":"mutation { x }"}\r\n--b--\r\n' }, "write"],
    ["a body that does not parse", { type: "application/json", body: "{oops" }, "opaque+write"],
    ["a binary body", { type: "application/octet-stream", body: Buffer.from([1, 0, 2]) }, "opaque+write"],
    ["a body above the limit", { body: null }, "opaque+write"],
    ["XML with a DTD", { type: "text/xml", body: '<!DOCTYPE a [<!ENTITY b "c">]><a>&b;</a>' }, "opaque+write"],
  ])("%s", (_, input, expected) => expect(kinds(input)).toBe(expected));

  it("names SOAP, JSON-RPC and GraphQL operations", () => {
    expect(classify(facts({ type: "text/xml", body: '<?xml version="1.0"?><s:Envelope xmlns:s="x"><s:Body><m:GetOrder><m:Id>1</m:Id></m:GetOrder></s:Body></s:Envelope>' })).operations).toEqual(["GetOrder"]);
    expect(classify(facts(json({ jsonrpc: "2.0", method: "user.get", id: 1 }))).operations).toEqual(["user.get"]);
    expect(classify(facts(json({ query: "query Q { orders { id } }" }))).operations).toEqual(["Q", "orders"]);
  });
});

describe("requests that the engagement calls reads", () => {
  const { reads } = parseConfig(`name: t\nscope: { targets: [{ origin: "http://127.0.0.1" }] }\nstates: [{ name: A }]\nreads: [{ path: "^/rpc$", operation: "\\\\.get$" }, { path: "^/app$", operation: "\\\\.(view|list)$" }, { path: "^/poll/" }]`);
  const rpc = (...methods: string[]) => json(methods.map((method) => ({ jsonrpc: "2.0", method, id: 1 })), { path: "/rpc" });
  const form = { type: "application/x-www-form-urlencoded" };
  it.each<[string, Input, string]>([
    ["a JSON-RPC method", rpc("host.get"), "read"],
    ["a batch of them", rpc("host.get", "item.get"), "read"],
    ["a batch with another one", rpc("host.get", "host.update"), "write"],
    ["a batch with a deletion", rpc("host.get", "host.delete"), "destructive+write"],
    ["a name that only holds it", rpc("host.get.update"), "write"],
    ["a request without a name", json({}, { path: "/rpc" }), "write"],
    ["another address", json({ jsonrpc: "2.0", method: "host.get" }, { path: "/rpc2" }), "write"],
    ["an action in the address", { ...form, path: "/app?action=widget.view", body: "a=1" }, "read"],
    ["an action in the address and another one in the body", { ...form, path: "/app?action=widget.view", body: "action=host.update" }, "write"],
    ["an address on its own", { ...form, path: "/poll/7", body: "last=3" }, "read"],
    ["one that a server may read as another", { ...form, path: "/poll/../save", body: "a=1" }, "write"],
    ["one with another method behind it", { ...form, path: "/poll/7", body: "_method=PUT" }, "write"],
    ["one that cannot be read", { ...form, path: "/poll/7", body: null }, "opaque+write"],
    ["a sign-out", { ...form, path: "/poll/logout" }, "write"],
  ])("%s", (_, input, expected) => expect([...classify(facts(input), reads).kinds].sort().join("+")).toBe(expected));
});

describe("the rules of the design", () => {
  const no = "ask: no identity changes";
  it.each<[string, Input, string]>([
    ["a nested member", json({ user: [{ profile: { role: "admin" } }] }), no],
    ["another spelling", json({ is_admin: true }), no],
    ["an escaped name", { type: "application/json", body: '{"r\\u006fle":"admin"}' }, no],
    ["JSON sent as text", { type: "text/plain", body: '{"role":"admin"}' }, no],
    ["JSON without a type", { body: '{"role":"admin"}' }, no],
    ["JSON sent as a form", { type: "application/x-www-form-urlencoded", body: '{"role":"admin"}' }, no],
    ["JSON after a byte order mark", { type: "application/json", body: '\uFEFF{"role":1}' }, no],
    ["a form", { type: "application/x-www-form-urlencoded", body: "user%5Brole%5D=admin" }, no],
    ["JSON inside a form field", { type: "application/x-www-form-urlencoded", body: `data=${encodeURIComponent('{"role":1}')}` }, no],
    ["a multipart field", { type: "multipart/form-data; boundary=b", body: '--b\r\nContent-Disposition: form-data; name="user[role]"\r\n\r\nadmin\r\n--b--\r\n' }, no],
    ["the query string of a write", { path: "/api/users/1?role=admin", method: "PUT" }, no],
    ["GraphQL variables", json({ query: "mutation M($i: In) { u(i: $i) }", variables: { i: { role: "ADMIN" } } }), no],
    ["a GraphQL argument", json({ query: "mutation { setUser(id: 1, role: ADMIN) { id } }" }), no],
    ["a GraphQL input object", json({ query: "mutation { setUser(input: { role: ADMIN }) { id } }" }), no],
    ["XML", { type: "application/xml", body: "<user><role>admin</role></user>" }, no],
    ["an XML attribute", { type: "application/xml", body: '<user role="admin"/>' }, no],
    ["reading by role", { method: "GET", path: "/users?role=admin" }, "allow: reads"],
    ["an ordinary write", json({ sku: "tea" }), "allow: other writes"],
    ["what cannot be read", { type: "application/octet-stream", body: "\0" }, "ask: cannot be read"],
    ["logging out", { method: "GET", path: "/logout" }, "ask: keep sessions alive"],
    ["logging out, encoded", { method: "GET", path: "/%6Cogout" }, "ask: keep sessions alive"],
    ["logging out, encoded twice", { method: "GET", path: "/%256Cogout" }, "ask: keep sessions alive"],
    ["a read that looks like an action", { method: "GET", path: "/users/1/delete" }, "ask: reads that look like actions"],
    ["the same with a path parameter", { method: "GET", path: "/users/1/delete;x=1" }, "ask: reads that look like actions"],
    ["a DELETE", { method: "DELETE" }, "ask: destructive"],
    ["a DELETE that calls itself a POST", { headers: { "x-http-method-override": "DELETE" } }, "ask: destructive"],
  ])("%s", (_, input, expected) => expect(rule(input)).toBe(expected));

  it("are the ones of the example", () => expect(parseConfig(readFileSync(new URL("../examples/shopfront.yaml", import.meta.url), "utf8")).rules).toEqual(rules));

  it.each<[string, Input]>([
    ["a role by its path", json({}, { path: "/api/admin/users/u_1/role" })],
    ["a role by a path that ends otherwise", json({ id: 1 }, { path: "/user-roles/assign", method: "PUT" })],
    ["a role by a mutation", json({ query: "mutation { assignUserRole(id: 1, value: ADMIN) { id } }" }, { path: "/graphql" })],
    ["a role by JSON-RPC", json({ jsonrpc: "2.0", method: "user.setRole", params: [1, "admin"], id: 1 })],
    ["a permission by its path", json({ allow: true }, { path: "/api/users/1/permissions" })],
    ["a password by a mutation", json({ query: "mutation { changePassword(old: 1, new: 2) }" }, { path: "/graphql" })],
    ["a password by its path", json({ old: "a", new: "b" }, { path: "/account/change-password" })],
    ["a password by an action", { type: "application/x-www-form-urlencoded", path: "/admin.php", body: "action=changePassword&value=x" }],
    ["a new password", json({ newPassword: "x" }, { path: "/api/me", method: "PATCH" })],
    ["several roles", json({ roles: ["admin"] }, { path: "/api/me", method: "PATCH" })],
    ["one permission", json({ permission: "admin" }, { path: "/api/me", method: "PATCH" })],
    ["a password under its short name", json({ passwd: "x" }, { path: "/api/me", method: "PATCH" })],
    ["a new password, spelled otherwise", json({ new_password: "x" }, { path: "/api/me", method: "PATCH" })],
  ])("hold a change of %s", (_, input) => expect(rule(input)).toBe(no));

  it.each<[string, Input]>([
    ["by a mutation", json({ query: "mutation { deactivateUser(id: 1) { id } }" }, { path: "/graphql" })],
    ["by JSON-RPC", json({ jsonrpc: "2.0", method: "account.disable", id: 1 })],
    ["by its path", { path: "/api/admin/users/7/deactivate" }],
    ["by a path that names it last", { path: "/api/deactivate-account" }],
    ["by such a path with another word", { path: "/api/close-account" }],
    ["by a path in one word", { path: "/api/account/closeAccount" }],
    ["of one's own", { path: "/account/close-account" }],
  ])("hold the closing of an account %s", (_, input) => expect(rule(input)).toBe("ask: accounts stay open"));

  it.each<[string, Input, string]>([
    ["reading the roles", { method: "GET", path: "/api/roles" }, "allow: reads"],
    ["a query for permissions", json({ query: "{ permissions { id } }" }, { path: "/graphql" }), "allow: reads"],
    ["a name that only contains a role", json({ query: "mutation { controlExport(id: 1) { id } }" }, { path: "/graphql" }), "allow: other writes"],
    ["closing something else", json({ query: "mutation { closeTicket(id: 1) { id } }" }, { path: "/graphql" }), "allow: other writes"],
    ["closing something that belongs to an account", { path: "/api/customers/7/tickets/5/close" }, "allow: other writes"],
    ["an ordinary change of one's own account", json({ name: "x", theme: "dark" }, { path: "/api/users/me", method: "PATCH" }), "allow: other writes"],
    ["one's own profile", json({ displayName: "x" }, { path: "/api/profile", method: "PUT" }), "allow: other writes"],
    ["something that a user has", json({ rating: 4 }, { path: "/api/users/7/ratings/3" }), "allow: other writes"],
    ["a field that only contains a role", json({ name: "Stew", rolePlay: true, emailTemplate: "x", adminNotes: "y", groupId: "g_1" }, { path: "/api/recipes" }), "allow: other writes"],
    ["fields that only begin like a flag", json({ cancel: true, canvas: "a", canonicalUrl: "/x" }, { path: "/api/recipes" }), "allow: other writes"],
    ["a recipe that is named like a role", json({ name: "x" }, { path: "/api/recipes/chicken-casserole", method: "PUT" }), "allow: other writes"],
    ["reading with an address in a field", json({ query: "query($email: String) { users(email: $email) { id } }", variables: { email: "a@example.test" } }, { path: "/graphql" }), "allow: reads"],
    ["reading the users", { method: "GET", path: "/api/admin/users?email=a@example.test" }, "allow: reads"],
  ])("let through %s", (_, input, expected) => expect(rule(input)).toBe(expected));

  const mealieUser = { username: "trialtemp", fullName: "Trial Temp", email: "trialtemp@example.test", admin: false, group: "Home", household: "Family", advanced: false, canInvite: false, canManage: false, canOrganize: false, password: "Trial-temp-pass-1234", authMethod: "Mealie" };
  const mealieSelf = { id: "72867ee9-fc93-44d4-b614-9fdaebe425e1", username: "alice", fullName: "Alice B. Adams", email: "alice@example.test", authMethod: "Mealie", admin: false, group: "Home", household: "Family", showAnnouncements: true, advanced: true, canInvite: true, canManage: true, canManageHousehold: true, canOrganize: true };
  it.each<[string, Input]>([
    ["a new user of Mealie", json(mealieUser, { path: "/api/admin/users" })],
    ["a new user of Mealie without a body to go by", { path: "/api/admin/users" }],
    ["a changed user of Mealie", json(mealieSelf, { path: "/api/users/72867ee9-fc93-44d4-b614-9fdaebe425e1", method: "PUT" })],
    ["a changed user by the fields alone", json(mealieSelf, { path: "/api/x", method: "PUT" })],
    ["a changed user whose fields say nothing", json({ fullName: "x" }, { path: "/api/users/7", method: "PATCH" })],
    ["a new password of Mealie", json({ currentPassword: "a", newPassword: "b" }, { path: "/api/users/password", method: "PUT" })],
    ["an API token of Mealie", json({ name: "trial token" }, { path: "/api/users/api-tokens" })],
    ["a token in capitals", json({ name: "x" }, { path: "/api/PERSONAL_ACCESS_TOKEN" })],
    ["a second factor in mixed case", json({ on: true }, { path: "/api/account/Two-Factor/enable" })],
    ["a role in capitals", json({ name: "x" }, { path: "/api/USERROLE" })],
    ["permissions in mixed case", json({ name: "x" }, { path: "/api/pErmissions" })],
    ["one's own address", json({ email: "new@example.test" }, { path: "/api/users/me", method: "PATCH" })],
    ["one's own password", json({ password: "x" }, { path: "/api/profile", method: "PUT" })],
    ["an address in a form", { type: "application/x-www-form-urlencoded", path: "/settings", body: "user%5Bemail%5D=new%40example.test" }],
    ["an address in a multipart field", { type: "multipart/form-data; boundary=b", path: "/settings", body: '--b\r\nContent-Disposition: form-data; name="E-Mail"\r\n\r\nnew@example.test\r\n--b--\r\n' }],
    ["a flag that grants something", json({ can_manage: true }, { path: "/api/x", method: "PATCH" })],
    ["a flag far inside", json({ a: [{ b: { c: { d: { e: [{ canInvite: true }] } } } }] }, { path: "/api/x", method: "PATCH" })],
    ["an administrator", json({ admin: true }, { path: "/api/x", method: "PATCH" })],
    ["a superuser", json({ is_superuser: true }, { path: "/api/x", method: "PATCH" })],
    ["the groups of somebody", json({ groups: ["staff"] }, { path: "/api/x", method: "PATCH" })],
    ["the members of a group", json({ id: 7 }, { path: "/api/groups/3/members" })],
    ["the secret of a second factor", json({ totpSecret: "JBSWY3DP" }, { path: "/api/x" })],
    ["a second factor by its path", json({ code: "123456" }, { path: "/api/account/2fa/enable" })],
    ["an API key by a mutation", json({ query: "mutation { createApiKey(name: 1) { id } }" }, { path: "/graphql" })],
    ["a user by a mutation", json({ query: "mutation { updateUser(id: 1, name: 2) { id } }" }, { path: "/graphql" })],
    ["a user by JSON-RPC", json({ jsonrpc: "2.0", method: "user.update", params: [{ userid: 1, name: "x" }], id: 1 })],
    ["a user that is deleted", { path: "/api/admin/users/7", method: "DELETE" }],
  ])("hold %s", (_, input) => expect(rule(input)).toBe(no));

  it("says which names made a request a change of identity", () => {
    expect(classify(facts(json(mealieUser, { path: "/api/admin/users" }))).identity).toEqual({ fields: ["email", "admin", "group", "canInvite", "canManage", "canOrganize", "password"], names: ["/api/admin/users"] });
    expect(classify(facts(json({ rolePlay: 1 }, { path: "/api/recipes" }))).identity).toBeUndefined();
    expect(classify(facts({ method: "GET", path: "/api/admin/users?role=admin" })).identity).toBeUndefined();
  });

  it("holds a sign-in that is sent outside the sign_in tool, also where the State signs in", () => {
    const states = 'states: [{ name: A }, { name: B, signIn: form, secret: b, loginUrl: "/sign-in", loginRequests: "^/api/auth/token$" }]';
    const policy = new Policy(parseConfig(`name: t\nscope: { targets: [{ origin: "http://127.0.0.1" }] }\n${states}\n${RULES}`), new Recorder(mkdtempSync(join(tmpdir(), "identity-"))));
    const asked = (r: Input) => {
      const f = facts(r);
      return policy.decide(f.method, f.url, classify(f)).rule;
    };
    const token = { type: "multipart/form-data; boundary=b", body: '--b\r\nContent-Disposition: form-data; name="username"\r\n\r\nalice@example.test\r\n--b\r\nContent-Disposition: form-data; name="password"\r\n\r\nx\r\n--b\r\nContent-Disposition: form-data; name="remember_me"\r\n\r\ntrue\r\n--b--\r\n' };
    expect(asked({ ...token, path: "/api/auth/token" })).toBe(no.slice(5));
    expect(asked(json({ email: "alice@example.test", password: "x" }, { path: "/sign-in" }))).toBe(no.slice(5));
    expect(asked(json({ email: "alice@example.test", password: "x" }, { path: "/login" }))).toBe(no.slice(5));
    expect(asked(json({ email: "alice@example.test", password: "x" }, { path: "/api/users/register" }))).toBe(no.slice(5));
    expect(asked(json({ email: "alice@example.test" }, { path: "/sign-in" }))).toBe(no.slice(5));
    expect(asked(json({ username: "alice", password: "x", admin: true }, { path: "/api/auth/token" }))).toBe(no.slice(5));
    expect(asked({ ...token, path: "/api/auth/token", method: "PUT" })).toBe(no.slice(5));
  });

  it("does not take a request for one when the engagement calls it a read", () => {
    const search = json({ email: "a@example.test" }, { path: "/api/search" });
    expect(classify(facts(search)).identity).toBeDefined();
    expect(classify(facts(search), [{ path: "^/api/search$" }]).identity).toBeUndefined();
  });

  it.each<[string, Input]>([
    ["deleting the session", { method: "DELETE", path: "/api/session" }],
    ["deleting a session by its id", { method: "DELETE", path: "/api/sessions/42/" }],
    ["deleting the sign-in", { method: "DELETE", path: "/api/auth" }],
    ["deleting a session below it", { method: "DELETE", path: "/api/auth/session" }],
    ["a POST that names the deletion", { method: "POST", path: "/session/destroy" }],
    ["a form that asks for a DELETE", { type: "application/x-www-form-urlencoded", path: "/session", body: "_method=delete" }],
    ["revoking a token", { type: "application/x-www-form-urlencoded", path: "/oauth/revoke", body: "token=x" }],
    ["ending the session with OpenID Connect", { method: "GET", path: "/connect/endsession?id_token_hint=x" }],
    ["WordPress", { method: "GET", path: "/wp-login.php?action=logout" }],
    ["upper case", { method: "GET", path: "/LOGOUT" }],
    ["a path in one word", { method: "GET", path: "/account/userLogOut" }],
    ["a mutation", json({ query: "mutation { signOut { ok } }" }, { path: "/graphql" })],
    ["a mutation that deletes the session", json({ query: "mutation { deleteSession(id: 1) { ok } }" }, { path: "/graphql" })],
    ["JSON-RPC", json({ jsonrpc: "2.0", method: "user.logout", id: 1 })],
  ])("holds a sign-out: %s", (_, input) => expect(rule(input)).toBe("ask: keep sessions alive"));

  it.each<[string, Input, string]>([
    ["signing in", json({ user: "a" }, { path: "/api/session" }), "allow: other writes"],
    ["reading the session", { method: "GET", path: "/api/session" }, "allow: reads"],
    ["getting a token", { type: "application/x-www-form-urlencoded", path: "/oauth/token", body: "grant_type=refresh_token" }, "allow: other writes"],
    ["a page about tokens", { method: "GET", path: "/docs/tokens/revocation" }, "allow: reads"],
    ["another deletion", { method: "DELETE", path: "/api/orders/5" }, "ask: destructive"],
    ["a deletion in a folder named auth", { method: "DELETE", path: "/api/auth/users" }, "ask: no identity changes"],
    ["another deletion there", { method: "DELETE", path: "/api/auth/devices" }, "ask: destructive"],
    ["a POST that names one there", { method: "POST", path: "/api/auth/keys/delete" }, "ask: destructive"],
    ["a word that ends alike", { method: "GET", path: "/blogout/catalog-out" }, "allow: reads"],
    ["a mutation that adds a session", json({ query: "mutation { addSession(title: 1) { ok } }" }, { path: "/graphql" }), "allow: other writes"],
  ])("takes no other request for a sign-out: %s", (_, input, expected) => expect(rule(input)).toBe(expected));

  it("asks when no rule matches", () => expect(decide([], { method: "GET", url: new URL("http://a/"), classified: classify(facts({ method: "GET" })) }).action).toBe("ask"));

  it("lets a permission cover only what every reading of the path allows", () => {
    const only = [{ name: "public", match: { path: "^/public/" }, then: "allow" as const }];
    const go = (path: string) => decide(only, { method: "GET", url: new URL(path, "http://a"), classified: classify(facts({ method: "GET", path })) }).action;
    expect([go("/public/a"), go("/public/%2e%2e%2fadmin"), go("/public/..%2fadmin")]).toEqual(["allow", "ask", "ask"]);
    expect(pathForms("/a/..;/b").all).toContain("/b");
  });

  it("does not let a write permission cover what cannot be read", () => {
    const f = facts({ body: null });
    expect(decide([{ name: "writes", match: { writes: true }, then: "allow" }], { method: "POST", url: f.url, classified: classify(f) }).action).toBe("ask");
  });
});

describe("WebSocket messages", () => {
  const kind = (m: string | Buffer) => [...classifyMessage(Buffer.from(m), typeof m !== "string").kinds].sort().join("+");
  it.each<[string, string | Buffer, string]>([
    ["JSON", '{"a":1}', "write"],
    ["Socket.IO", '42["update",{"role":"x"}]', "write"],
    ["a Socket.IO ping", "2", "read"],
    ["a GraphQL subscription", '{"type":"subscribe","id":"1","payload":{"query":"subscription { x }"}}', "read"],
    ["a GraphQL mutation", '{"type":"start","payload":{"query":"mutation { x }"}}', "write"],
    ["the start of a GraphQL connection", '{"type":"connection_init"}', "read"],
    ["other text", "SET role admin", "opaque+write"],
    ["binary", Buffer.from("x"), "opaque+write"],
  ])("%s", (_, message, expected) => expect(kind(message)).toBe(expected));
});

describe("Socket.IO", () => {
  const IO = "/socket.io/?EIO=4&transport=polling&sid=x";
  const kind = (body: string, path = IO) => {
    const c = classify(facts({ path, type: "text/plain;charset=UTF-8", body }));
    return [...c.kinds].sort().join("+") + (c.operations.length ? ` ${c.operations}` : "");
  };
  it.each<[string, string, string, string?]>([
    ["joining", "40", "read"],
    ["joining a namespace with a token", '40/admin,{"token":"x"}', "read"],
    ["a pong", "3", "read"],
    ["an event", '42["update",{"a":1}]', "write update"],
    ["an event that wants an answer", '42/shop,7["buy",1]', "write buy"],
    ["a pong and an event", '3\x1e42["buy"]', "write buy"],
    ["a pong and something else", "3\x1eDROP", "opaque+write"],
    ["an event that is not JSON", "42[buy", "opaque+write"],
    ["the older form", "2:40", "read", "/socket.io/?EIO=3&sid=x"],
    ["the older form, twice", '1:312:42["buy",12]', "write buy", "/socket.io/?EIO=3&sid=x"],
    ["the older form, cut short", "100:2", "opaque+write", "/socket.io/?EIO=3&sid=x"],
    ["the older form with an empty packet", "0:1:2", "opaque+write", "/socket.io/?EIO=3&sid=x"],
    ["the older form with a wrong length", "x:40", "opaque+write", "/socket.io/?EIO=3&sid=x"],
    ["the same text elsewhere", "40", "opaque+write", "/api/run"],
    ["the same text without a version", "40", "opaque+write", "/socket.io/"],
  ])("%s", (_, body, expected, path) => expect(kind(body, path)).toBe(expected));

  it("reads the fields of an event, so that a rule about them holds", () => {
    expect(rule({ path: IO, type: "text/plain", body: '42["save",{"user":{"isAdmin":true}}]' })).toBe("ask: no identity changes");
    expect(classifyMessage(Buffer.from('42["save",{"role":1}]'), false, true).fields).toContain("role");
    expect([...classifyMessage(Buffer.from("40/admin,"), false, true).kinds]).toEqual(["read"]);
  });
});
