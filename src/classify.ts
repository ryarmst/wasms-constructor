// What a request does, as far as its method and body show it.
import { createHash } from "node:crypto";
import type { ReadConfig } from "./config.js";
import { chooses } from "./dispatch.js";
import { identityNames, isIdentityField, type IdentityChange } from "./identity.js";
import { pathForms } from "./rules.js";
import { Kind, parse as parseGraphQL, visit, type SelectionSetNode } from "graphql";

export type RequestKind = "read" | "write" | "destructive" | "opaque";

export interface RequestFacts {
  method: string;
  url: URL;
  /** Lower-case names. */
  headers: Record<string, string | string[] | undefined>;
  /** The decoded body. Undefined when it could not be read. */
  body: Buffer | undefined;
}

export interface Classified {
  /** More than one when a request is, say, a DELETE whose body cannot be read. `read` stands alone. */
  kinds: ReadonlySet<RequestKind>;
  /** GraphQL operations, SOAP operations and JSON-RPC methods. */
  operations: string[];
  /** Values of parameters such as `action`, with which applications choose between operations at one address. */
  actions: string[];
  /** What its address and its body choose, as `name=value`. See dispatch.ts. */
  chosen: string[];
  /** The request's own method and the ones it asks the server to use instead. */
  methods: string[];
  /** Normalised names of every member, form field, argument and element. See normaliseField. */
  fields: ReadonlySet<string>;
  /** Why the request is opaque. */
  opaque?: string;
  /** It opens a WebSocket. What is asked for follows in its messages. */
  handshake?: true;
  /** The engagement says that it only reads. Its method says otherwise. */
  declared?: true;
  /** It looks like one that ends a session: by its address, its method, or the name of what it asks for. */
  signsOut?: true;
  /** It writes, and looks like a change of an account, of how somebody signs in, or of what they may do. See identity.ts. */
  identity?: IdentityChange;
}

/** Everything by which a request says what it asks for. */
export const namesOf = ({ operations, actions }: Pick<Classified, "operations" | "actions">): string[] => [...new Set([...operations, ...actions])];

/** The method that the server acts on. Frameworks let a form, which can only send POST, ask for another one. */
export function effectiveMethod({ methods: [own = "", ...asked] }: Pick<Classified, "methods">): string {
  return (own === "POST" && asked.findLast((m) => /^(PUT|PATCH|DELETE)$/.test(m))) || own;
}

const DELETES = "delete|destroy|remove|purge|erase|wipe";
const NOT_PAST = "(?!(?:d|s|r|rs)(?![A-Za-z]))";
const DELETE_WORD = new RegExp(`(?<![A-Za-z])(?:mass|bulk|multi|batch|group)?(?:${DELETES})${NOT_PAST}`, "i");
const DELETE_HUMP = new RegExp(`(?<=[a-z0-9])(?:${DELETES.replace(/\b\w/g, (c) => c.toUpperCase())})${NOT_PAST}`);
/** `/posts/3/destroy`, `bulkDelete`, `host.massdelete`, `delete_account.php`. Not `/deleted` or `/removals`. */
const namesDeletion = (name: string) => DELETE_WORD.test(name) || DELETE_HUMP.test(name);
/** A name that ends a session, such as /logout, /auth/sign-off or /userLogOut. Not /catalog-out. */
export const SIGN_OUT = /((?<![A-Za-z])([Ll]og|[Ss]ign|LOG|SIGN)|(?<=[a-z])(Log|Sign))[-_]?([Oo]ut|[Oo]ff|OUT|OFF)(?![a-z])/;
const SESSION = "(?:(?:user|auth|login|access|refresh)[-_]?)?(?:sessions?|tokens?)";
/** `DELETE /api/session`, also with an id or `/delete` behind it. `/auth` is often only the folder of other things, such as `/auth/users`. */
const SESSION_PATH = new RegExp(`/(?:${SESSION}(?:/[^/]+)?|logins?|auth)(?:/(?:${DELETES}))?/?$`, "i");
/** Addresses at which OAuth and OpenID Connect servers take back a token or end the session. */
const SESSION_END = /\/((oauth2?|oidc|connect|auth|tokens?|sessions?)\/([^/]+\/)*(revoke|revocation|invalidate|end)|end[-_]?session)(\/|$)/i;
/** `deleteSession`, `sessionDestroy`, `revoke_token`. */
const END = "delete|destroy|remove|revoke|invalidate|end|terminate|close|expire";
const SESSION_CALL = new RegExp(`^(?:.*[-_./:])?(?:(?:${END})[-_]?(?:all[-_]?|my[-_]?|current[-_]?)?${SESSION}|${SESSION}[-_]?(?:${END}))$`, "i");

/** Whether a request looks like a sign-out. Applications end a session in many ways, and `/logout` is only one. */
function looksLikeSignOut(kinds: ReadonlySet<RequestKind>, paths: string[], names: string[]): boolean {
  if (paths.some((p) => SIGN_OUT.test(p)) || names.some((n) => SIGN_OUT.test(n) || SESSION_CALL.test(n))) return true;
  return (kinds.has("destructive") && paths.some((p) => SESSION_PATH.test(p))) || (!kinds.has("read") && paths.some((p) => SESSION_END.test(p))) || paths.some((p) => /\/end[-_]?session(\/|$)/i.test(p));
}

/** Fields whose value says what a request does. */
const ACTION = /^(action|act|do|op|operation|cmd|command|task|method)$/;

/** `is_admin`, `isAdmin` and `is-admin` are one name to most frameworks. */
export const normaliseField = (name: string) => name.toLowerCase().replace(/[_\-\s]/g, "");

const MAX_DEPTH = 40;
const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);
/** The methods of WebDAV that their standards define as safe (RFC 4918, 3253 and 5323). They come with a body. */
const DAV_READS = new Set(["PROPFIND", "REPORT", "SEARCH"]);
const OVERRIDES = ["x-http-method-override", "x-http-method", "x-method-override"];
/** Normalised names under which clients send the id of an operation that the server has stored. */
const STORED = new Set(["id", "documentid", "docid", "documenthash", "queryid", "queryhash"]);
const PERSISTED = "a persisted GraphQL query, sent as a hash";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const GRAPHQL_PATH = /(^|\/)(graphql|gql)(\/|$)/i;
/** Messages of the two GraphQL WebSocket protocols that carry no operation. */
const GRAPHQL_CONTROL = new Set(["connection_init", "connection_terminate", "ping", "pong", "complete", "stop"]);

class Reader {
  fields = new Set<string>();
  /** The fields that name a credential or a privilege, as they were sent. */
  identity = new Set<string>();
  operations: string[] = [];
  opaque: string | undefined;
  graphql: Array<"read" | "write"> = [];
  methods: string[] = [];
  /** What a parameter such as `action` asks for. */
  actions: string[] = [];
  chosen: string[] = [];
  /** Hashes of the documents that were read, and of those that were only named. */
  private readonly texts = new Set<string>();
  private readonly persisted: string[] = [];
  /** The id of a stored operation was sent, or its name. */
  private stored = false;
  private named = false;

  /** A server may run what is named by an id or a hash, and ignore the harmless text beside it. */
  finish(graphqlPath: boolean) {
    if (this.persisted.some((h) => !this.texts.has(h))) this.cannotRead(PERSISTED);
    if (this.stored && this.graphql.length) this.cannotRead("a GraphQL document beside the id of a stored one");
    if (graphqlPath && !this.graphql.length && (this.stored || this.named)) this.cannotRead("a stored GraphQL operation, sent without its text");
  }

  /** A member or parameter of a GraphQL request, which is not one of its variables. */
  private part(name: string, value: unknown) {
    if (value === null || value === undefined || value === "") return;
    if (STORED.has(normaliseField(name))) this.stored = true;
    if (name === "operationName") this.named = true;
    const { persistedQuery } = (name === "extensions" && typeof value === "object" ? value : {}) as { persistedQuery?: { sha256Hash?: unknown } };
    if (persistedQuery) this.persisted.push(String(persistedQuery.sha256Hash).toLowerCase());
  }

  /** A parameter of the address or a field of a form. */
  param(name: string, value: string, graphqlPath: boolean) {
    if (ACTION.test(name.toLowerCase())) this.actions.push(value.slice(0, 200));
    if (chooses(name, value)) this.chosen.push(`${name}=${value}`);
    const parsed = name === "variables" || name === "extensions" ? tryJson(value) : value;
    if (parsed === undefined && graphqlPath) this.cannotRead(`GraphQL ${name} that do not parse`);
    this.part(name, parsed);
    if (name === "query" && !this.document(value) && graphqlPath) this.cannotRead("a GraphQL document that does not parse");
  }

  /** The request inside a message. */
  payload(value: unknown) {
    if (value && typeof value === "object") for (const [name, v] of Object.entries(value)) this.part(name, v);
  }

  field(name: string) {
    // user[role], user.role and user/role name the same nested member in different frameworks.
    for (const part of new Set([...name.split(/[[\].:/$]+/), name])) {
      if (!part) continue;
      const normalised = normaliseField(part);
      this.fields.add(normalised);
      if (isIdentityField(part, normalised)) this.identity.add(part.slice(0, 100));
    }
  }

  cannotRead(why: string) {
    this.opaque ??= why;
  }

  /** Reads text as a GraphQL document. False when it is not one. */
  document(text: string): boolean {
    let doc;
    try {
      doc = parseGraphQL(text, { noLocation: true, maxTokens: 20_000 });
    } catch {
      return false;
    }
    let operations = 0;
    const fragments = new Map(doc.definitions.flatMap((d) => (d.kind === Kind.FRAGMENT_DEFINITION ? [[d.name.value, d.selectionSet] as const] : [])));
    visit(doc, {
      OperationDefinition: (node) => {
        operations++;
        this.graphql.push(node.operation === "mutation" ? "write" : "read");
        if (node.name) this.operations.push(node.name.value);
        this.rootFields(node.selectionSet, fragments, new Set());
      },
      Argument: (node) => this.field(node.name.value),
      ObjectField: (node) => this.field(node.name.value),
    });
    if (operations) this.texts.add(sha256(text));
    return operations > 0;
  }

  /** What an operation asks for first, also when it is inside a fragment. */
  private rootFields(set: SelectionSetNode, fragments: ReadonlyMap<string, SelectionSetNode>, seen: Set<string>) {
    for (const s of set.selections) {
      if (s.kind === Kind.FIELD) this.operations.push(s.name.value);
      else if (s.kind === Kind.INLINE_FRAGMENT) this.rootFields(s.selectionSet, fragments, seen);
      else if (!seen.has(s.name.value)) {
        seen.add(s.name.value);
        const fragment = fragments.get(s.name.value);
        if (fragment) this.rootFields(fragment, fragments, seen);
        else this.cannotRead("a GraphQL document with a fragment that is missing");
      }
    }
  }

  /** `request` says that the value is a request or a batch of them, and not something inside one. */
  json(value: unknown, onGraphQLPath: boolean, request: boolean, depth = 0): void {
    if (depth > MAX_DEPTH) return this.cannotRead("nested too deeply");
    if (typeof value === "string") {
      // JSON inside a JSON string, as multipart GraphQL and some RPC formats send it.
      const text = value.trim();
      if (/^[[{]/.test(text)) {
        const inner = tryJson(text);
        if (inner !== undefined) this.json(inner, onGraphQLPath, request, depth + 1);
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const v of value) this.json(v, onGraphQLPath, request, depth + 1);
      return;
    }
    if (!value || typeof value !== "object") return;
    const object = value as Record<string, unknown>;
    this.graphqlRequest(object, onGraphQLPath, request);
    if (typeof object.jsonrpc === "string" && typeof object.method === "string") this.operations.push(object.method);
    if (typeof object._method === "string") this.methods.push(object._method);
    for (const [name, v] of Object.entries(object)) {
      this.field(name);
      if (request && typeof v === "string" && ACTION.test(name.toLowerCase())) this.actions.push(v.slice(0, 200));
      if (request && typeof v === "string" && chooses(name, v)) this.chosen.push(`${name}=${v}`);
      this.json(v, onGraphQLPath, false, depth + 1);
    }
  }

  private graphqlRequest(object: Record<string, unknown>, onGraphQLPath: boolean, request: boolean) {
    this.part("extensions", object.extensions);
    const read = typeof object.query === "string" && this.document(object.query);
    if (!request) return;
    for (const [name, v] of Object.entries(object)) if (STORED.has(normaliseField(name))) this.part(name, v);
    if (read || !onGraphQLPath) return;
    if (typeof object.query === "string") return this.cannotRead("a GraphQL document that does not parse");
    if (Object.keys(object).some((n) => n === "operationName" || n === "variables" || STORED.has(normaliseField(n)))) this.cannotRead("a stored GraphQL operation, sent without its text");
  }

  form(text: string, graphqlPath: boolean) {
    for (const [name, value] of new URLSearchParams(text)) {
      this.field(name);
      if (name === "_method") this.methods.push(value);
      this.json(value, graphqlPath, name === "operations");
      this.param(name, value, graphqlPath);
    }
  }

  multipart(text: string, boundary: string, graphqlPath: boolean) {
    const parts = text.split(`--${boundary}`).slice(1, -1);
    if (!parts.length) return this.cannotRead("a multipart body without parts");
    for (const part of parts) {
      const end = part.indexOf("\r\n\r\n");
      const name = /content-disposition:[^\r\n]*?[;\s]name\*?=(?:"([^"]*)"|([^;\r\n]+))/i.exec(end < 0 ? part : part.slice(0, end));
      if (end < 0 || !name) return this.cannotRead("a multipart body that does not parse");
      const value = part.slice(end + 4).replace(/\r\n$/, "");
      const field = name[1] ?? name[2]!.trim();
      this.field(field);
      if (field === "_method") this.methods.push(value);
      this.json(value, graphqlPath, field === "operations");
      this.param(field, value, graphqlPath);
    }
  }

  xml(text: string) {
    if (/<!DOCTYPE|<!ENTITY/i.test(text)) return this.cannotRead("XML with a DTD");
    // An element in a comment is not one, and would hide the real operation.
    text = text.replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>/g, " ");
    const names = [...text.matchAll(/<([A-Za-z_][\w.-]*:)?([A-Za-z_][\w.-]*)([^<>]*)>/g)];
    if (!names.length) return this.cannotRead("XML that does not parse");
    for (const [, , element, attributes] of names) {
      this.field(element!);
      for (const [, attribute] of attributes!.matchAll(/([\w:.-]+)\s*=\s*["']/g)) this.field(attribute!);
    }
    const body = names.findIndex((n) => n[2] === "Body");
    if (names[0]![2] === "Envelope" && body >= 0 && names[body + 1]) this.operations.push(names[body + 1]![2]!);
  }
}

function tryJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Whether an address is that of an Engine.IO server, the layer below Socket.IO. A server elsewhere would read the
 * same text as something else, so it has to be the path that the library uses unless it is told otherwise.
 */
export const isEngineIo = (url: URL) => /\/(socket|engine)\.io\/?$/.test(url.pathname) && url.searchParams.has("EIO");

/** Reads one Engine.IO packet. Returns undefined when it is not one that is known here. */
function packet(reader: Reader, text: string): RequestKind | undefined {
  // Closing, ping, pong, the change from polling to a WebSocket, and nothing at all.
  if (/^([12356]|[23]probe)$/.test(text)) return "read";
  // A message of Socket.IO: its type, a namespace, the number of an answer, and JSON.
  const [, type, , json = ""] = /^4([0-4])(\/[^,]*,?)?(?:\d*)([[{"][\s\S]*)?$/.exec(text) ?? [];
  if (type === undefined) return undefined;
  const value = json ? tryJson(json) : undefined;
  if (json && value === undefined) return undefined;
  if (value !== undefined) reader.json(value, false, false);
  // Joining and leaving a namespace, also with a token, is part of connecting.
  if (type === "0" || type === "1") return "read";
  if (type === "2" && Array.isArray(value) && typeof value[0] === "string") reader.operations.push(value[0]);
  return value === undefined ? undefined : "write";
}

/** The packets of one POST, when the connection has not become a WebSocket yet. */
function packets(body: string, version: string | null): string[] | undefined {
  if (version !== "3") return body.split("\x1e");
  const found: string[] = [];
  for (let at = 0; at < body.length; ) {
    const length = /^(\d{1,9}):/.exec(body.slice(at, at + 10))?.[1];
    if (!length) return undefined;
    at += length.length + 1;
    if (!Number(length) || at + Number(length) > body.length) return undefined;
    found.push(body.slice(at, at + Number(length)));
    at += Number(length);
  }
  return found;
}

const one = (h: string | string[] | undefined) => (Array.isArray(h) ? h.join(", ") : (h ?? ""));

function readBody(reader: Reader, body: Buffer, contentType: string, graphqlPath: boolean) {
  if (body.includes(0)) return reader.cannotRead("a binary body");
  const text = body.toString("utf8").replace(/^\uFEFF/, "").trim();
  if (!text) return;
  const type = contentType.split(";")[0]!.trim().toLowerCase();
  const boundary = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  if (type === "multipart/form-data") return boundary ? reader.multipart(body.toString("utf8"), boundary[1] ?? boundary[2]!, graphqlPath) : reader.cannotRead("a multipart body without a boundary");
  if (type === "application/graphql") return reader.document(text) ? undefined : reader.cannotRead("a GraphQL document that does not parse");
  // The content decides before the header does: some servers accept JSON sent as text/plain.
  const json = tryJson(text);
  if (json !== undefined && (typeof json === "object" || type.endsWith("json"))) {
    reader.json(json, graphqlPath, true);
    return;
  }
  if (text.startsWith("<")) return reader.xml(text);
  if (type === "application/x-www-form-urlencoded") return reader.form(text, graphqlPath);
  reader.cannotRead(type ? `a ${type} body that does not parse` : "a body without a type that does not parse");
}

function ofMethod(method: string): RequestKind {
  const m = method.trim().toUpperCase();
  if (m === "DELETE") return "destructive";
  return SAFE.has(m) || DAV_READS.has(m) ? "read" : "write";
}

/** Whether the engagement says that a request only reads. What deletes, signs out or cannot be read stays what it is. */
function isDeclared(reads: readonly ReadConfig[], { kinds, signsOut }: Classified, reader: Reader, path: string): boolean {
  if (!reads.length || signsOut || reader.methods.length || kinds.size !== 1 || !kinds.has("write")) return false;
  const names = [...reader.operations, ...reader.actions];
  const { permitted } = pathForms(path);
  return reads.some((r) => permitted.every((p) => new RegExp(r.path, "i").test(p)) && (r.operation === undefined || (names.length > 0 && names.every((n) => new RegExp(r.operation!, "i").test(n)))));
}

function result(reader: Reader, kinds: Set<RequestKind>, method: string, path = ""): Classified {
  // Many applications delete with a POST, and only a name says so. A read is left alone: it often shows a page that asks first.
  const called = [...reader.operations, ...reader.actions];
  const paths = pathForms(path).all;
  if (kinds.has("write") && [...paths, ...called].some(namesDeletion)) kinds.add("destructive");
  if (reader.opaque) kinds.add("opaque");
  if (kinds.size > 1) kinds.delete("read");
  // A read may name a role or an address to look for. Only a write changes one.
  const names = kinds.has("read") ? [] : identityNames(paths, called);
  const identity = !kinds.has("read") && (reader.identity.size || names.length) ? { identity: { fields: [...reader.identity], names } } : {};
  return { kinds, operations: [...new Set(reader.operations)], actions: [...new Set(reader.actions)], chosen: [...new Set(reader.chosen)], methods: [method, ...reader.methods.map((m) => m.trim().toUpperCase())], fields: reader.fields, ...(looksLikeSignOut(kinds, paths, called) ? { signsOut: true as const } : {}), ...identity, ...(reader.opaque ? { opaque: reader.opaque } : {}) };
}

/** `reads` are the requests that the engagement calls reads. */
export function classify(request: RequestFacts, reads: readonly ReadConfig[] = []): Classified {
  const reader = new Reader();
  const graphqlPath = GRAPHQL_PATH.test(request.url.pathname);
  for (const [name, value] of request.url.searchParams) {
    reader.field(name);
    if (name === "_method") reader.methods.push(value);
    reader.param(name, value, graphqlPath);
    if (graphqlPath && name === "variables") reader.json(tryJson(value), false, false);
  }
  for (const h of OVERRIDES) if (request.headers[h]) reader.methods.push(one(request.headers[h]));
  const method = request.method.toUpperCase();
  // Only what such a server gets with every request of a page: it must not make another kind of request look harmless.
  const engineIo = method === "POST" && isEngineIo(request.url) && request.body && !request.body.includes(0) && !reader.methods.length ? packets(request.body.toString("utf8"), request.url.searchParams.get("EIO"))?.map((p) => packet(reader, p)) : undefined;
  if (engineIo?.length && engineIo.every((k) => k !== undefined)) return result(reader, new Set<RequestKind>(engineIo), method);
  if (request.body === undefined) reader.cannotRead("a body too large to read, or in an unknown encoding");
  else readBody(reader, request.body, one(request.headers["content-type"]), graphqlPath);
  reader.finish(graphqlPath);

  const kinds = new Set<RequestKind>();
  if (reader.graphql.length && (method === "POST" || SAFE.has(method))) for (const g of reader.graphql) kinds.add(g);
  else {
    kinds.add(ofMethod(method));
    // A GET with a body is unusual enough not to count as a plain read.
    if (SAFE.has(method) && request.body?.length) kinds.add("write");
  }
  for (const m of reader.methods) kinds.add(ofMethod(m));
  // Some SOAP servers choose the operation by the header and not by the body.
  const action = one(request.headers.soapaction) || (/;\s*action="?([^";]+)/i.exec(one(request.headers["content-type"]))?.[1] ?? "");
  const named = action.replace(/["'\s]/g, "").split(/[/#:]/).at(-1);
  if (named) reader.operations.push(named);
  const found = result(reader, kinds, method, request.url.pathname);
  if (isDeclared(reads, found, reader, request.url.pathname)) {
    // What the engagement calls a read changes nothing, whatever its fields are called.
    const { identity: _, ...read } = found;
    return { ...read, kinds: new Set(["read"]), declared: true };
  }
  return { ...found, ...(one(request.headers.upgrade).toLowerCase() === "websocket" ? { handshake: true as const } : {}) };
}

/** One message a client sends over a WebSocket. */
export function classifyMessage(data: Buffer, isBinary: boolean, engineIo = false): Classified {
  const reader = new Reader();
  const text = data.toString("utf8").trim();
  const known = engineIo && !isBinary ? packet(reader, text) : undefined;
  if (known) return result(reader, new Set<RequestKind>([known]), "MESSAGE");
  if (isBinary) reader.cannotRead("a binary message");
  // Socket.IO puts a numeric packet type before the JSON; a number alone is a ping or pong.
  else if (!/^\d{0,4}$/.test(text)) {
    const json = tryJson(text.replace(/^\d+(?=[[{])/, ""));
    if (json === undefined || typeof json !== "object") reader.cannotRead("a message that is not JSON");
    else {
      reader.json(json, false, false);
      reader.payload((json as { payload?: unknown }).payload);
      reader.finish(false);
      const type = (json as { type?: unknown }).type;
      if (reader.graphql.length) return result(reader, new Set<RequestKind>(reader.graphql), "MESSAGE");
      if (!(typeof type === "string" && GRAPHQL_CONTROL.has(type))) return result(reader, new Set<RequestKind>(["write"]), "MESSAGE");
    }
  }
  return result(reader, new Set<RequestKind>([reader.opaque ? "write" : "read"]), "MESSAGE");
}
