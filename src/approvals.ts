import { createHash, randomBytes } from "node:crypto";
import { namesOf, normaliseField, type Classified } from "./classify.js";
import type { RuleConfig } from "./config.js";
import { generalise } from "./leads.js";
import { portOf } from "./rules.js";

export type Choice = "once" | "run" | "always" | "refuse";

/** A request that a rule holds back until a person decides. */
export interface Asked {
  state: string;
  method: string;
  url: URL;
  headers: Record<string, string | string[] | undefined>;
  /** Undefined when it could not be read whole. Then nobody can approve it either. */
  body: Buffer | undefined;
  classified: Classified;
  rule: string;
  /** The tool that caused it. */
  how: string;
  /** An Authorization header that is not the State's own. */
  foreignCredential?: string;
}

export interface Approval {
  id: string;
  state: string;
  method: string;
  url: string;
  kinds: string[];
  operations: string[];
  rule: string;
  how: string;
  headers: string[];
  body: string;
  /** Bytes of the body that are not shown. */
  hidden: number;
  /** Members that may have any value, because they change with every request. */
  anyValue: string[];
  /** Requests with the same group are shown as one card. */
  group: string;
  /** What "always" would add to the rules. Absent when a rule cannot say it. */
  always?: RuleConfig;
  count: number;
  first: number;
  last: number;
  status: "open" | "once" | "run" | "always" | "refused" | "used";
}

export type Outcome = { allowed: true; rule: string; undo: () => void } | { allowed: false; rule: string };

const SHOWN = 20_000;
const MAX_OPEN = 200;
/** After normaliseField, and without a leading x. */
const VOLATILE = /^((csrf|xsrf)(middleware)?(token)?|authenticitytoken|requestverificationtoken|idempotencykey|requestid|correlationid|traceid|nonce|timestamp|ts|signature|sig|hmac|traceparent|tracestate|sentrytrace|baggage)$/;
const volatile = (name: string) => VOLATILE.test(normaliseField(name).replace(/^x(?!srf)/, ""));
/** What browsers and libraries add by themselves, and the State's own session. */
const ORDINARY = /^(date|accept|accept-.*|access-control-request-.*|authorization|cache-control|connection|content-length|content-encoding|cookie|dnt|host|if-.*|keep-alive|origin|pragma|priority|proxy-.*|purpose|range|referer|sec-.*|te|transfer-encoding|upgrade|upgrade-insecure-requests|user-agent)$/;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** JSON without what stands between its tokens. */
const compact = (text: string) => text.replace(/("(?:[^"\\]|\\.)*")|\s+/g, "$1");

/**
 * What of a body an approval covers. Two bodies that a server could read
 * differently must not come out the same, so anything unusual counts byte for byte.
 */
function essence(body: Buffer, contentType: string, isMessage: boolean): { covered: unknown; anyValue: string[] } {
  const anyValue = new Set<string>();
  const text = body.toString("utf8");
  const exact = () => ({ covered: createHash("sha256").update(body).digest("hex"), anyValue: [] });
  if (!body.length) return { covered: "", anyValue: [] };
  if (!Buffer.from(text).equals(body)) return exact();
  const leaveOut = (name: string, value: unknown) => {
    if (!volatile(name) || (typeof value === "object" && value !== null)) return false;
    anyValue.add(name);
    return true;
  };
  const done = (covered: unknown) => ({ covered, anyValue: [...anyValue] });

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  if (json !== undefined) {
    // A member that is there twice is read differently by different servers, and JSON.parse hides it.
    if (JSON.stringify(json) !== compact(text)) return exact();
    const walk = (v: unknown): unknown => {
      if (Array.isArray(v)) return v.map(walk);
      if (!v || typeof v !== "object") return v;
      return Object.entries(v).filter(([name, value]) => !leaveOut(name, value)).map(([name, value]) => [name, walk(value)]);
    };
    // The number of a GraphQL message or a JSON-RPC call says nothing about what it does. Any other id may name what is changed.
    const { id, ...rest } = (json && typeof json === "object" && !Array.isArray(json) ? json : {}) as { id?: unknown; jsonrpc?: unknown; type?: unknown };
    if (id !== undefined && typeof id !== "object" && (rest.jsonrpc === "2.0" || (isMessage && (rest.type === "subscribe" || rest.type === "start")))) {
      anyValue.add("id");
      return done(["json", walk(rest)]);
    }
    return done(["json", walk(json)]);
  }
  if (/^application\/x-www-form-urlencoded/i.test(contentType)) return done(["form", [...new URLSearchParams(text)].filter(([name, value]) => !leaveOut(name, value))]);
  const boundary = /^multipart\/form-data.*boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  if (boundary) {
    const parts = text.split(`--${boundary[1] ?? boundary[2]}`);
    return done(["multipart", parts.filter((p) => { const name = /^\r\ncontent-disposition: form-data; name="([^"]*)"\r\n\r\n/i.exec(p)?.[1]; return name === undefined || !leaveOut(name, ""); })]);
  }
  return exact();
}

/** The same for requests that differ only in what is new each time, such as a token or the number of a call. */
export const likeness = (method: string, url: URL, body: Buffer, contentType: string): string =>
  createHash("sha256").update(JSON.stringify([method, url.origin, url.pathname, [...url.searchParams].filter(([name]) => !volatile(name)), essence(body, contentType, false).covered])).digest("hex");

function describe(a: Asked): { key: string; approval: Omit<Approval, "id" | "count" | "first" | "last" | "status"> } {
  const { url, classified, method, state } = a;
  const contentType = String(a.headers["content-type"] ?? "");
  const { covered, anyValue } = essence(a.body!, contentType, method === "MESSAGE");
  const free = new Set(anyValue);
  const query = [...url.searchParams].filter(([name]) => !(volatile(name) && free.add(name)));
  const headers = Object.entries(a.headers)
    .filter(([name, value]) => value !== undefined && !ORDINARY.test(name) && !(volatile(name) && free.add(name)))
    .map(([name, value]) => `${name}: ${name === "content-type" ? contentType.replace(/;\s*boundary=.*$/i, "") : String(value)}`)
    .sort();
  if (a.foreignCredential) headers.push(`authorization: ${a.foreignCredential}`);
  const key = createHash("sha256").update(JSON.stringify([state, method, url.origin, url.pathname, query, classified.operations, classified.methods, headers, covered])).digest("hex");
  const path = generalise(url.pathname);
  const text = a.body!.toString("utf8");
  const always = alwaysRule(a, path);
  return {
    key,
    approval: {
      state, method, url: url.href, kinds: [...classified.kinds], operations: namesOf(classified), rule: a.rule, how: a.how, headers,
      body: text.slice(0, SHOWN), hidden: Buffer.byteLength(text.slice(SHOWN)), anyValue: [...free],
      group: [method, url.origin, path, namesOf(classified).join(), a.rule].join(" "),
      ...(always ? { always } : {}),
    },
  };
}

/** A rule names a method, a path and operations. It cannot hold values, so the person sees its text before choosing it. */
function alwaysRule({ classified, method, url }: Asked, path: string): RuleConfig | undefined {
  const { kinds } = classified;
  const operations = namesOf(classified);
  if (kinds.has("opaque") || method === "MESSAGE" || url.pathname.includes("%")) return undefined;
  return {
    name: `approved: ${operations.join(", ") || `${method} ${path}`}`,
    match: {
      method,
      host: url.hostname,
      port: portOf(url),
      path: `^${path.split("{id}").map(escape).join("[^/]+")}$`,
      kind: kinds.has("destructive") ? "destructive" : kinds.has("write") ? "write" : "read",
      ...(operations.length ? { operation: `^(${operations.map(escape).join("|")})$` } : {}),
    },
    then: "allow",
  };
}

export class Approvals {
  private readonly byKey = new Map<string, Approval>();
  private readonly waiting = new Map<string, Set<() => void>>();
  private readonly heldBy = new Map<string, number>();
  readonly alwaysRules: RuleConfig[] = [];
  /** How many clients are showing the queue to someone. Requests are held only then. */
  watchers = 0;

  constructor(
    private readonly log: (type: string, data: Record<string, unknown>) => void,
    private readonly onNew: (a: Approval) => void,
    private readonly holdFor = 8000,
  ) {}

  get all(): Approval[] {
    return [...this.byKey.values()];
  }

  get open(): Approval[] {
    return this.all.filter((a) => a.status === "open");
  }

  /** Requests of a State that are being held for a person at the moment. */
  held(state: string): number {
    return this.heldBy.get(state) ?? 0;
  }

  /** Whether a request may go out. Waits a little when someone is watching. */
  async ask(asked: Asked, mayHold: boolean): Promise<Outcome> {
    const { rule } = asked;
    if (!asked.body) return { allowed: false, rule: `${rule} (it is too large to show to a person, so nobody can approve it)` };
    const { key, approval } = describe(asked);
    let known = this.byKey.get(key);
    const now = Date.now();
    // One that was used up waits again, and so does one whose rule was taken back. Otherwise it would not come here.
    const asksAnew = !known || known.status === "used" || known.status === "always";
    if (!known) {
      if (this.open.length >= MAX_OPEN) return { allowed: false, rule: `${rule} (needs a person's approval, and ${MAX_OPEN} requests are waiting already)` };
      known = { ...approval, id: randomBytes(4).toString("hex"), count: 0, first: now, last: now, status: "open" };
      this.byKey.set(key, known);
    } else if (asksAnew) known.status = "open";
    known.count++;
    known.last = now;
    if (asksAnew) {
      this.log("approval-asked", { id: known.id, state: known.state, method: known.method, url: known.url, rule });
      this.onNew(known);
    }
    if (known.status === "open" && mayHold && this.watchers > 0) await this.decision(known);
    const { id } = known;
    if (known.status === "always") return { allowed: true, rule: known.always!.name, undo: () => {} };
    if (known.status === "run") return { allowed: true, rule: `approved by a person for this run (${id})`, undo: () => {} };
    if (known.status === "once") {
      const used = known;
      used.status = "used";
      return { allowed: true, rule: `approved by a person once (${id})`, undo: () => void (used.status === "used" && (used.status = "once")) };
    }
    if (known.status === "refused") return { allowed: false, rule: `${rule} (a person refused it)` };
    known.status = "open";
    return { allowed: false, rule: `${rule} (needs a person's approval)` };
  }

  private decision(a: Approval): Promise<void> {
    this.heldBy.set(a.state, this.held(a.state) + 1);
    return new Promise<void>((done) => {
      const waiting = this.waiting.get(a.id) ?? new Set();
      this.waiting.set(a.id, waiting);
      const end = () => {
        clearTimeout(timer);
        waiting.delete(end);
        this.heldBy.set(a.state, this.held(a.state) - 1);
        done();
      };
      const timer = setTimeout(end, this.holdFor);
      waiting.add(end);
    });
  }

  /** Returns what could not be decided, if anything. */
  decide(ids: string[], choice: Choice): string | undefined {
    const chosen = ids.map((id) => this.all.find((a) => a.id === id));
    if (!chosen.length || chosen.some((a) => !a)) return "no such request";
    if (choice === "always" && chosen.some((a) => !a!.always)) return "no rule can say what this request does; allow it once or for this run";
    for (const a of chosen as Approval[]) {
      a.status = choice === "refuse" ? "refused" : choice;
      this.log("approval", { id: a.id, state: a.state, method: a.method, url: a.url, choice });
      for (const w of [...(this.waiting.get(a.id) ?? [])]) w();
    }
    return undefined;
  }

  /** Lets go of everything that is held, without a decision. */
  release() {
    for (const w of this.waiting.values()) for (const end of [...w]) end();
  }
}
