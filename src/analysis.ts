// Turns scripts and recorded traffic into leads. Sends nothing.
import { classify, effectiveMethod, normaliseField } from "./classify.js";
import type { ReadConfig } from "./config.js";
import { csrfFacts, type CsrfFacts } from "./csrf.js";
import { extractScripts, scriptKey, type Call, type Extracted, type Position } from "./js/index.js";
import { originalPosition, parseSourceMap } from "./js/sourcemap.js";
import { isChosen, pageTemplate, pattern, routeBaseOf, shortest, type Leads, type NewLead } from "./leads.js";
import { locationOf, typeOf, type Exchange } from "./recorder.js";
import { chosenIn, withChosen } from "./dispatch.js";
import { inlineScripts, readResponse } from "./responses.js";

const ROUTE = "client-side route";
/** More titles than an application has that sends the same page for every address. */
const MANY_PAGES = 10;
/** The note of a page that a script sends the browser to. */
const OPENED = "opened by a script";

export interface KnownScript {
  url: string;
  source: string;
  states: string[];
  /** The text of its source map. */
  map?: string;
}

export interface Analysis {
  added: number;
  known: number;
  /** For the `client` block of a WASMS `document` Interface. */
  client: { routes: Array<{ path: string }>; storage: Array<{ area: string; key: string }>; messageListeners: Array<{ originCheck: string; location: string }>; sinks: Array<{ type: string; source?: string; description: string }>; bundles: Array<{ url: string }> };
  secrets: Array<{ type: string; shown: string; where: string }>;
  hosts: string[];
  /** For an Auth Scheme: what a write has to bring, and what it gets without. */
  csrf: CsrfFacts;
  unresolved: Array<{ what: string; excerpt: string; where: string }>;
  skipped: Extracted["skipped"];
  /** Scripts that are named and were not loaded. */
  notLoaded: string[];
}

/** What a request was, for leads. */
export function factsOf(e: Exchange, reads?: readonly ReadConfig[]) {
  const known = reads?.length ? undefined : read.get(e);
  if (known) return known;
  const facts = classified(e, reads);
  if (!reads?.length) read.set(e, facts);
  return facts;
}
/** A recorded exchange does not change, and every lead asks about all of them. */
const read = new WeakMap<Exchange, ReturnType<typeof classified>>();

function classified(e: Exchange, reads?: readonly ReadConfig[]) {
  const headers = Object.fromEntries(e.requestHeaders.map((h) => [h.name.toLowerCase(), h.value]));
  return classify({ method: e.method, url: new URL(e.url), headers, body: e.requestBody ?? Buffer.alloc(0) }, reads);
}

/** How much of them is read. */
const IN_PAGES = { each: 2_000_000, number: 1500, all: 12_000_000 };

/** The scripts that stand in pages, each once, although pages of one kind differ in ids and tokens. */
function scriptsInPages(exchanges: Exchange[]): { scripts: KnownScript[]; skipped: Extracted["skipped"] } {
  const found = new Map<string, KnownScript>();
  const answers = new Map<string, KnownScript[]>();
  const counts = new Map<string, number>();
  const skipped: Extracted["skipped"] = [];
  let size = 0;
  for (const e of exchanges) {
    if (!e.response?.body?.length || !/html|json/i.test(typeOf(e))) continue;
    const text = e.response.body.toString("utf8");
    // The same answer again only adds a State.
    const before = answers.get(text);
    const own: KnownScript[] = before ?? [];
    if (!before) {
      const u = new URL(e.url);
      const page = withChosen(pageTemplate(u).split("#")[0]!, chosenIn([...u.searchParams, ...new URLSearchParams(/urlencoded/.test(e.requestHeaders.find((h) => /^content-type$/i.test(h.name))?.value ?? "") ? e.requestBody?.toString("utf8") : "")]));
      for (const source of inlineScripts(e.url, typeOf(e), text)) {
        const key = source.replace(/[0-9a-f]{16,}|\d+/gi, "0").trim();
        const known = found.get(key);
        if (known) {
          own.push(known);
          continue;
        }
        if (!key) continue;
        const number = (counts.get(page) ?? 0) + 1;
        const script = { url: `${page}#script-${number}`, source, states: [] };
        if (source.length > IN_PAGES.each || found.size >= IN_PAGES.number || size + source.length > IN_PAGES.all) {
          if (skipped.length < 20) skipped.push({ script: script.url, why: "the pages hold too many scripts" });
          continue;
        }
        size += source.length;
        counts.set(page, number);
        found.set(key, script);
        own.push(script);
      }
      answers.set(text, own);
    }
    for (const s of own) if (e.state && !s.states.includes(e.state)) s.states.push(e.state);
  }
  return { scripts: [...found.values()], skipped };
}

export async function analyze(input: { scripts: KnownScript[]; exchanges: Exchange[]; origin: string; isTarget: (url: URL) => boolean; leads: Leads; reads?: readonly ReadConfig[]; within?: number; routeBase?: string | undefined }): Promise<Analysis> {
  const { exchanges, origin, isTarget, leads } = input;
  const inPages = scriptsInPages(exchanges.filter((e) => isTarget(new URL(e.url))));
  const scripts = [...input.scripts, ...inPages.scripts];
  const found = await extractScripts(scripts.map(({ url, source }) => ({ url, source })), input.within);
  const byUrl = new Map(scripts.map((s) => [scriptKey(s.url), s]));
  const maps = new Map<string, ReturnType<typeof parseSourceMap>>();
  const where = (at: Position): string => {
    const script = byUrl.get(at.script);
    if (script?.map && !maps.has(at.script)) maps.set(at.script, parseSourceMap(script.map));
    const map = maps.get(at.script);
    const original = map && originalPosition(map, at.line, at.column);
    const { pathname, search, hash } = new URL(at.script);
    return `${pathname}${hash ? `${search} (${hash.slice(1).replace("-", " ")})` : ""}:${at.line}:${at.column}${original ? ` (${original})` : ""}`;
  };
  const statesOf = (at: Position[]) => [...new Set(at.flatMap((p) => byUrl.get(p.script)?.states ?? []))];
  let added = 0;
  let known = 0;
  const add = (lead: NewLead) => (leads.add(lead).isNew ? added++ : known++);

  // Requests that scripts make.
  const real = exchanges.filter((e) => isTarget(new URL(e.url)) && e.response && !/^(text\/(html|css|javascript)|application\/javascript|image|font)/i.test(typeOf(e)));
  const base = inferBase(found.calls, real);
  const hosts = new Set(found.hosts.map((h) => h.host));
  for (const call of found.calls) {
    let { url } = call;
    let baseUnknown = call.baseUnknown;
    // A page names the one thing that it shows. In a script with its own address a number is meant as it is.
    if (call.at.every((p) => p.script.includes("#script-"))) url = url.replace(/\/\d+(?=\/|\?|$)/g, "/{}");
    if (/^(https?|wss?):/.test(url)) {
      const host = /^\w+:\/\/([^/]*)/.exec(url)![1]!;
      if (!URL.canParse(`http://${host}`) || !isTarget(new URL(url.replace(/^ws/, "http").replace(/[{}]/g, "")))) {
        if (!host.includes("{")) hosts.add(host);
        continue;
      }
    } else if (!baseUnknown) url = `${origin}/${url.replace(/^\//, "")}`;
    else if (base !== undefined) {
      url = `${origin}${base}${url}`;
      baseUnknown = undefined;
    }
    const note = [call.kind === "http" ? "" : call.kind, call.upload ? "sends a file" : "", call.headers.length ? `headers: ${call.headers.join(", ")}` : "", call.bodyOpen ? "the body has more than these fields" : ""].filter(Boolean).join("; ");
    add({ kind: "request", ...(call.method ? { method: call.method } : {}), url, ...(baseUnknown ? { baseUnknown } : {}), query: call.query, body: call.body, states: statesOf(call.at), from: call.at.slice(0, 2).map((p) => ({ how: "script", where: where(p) })), ...(note ? { note } : {}) });
  }
  // Leads from an earlier analysis, when the traffic did not show the beginning of their address yet.
  if (base !== undefined) for (const l of leads.all) if (l.baseUnknown && l.kind === "request") leads.rebase(l.id, `${origin}${base}${l.url}`, `the traffic shows that ${base || "/"} comes first`);

  for (const p of found.pages) {
    const url = /^https?:/.test(p.url) ? p.url : `${origin}/${p.url.replace(/^\//, "")}`;
    const plain = url.replace(/[{}]/g, "");
    if (URL.canParse(plain) && isTarget(new URL(plain))) add({ kind: "page", method: "GET", url, query: p.query, states: statesOf([p.at]), from: [{ how: "script", where: where(p.at) }], note: OPENED });
  }
  for (const p of found.paths) add({ kind: "path", url: origin + p.path, states: statesOf([p.at]), from: [{ how: "script", where: where(p.at) }] });
  // The scripts do not say whether a route follows the host or a `#`. The addresses that pages had do.
  const routeBase = shortest([input.routeBase, leads.routeBase(origin)]) ?? origin;
  // Where the server makes the pages, some of them are small applications with routes of their own, and each begins somewhere else.
  const html = exchanges.filter((e) => e.method === "GET" && e.response?.status === 200 && /html/i.test(typeOf(e)) && e.url.startsWith(`${origin}/`));
  const titles = new Set(html.map((e) => /<title[^>]*>([^<]*)/i.exec(e.response!.body?.toString("utf8") ?? "")?.[1]));
  const served = titles.size > MANY_PAGES ? [...new Set(html.map((e) => e.url.split(/[?#]/)[0]!))] : undefined;
  if (routeBase !== origin && !served)
    for (const l of leads.all) {
      if (l.note !== ROUTE || !l.url.startsWith(`${origin}/`)) continue;
      const before = routeBaseOf(l.url);
      // One that opened behind another beginning does exist there.
      if (before && l.status !== "open") continue;
      const moved = routeBase + l.url.slice((before ?? origin).length);
      if (moved !== l.url) leads.rebase(l.id, moved, ROUTE);
    }
  for (const r of found.routes) {
    const path = r.path.replace(/:(\w+)[?*+]?(\([^)]*\))?/g, "{$1}");
    // Without a name in it, such a route fits every address.
    if (served && !/[A-Za-z]/.test(path.replace(/\{[^}]*\}/g, ""))) continue;
    const re = pattern({ url: origin + path });
    const isHere = !served || served.some((u) => re.test(u));
    add({ kind: "page", method: "GET", ...(isHere ? { url: (served ? origin : routeBase) + path } : { url: path, baseUnknown: true as const }), states: statesOf([r.at]), from: [{ how: "script", where: where(r.at) }], note: ROUTE });
  }
  const graphqlUrl = real.find((e) => factsOf(e).operations.length)?.url.split("?")[0] ?? `${origin}/graphql`;
  for (const o of found.operations) for (const field of o.fields.slice(0, 20)) add({ kind: "operation", method: "POST", url: graphqlUrl, operation: field, states: statesOf([o.at]), from: [{ how: "script", where: where(o.at) }], note: `${o.type}${o.name ? ` ${o.name}` : ""}` });

  // What the application answered.
  const answers = new Set<string>();
  for (const e of exchanges) {
    if (!e.response?.body?.length || !isTarget(new URL(e.url)) || e.response.status >= 400) continue;
    const text = e.response.body.toString("utf8");
    const once = `${e.url} ${text.length} ${text.slice(0, 200)}`;
    if (answers.has(once)) continue;
    answers.add(once);
    for (const { how, ...lead } of readResponse(e.url, typeOf(e), text, isTarget)) add({ ...lead, states: e.state ? [e.state] : [], from: [{ how, where: `${e.method} ${new URL(e.url).pathname}` }] });
  }

  // Requests that were seen, with fewer members than a script would send.
  for (const lead of leads.all) {
    if (lead.kind !== "request" || !(lead.body.length + lead.query.length)) continue;
    const re = pattern(lead);
    const same = real.filter((e) => effectiveMethod(factsOf(e)) === lead.method && isChosen(lead, new URL(e.url), factsOf(e).chosen) && re.test(lead.baseUnknown ? new URL(e.url).pathname : e.url.split(/[?#]/)[0]!));
    if (!same.length) continue;
    const sent = new Set(same.flatMap((e) => [...factsOf(e).fields]));
    const missing = (names: string[]) => names.filter((n) => !sent.has(normaliseField(n.split(".").at(-1)!)));
    const [body, query] = [missing(lead.body), missing(lead.query)];
    if (body.length + query.length) add({ kind: "fields", method: lead.method!, url: lead.url, body, query, states: lead.states, from: lead.from, note: "never sent in the recorded traffic" });
  }
  for (const e of exchanges) {
    if (!e.response) continue;
    const facts = factsOf(e);
    leads.observe({ id: e.id, state: e.state || "the recording", method: effectiveMethod(facts), url: e.url, status: e.response.status, type: typeOf(e), operations: facts.operations, chosen: facts.chosen, location: locationOf(e) });
  }
  const ours = exchanges.filter((e) => isTarget(new URL(e.url)));

  return {
    added,
    known,
    client: {
      routes: found.routes.map(({ path }) => ({ path })),
      storage: found.storage.map(({ area, key }) => ({ area, key })),
      messageListeners: found.listeners.map((l) => ({ originCheck: l.originCheck, location: where(l.at) })),
      sinks: found.sinks.map((s) => ({ type: s.type, ...(s.source ? { source: s.source } : {}), description: where(s.at) })),
      bundles: input.scripts.map((s) => ({ url: s.url })),
    },
    secrets: found.secrets.map((s) => ({ type: s.type, shown: s.shown, where: where(s.at) })),
    hosts: [...hosts],
    csrf: csrfFacts(ours, (e) => !factsOf(e, input.reads).kinds.has("read")),
    unresolved: found.unresolved.map((u) => ({ what: u.what, excerpt: u.excerpt, where: where(u.at) })),
    // What stands in an attribute is not always a script.
    skipped: [...found.skipped.filter((s) => !(s.script.includes("#script-") && /parse/.test(s.why))), ...inPages.skipped],
    notLoaded: found.scripts.filter((s) => !byUrl.has(scriptKey(s))),
  };
}

/**
 * What stands before the paths in the scripts, such as "/rest", when the script
 * does not say it: the beginning that most of them have in the recorded traffic.
 */
export function inferBase(calls: Call[], exchanges: Exchange[]): string | undefined {
  const votes = new Map<string, Set<string>>();
  const paths = [...new Set(exchanges.map((e) => `${e.method} ${new URL(e.url).pathname}`))].map((p) => p.split(" ") as [string, string]);
  for (const call of calls) {
    if (!call.baseUnknown || call.kind !== "http") continue;
    const re = pattern({ url: call.url, baseUnknown: true });
    for (const [method, path] of paths) {
      if (call.method !== method) continue;
      const m = re.exec(path);
      if (m) votes.set(path.slice(0, m.index), (votes.get(path.slice(0, m.index)) ?? new Set()).add(call.url));
    }
  }
  const [best, second] = [...votes].sort((a, b) => b[1].size - a[1].size);
  return best && (!second || best[1].size >= 2 * second[1].size) ? best[0] : undefined;
}

