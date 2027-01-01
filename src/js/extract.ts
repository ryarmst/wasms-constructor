// Finds what scripts would request, and what they do in the browser. Works offline and never runs a script.
import { parse as parseGraphQL } from "graphql";
import { chooses, chosenIn, withChosen } from "../dispatch.js";
import { ADDS_PARAM, isFunction, keyName, load, lookup, ScriptError, shareGlobals, walk, type Module, type Node } from "./ast.js";
import { nameOf, OutOfTime, Resolver, type Env, type Ref, type Text } from "./resolve.js";

export interface Script {
  url: string;
  source: string;
}
export interface Position {
  script: string;
  line: number;
  column: number;
}
export interface Operation {
  type: "query" | "mutation" | "subscription";
  name?: string;
  /** The top-level fields. */
  fields: string[];
}
export interface Call {
  kind: "http" | "websocket" | "events";
  /** Undefined when the script does not say. */
  method?: string;
  /** Gaps are written {name}. Relative to the page, unless it has a host. */
  url: string;
  /** The beginning of the address is not known. */
  baseUnknown?: true;
  query: string[];
  body: string[];
  /** The body holds more than `body` says. */
  bodyOpen?: true;
  headers: string[];
  /** It sends a file. */
  upload?: true;
  at: Position[];
}
export interface Unresolved {
  what: string;
  excerpt: string;
  at: Position;
}
export interface Extracted {
  calls: Call[];
  operations: Array<Operation & { at: Position }>;
  /** Strings that look like paths and that no call uses. */
  paths: Array<{ path: string; at: Position }>;
  /** Addresses that a script sends the browser to, such as `location.href = "/profile"`. */
  pages: Array<{ url: string; query: string[]; at: Position }>;
  hosts: Array<{ host: string; at: Position }>;
  routes: Array<{ path: string; at: Position }>;
  storage: Array<{ area: string; key: string; at: Position }>;
  listeners: Array<{ originCheck: "strict" | "wildcard" | "none" | "unknown"; at: Position }>;
  sinks: Array<{ type: string; source?: string; at: Position }>;
  /** Scripts that are named, by URL, and may not have been loaded. */
  scripts: string[];
  secrets: Array<{ type: string; shown: string; at: Position }>;
  unresolved: Unresolved[];
  /** What was left out, and why. */
  skipped: Array<{ script: string; why: string }>;
}

const MAX_SCRIPT = 12 * 1024 * 1024;
const MAX_EXPANSIONS = 4000;
/** What a client for requests is usually called. */
const CLIENT = /^(axios|http|api|client|request|ajax)$/i;
const VERBS = new Set(["get", "post", "put", "patch", "delete", "del", "head", "options", "getJSON"]);
/** Settings that only a component for uploads has, and where it keeps the address and the name of the file's field. */
const UPLOADS = ["allowedMimeType", "allowedFileType", "itemAlias", "autoUpload", "autoProcessQueue", "uploadMultiple", "acceptedFiles", "acceptedFileTypes", "maxFileSize", "maxFilesize", "max_file_size", "maxFiles", "paramName", "fieldName", "fileParameterName", "file_data_name", "simultaneousUploads", "chunkSize", "chunk_size", "retryDelays", "multipart", "multipart_params", "beforeUpload", "showUploadList", "encType"];
const UPLOADER = /upload|dropzone|resumable/i;
const UPLOAD_ADDRESS = ["url", "endpoint", "uploadUrl", "uploadURL", "target", "action"];
const UPLOAD_FIELD = ["itemAlias", "paramName", "fieldName", "fileParameterName", "file_data_name"];
/** What holds `location`. A build keeps these names, as they are the browser's own. */
const WINDOW = /^_?(window|self|globalThis|global|top|parent|document|defaultView|opener)$/;
const SERVED_PAGE = /^[\w-]+(\/[\w-]+)*\.(php|aspx?|jspx?|html?|do|action|cgi)$/i;
const HTTP = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|QUERY)$/;
const CLIENT_OPTIONS = new Set(["params", "headers", "searchParams", "json", "body", "data", "signal", "timeout", "responseType", "withCredentials", "query", "method", "url", "baseURL", "transformResponse", "cache", "credentials", "onUploadProgress"]);
const SECRETS: Array<[string, RegExp]> = [
  ["Google API key", /\bAIza[\w-]{35}\b/],
  ["AWS access key", /\b(AKIA|ASIA)[A-Z0-9]{16}\b/],
  ["Stripe key", /\b[sr]k_(live|test)_[A-Za-z0-9]{16,}/],
  ["GitHub token", /\bgh[pousr]_[A-Za-z0-9]{36}\b/],
  ["Slack token", /\bxox[abpr]-[\w-]{10,}/],
  ["JSON Web Token", /\beyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]{8,}/],
  ["Private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
];
/** Hosts that libraries mention in messages and namespaces. */
const DOCUMENTATION = /(^|\.)(w3\.org|reactjs\.org|react\.dev|github\.com|githubusercontent\.com|mozilla\.org|npmjs\.com|npms\.io|whatwg\.org|ietf\.org|json-schema\.org|stackoverflow\.com|wikipedia\.org|vuejs\.org|angular\.io|mui\.com|chromium\.org|webkit\.org|example\.com|schema\.org|medium\.com|unicode\.org|apache\.org|opensource\.org|feross\.org|fb\.me|bit\.ly|goo\.gl|lodash\.com|jquery\.com|webpack\.js\.org|redux\.js\.org|tc39\.es|adobe\.com)$/;
const STATIC = /\.(m?js|css|map|png|jpe?g|gif|svg|ico|webp|avif|woff2?|ttf|eot|mp[34]|webm|wasm|html?)$/i;

export function textOf(text: Text): string {
  return text
    .map((p) => (typeof p === "string" ? p : `{${p.name}}`))
    .join("")
    .replace(/(\{\w*\}){2,}/g, (gaps) => /\{\w+\}/.exec(gaps)?.[0] ?? "{}");
}

/**
 * An address without its fragment. The parts of `location` are empty here, so its own host leaves `///path` or
 * `https://:/path`, which becomes `/path`. `//cdn.test/x` is another host.
 */
const cleaned = (whole: string) =>
  whole
    .split("#")[0]!
    .replace(/^((https?|wss?):)?\/\/(?=[/:]|$):?/, "")
    .replace(/^\/\/(?=[\w-]+(\.[\w-]+)+(:\d+)?([/?]|$))/, "https://")
    .replace(/(^|[^:])\/{2,}/g, "$1/");

/** Two templates that differ only in what their gaps are called are one. */
export const templateKey = (url: string) => url.replace(/\{[^}]*\}/g, "{}");

export function extract(scripts: Script[], within = 20_000): Extracted {
  const out: Extracted = { calls: [], operations: [], paths: [], pages: [], hosts: [], routes: [], storage: [], listeners: [], sinks: [], scripts: [], secrets: [], unresolved: [], skipped: [] };
  const deadline = Date.now() + within;
  const modules: Module[] = [];
  for (const s of scripts) {
    if (Date.now() > deadline) out.skipped.push({ script: s.url, why: "no time left" });
    else if (s.source.length > MAX_SCRIPT) out.skipped.push({ script: s.url, why: "larger than 12 MB" });
    else
      try {
        modules.push(load(s.url, s.source));
      } catch (err) {
        if (!(err instanceof ScriptError)) throw err;
        out.skipped.push({ script: s.url, why: err.message });
      }
  }
  try {
    shareGlobals(modules);
    new Extraction(modules, out, deadline).run();
  } catch (err) {
    if (!(err instanceof OutOfTime || err instanceof RangeError)) throw err;
    out.skipped.push({ script: "(all)", why: err instanceof OutOfTime ? "the time limit was reached; results are incomplete" : "nested too deeply; results are incomplete" });
  }
  return out;
}

interface Found {
  kind: Call["kind"] | "page";
  upload?: true;
  urls: Text[];
  methods: Text[];
  query: string[];
  body: string[];
  open: boolean;
  headers: string[];
  /** Functions whose callers are needed to say more. */
  needs: Set<Node>;
}
type Look = (env: Env) => Found | undefined;

/** What the query of an address chooses. Its values can have gaps, which choose nothing. */
const chosenOf = (search: string) => chosenIn([...search.matchAll(/(?:^|&)([^=&{}]+)=([^&]*)/g)].map((m): [string, string] => [m[1]!, m[2]!]));

class Extraction {
  private readonly r: Resolver;
  private readonly calls = new Map<string, Call>();
  /** Calls that turned out to be requests through a wrapper. */
  private readonly used = new Set<Node>();
  private readonly seen = new Map<string, Set<string>>();
  private readonly routed = new Set<Node>();
  private readonly lines = new Map<Module, number[]>();
  private expansions = 0;

  constructor(
    private readonly modules: Module[],
    private readonly out: Extracted,
    deadline: number,
  ) {
    this.r = new Resolver(modules, deadline);
  }

  run() {
    const later: Node[] = [];
    const strings: Node[] = [];
    const built: Node[] = [];
    for (const m of this.modules) {
      for (const n of walk(m.root)) {
        this.r.tick();
        if (n.type === "CallExpression" || n.type === "NewExpression") {
          if (!this.navigation(n) && !this.primitive(n)) later.push(n);
          this.browser(n);
          if (this.choosesIn(n)) built.push(n);
        } else if (n.type === "AssignmentExpression") this.assignment(n);
        else if (n.type === "ImportExpression") this.script(n.source, n);
        else if (n.type === "ObjectExpression") this.object(n);
        else if ((n.type === "Literal" && typeof n.value === "string") || n.type === "TemplateLiteral") strings.push(n);
        else if (n.type === "BinaryExpression" && n.operator === "+" && n.parent?.type !== "BinaryExpression" && n.right.type === "Literal" && /\.m?js$/.test(n.right.value)) this.chunks(n);
      }
    }
    // Client libraries come second, so that a call that was followed into its wrapper is not counted again.
    for (const n of later) if (!this.used.has(n) && !this.upload(n)) this.client(n);
    this.out.calls = [...this.calls.values()];
    for (const n of built) {
      this.r.refuel(3000);
      // `url.setArgument("action", "order.list")`, or `makeUrl({ action: "order.list" })`.
      const object = n.callee.type === "MemberExpression" && ADDS_PARAM.test(keyName(n.callee) ?? "") ? n.callee.object : n;
      for (const t of this.r.built(object.type === "MemberExpression" ? object.object : object)) this.choice(textOf(t), n);
    }
    for (const n of strings) this.string(n);
  }

  private at(node: Node): Position {
    const { source, url } = node.module as Module;
    let starts = this.lines.get(node.module);
    if (!starts) {
      starts = [0];
      for (let i = source.indexOf("\n"); i >= 0; i = source.indexOf("\n", i + 1)) starts.push(i + 1);
      this.lines.set(node.module, starts);
    }
    let low = 0;
    for (let high = starts.length; high - low > 1; ) {
      const middle = (low + high) >> 1;
      if (starts[middle]! <= node.start) low = middle;
      else high = middle;
    }
    return { script: url, line: low + 1, column: node.start - starts[low]! + 1 };
  }

  private once(list: string, key: string): boolean {
    const set = this.seen.get(list) ?? new Set();
    this.seen.set(list, set);
    return !set.has(key) && Boolean(set.add(key));
  }

  // ---- Requests ----

  /** fetch, XMLHttpRequest, sendBeacon, WebSocket and EventSource. */
  private primitive(n: Node): boolean {
    const { callee, arguments: args } = n;
    const name = callee.type === "MemberExpression" ? keyName(callee) : callee.name;
    if (n.type === "NewExpression") {
      if (name !== "WebSocket" && name !== "EventSource") return false;
      this.expand(n, (env) => this.found(name === "WebSocket" ? "websocket" : "events", env, { url: args[0] }));
      return true;
    }
    if (name === "sendBeacon") {
      this.expand(n, (env) => this.found("http", env, { url: args[0], method: "POST", body: args[1] }));
      return true;
    }
    if (name === "open" && callee.type === "MemberExpression" && args.length >= 2 && this.isXhr(callee.object, args[0])) {
      const send = this.sendOf(n);
      this.expand(n, (env) => this.found("http", env, { url: args[1], method: args[0], body: send }));
      return true;
    }
    if (args[0] && this.isFetch(callee)) {
      this.expand(n, (env) => {
        const request = this.r.follow(args[0], env).find((r) => r.node.type === "NewExpression" && r.node.callee.name === "Request");
        return this.options(env, args[0], request ? request.node.arguments[1] : args[1], "GET");
      });
      return true;
    }
    return false;
  }

  /** `location.replace(url)`, `location.href = url` and `window.open(url)`: a page that no link leads to. */
  private navigation(n: Node): boolean {
    let url: Node | undefined;
    if (n.type === "AssignmentExpression") {
      const { left } = n;
      if (n.operator === "=" && (this.isLocation(left) || (left.type === "MemberExpression" && /^(href|pathname)$/.test(keyName(left) ?? "") && this.isLocation(left.object)))) url = n.right;
    } else if (n.type === "CallExpression") {
      const { callee, arguments: args } = n;
      const name = callee.type === "MemberExpression" ? keyName(callee) : callee.name;
      if ((name === "replace" || name === "assign") && callee.type === "MemberExpression" && this.isLocation(callee.object)) url = args[0];
      if (name === "open" && (callee.type === "MemberExpression" ? this.isWindow(callee.object) : !lookup(callee.scope, "open"))) url = args[0];
    }
    if (!url) return false;
    this.expand(n, (env) => this.found("page", env, { url: url! }));
    return true;
  }

  private isWindow(node: Node): boolean {
    return node.type === "Identifier" ? WINDOW.test(node.name) && !lookup(node.scope, node.name) : node.type === "MemberExpression" && WINDOW.test(keyName(node) ?? "");
  }

  private isLocation(node: Node): boolean {
    return node.type === "Identifier" ? node.name === "location" && !lookup(node.scope, "location") : node.type === "MemberExpression" && keyName(node) === "location" && this.isWindow(node.object);
  }

  private isFetch(callee: Node): boolean {
    const direct = (c: Node): boolean => (c.type === "Identifier" ? c.name === "fetch" && !lookup(c.scope, "fetch") : c.type === "MemberExpression" && keyName(c) === "fetch" && /^(window|self|globalThis|global)$/.test(c.object.name ?? ""));
    if (direct(callee)) return true;
    if (callee.type !== "Identifier" && callee.type !== "MemberExpression") return false;
    this.r.refuel(500);
    return this.r.follow(callee, new Map()).some((r) => direct(r.node) || (r.node.type === "CallExpression" && keyName(r.node.callee) === "bind" && direct(r.node.callee.object)));
  }

  private isXhr(object: Node, method: Node): boolean {
    if (method.type === "Literal" && HTTP.test(String(method.value).toUpperCase())) return true;
    this.r.refuel(500);
    return this.r.follow(object, new Map()).some((r) => r.node.type === "NewExpression" && r.node.callee.name === "XMLHttpRequest");
  }

  private sendOf(open: Node): Node | undefined {
    let fn = open.parent;
    while (fn.parent && !isFunction(fn)) fn = fn.parent;
    for (const n of walk(fn)) if (n.type === "CallExpression" && n.callee.type === "MemberExpression" && keyName(n.callee) === "send" && n.callee.object.name === open.callee.object.name) return n.arguments[0];
    return undefined;
  }

  /** A component that sends files, such as `new FileUploader({ url })` or `<Upload action="/files">`. */
  private upload(n: Node): boolean {
    const { callee, arguments: args } = n;
    const isNew = n.type === "NewExpression";
    const name = nameOf(callee);
    const named = isNew ? UPLOADER.test(name) : name === "fileupload";
    // In other calls the settings follow the component, as in `jsx(Upload, { action })`. An object after an address is what a client sends.
    const isComponent = !isNew && !named && !VERBS.has(name) && (args[0]?.type === "Identifier" || args[0]?.type === "MemberExpression" || args[0]?.value === "form");
    for (const given of isNew ? args.slice(0, 3) : named ? args.slice(0, 1) : isComponent ? args.slice(1, 2) : []) {
      let config = given;
      if (given.type === "Identifier" && n.type === "NewExpression") {
        this.r.refuel(500);
        config = this.r.follow(given, new Map()).find((r) => r.node.type === "ObjectExpression")?.node;
      }
      if (config?.type !== "ObjectExpression") continue;
      const values = new Map<string, Node>(config.properties.filter((p: Node) => p.type === "Property").map((p: Node) => [keyName(p) ?? "", p.value]));
      const url = UPLOAD_ADDRESS.map((k) => values.get(k)).find(Boolean);
      if (!url || !(named || UPLOADS.some((k) => values.has(k)))) continue;
      this.r.refuel(3000);
      this.expand(n, (env) => {
        const found = this.options(env, url, given, "POST");
        if (!found) return undefined;
        const field = UPLOAD_FIELD.map((k) => values.get(k)).find(Boolean);
        const names = field ? this.r.texts(field, env).map(textOf).filter((t) => t && !t.includes("{")) : [];
        const methods = found.methods.filter((m) => HTTP.test(textOf(m).toUpperCase()));
        return { ...found, upload: true, open: true, methods: methods.length ? methods : [["POST"]], body: [...found.body, ...names] };
      });
      return true;
    }
    return false;
  }

  /** axios, jQuery, ky and others: `x.post(url, data)`, `x({ url, method })`. */
  private client(n: Node) {
    if (n.type !== "CallExpression") return;
    const { callee, arguments: args } = n;
    if (!args[0]) return;
    const name = callee.type === "MemberExpression" ? keyName(callee) : undefined;
    const jquery = callee.type === "MemberExpression" && /^(\$|jQuery)$/.test(callee.object.name ?? "");
    if (name && VERBS.has(name) && !/^(router|app|server|cache|headers?|params|map)$/i.test(callee.object.name ?? "")) {
      this.r.refuel(3000);
      const base = this.baseOf(callee.object) ?? (jquery ? [] : undefined);
      const method = name === "del" ? "DELETE" : name === "getJSON" ? "GET" : name.toUpperCase();
      this.expand(n, (env) => {
        const url = this.r.texts(args[0], env);
        // `x.get("./name")` is often a module or a file. A client is known by its name, and a write by its method.
        // Maps have a `delete` too, so a minified client needs a longer path for that.
        const dotted = CLIENT.test(nameOf(callee.object)) || /^(POST|PUT|PATCH)$/.test(method) ? /^\.\/[\w{]/ : method === "DELETE" ? /^\.\/[\w{][^/]*\/./ : undefined;
        const isPath = url.some((t) => typeof t[0] === "string" && (/^(\/|https?:\/\/)[\w{]/.test(textOf(t)) || dotted?.test(textOf(t))));
        if (!isPath && base === undefined) {
          // A wrapper of a client that could not be followed is still worth its callers.
          const first = url[0]?.[0];
          return typeof first === "object" && first.param && CLIENT.test(nameOf(callee.object)) ? this.found("http", env, { url: args[0], method, base, body: args[1] }) : undefined;
        }
        const withBody = /^(POST|PUT|PATCH)$/.test(method);
        const second = args[1] && this.r.follow(args[1], env).find((r) => r.node.type === "ObjectExpression");
        const isOptions = second && second.node.properties.length > 0 && second.node.properties.every((p: Node) => p.type === "SpreadElement" || CLIENT_OPTIONS.has(keyName(p) ?? ""));
        if (!withBody || (isOptions && !args[2])) return this.options(env, args[0], args[1], method, base, true);
        const found = this.found("http", env, { url: args[0], method, base, body: args[1] });
        const more = args[2] && this.options(env, args[0], args[2], method, base, true);
        return found && more ? { ...found, query: more.query, headers: more.headers } : found;
      });
      return;
    }
    // A configuration object with an address, and with something that only a request has.
    let given: Node;
    let config = args.slice(0, 2).find((a: Node) => a.type === "ObjectExpression");
    if (!config && args.length === 1 && args[0].type === "Identifier" && (name === "request" || name === "ajax" || !name)) {
      this.r.refuel(500);
      config = this.r.follow(args[0], new Map()).find((r) => r.node.type === "ObjectExpression")?.node;
      given = args[0];
    }
    if (!config) return;
    const names = new Set(config.properties.map((p: Node) => (p.type === "Property" ? keyName(p) : undefined)));
    const separate = config === args[1];
    if (!(separate || names.has("url")) || !["method", "type", "data", "params", "body", "dataType", "baseURL", ...(jquery ? ["success", "url"] : [])].some((k) => names.has(k))) return;
    if (separate && !(names.has("method") || names.has("type"))) return;
    this.r.refuel(3000);
    const base = this.baseOf(callee.type === "MemberExpression" ? callee.object : callee) ?? (jquery ? [] : undefined);
    this.expand(n, (env) => {
      const url = separate ? args[0] : config.properties.find((p: Node) => keyName(p) === "url").value;
      const [text] = this.r.texts(url, env);
      const isAddress = names.has("baseURL") || base !== undefined || (text && /^(\/|https?:|\{)/.test(textOf(text)));
      if (!isAddress || (separate && !/[a-z]/i.test(textOf(text!).replace(/\{\w*\}/g, "")))) return undefined;
      const found = this.options(env, url, given ?? config, "GET", base);
      // `{ type: "x" }` is a request only with an HTTP method.
      return found && !names.has("method") && names.has("type") && !found.methods.some((m) => HTTP.test(textOf(m).toUpperCase())) ? undefined : found;
    });
  }

  /** The base address of `axios.create({ baseURL })` and similar. Undefined when it is no such client. */
  private baseOf(object: Node): Text | undefined {
    for (const { node, env } of this.r.follow(object, new Map())) {
      if (node.type !== "CallExpression" || !/^(create|extend|defaults|createInstance)$/.test(keyName(node.callee) ?? "")) continue;
      for (const config of node.arguments) {
        for (const key of ["baseURL", "baseUrl", "prefixUrl", "prefix"]) {
          const [value] = this.r.follow(config, env).flatMap((c) => this.r.member(c, key));
          if (value) return this.r.texts(value.node, value.env)[0] ?? [];
        }
      }
      return [];
    }
    return undefined;
  }

  /** A request whose method, body and headers are in an options object. */
  private options(env: Env, url: Node, options: Node | undefined, fallback: string, base?: Text, fixed = false): Found | undefined {
    const refs = options ? this.r.follow(options, env) : [];
    // Helpers that merge objects lose their name in a build: `spread({ method }, more)`.
    if (options?.type === "CallExpression") for (const a of options.arguments) refs.push(...this.r.follow(a, env));
    const get = (...names: string[]): Ref | undefined => {
      for (const name of names) {
        const assigned = options?.type === "Identifier" ? lookup(options.scope, options.name)?.props.get(name)?.[0] : undefined;
        if (assigned) return { node: assigned, env };
        const [found] = refs.flatMap((r) => (r.param ? [] : this.r.member(r, name)));
        if (found) return found;
      }
      return undefined;
    };
    const method = fixed ? undefined : get("method", "type");
    if (!base) {
      const own = get("baseURL", "baseUrl");
      if (own) base = this.r.texts(own.node, own.env)[0];
    }
    let body = get("body", "data", "json");
    let query = get("params", "searchParams", "query");
    // `isWrite ? (o.data = x) : (o.params = x)`
    if (body && query && body.node.name && body.node.name === query.node.name) /^(GET|HEAD)$/i.test(typeof method === "object" ? textOf(this.r.texts(method.node, method.env)[0] ?? []) : fallback) ? (body = undefined) : (query = undefined);
    const found = this.found("http", env, { url, method: method ?? fallback, base, body, query, headers: get("headers") });
    if (found && !fixed) for (const r of refs) if (r.param) found.needs.add(r.param);
    return found;
  }

  private found(kind: Found["kind"], env: Env, spec: { url: Node; method?: Node | Ref | string; base?: Text | undefined; body?: Node | Ref | undefined; query?: Ref | undefined; headers?: Ref | undefined }): Found | undefined {
    const ref = (x: Node | Ref): Ref => (x.node ? (x as Ref) : { node: x, env });
    const needs = new Set<Node>();
    let urls = this.r.texts(spec.url, env);
    if (spec.base?.length) urls = urls.map((u) => (/^https?:/.test(textOf(u)) ? u : joinUrl(spec.base!, u)));
    for (const u of urls) for (const fn of this.neededFor(u)) needs.add(fn);
    let methods: Text[] = [];
    if (typeof spec.method === "string") methods = [[spec.method]];
    else if (spec.method) {
      const m = ref(spec.method);
      methods = this.r.texts(m.node, m.env);
      for (const t of methods) for (const p of t) if (typeof p !== "string" && p.param) needs.add(p.param);
      if (m.param) needs.add(m.param);
    }
    const body = spec.body ? this.fields(ref(spec.body), 0) : { names: [], open: false, params: [] };
    for (const p of body.params) needs.add(p);
    const query = spec.query ? this.fields(spec.query, 0) : { names: [], params: [] };
    for (const p of query.params) needs.add(p);
    // `url += "?page=" + page`
    const appended = spec.url.type === "Identifier" ? (lookup(spec.url.scope, spec.url.name)?.appended ?? []) : [];
    const added = appended.flatMap((a) => this.r.texts(a, env)).flatMap((t) => [...textOf(t).matchAll(/(?:^|[?&])([\w.[\]-]+)=/g)].map((m) => m[1]!));
    const headers = spec.headers ? this.fields(spec.headers, 0).names.filter((h) => !/^(content-type|accept)$/i.test(h) && !h.includes(".")) : [];
    return { kind, urls, methods, query: [...query.names, ...added], body: body.names, open: body.open, headers, needs };
  }

  /**
   * The functions whose callers have to be read to know an address. An id in the
   * middle of a path is a parameter of the route, and its callers would only add examples.
   */
  private neededFor(text: Text): Node[] {
    const needed: Node[] = [];
    text.forEach((p, i) => {
      if (typeof p === "string" || !p.param) return;
      const before = text.slice(0, i).map((x) => (typeof x === "string" ? x : "{}")).join("");
      const after = text.slice(i + 1).map((x) => (typeof x === "string" ? x : "{}")).join("");
      // `${path}?${toQuery(given)}`: the callers say what it asks for.
      if (/[^?]\?$/.test(before) && after === "") return void needed.push(p.param);
      if (before.includes("?")) return /[?&][^=&]+=$/.test(before) && chooses(/([^?&=]+)=$/.exec(before)![1]!) ? void needed.push(p.param) : undefined;
      const hasPath = /\/[A-Za-z]/.test(before);
      const wholeSegment = before.endsWith("/") && (after === "" || /^[/?#]/.test(after));
      if (!hasPath || !wholeSegment) return void needed.push(p.param);
      if (after === "" && this.namesPaths(p.param, p.name)) needed.push(p.param);
    });
    return needed;
  }

  /** Whether the callers of a function mostly pass fixed words, such as "orders", and not ids. */
  private namesPaths(fn: Node, name: string): boolean {
    const index = fn.params.findIndex((p: Node) => (p.type === "AssignmentPattern" ? p.left.name : p.name) === name || fn.params.length === 1);
    if (index < 0) return false;
    const given = this.r.callsTo(fn).slice(0, 40).map((s) => s.call.arguments[index]);
    const words = given.filter((a) => a && ((a.type === "Literal" && /^[a-z][\w/-]*[a-z]\w*$/i.test(String(a.value))) || (a.type === "TemplateLiteral" && a.quasis.some((q: Node) => /[a-z]\//i.test(q.value.raw)))));
    return words.length > 0 && words.length * 2 >= given.length;
  }

  /** The names of the members that a body, query or header object has. */
  private fields(ref: Ref, depth: number, prefix = ""): { names: string[]; open: boolean; params: Node[] } {
    const names: string[] = [];
    const params: Node[] = [];
    let open = false;
    const add = (r: { names: string[]; open: boolean; params: Node[] }) => {
      names.push(...r.names);
      params.push(...r.params);
      open ||= r.open;
    };
    if (depth > 6) return { names, open: true, params };
    const assigned = ref.node.type === "Identifier" ? lookup(ref.node.scope, ref.node.name) : undefined;
    if (assigned && !assigned.param) for (const name of assigned.props.keys()) names.push(prefix + name);
    for (const r of this.r.follow(ref.node, ref.env)) {
      const { node, env } = r;
      if (r.param) {
        params.push(r.param);
        open = true;
      } else if (node.type === "ObjectExpression") {
        for (const p of node.properties) {
          if (p.type === "SpreadElement") {
            add(this.fields({ node: p.argument, env }, depth + 1, prefix));
            continue;
          }
          const name = keyName(p) ?? (p.computed ? this.r.texts(p.key, env).map(textOf)[0] : undefined);
          if (!name || name.includes("{")) {
            open = true;
            continue;
          }
          names.push(prefix + name);
          if (p.value.type === "ObjectExpression" && depth < 4) names.push(...this.fields({ node: p.value, env }, depth + 1, `${prefix}${name}.`).names);
        }
      } else if (node.type === "CallExpression" && keyName(node.callee) === "stringify") add(this.fields({ node: node.arguments[0], env }, depth + 1, prefix));
      else if (this.r.isObjectHelper(node, "assign")) for (const a of node.arguments) add(this.fields({ node: a, env }, depth + 1, prefix));
      else if (node.type === "NewExpression" && /^(FormData|URLSearchParams|Headers|Blob)$/.test(node.callee.name ?? "")) {
        if (node.arguments[0] && node.callee.name !== "FormData") add(this.fields({ node: node.arguments[0], env }, depth + 1, prefix));
        const target = node.parent?.type === "VariableDeclarator" ? node.parent.id.name : node.parent?.type === "AssignmentExpression" ? node.parent.left.name : undefined;
        if (target) {
          let fn = node.parent;
          while (fn.parent && !isFunction(fn)) fn = fn.parent;
          for (const n of walk(fn)) if (n.type === "CallExpression" && n.callee.type === "MemberExpression" && n.callee.object.name === target && /^(append|set)$/.test(keyName(n.callee) ?? "")) {
            const name = this.r.texts(n.arguments[0], env).map(textOf)[0];
            if (name && !name.includes("{")) names.push(prefix + name);
            else open = true;
          }
        } else if (node.callee.name === "FormData") open = true;
      } else if (node.type === "ArrayExpression" && node.elements[0]) add(this.fields({ node: node.elements[0], env }, depth + 1, prefix));
      else if (node.type !== "Literal" && !(node.type === "Identifier" && node.name === "undefined") && node.type !== "UnaryExpression") open = true;
    }
    return { names: [...new Set(names)], open, params: [...new Set(params)] };
  }

  /** Reports a request, once for each caller that decides something about it. */
  private expand(node: Node, look: Look, env: Env = new Map(), at = node, depth = 0): void {
    this.r.refuel();
    const found = look(env);
    if (!found) return;
    const [fn] = [...found.needs].filter((f) => !env.has(f) && this.r.callsTo(f).length);
    if (fn && depth < 6 && this.expansions < MAX_EXPANSIONS * 5) {
      const sites = this.r.callsTo(fn).slice(0, MAX_EXPANSIONS);
      for (const site of sites) {
        this.expansions++;
        this.used.add(site.call);
        this.expand(node, look, new Map([...env, ...site.env, [fn, { args: site.call.arguments }]]), site.call, depth + 1);
      }
      return;
    }
    this.report(found, at, node);
  }

  private page(found: Found, at: Node) {
    for (const u of found.urls) {
      // `${this.service.hostServer}/ftp/x`: what is named like a host stands for the application's own.
      const whole = textOf(u).trim().replace(/^\{\w*(host|origin|server|domain|baseurl)\w*\}(?=\/[A-Za-z])/i, "");
      // `javascript:`, `mailto:` and the like. An address whose beginning is not known says too little.
      if (/^(?!https?:)[a-z][\w+.-]*:/i.test(whole) || /^[{#?]/.test(whole)) continue;
      const [, route = ""] = whole.split(/#(.*)/s);
      const [address = "", search = ""] = cleaned(whole).split(/\?(.*)/s);
      if (!/^\.?\/|^https?:\/\//.test(address) && !SERVED_PAGE.test(address)) continue;
      if (STATIC.test(address) && !/\.html?$/i.test(address)) continue;
      const plain = address.replace(/^\.\//, "/") + (/^!?\//.test(route) ? `#${route.split("?")[0]}` : "");
      if (!/[A-Za-z]/.test(plain.replace(/^https?:\/\/[^/]*/, "").replace(/\{[^}]*\}/g, ""))) continue;
      const query = [...search.matchAll(/(?:^|&)([^=&{}]+)=/g)].map((m) => m[1]!);
      const url = withChosen(plain, chosenOf(search));
      if (this.once("pages", templateKey(url)) && this.out.pages.length < 500) this.out.pages.push({ url, query, at: this.at(at) });
    }
  }

  private report(found: Found, at: Node, sink: Node) {
    const { kind } = found;
    if (kind === "page") return this.page(found, at);
    for (const u of found.urls) {
      const whole = textOf(u);
      if (/^(blob|data|about|file|(chrome|moz)[\w-]*):/.test(whole) || (/^[^?{]*$/.test(whole) && STATIC.test(whole))) continue;
      let [address = "", search = ""] = cleaned(whole).split(/\?(.*)/s);
      // Relative to the page, which for an application with a base address of "." is its root.
      if (address.startsWith("./")) address = address.slice(1);
      const path = address.replace(/^(https?|wss?):\/\/[^/]*/, "");
      const known = /[A-Za-z]/.test(path.replace(/\{[^}]*\}/g, ""));
      if (!known) {
        if (!/^https?:\/\/[^/{]+\/?$/.test(address)) this.unresolved(found.kind === "http" ? "a request to an address that is not known" : `a ${found.kind} address that is not known`, at === sink ? sink : at);
        continue;
      }
      const query = [...[...search.matchAll(/(?:^|&)([^=&{}]+)=/g)].map((m) => m[1]!), ...found.query];
      const base = /^\{[^}]*\}/.test(address);
      // One address for many operations: each that is chosen by a fixed value is a request of its own.
      const url = withChosen(base ? address.replace(/^\{[^}]*\}\/?/, "/") : address, chosenOf(search));
      const methods = found.kind === "http" ? found.methods.map((m) => textOf(m).toUpperCase()) : ["GET"];
      for (const m of methods.length ? methods : ["GET"]) {
        const method = HTTP.test(m) ? m : undefined;
        const key = `${found.kind} ${method} ${templateKey(url)}`;
        const call: Call = this.calls.get(key) ?? { kind, ...(method ? { method } : {}), url, ...(base ? { baseUnknown: true as const } : {}), query: [], body: [], headers: [], at: [] };
        const merge = (a: string[], b: string[]) => [...new Set([...a, ...b])].slice(0, 60);
        call.query = merge(call.query, query);
        call.body = merge(call.body, found.body);
        call.headers = merge(call.headers, found.headers);
        if (found.open) call.bodyOpen = true;
        if (found.upload) call.upload = true;
        if (call.at.length < 3) call.at.push(this.at(at));
        this.calls.set(key, call);
      }
    }
  }

  private unresolved(what: string, node: Node) {
    if (this.out.unresolved.length >= 200 || !this.once("unresolved", `${node.module.url}:${node.start}`)) return;
    const { source } = node.module as Module;
    let around = node;
    while (around.parent && around.end - around.start < 160 && around.parent.end - around.parent.start < 600) around = around.parent;
    this.out.unresolved.push({ what, excerpt: source.slice(around.start, Math.min(around.end, around.start + 600)), at: this.at(node) });
  }

  // ---- Everything else ----

  private browser(n: Node) {
    const { callee, arguments: args } = n;
    const name = callee.type === "MemberExpression" ? keyName(callee) : callee.name;
    const object = callee.type === "MemberExpression" ? callee.object : undefined;
    const text = (node: Node) => {
      this.r.refuel(2000);
      return this.r.texts(node, new Map()).map(textOf)[0] ?? "";
    };
    if (n.type === "NewExpression") {
      if (/^(Shared)?Worker$/.test(name ?? "") && args[0]) this.script(args[0], n);
      if (name === "Function" && args.length && args.some((a: Node) => a.type !== "Literal")) this.sink("Function", last(args), n);
      return;
    }
    const area = object && this.storageArea(object);
    if (area && /^(getItem|setItem|removeItem)$/.test(name ?? "") && args[0]) this.store(area, text(args[0]), n);
    if (name === "open" && object && /indexedDB$/i.test(object.name ?? keyName(object) ?? "") && args[0]) this.store("indexedDB", text(args[0]), n);
    if (name === "addEventListener" && args[0]?.value === "message" && (!object || (object.type === "Identifier" && /^(window|self|globalThis|parent|top)$/.test(object.name)))) this.listener(args[1], n);
    if (name === "importScripts") for (const a of args) this.script(a, n);
    if (name === "eval" && !object && args[0] && args[0].type !== "Literal") this.sink("eval", args[0], n);
    if ((name === "write" || name === "writeln") && object?.name === "document" && args[0]?.type !== "Literal") this.sink("document.write", args[0], n);
    if (name === "insertAdjacentHTML" && args[1]?.type !== "Literal") this.sink("insertAdjacentHTML", args[1], n);
    if (/^set(Timeout|Interval)$/.test(name ?? "") && args[0]?.type === "BinaryExpression") this.sink(name, args[0], n);
  }

  private storageArea(object: Node): string | undefined {
    const name = object.type === "MemberExpression" ? keyName(object) : object.name;
    return name === "localStorage" || name === "sessionStorage" ? name : undefined;
  }

  private store(area: string, key: string, at: Node) {
    if (key && key !== "{}" && this.once("storage", `${area} ${key}`)) this.out.storage.push({ area, key, at: this.at(at) });
  }

  private listener(handler: Node, at: Node) {
    this.r.refuel(2000);
    const fn = handler && this.r.follow(handler, new Map()).find((r) => isFunction(r.node))?.node;
    let originCheck: Extracted["listeners"][number]["originCheck"] = fn ? "none" : "unknown";
    if (fn)
      for (const n of walk(fn)) {
        if (n.type !== "MemberExpression" || keyName(n) !== "origin") continue;
        const p = n.parent;
        const exact = (p.type === "BinaryExpression" && /^[!=]==?$/.test(p.operator)) || (p.type === "CallExpression" && p.arguments.includes(n) && /^(includes|has|indexOf)$/.test(keyName(p.callee) ?? ""));
        if (exact) originCheck = "strict";
        // Part of the origin is compared, or it goes somewhere that this does not follow.
        else if (originCheck !== "strict") originCheck = p.type === "MemberExpression" && /^(startsWith|endsWith|indexOf|includes|match|search)$/.test(keyName(p) ?? "") ? "wildcard" : "unknown";
      }
    this.out.listeners.push({ originCheck, at: this.at(at) });
  }

  private sink(type: string, value: Node, at: Node) {
    if (this.out.sinks.length < 500) this.out.sinks.push({ type, ...(value ? { source: (value.module as Module).source.slice(value.start, Math.min(value.end, value.start + 120)) } : {}), at: this.at(at) });
  }

  private assignment(n: Node) {
    if (this.navigation(n)) return;
    const { left, right } = n;
    if (left.type !== "MemberExpression") return;
    const name = keyName(left);
    const area = this.storageArea(left.object);
    if (area && name) this.store(area, name, n);
    else if ((name === "innerHTML" || name === "outerHTML" || name === "srcdoc") && right.type !== "Literal") this.sink(name, right, n);
    else if (name === "cookie" && left.object.name === "document") {
      this.r.refuel(2000);
      const key = this.r.texts(right, new Map()).map(textOf)[0]?.split("=")[0]?.trim();
      if (key) this.store("cookie", key, n);
    } else if (name === "onmessage" && /^(window|self)$/.test(left.object.name ?? "")) this.listener(right, n);
  }

  private object(n: Node) {
    const props = new Map<string, Node>(n.properties.filter((p: Node) => p.type === "Property").map((p: Node) => [keyName(p) ?? "", p.value]));
    if (props.has("dangerouslySetInnerHTML")) this.sink("dangerouslySetInnerHTML", props.get("dangerouslySetInnerHTML"), n);
    if (props.get("kind")?.value === "Document" && props.has("definitions")) this.compiled(props.get("definitions"));
    const path = props.get("path");
    if (!path || !["component", "element", "Component", "components", "lazy", "loader", "loadComponent", "loadChildren", "children", "redirectTo", "getComponent"].some((k) => props.has(k))) return;
    this.r.refuel(2000);
    const own = this.r.texts(path, new Map()).map(textOf)[0] ?? "";
    const parents: string[] = [];
    for (let p = n.parent; p; p = p.parent) {
      if (p.type !== "ObjectExpression") continue;
      const above = p.properties.find((x: Node) => x.type === "Property" && keyName(x) === "path");
      if (!above) break;
      parents.unshift(this.r.texts(above.value, new Map()).map(textOf)[0] ?? "");
    }
    const full = own.startsWith("/") ? own : `/${[...parents, own].map((s) => s.replace(/^\/|\/\*?$/g, "")).filter(Boolean).join("/")}`;
    if (path.type === "Literal" || path.type === "TemplateLiteral") this.routed.add(path);
    if (!/[A-Za-z]/.test(full.replace(/\{[^}]*\}/g, "")) || !/^\/[\w\-.:/{}()?*+|\\[\]^$]*$/.test(full)) return;
    if (this.once("routes", full)) this.out.routes.push({ path: full, at: this.at(n) });
  }

  /** A GraphQL document that a build step has already parsed. */
  private compiled(definitions: Node | undefined) {
    for (const d of definitions?.elements ?? []) {
      const get = (n: Node, name: string) => n?.properties?.find((p: Node) => keyName(p) === name)?.value;
      if (get(d, "kind")?.value !== "OperationDefinition") continue;
      const fields = (get(get(d, "selectionSet"), "selections")?.elements ?? []).map((s: Node) => get(get(s, "name"), "value")?.value).filter(Boolean);
      this.operation(get(d, "operation")?.value, get(get(d, "name"), "value")?.value, fields, d);
    }
  }

  private operation(type: Operation["type"], name: string | undefined, fields: string[], at: Node) {
    if (this.once("operations", `${type} ${name ?? fields.join()}`)) this.out.operations.push({ type, ...(name ? { name } : {}), fields, at: this.at(at) });
  }

  private callParts?: Set<string>;
  private callPaths?: Set<string>;

  /** The paths of all calls and opened pages. */
  private wholeCalls(): Set<string> {
    return (this.callPaths ??= new Set([...this.calls.values(), ...this.out.pages].map(({ url }) => `/${templateKey(url.split("?")[0]!).replace(/^https?:\/\/[^/]*/, "").split("/").filter(Boolean).join("/")}`)));
  }

  /** The addresses of all calls, and what they begin and end with. */
  private partsOfCalls(): Set<string> {
    if (!this.callParts) {
      this.callParts = new Set();
      for (const c of this.calls.values()) {
        const segments = templateKey(c.url).replace(/^https?:\/\/[^/]*/, "").split("/").filter(Boolean);
        for (let i = 0; i < segments.length; i++) {
          this.callParts.add(`/${segments.slice(i).join("/")}`);
          this.callParts.add(`/${segments.slice(0, i + 1).join("/")}`);
        }
      }
      for (const p of this.out.pages) this.callParts.add(templateKey(p.url.split("?")[0]!).replace(/\/$/, ""));
    }
    return this.callParts;
  }

  /** Whether a call gives a parameter that chooses an operation a fixed value. */
  private choosesIn({ type, callee, arguments: args }: Node): boolean {
    if (type !== "CallExpression") return false;
    const fixed = (name: unknown, value: Node) => typeof name === "string" && chooses(name, value?.type === "Literal" ? String(value.value) : "");
    const name = (callee.type === "MemberExpression" ? keyName(callee) : callee.name) ?? "";
    if (args.length === 2 && ADDS_PARAM.test(name)) return fixed(args[0].value, args[1]);
    return /(url|uri|href|link)$/i.test(name) && args[0]?.type === "ObjectExpression" && args[0].properties.some((p: Node) => p.type === "Property" && fixed(keyName(p), p.value));
  }

  /** An address that chooses an operation, when no request or page with it was found. */
  private choice(text: string, at: Node) {
    const [, address, search] = /^(?:\.?\/)?((?:[\w~-][\w.~-]*\/)*[\w~-][\w.~-]*)?\?([^\s#]+)/.exec(text) ?? [];
    if (!address || !search) return;
    const chosen = chosenIn(new URLSearchParams(search.replace(/&amp;/g, "&")));
    if (!chosen.length) return;
    const path = withChosen(`/${address}`, chosen);
    const known = (url: string) => url.replace(/^https?:\/\/[^/]*/, "").replace(/^\/?/, "/") === path;
    // A call may also be put together from this and what comes before it.
    if (this.out.calls.some((x) => known(x.url) || (text.startsWith("/") && x.url.endsWith(path))) || this.out.pages.some((x) => known(x.url))) return;
    if (this.once("paths", path) && this.out.paths.length < 1000) this.out.paths.push({ path, at: this.at(at) });
  }

  private string(n: Node) {
    const text: string = n.type === "Literal" ? n.value : n.quasis.map((q: Node, i: number) => (q.value.cooked ?? "") + (i < n.expressions.length ? `{${nameOf(n.expressions[i])}}` : "")).join("");
    if (/^\s*(query|mutation|subscription|fragment|\{)[\s\w({]/.test(text.replace(/^(\s*#[^\n]*\n)+/, "")) && text.length < 100_000) {
      // Fragments are inserted between the parts of a tagged template.
      const document = n.type === "Literal" ? text : n.quasis.map((q: Node) => q.value.cooked ?? "").join(" ");
      try {
        for (const d of parseGraphQL(document, { noLocation: true, maxTokens: 20_000 }).definitions) if (d.kind === "OperationDefinition") this.operation(d.operation, d.name?.value, d.selectionSet.selections.flatMap((s) => (s.kind === "Field" ? [s.name.value] : [])), n);
      } catch {
        // It is not GraphQL.
      }
      return;
    }
    if (text.length > 2000 && !text.startsWith("-----BEGIN")) return;
    for (const [type, re] of SECRETS) {
      const m = re.exec(text);
      if (m && this.once("secrets", m[0])) this.out.secrets.push({ type, shown: `${m[0].slice(0, 8)}...`, at: this.at(n) });
    }
    if (/^(\.{0,2}\/)*[\w@~-][\w@./~-]*\.m?js$/.test(text) && text.length < 300) this.scriptName(text, n.module);
    const absolute = /^(?:https?|wss?):\/\/([a-z0-9.-]+\.[a-z]{2,}(?::\d+)?)(?:[/?#]|$)/i.exec(text);
    if (absolute && !DOCUMENTATION.test(absolute[1]!.split(":")[0]!) && this.once("hosts", absolute[1]!)) this.out.hosts.push({ host: absolute[1]!, at: this.at(n) });
    if (this.routed.has(n)) return;
    if (text.includes("?")) this.choice(text, n);
    // `/orders/:id` is filled in by a function that the extractor did not see.
    const path = text.split(/[?#]/)[0]!.replace(/\/:(\w+)/g, "/{$1}");
    if (!/^\/[A-Za-z_][\w.~-]*(\/(?:[\w.~:-]|\{\w*\})+)*\/?$/.test(path) || STATIC.test(path)) return;
    // One word is as likely a page or a regular expression as an API.
    if (!/^\/(api|rest|graphql|gql|v\d+|rpc|ajax|services?|internal|admin)(\/|$)/i.test(path) && path.split("/").filter(Boolean).length < 2) return;
    const key = templateKey(path).replace(/\/$/, "");
    // With parameters it is a whole address, also where a longer one begins like it.
    if (path.includes("{") ? this.wholeCalls().has(key) : this.partsOfCalls().has(key)) return;
    if (this.once("paths", templateKey(path)) && this.out.paths.length < 1000) this.out.paths.push({ path, at: this.at(n) });
  }

  // ---- Scripts that are named ----

  private script(node: Node, at: Node) {
    this.r.refuel(2000);
    for (const t of this.r.texts(node, new Map())) if (t.every((p) => typeof p === "string") && /\.m?js(\?|$)/.test(t.join(""))) this.scriptName(t.join(""), at.module);
  }

  private chunks(n: Node) {
    this.r.refuel(200_000);
    for (const name of this.r.fileNames(n)) this.scriptName(name, n.module);
  }

  private scriptName(name: string, from: Module) {
    try {
      // "./x.js" is beside this script. A bare "assets/x.js" is counted from the root of the site.
      const url = /^(\.|\/|https?:)/.test(name) ? new URL(name, from.url) : new URL(`/${name}`, from.url);
      if (this.once("scripts", url.href)) this.out.scripts.push(url.href);
    } catch {
      // It is not an address.
    }
  }
}

const last = <T>(list: T[]) => list[list.length - 1];

function joinUrl(base: Text, path: Text): Text {
  const end = base[base.length - 1];
  const start = path[0];
  if (typeof end === "string" && end.endsWith("/") && typeof start === "string" && start.startsWith("/")) return [...base.slice(0, -1), end.slice(0, -1), ...path];
  const slash = (typeof end === "string" && end.endsWith("/")) || (typeof start === "string" && start.startsWith("/"));
  return slash ? [...base, ...path] : [...base, "/", ...path];
}
