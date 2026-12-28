import { readFile, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parse } from "yaml";
import * as z from "zod";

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
  path: regex.optional(),
  operation: regex.optional(),
  bodyField: z.union([z.string(), z.array(z.string()).min(1)]).optional(),
});

const Rule = z.strictObject({ name: z.string().min(1), match: Match, then: z.enum(["allow", "ask", "refuse"]) });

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
    /** form: where the login form is, relative to the first target. */
    loginUrl: z.string().default("/login"),
    /** form: paths of the sign-in's own requests, for applications that hash the password in the page. */
    loginRequests: regex.optional(),
    fields: z.strictObject({ username: z.string().optional(), password: z.string().optional(), submit: z.string().optional(), code: z.string().optional() }).default({}),
    code: Code.optional(),
    /** Requests that renew a session, which are let through while a crawl keeps the State read-only. */
    refreshRequests: regex.default("/(refresh|refresh[-_]?token|token/refresh|oauth/token|renew)(/|$)"),
    /** static: the header the secret's value is sent in. */
    header: z.string().default("Authorization"),
  })
  .refine((s) => !(s.signIn === "form" || s.signIn === "static") || s.secret, "form and static sign-in need a secret")
  .refine((s) => !s.code || s.signIn === "form", "code is for form sign-in");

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

const Exclusion = z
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
  targets: z.array(z.strictObject({ origin, paths: z.array(regex).min(1).optional() })).min(1),
  exclude: z.array(Exclusion).default([]),
  signIn: z.array(hostname).default([]),
  assets: z.array(hostname).default([]),
  unlistedAssets: z.enum(["allow", "ask", "refuse"]).default("ask"),
  /** After this nothing is sent any more. */
  until: z.iso.datetime({ offset: true, error: "use a date and time with a zone, such as 2027-01-15T18:00:00Z" }).optional(),
});

const Config = z.strictObject({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "use lower-case letters, digits and -"),
  scope: Scope,
  /** Accept certificates that do not verify, on target hosts. */
  invalidCertificates: z.boolean().default(false),
  secretsFile: z.string().default("secrets.yaml"),
  rules: z.array(Rule).default([]),
  limits: z
    .strictObject({
      perMinute: z.number().int().positive().default(120),
      total: z.number().int().positive().default(5000),
      writes: z.number().int().nonnegative().default(300),
      codes: z.number().int().nonnegative().default(5),
    })
    .prefault({}),
  states: z.array(State).min(1).refine((s) => new Set(s.map((x) => x.name.toLowerCase())).size === s.length, "State names must differ"),
});

export type Config = z.output<typeof Config>;
export type ScopeConfig = z.output<typeof Scope>;
export type ExclusionConfig = z.output<typeof Exclusion>;
export type RuleConfig = z.output<typeof Rule>;
export type StateConfig = z.output<typeof State>;

const Secret = z.strictObject({ username: z.string().optional(), password: z.string().optional(), totp: z.string().optional(), value: z.string().optional() });
export type Secret = z.output<typeof Secret>;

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
export async function loadConfig(file: string, stdin: AsyncIterable<Buffer> = process.stdin): Promise<{ config: Config; secrets: Map<string, Secret> }> {
  let text: string;
  if (file === "-") {
    const chunks: Buffer[] = [];
    for await (const c of stdin) chunks.push(c);
    text = Buffer.concat(chunks).toString("utf8");
  } else text = await readFile(file, "utf8");
  const config = parseConfig(text, file === "-" ? "standard input" : file);
  const needed = config.states.flatMap((s) => (s.secret ? [s.secret] : []));
  const secrets = new Map<string, Secret>();
  if (needed.length) {
    const path = resolve(dirname(file), config.secretsFile);
    const info = await stat(path).catch(() => undefined);
    if (!info) throw new ConfigError(`${path}: not found, and States need ${needed.join(", ")}`);
    if (process.platform !== "win32" && info.mode & 0o077) throw new ConfigError(`${path}: other users can read it. Run: chmod 600 ${path}`);
    for (const [name, secret] of Object.entries(check(z.record(z.string(), Secret), parse(await readFile(path, "utf8")), path))) secrets.set(name, secret);
    for (const name of needed) if (!secrets.has(name)) throw new ConfigError(`${path}: no secret named ${name}`);
  }
  return { config, secrets };
}

export function duration(text: string): number {
  return Number.parseInt(text, 10) * (text.endsWith("m") ? 60_000 : 1000);
}
