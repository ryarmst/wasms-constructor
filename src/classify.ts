// What a request does, as far as its method and body show it.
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
  /** The request's own method and the ones it asks the server to use instead. */
  methods: string[];
  /** Normalised names of every member, form field, argument and element. See normaliseField. */
  fields: ReadonlySet<string>;
  /** Why the request is opaque. */
  opaque?: string;
}

/** `is_admin`, `isAdmin` and `is-admin` are one name to most frameworks. */
export const normaliseField = (name: string) => name.toLowerCase().replace(/[_\-\s]/g, "");

const MAX_DEPTH = 40;
const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);
const OVERRIDES = ["x-http-method-override", "x-http-method", "x-method-override"];
const GRAPHQL_PATH = /(^|\/)(graphql|gql)(\/|$)/i;
/** Messages of the two GraphQL WebSocket protocols that carry no operation. */
const GRAPHQL_CONTROL = new Set(["connection_init", "connection_terminate", "ping", "pong", "complete", "stop"]);

class Reader {
  fields = new Set<string>();
  operations: string[] = [];
  opaque: string | undefined;
  graphql: Array<"read" | "write"> = [];
  methods: string[] = [];

  field(name: string) {
    // user[role], user.role and user/role name the same nested member in different frameworks.
    for (const part of name.split(/[[\].:/$]+/)) if (part) this.fields.add(normaliseField(part));
    this.fields.add(normaliseField(name));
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

  json(value: unknown, onGraphQLPath: boolean, depth = 0): void {
    if (depth > MAX_DEPTH) return this.cannotRead("nested too deeply");
    if (typeof value === "string") {
      // JSON inside a JSON string, as multipart GraphQL and some RPC formats send it.
      const text = value.trim();
      if (/^[[{]/.test(text)) {
        const inner = tryJson(text);
        if (inner !== undefined) this.json(inner, onGraphQLPath, depth + 1);
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const v of value) this.json(v, onGraphQLPath, depth + 1);
      return;
    }
    if (!value || typeof value !== "object") return;
    const object = value as Record<string, unknown>;
    this.graphqlRequest(object, onGraphQLPath && depth <= 1);
    if (typeof object.jsonrpc === "string" && typeof object.method === "string") this.operations.push(object.method);
    if (typeof object._method === "string") this.methods.push(object._method);
    for (const [name, v] of Object.entries(object)) {
      this.field(name);
      this.json(v, onGraphQLPath, depth + 1);
    }
  }

  private graphqlRequest(object: Record<string, unknown>, expected: boolean) {
    if (typeof object.query === "string" && this.document(object.query)) return;
    const extensions = object.extensions as { persistedQuery?: unknown } | undefined;
    if (extensions && typeof extensions === "object" && extensions.persistedQuery) return this.cannotRead("a persisted GraphQL query, sent as a hash");
    if (!expected) return;
    if (typeof object.query === "string") return this.cannotRead("a GraphQL document that does not parse");
    if ("operationName" in object || "variables" in object || "id" in object || "documentId" in object || "doc_id" in object) this.cannotRead("a stored GraphQL operation, sent without its text");
  }

  form(text: string) {
    for (const [name, value] of new URLSearchParams(text)) {
      this.field(name);
      if (name === "_method") this.methods.push(value);
      this.json(value, false);
      if (name === "query") this.document(value);
    }
  }

  multipart(text: string, boundary: string) {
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
      this.json(value, false);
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

const one = (h: string | string[] | undefined) => (Array.isArray(h) ? h.join(", ") : (h ?? ""));

function readBody(reader: Reader, body: Buffer, contentType: string, graphqlPath: boolean) {
  if (body.includes(0)) return reader.cannotRead("a binary body");
  const text = body.toString("utf8").replace(/^\uFEFF/, "").trim();
  if (!text) return;
  const type = contentType.split(";")[0]!.trim().toLowerCase();
  const boundary = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  if (type === "multipart/form-data") return boundary ? reader.multipart(body.toString("utf8"), boundary[1] ?? boundary[2]!) : reader.cannotRead("a multipart body without a boundary");
  if (type === "application/graphql") return reader.document(text) ? undefined : reader.cannotRead("a GraphQL document that does not parse");
  // The content decides before the header does: some servers accept JSON sent as text/plain.
  const json = tryJson(text);
  if (json !== undefined && (typeof json === "object" || type.endsWith("json"))) {
    reader.json(json, graphqlPath);
    return;
  }
  if (text.startsWith("<")) return reader.xml(text);
  if (type === "application/x-www-form-urlencoded") return reader.form(text);
  reader.cannotRead(type ? `a ${type} body that does not parse` : "a body without a type that does not parse");
}

function ofMethod(method: string): RequestKind {
  const m = method.trim().toUpperCase();
  if (m === "DELETE") return "destructive";
  return SAFE.has(m) ? "read" : "write";
}

function result(reader: Reader, kinds: Set<RequestKind>, method: string): Classified {
  if (reader.opaque) kinds.add("opaque");
  if (kinds.size > 1) kinds.delete("read");
  return { kinds, operations: [...new Set(reader.operations)], methods: [method, ...reader.methods.map((m) => m.trim().toUpperCase())], fields: reader.fields, ...(reader.opaque ? { opaque: reader.opaque } : {}) };
}

export function classify(request: RequestFacts): Classified {
  const reader = new Reader();
  const graphqlPath = GRAPHQL_PATH.test(request.url.pathname);
  for (const [name, value] of request.url.searchParams) {
    reader.field(name);
    if (name === "_method") reader.methods.push(value);
    if (name === "query" && !reader.document(value) && graphqlPath) reader.cannotRead("a GraphQL document that does not parse");
    if (graphqlPath && (name === "variables" || name === "extensions")) reader.json({ [name]: tryJson(value) }, false);
  }
  if (graphqlPath && !request.url.searchParams.has("query") && ["operationName", "id", "documentId", "doc_id"].some((n) => request.url.searchParams.has(n))) reader.cannotRead("a stored GraphQL operation, sent without its text");
  for (const h of OVERRIDES) if (request.headers[h]) reader.methods.push(one(request.headers[h]));
  if (request.body === undefined) reader.cannotRead("a body too large to read, or in an unknown encoding");
  else readBody(reader, request.body, one(request.headers["content-type"]), graphqlPath);

  const kinds = new Set<RequestKind>();
  const method = request.method.toUpperCase();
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
  return result(reader, kinds, method);
}

/** One message a client sends over a WebSocket. */
export function classifyMessage(data: Buffer, isBinary: boolean): Classified {
  const reader = new Reader();
  const text = data.toString("utf8").trim();
  if (isBinary) reader.cannotRead("a binary message");
  // Socket.IO puts a numeric packet type before the JSON; a number alone is a ping or pong.
  else if (!/^\d{0,4}$/.test(text)) {
    const json = tryJson(text.replace(/^\d+(?=[[{])/, ""));
    if (json === undefined || typeof json !== "object") reader.cannotRead("a message that is not JSON");
    else {
      reader.json(json, false);
      const type = (json as { type?: unknown }).type;
      if (reader.graphql.length) return result(reader, new Set<RequestKind>(reader.graphql), "MESSAGE");
      if (!(typeof type === "string" && GRAPHQL_CONTROL.has(type))) return result(reader, new Set<RequestKind>(["write"]), "MESSAGE");
    }
  }
  return result(reader, new Set<RequestKind>([reader.opaque ? "write" : "read"]), "MESSAGE");
}
