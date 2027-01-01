import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { chosenBy, chosenIn } from "./dispatch.js";

export type LeadStatus = "open" | "confirmed" | "refuted" | "blocked" | "skipped";

/** Something that may exist and that no request has confirmed yet. */
export interface Lead {
  id: string;
  /** request: method and path. page: a link to visit. path: only a string. fields: more members for a known request. */
  kind: "request" | "page" | "path" | "fields" | "operation";
  /** What the server acts on. */
  method?: string;
  /** Forms, and links that a script turns into one, can only send POST. They ask for the method in a field `_method`. */
  sentAs?: "POST";
  /** Gaps are written {name}. */
  url: string;
  /** The beginning of the address is not known. */
  baseUnknown?: true;
  /** A real address, for a page or a link that sends a request. */
  example?: string;
  query: string[];
  body: string[];
  /** A GraphQL or SOAP operation. */
  operation?: string;
  from: Array<{ how: "script" | "response" | "document" | "source" | "person" | "agent" | "guess"; where: string }>;
  /** The States that received what it came from. */
  states: string[];
  status: LeadStatus;
  /** The exchange, rule or person that decided the status. */
  by?: string;
  note?: string;
}

export type NewLead = Partial<Pick<Lead, "query" | "body" | "states" | "note">> & Omit<Lead, "id" | "status" | "query" | "body" | "states" | "note" | "by">;

/** What an exchange says about leads. */
export interface Seen {
  id: string;
  state: string;
  method: string;
  url: string;
  status: number;
  type: string;
  operations: string[];
  /** See `Classified`. */
  chosen?: string[];
  /** Where a redirect leads. */
  location?: string | undefined;
}

const gaps = (s: string) => s.replace(/\{[^}]*\}/g, "{}");
const merge = (a: readonly string[], b: readonly string[] = []) => [...new Set([...a, ...b])].slice(0, 80);
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A script names a WebSocket by `ws://`, and an answer often by its path. Both are the same server. */
const asHttp = (url: string) => url.replace(/^ws(s?):/, "http$1:");

/** Matches the real addresses of a template: a whole address, or the end of a path when its beginning is not known. */
export function pattern(lead: Pick<Lead, "url" | "baseUnknown">): RegExp {
  const template = asHttp(lead.url.split("?")[0]!);
  const body = template.split(/\{[^}]*\}/).map(escape).join("[^/]+").replace(/\/$/, "");
  return new RegExp(`${lead.baseUnknown ? "" : "^"}${body}/?$`);
}

/** Whether a request chooses what a lead does, such as `?action=orders`. A form may send it in its body. */
export function isChosen(lead: Pick<Lead, "url">, url: URL, chosen: readonly string[] = []): boolean {
  const asked = chosenBy(lead.url);
  if (!asked.length) return true;
  const own = chosenIn(url.searchParams);
  return asked.every((c) => own.includes(c) || chosen.includes(c));
}

/** `/orders/1042/lines` and `/orders/7/lines` are one kind of page. */
export function generalise(pathname: string): string {
  return pathname
    .split("/")
    .map((s) => (/^\d+$/.test(s) || /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(s) || /^[0-9a-f]{16,}$/i.test(s) || (/\d/.test(s) && s.length >= 12) || /^[A-Za-z]{1,8}[-_]?\d{2,}$/.test(s) ? "{id}" : s))
    .join("/");
}

/** The route in an address such as `/app#/orders?page=2`, which the page reads and no request shows: `/orders?page=2`. */
export const routeOf = (url: URL): string | undefined => /^#!?(\/.*)$/.exec(url.hash)?.[1];

/** Removes what follows `#`, unless it is a route. Any other is a place on the same page. */
export function withoutAnchor(url: URL): URL {
  if (routeOf(url) === undefined) url.hash = "";
  return url;
}

/** What stands before the route in an address such as `http://host/app#/orders`. */
export const routeBaseOf = (url: string): string | undefined => /^[^#]*#!?(?=\/)/.exec(url)?.[0];

/** Many servers answer any path with the same page, which then gives itself addresses such as `/no/such/page#/orders`. */
export const shortest = (bases: Array<string | undefined>): string | undefined => bases.filter((b) => b !== undefined).sort((a, b) => a.length - b.length)[0];

/** The kind of page behind an address, as a lead names it. */
export function pageTemplate(url: URL): string {
  const route = routeOf(url);
  return `${url.origin}${generalise(url.pathname)}${route === undefined ? "" : `${url.hash.slice(0, -route.length)}${generalise(route.split("?")[0]!)}`}`;
}

/** Leads, kept as one line per change. */
export class Leads {
  private readonly leads = new Map<string, Lead>();
  private readonly file: string;
  private readonly patterns = new Map<string, RegExp>();

  constructor(folder: string) {
    this.file = join(folder, "leads.jsonl");
    if (existsSync(this.file)) for (const line of readFileSync(this.file, "utf8").split("\n")) if (line) this.keep(JSON.parse(line));
  }

  get all(): Lead[] {
    return [...this.leads.values()];
  }

  get(id: string): Lead {
    const lead = this.leads.get(id);
    if (!lead) throw new Error(`no lead ${id}`);
    return lead;
  }

  private keep({ at: _, gone, ...lead }: Lead & { at?: string; gone?: true }) {
    if (gone) this.leads.delete(lead.id);
    else this.leads.set(lead.id, lead);
  }

  private write(lead: Lead) {
    this.keep(lead);
    appendFileSync(this.file, `${JSON.stringify({ at: new Date().toISOString(), ...lead })}\n`, { mode: 0o600 });
  }

  /** Adds a lead, or what is new about one that is known. */
  add(lead: NewLead): { lead: Lead; isNew: boolean } {
    const key = [lead.kind, lead.method, lead.baseUnknown && "?", gaps(lead.url), lead.operation].join(" ");
    const id = createHash("sha256").update(key).digest("hex").slice(0, 8);
    const known = this.leads.get(id);
    const from = [...(known?.from ?? [])];
    for (const f of lead.from) if (from.length < 5 && !from.some((k) => k.where === f.where)) from.push(f);
    const next: Lead = { status: "open", ...lead, ...known, id, query: merge(known?.query ?? [], lead.query), body: merge(known?.body ?? [], lead.body), states: merge(known?.states ?? [], lead.states), from };
    if (!known || JSON.stringify(known) !== JSON.stringify(next)) this.write(next);
    return { lead: next, isNew: !known };
  }

  settle(id: string, status: LeadStatus, by?: string, note?: string): Lead {
    const { by: _by, note: _note, ...lead } = this.get(id);
    const next = { ...lead, status, ...(by ? { by } : {}), ...(note ? { note } : {}) };
    this.write(next);
    return next;
  }

  /** The address of a lead whose beginning was found out. */
  rebase(id: string, url: string, note: string) {
    const { baseUnknown: _, ...lead } = this.get(id);
    this.leads.delete(id);
    appendFileSync(this.file, `${JSON.stringify({ at: new Date().toISOString(), id, gone: true, note: `now ${url}` })}\n`, { mode: 0o600 });
    const { id: _id, status, by, ...rest } = lead;
    const { lead: moved } = this.add({ ...rest, url, note });
    if (status !== "open") this.settle(moved.id, status, by);
  }

  private matching(seen: Pick<Seen, "method" | "url" | "operations" | "chosen">): Lead[] {
    const url = new URL(asHttp(seen.url));
    const { origin, pathname } = url;
    const route = routeOf(url) === undefined ? "" : url.hash.split("?")[0]!;
    return this.all.filter((l) => {
      if (l.kind === "operation") return seen.operations.includes(l.operation ?? "");
      if (l.kind === "fields") return false;
      if (l.method && l.method !== seen.method) return false;
      let re = this.patterns.get(l.id);
      if (!re) this.patterns.set(l.id, (re = pattern(l)));
      return re.test(l.baseUnknown ? pathname : origin + pathname + route) && isChosen(l, url, seen.chosen);
    });
  }

  /**
   * Settles leads from an ordinary exchange. Only an answer that a made-up path
   * would not get confirms one: a 401, 403 or redirect may be what every path gets.
   */
  observe(seen: Seen) {
    for (const lead of this.matching(seen)) {
      if (lead.status === "confirmed" || lead.status === "refuted") continue;
      const isPage = lead.kind === "page";
      const good = seen.status === 101 || (seen.status >= 200 && seen.status < 300) || [400, 409, 415, 422].includes(seen.status);
      // Single-page applications answer every unknown path with their HTML page.
      if (good && (isPage || !/^text\/html/i.test(seen.type))) this.settle(lead.id, "confirmed", `exchange ${seen.id}`, `${seen.status} for ${seen.state}`);
      else {
        const note = `answered ${seen.status}${seen.location ? `, which leads to ${seen.location.split(/[?#]/)[0]!.slice(0, 200)},` : /^text\/html/i.test(seen.type) ? " with HTML" : ""} to ${seen.state}`;
        if (lead.note !== note || lead.status !== "open") this.settle(lead.id, "open", undefined, note);
      }
    }
  }

  /** A page that was shown under an address with a route. No request tells of that. */
  opened(address: string, state: string) {
    if (routeOf(new URL(address)) === undefined) return;
    for (const lead of this.matching({ method: "GET", url: address, operations: [] })) if (lead.kind === "page" && lead.status === "open") this.settle(lead.id, "confirmed", "the page", `opened as ${state}, and the address stayed`);
  }

  /** Where the routes of the application at `origin` begin when it keeps them behind `#`, such as `http://host/app#`. */
  routeBase(origin: string): string | undefined {
    return shortest(this.all.map((l) => (l.kind === "page" && l.url.startsWith(`${origin}/`) ? routeBaseOf(l.url) : undefined)));
  }

  refused(seen: Pick<Seen, "method" | "url" | "operations" | "chosen">, rule: string) {
    for (const lead of this.matching(seen)) if (lead.status === "open") this.settle(lead.id, "blocked", /^(out of scope|excluded)/.test(rule) ? rule : `rule: ${rule}`);
  }
}
