// Reads what a WASMS model excludes. Only refusals are taken from it, because a language model may have written it.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as z from "zod";
import { classify } from "./classify.js";
import { check, ConfigError, regex } from "./config.js";
import type { Exclusion } from "./scope.js";

const Named = z.object({ id: z.string(), name: z.string().optional() });
const refs = z.array(z.string()).optional();
// Strict: a selector that this version does not know must not be passed over.
const ScopeRule = z.strictObject({ targetScopeRefs: refs, interfaceRefs: refs, interactionRefs: refs, groups: refs, urlPattern: regex.optional(), reason: z.string().optional() });
const Engagement = Named.extend({ outOfScope: z.array(ScopeRule).default([]) });
const TargetScope = Named.extend({ excludes: z.array(regex).default([]), baseUrl: z.string().optional(), scheme: z.string().optional(), tls: z.boolean().optional(), hostname: z.string().optional(), port: z.number().optional() });
const Interface = Named.extend({ targetScopeRef: z.string() });
const Interaction = Named.extend({
  interfaceRef: z.string(),
  protocol: z.string(),
  group: z.string().optional(),
  representation: z.object({ path: z.string().optional(), method: z.string().optional(), discriminator: z.unknown().optional(), operationName: z.string().optional(), document: z.string().optional(), operation: z.string().optional(), soapAction: z.string().optional() }),
});
type Interaction = z.output<typeof Interaction>;
type TargetScope = z.output<typeof TargetScope>;
type ScopeRule = z.output<typeof ScopeRule>;

export interface ModelScope {
  exclusions: Exclusion[];
  engagement?: string;
  /** Where the refusals cover more or less than the model says. */
  notes: string[];
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
const template = (s: string) => s.split(/\{[^}]*\}/).map(escape).join("[^/]+");
const nameOf = (o: { id: string; name?: string | undefined }) => o.name ?? o.id;

function read<T extends z.ZodType>(folder: string, type: string, schema: T): Array<z.output<T>> {
  const dir = join(folder, type);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => {
    const file = join(dir, f);
    let value: unknown;
    try {
      value = JSON.parse(readFileSync(file, "utf8"));
    } catch (err) {
      throw new ConfigError(`${file}: ${(err as Error).message}`);
    }
    return check(schema, value, file);
  });
}

function baseOf(scope: TargetScope | undefined): string | undefined {
  const base = scope?.baseUrl ?? (scope?.hostname && `${scope.scheme ?? (scope.tls === false ? "http" : "https")}://${scope.hostname}${scope.port ? `:${scope.port}` : ""}`);
  if (!base || !URL.canParse(base)) return undefined;
  const url = new URL(base);
  return (url.origin.replace(/^ws/, "http") + url.pathname).replace(/\/+$/, "");
}

/** What an application folder excludes: `excludes` of its Target Scopes, and `outOfScope` of one Engagement. */
export function exclusionsOf(folder: string, wanted?: string): ModelScope {
  if (!existsSync(join(folder, "application.json"))) throw new ConfigError(`${folder}: not a WASMS application folder (it has no application.json)`);
  const scopes = new Map(read(folder, "target-scopes", TargetScope).map((s) => [s.id, s]));
  const interfaces = new Map(read(folder, "interfaces", Interface).map((i) => [i.id, i]));
  const engagements = read(folder, "engagements", Engagement);
  const chosen = wanted === undefined ? engagements : engagements.filter((e) => e.id === wanted || e.name === wanted);
  if (chosen.length > 1 || (wanted !== undefined && !chosen.length)) throw new ConfigError(`${folder}: choose one with --engagement: ${engagements.map(nameOf).join(", ") || "it has no Engagement"}`);
  const [engagement] = chosen;
  const interactions = engagement ? read(folder, "interactions", Interaction) : [];

  const result: ModelScope = { exclusions: [], notes: [], ...(engagement ? { engagement: nameOf(engagement) } : {}) };
  for (const s of scopes.values()) for (const url of s.excludes) result.exclusions.push({ url, reason: `dangerous in any test (Target Scope ${nameOf(s)})`, fromModel: true });
  for (const rule of engagement?.outOfScope ?? []) {
    const reason = rule.reason ?? `left out by the Engagement ${nameOf(engagement!)}`;
    if (rule.urlPattern) result.exclusions.push({ url: rule.urlPattern, reason, fromModel: true }, { path: rule.urlPattern, reason, fromModel: true });
    for (const ref of rule.targetScopeRefs ?? []) {
      const scope = scopes.get(ref);
      const base = baseOf(scope);
      if (!base) throw new ConfigError(`${folder}: the Engagement leaves out ${scope ? nameOf(scope) : ref}, whose address the model does not give. Add it to scope.exclude and give the Target Scope a baseUrl.`);
      result.exclusions.push({ url: `^${escape(base)}(/|\\?|$)`, reason, fromModel: true });
    }
    // A selector that finds nothing would leave open what the client closed.
    const known = (what: string, count: number) => {
      if (!count) throw new ConfigError(`${folder}: the Engagement leaves out ${what}, and the model has no Interaction of it. Add its paths to scope.exclude.`);
      return `${what}: refused only as far as the model knows it (Interactions: ${count}). Add paths to scope.exclude to cover the rest.`;
    };
    for (const group of rule.groups ?? []) result.notes.push(known(`the group ${group}`, interactions.filter((i) => i.group === group).length));
    for (const ref of rule.interfaceRefs ?? []) result.notes.push(known(`the Interface ${interfaces.get(ref)?.name ?? ref}`, interactions.filter((i) => i.interfaceRef === ref).length));
    for (const ref of rule.interactionRefs ?? []) known(`the Interaction ${ref}`, interactions.filter((i) => i.id === ref).length);
    for (const i of interactions) {
      const scope = scopes.get(interfaces.get(i.interfaceRef)?.targetScopeRef ?? "");
      if (!selects(rule, i, scope) || covered(rule, i, scope)) continue;
      const { exclusion, note } = exclude(i, scope, reason);
      result.exclusions.push(exclusion);
      if (note) result.notes.push(`${nameOf(i)}: ${note}`);
    }
  }
  return result;
}

/** As `scopeOf` in @wasms/core decides, which is not published yet. */
function selects(rule: ScopeRule, i: Interaction, scope: TargetScope | undefined): boolean {
  if (rule.interactionRefs?.includes(i.id) || rule.interfaceRefs?.includes(i.interfaceRef)) return true;
  if (scope && rule.targetScopeRefs?.includes(scope.id)) return true;
  if (i.group && rule.groups?.includes(i.group)) return true;
  if (!rule.urlPattern) return false;
  const pattern = new RegExp(rule.urlPattern);
  const { path } = i.representation;
  const base = baseOf(scope);
  const url = path && base ? `${base}/${path.replace(/^\/+/, "")}` : scope?.baseUrl;
  return Boolean((url && pattern.test(url)) || (path && pattern.test(path)));
}

/**
 * Whether the exclusion of a whole Target Scope or of a pattern already refuses what an Interaction
 * sends. A pattern that matches only the template, such as `/users/\{id\}`, never matches a request.
 */
function covered(rule: ScopeRule, i: Interaction, scope: TargetScope | undefined): boolean {
  if (scope && rule.targetScopeRefs?.includes(scope.id)) return true;
  const { path } = i.representation;
  if (!rule.urlPattern || !path) return false;
  const pattern = new RegExp(rule.urlPattern);
  const base = baseOf(scope);
  const matches = (p: string) => pattern.test(`/${p.replace(/^\/+/, "")}`) || (base !== undefined && pattern.test(`${base}/${p.replace(/^\/+/, "")}`));
  return matches(path.split("{")[0]!) && matches(path.replace(/\{[^}]*\}/g, "1"));
}

function exclude(i: Interaction, scope: TargetScope | undefined, reason: string): { exclusion: Exclusion; note?: string } {
  const r = i.representation;
  const base = baseOf(scope);
  const path = r.path?.split(/[?#]/)[0]?.replace(/^\/+/, "").replace(/\/+$/, "");
  if (base === undefined && !path) throw new ConfigError(`the model leaves out ${nameOf(i)} and does not say where it is. Add it to scope.exclude.`);
  const at: Exclusion = { ...(base === undefined ? { path: `^/${template(path!)}/?$` } : { url: `^${escape(base)}${path ? `/${template(path)}` : ""}/?$` }), reason, fromModel: true };
  const names = (list: Array<string | undefined>) => `^(${[...new Set(list.filter((n) => n))].map((n) => escape(n!)).join("|")})$`;
  if (i.protocol === "graphql") {
    // A client can call an operation anything, so the fields it asks for count as well.
    const { operations, opaque } = r.document ? classify({ method: "POST", url: new URL("http://model.invalid/graphql"), headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify({ query: r.document })) }) : { operations: [], opaque: undefined };
    if (opaque) throw new ConfigError(`the model leaves out ${nameOf(i)}, and its GraphQL document cannot be read: ${opaque}. Correct it, or add the operation to scope.exclude.`);
    if (operations.length || r.operationName) return { exclusion: { ...at, operation: names([r.operationName, ...operations]) }, ...(operations.length ? {} : { note: "only its name is known, so the same operation under another name is not refused" }) };
    // Known only by its hash: whatever cannot be read is refused there, and nothing else.
    return { exclusion: { ...at, operation: "(?!)" }, note: "it is known only by a hash, so every request there that does not show its operation is refused" };
  }
  if (i.protocol === "soap" && r.operation) return { exclusion: { ...at, operation: names([r.operation, r.soapAction?.split(/[/#:]/).at(-1)]) } };
  if (i.protocol === "websocket") return { exclusion: at, note: "messages are not told apart by name, so the whole WebSocket is refused" };
  if (i.protocol.startsWith("x-")) {
    if (!path) throw new ConfigError(`the model leaves out ${nameOf(i)}, whose protocol ${i.protocol} is not known here, and gives no path. Add it to scope.exclude.`);
    return { exclusion: at, note: `its protocol ${i.protocol} is not known here, so everything at its path is refused` };
  }
  const exclusion = { ...at, ...(r.method ? { method: r.method } : {}) };
  return r.discriminator !== undefined || r.path?.includes("?") ? { exclusion, note: "it shares its method and path with others, and all of them are refused" } : { exclusion };
}
