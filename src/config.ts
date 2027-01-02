import { readFile } from "node:fs/promises";
import { isSeq, parse, parseDocument } from "yaml";
import * as z from "zod";
import type { Upstream } from "./upstream.js";

export const regex = z.string().refine((s) => {
  try {
    new RegExp(s, "i");
    return true;
  } catch {
    return false;
  }
}, "not a valid regular expression");

const Match = z.strictObject({
  writes: z.boolean().optional(),
  kind: z.enum(["read", "write", "destructive", "opaque"]).optional(),
  method: z.string().optional(),
  host: z.string().optional(),
  port: z.number().int().min(1).max(65535).optional(),
  path: regex.optional(),
  operation: regex.optional(),
  bodyField: z.union([z.string(), z.array(z.string()).min(1)]).optional(),
  /** Requests that look like a sign-out: /logout, DELETE /session, a `logout` mutation, a revoked token. */
  signOut: z.boolean().optional(),
  /** Writes that look like a change of an account, a credential or a privilege, by their fields, path or operation. The names are in identity.ts. */
  identityChange: z.boolean().optional(),
});

export const Rule = z.strictObject({ name: z.string().min(1), match: Match, then: z.enum(["allow", "ask", "refuse"]) });

/** Requests that only read, although their method says otherwise. With `operation`, each one that a request names has to match. */
const Read = z.strictObject({ path: regex, operation: regex.optional() });

const Code = z.strictObject({
  from: z.enum(["person", "totp"]),
  via: z.string().default("sms"),
  /** States that share a channel (a phone, say) sign in one at a time. */
  channel: z.string().optional(),
  validFor: z.string().regex(/^\d+[sm]$/, "use a number with s or m, such as 5m").default("5m"),
});

const State = z
  .strictObject({
    name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 _-]{0,39}$/, "use letters, digits, spaces, - and _"),
    signIn: z.enum(["form", "static", "person"]).optional(),
    secret: z.string().optional(),
    /** Where a sign-in begins, relative to the first target. For form this is /login unless it says otherwise, and for person the first page. */
    loginUrl: z.string().optional(),
    /** form: paths of the sign-in's own requests, for applications that hash the password in the page. */
    loginRequests: regex.optional(),
    fields: z.strictObject({ username: z.string().optional(), password: z.string().optional(), submit: z.string().optional(), code: z.string().optional() }).default({}),
    code: Code.optional(),
    /** Requests that renew a session, which are let through while a crawl keeps the State read-only. */
    refreshRequests: regex.default("/(refresh|refresh[-_]?token|token/refresh|oauth/token|renew)(/|$)"),
    /** static: the header the secret's value is sent in. */
    header: z.string().default("Authorization"),
    /** An address that answers with 2xx only to a signed-in user. Tells whether a session is still good. */
    checkUrl: z.string().optional(),
    /** What a scan gets with the session, by name, besides cookies and the Authorization header. */
    lend: z
      .strictObject({
        headers: z.array(z.string().regex(/^[a-z0-9-]+$/i, "use a header name").refine((h) => !/^(cookie|host|content-.*|transfer-encoding|connection)$/i.test(h), "this header does not belong to a session").transform((h) => h.toLowerCase())).default([]),
        localStorage: z.array(z.string()).default([]),
        sessionStorage: z.array(z.string()).default([]),
        /** Cookies to lend although a sign-in host gets them too. */
        cookies: z.array(z.string()).default([]),
      })
      .default({ headers: [], localStorage: [], sessionStorage: [], cookies: [] }),
  })
  .refine((s) => !(s.signIn === "form" || s.signIn === "static") || s.secret, "form and static sign-in need a secret")
  .refine((s) => !s.code || s.signIn === "form", "code is for form sign-in")
  .transform((s) => ({ ...s, loginUrl: s.loginUrl ?? (s.signIn === "person" ? "/" : "/login") }));

const origin = z.string().transform((s, ctx) => {
  try {
    const url = new URL(s);
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error();
    if (url.pathname !== "/" || url.search || url.hash || url.username) throw new Error();
    return url.origin;
  } catch {
    ctx.addIssue({ code: "custom", message: "use an origin such as http://127.0.0.1:8081, without a path" });
    return z.NEVER;
  }
});

const hostname = z.string().regex(/^[a-z0-9.-]+$/, "use a lower-case host name");

export const Exclusion = z
  .strictObject({
    /** Matched against the whole address, with and without its query. */
    url: regex.optional(),
    path: regex.optional(),
    method: z.string().optional(),
    /** A GraphQL or SOAP operation, or a JSON-RPC method. */
    operation: regex.optional(),
    reason: z.string().min(1),
  })
  .refine((e) => e.path !== undefined || e.url !== undefined, "an exclusion needs a path or a url");

const Scope = z.strictObject({
  /** `paths` are matched from the first character on. Without them the whole origin is in scope. */
  targets: z.array(z.strictObject({
    origin,
    paths: z.array(regex).min(1).optional(),
    /** It is on the internet. Without this a target has to have a local address, and with it a public one. */
    public: z.boolean().default(false),
  })).min(1),
  exclude: z.array(Exclusion).default([]),
  signIn: z.array(hostname).default([]),
  /** Sign-in hosts on this machine or in a private network. Those under signIn have to have a public address. */
  localSignIn: z.array(hostname).default([]),
  assets: z.array(hostname).default([]),
  unlistedAssets: z.enum(["allow", "ask", "refuse"]).default("ask"),
  /** After this nothing is sent any more. */
  until: z.iso.datetime({ offset: true, error: "use a date and time with a zone, such as 2027-01-15T18:00:00Z" }).optional(),
}).transform((s) => ({ ...s, signIn: [...new Set([...s.signIn, ...s.localSignIn])] }));

/** A host with a port, 443 unless it names one. */
const hostPort = z
  .string()
  .regex(/^[a-z0-9.-]+(:\d{1,5})?$/, "use a lower-case host name, with a port if it is not 443")
  .transform((s) => ({ host: s.split(":")[0]!, port: Number(s.split(":")[1] ?? 443) }))
  .refine((h) => h.port >= 1 && h.port <= 65535, "no such port")
  .refine((h) => !/^[\d.]+$/.test(h.host), "use a name, such as localhost for this machine: a TLS connection does not name an address");

/** What an agent in the container reaches besides the MCP servers. Without this the constructor opens nothing for one. */
const Agent = z.strictObject({
  /** The model provider. Only TLS connections, and only to public addresses. */
  hosts: z.array(hostPort).default([]),
  /** The same for a model or gateway on this machine or in a private network. */
  localHosts: z.array(hostPort).default([]),
});

/** How the application can tell whose requests these are, as many programs ask for. Added to every request to a target. */
const Identify = z.strictObject({
  headers: z
    .record(
      z.string().regex(/^[a-z0-9-]+$/i, "use a header name").refine((h) => !/^(cookie|authorization|user-agent|host|origin|referer|content-.*|transfer-encoding|connection|upgrade|proxy-.*|sec-.*)$/i.test(h), "this header has a meaning of its own; for the user agent there is `userAgent`"),
      z.string().regex(/^[\x21-\x7e]([\x20-\x7e]*[\x21-\x7e])?$/, "use plain characters"),
    )
    .default({}),
  /** Comes after the browser's own. */
  userAgent: z.string().regex(/^[\x21-\x7e]([\x20-\x7e]*[\x21-\x7e])?$/, "use plain characters").optional(),
});

/** YAML 1.2 reads on and off as text. */
const Switch = z.union([z.boolean(), z.enum(["on", "off"])]).transform((v) => v === true || v === "on");
/** What each protection does. Without one the constructor is as careful as any crawler. The scope, `refuse` rules and limits are not among them. */
export const PROTECTIONS = {
  approvals: "A request that a rule asks about waits for a person. Off: it is sent.",
  signOut: "A crawl leaves out addresses that look like a sign-out. Off: only a rule holds them back.",
  readOnlyCrawl: "Pages cannot write during a crawl, and it leaves out addresses with an action that only scripts name. Off: the rules decide about what they send, and it opens those.",
} as const;
export type Protection = keyof typeof PROTECTIONS;
export type Protections = Record<Protection, boolean>;
const all = (on: boolean): Protections => ({ approvals: on, signOut: on, readOnlyCrawl: on });
export const Protections = z.union([Switch.transform(all), z.strictObject({ approvals: Switch.default(true), signOut: Switch.default(true), readOnlyCrawl: Switch.default(true) })]);

const Rate = z.strictObject({ perSecond: z.number().int().positive().optional(), perMinute: z.number().int().positive().optional() }).refine((r) => r.perSecond || r.perMinute, "give perSecond, perMinute or both");

/** A proxy for every connection to the application. What is refused here would otherwise promise something that nobody checks. */
const UpstreamProxy = z.strictObject({ url: z.string(), checksAddresses: z.boolean().default(false) }).transform(({ url, checksAddresses }, ctx): Upstream => {
  const refuse = (message: string) => {
    ctx.addIssue({ code: "custom", message });
    return z.NEVER;
  };
  // Without the scheme, since an address of http:// loses its port when that is 80.
  const [, scheme = "", bracketed, name, port = ""] = /^(http|socks5|socks5h):\/\/(?:\[([0-9a-f:]+)\]|([a-z0-9.-]+)):(\d+)\/?$/i.exec(url) ?? [];
  if (!scheme || Number(port) < 1 || Number(port) > 65535) return refuse("use socks5://host:port, socks5h://host:port or http://host:port, without a user name or password");
  if (scheme.toLowerCase() === "socks5h" && !checksAddresses) return refuse("with socks5h the proxy looks names up, so nothing here can check where they lead. Say `checksAddresses: true` if the proxy itself refuses private addresses, or use socks5");
  if (scheme.toLowerCase() === "socks5" && checksAddresses) return refuse("with socks5 names are looked up here. Use socks5h if the proxy should do that and check the addresses");
  return { kind: scheme.toLowerCase() === "http" ? "http" : "socks", host: (bracketed ?? name)!, port: Number(port), resolves: checksAddresses };
});

const Config = z.strictObject({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "use lower-case letters, digits and -"),
  scope: Scope,
  /** Accept certificates that do not verify, on target hosts. */
  invalidCertificates: z.boolean().default(false),
  secretsFile: z.string().default("secrets.yaml"),
  rules: z.array(Rule).default([]),
  reads: z.array(Read).default([]),
  /** `off` for all of them, or each by its name. A person can change them during a run. */
  protections: Protections.default(all(true)),
  /** What a run does when a request needs approval and nobody is watching. */
  unattended: z.enum(["continue", "pause"]).default("continue"),
  limits: z
    .strictObject({
      perSecond: z.number().int().positive().default(20),
      /** For the files of a page, which count against nothing else. Without it nothing slows them down. */
      filesPerSecond: z.number().int().positive().optional(),
      perMinute: z.number().int().positive().default(600),
      total: z.number().int().positive().default(5000),
      writes: z.number().int().nonnegative().default(300),
      codes: z.number().int().nonnegative().default(5),
      /** For everything that is sent, the files of pages included. */
      all: Rate.optional(),
      /** The same for one host. `*` is each host that has no line of its own. */
      hosts: z.record(z.string().toLowerCase(), Rate).default({}),
      /** Leave a host alone for a while that answers 429, or 503 again and again. */
      backOff: z.boolean().default(true),
    })
    .prefault({}),
  identify: Identify.prefault({}),
  upstreamProxy: UpstreamProxy.optional(),
  /** Static files that a State has received are not requested again. */
  cache: z.boolean().default(true),
  /** Whether pages may start a service worker. One fetches every file of the application ahead, and each counts. */
  serviceWorkers: z.boolean().default(false),
  agent: Agent.optional(),
  states: z.array(State).min(1).refine((s) => new Set(s.map((x) => x.name.toLowerCase())).size === s.length, "State names must differ"),
}).superRefine((c, ctx) => {
  // A host that is written wrong would have no limit, and nothing would say so.
  const known = [...c.scope.targets.map((t) => new URL(t.origin).hostname), ...c.scope.signIn, ...c.scope.localSignIn, ...c.scope.assets].map((h) => h.replace(/^\[|\]$/g, "").toLowerCase());
  for (const host of Object.keys(c.limits.hosts)) if (host !== "*" && !known.includes(host) && c.scope.unlistedAssets === "refuse") ctx.addIssue({ code: "custom", path: ["limits", "hosts", host], message: "this host is not in the scope. Write only its name, without a scheme or port" });
  // A tunnel to the application would be the way around the rules that the container is there to close.
  const bare = (h: string) => h.replace(/\.$/, "");
  const loopback = (h: string) => /^(localhost|.*\.localhost|127\..*|0\.0\.0\.0|\[::1?\]|\[::ffff:7f.*\])$/.test(h);
  const targets = c.scope.targets.map((t) => new URL(t.origin)).map((u) => ({ host: bare(u.hostname), port: Number(u.port || (u.protocol === "https:" ? 443 : 80)) }));
  for (const { host: written, port } of [...(c.agent?.hosts ?? []), ...(c.agent?.localHosts ?? [])]) {
    const host = bare(written);
    const same = targets.some((t) => (loopback(host) ? loopback(t.host) && t.port === port : t.host === host));
    if (same || c.scope.signIn.some((h) => bare(h) === host)) ctx.addIssue({ code: "custom", path: ["agent"], message: `${host} belongs to the application, and the agent must not reach that past the rules` });
  }
});

export type Config = z.output<typeof Config>;
export type ScopeConfig = z.output<typeof Scope>;
export type ExclusionConfig = z.output<typeof Exclusion>;
export type RuleConfig = z.output<typeof Rule>;
export type ReadConfig = z.output<typeof Read>;
export type StateConfig = z.output<typeof State>;

export class ConfigError extends Error {}

export function check<T extends z.ZodType>(schema: T, value: unknown, file: string): z.output<T> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new ConfigError(`${file}:\n${result.error.issues.map((i) => `  ${i.path.join(".") || "(top level)"}: ${i.message}`).join("\n")}`);
}

export function parseConfig(text: string, file = "engagement"): Config {
  const value: unknown = parse(text);
  const moved = ["targets", "signIn", "assets", "unlistedAssets"].filter((k) => value && typeof value === "object" && k in value);
  if (moved.length) throw new ConfigError(`${file}: ${moved.join(", ")} now belong under scope, and a target is written { origin: "http://127.0.0.1:8081" }`);
  return check(Config, value, file);
}

/** Reads a configuration from a file, or from standard input when the file is `-`. */
export async function loadConfig(file: string, stdin: AsyncIterable<Buffer> = process.stdin): Promise<Config> {
  let text: string;
  if (file === "-") {
    const chunks: Buffer[] = [];
    for await (const c of stdin) chunks.push(c);
    text = Buffer.concat(chunks).toString("utf8");
  } else text = await readFile(file, "utf8");
  return parseConfig(text, file === "-" ? "standard input" : file);
}

/** Puts a rule before all others in an engagement file, and leaves the rest of the file as it is. */
export function withRule(text: string, rule: RuleConfig, file: string): string {
  const document = parseDocument(text);
  const node = document.createNode(rule, { flow: true });
  const rules = document.get("rules");
  if (isSeq(rules)) rules.items.unshift(node);
  else document.set("rules", document.createNode([rule], { flow: false }));
  const next = document.toString({ lineWidth: 0 });
  parseConfig(next, file);
  return next;
}

export function duration(text: string): number {
  return Number.parseInt(text, 10) * (text.endsWith("m") ? 60_000 : 1000);
}
