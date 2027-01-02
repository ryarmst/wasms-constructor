import { Approvals, type Approval, type Asked, type Outcome } from "./approvals.js";
import { BackOff, Budget, Window } from "./budget.js";
import type { Classified } from "./classify.js";
import type { Config, Protections, RuleConfig } from "./config.js";
import type { Reach } from "./dialer.js";
import { isStatic } from "./cache.js";
import { onlySignsIn } from "./identity.js";
import { decide, pathForms, portOf, type Decision } from "./rules.js";
import type { Recorder } from "./recorder.js";
import { Scope, type Exclusion, type ScopeVerdict } from "./scope.js";

export type Group = "target" | "asset" | "sign-in" | "other";

export interface Refusal {
  id: string;
  /** The tool call during which it was sent. */
  call?: string | undefined;
  at: number;
  state: string;
  method: string;
  url: string;
  rule: string;
}

const ASSET_DESTINATIONS = new Set(["script", "style", "font", "image"]);
export const bare = (hostname: string) => hostname.replace(/^\[|\]$/g, "");
const isLoopback = (hostname: string) => hostname === "localhost" || hostname.endsWith(".localhost") || bare(hostname) === "::1" || /^127\./.test(hostname);
// Browsers send Sec-Fetch-Dest only to HTTPS and loopback, and a page cannot set it.
const looksLikeAsset = (url: URL, method: string, destination: string) => method === "GET" && ASSET_DESTINATIONS.has(destination) && (url.protocol === "https:" || isLoopback(url.hostname));

/** Scope, rules and limits: the same decision for pages, scripts, direct requests and WebSocket messages. */
export const PAUSED = "the run is paused";
export const outsideOf = (v: ScopeVerdict) => `${v.layer === "model" ? "excluded by the model" : "out of scope"}: ${v.why}`;

/** What a State does while a page sends something that nobody asked for: nothing, or opening a page. */
const OPENS = new Set(["page", "browser_navigate", "crawl"]);
/** What the agent does to a page. Whatever is sent meanwhile counts. */
const ACTS = /^browser_(click|type|fill_form|select|press_key)$/;

export interface Routine {
  key: string;
  learn: boolean;
}

export class Policy {
  readonly refusals: Refusal[] = [];
  readonly refusedHosts = new Map<string, number>();
  /** Writes that pages send when they are only opened, by State, such as a question for news. */
  private readonly routine = new Set<string>();
  /** `files` were sent and `cached` were not. Neither counts against a limit. */
  readonly used = { total: 0, writes: 0, files: 0, cached: 0 };
  scope: Scope;
  /** The rules of this run. They begin as those of the configuration, which is never rewritten. */
  rules: readonly RuleConfig[];
  /** Counts the changes to the rules, so that one made from an old view of them is noticed. */
  rulesVersion = 0;
  readonly approvals: Approvals;
  /** Which safeguards are on. A person changes them, and the agent only sees them. */
  protections: Protections;
  /** Set by a person: nothing goes out until they resume. */
  paused = false;
  /** Asset hosts that a person added, and those that wait for one. */
  readonly addedAssets = new Set<string>();
  readonly wantedAssets = new Map<string, { count: number; example: string; state: string; refused?: true }>();
  /** Nothing goes out any more, since the run is ending. What waits for a limit would otherwise keep it from that. */
  ended = false;
  private readonly recent: Window[];
  private readonly recentFiles: Window[];
  private readonly budgets = new Map<string, Budget>();
  readonly backOff = new BackOff();
  private readonly targets: Array<{ host: string; port: number; secure: boolean; public: boolean }>;
  /** Where the States sign in: the path of each `loginUrl`, and what `loginRequests` names. */
  private readonly signIns: RegExp[];

  /** Called for each refused request. */
  onRefuse: (refusal: Omit<Refusal, "at">, classified?: Classified) => void = () => {};

  constructor(
    readonly config: Config,
    private readonly recorder: Recorder,
    fromModel: Exclusion[] = [],
    private readonly options: { onApproval?: (a: Approval) => void; hold?: number } = {},
  ) {
    this.approvals = new Approvals(
      (type, data) => this.recorder.log(type, data),
      (a) => {
        if (this.config.unattended === "pause" && !this.approvals.watchers) {
          this.paused = true;
          this.recorder.log("pause", { why: `nobody was there to decide on ${a.id}` });
        }
        this.options.onApproval?.(a);
      },
      this.options.hold,
    );
    this.scope = new Scope(config.scope, fromModel);
    this.rules = [...config.rules];
    this.protections = { ...config.protections };
    const { perMinute, perSecond, filesPerSecond } = config.limits;
    this.recent = [new Window(perMinute, 60_000, `${perMinute} requests a minute`), new Window(perSecond, 1000, `${perSecond} requests a second`)];
    this.recentFiles = filesPerSecond ? [new Window(filesPerSecond, 1000, `${filesPerSecond} files a second`)] : [];
    const first = config.scope.targets[0]?.origin;
    const exactly = (path: string) => new RegExp(`^${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
    this.signIns = config.states.flatMap((s) => [...(URL.canParse(s.loginUrl, first) ? [exactly(new URL(s.loginUrl, first).pathname)] : []), ...(s.loginRequests ? [new RegExp(s.loginRequests, "i")] : [])]);
    this.targets = config.scope.targets.map((t) => ({ u: new URL(t.origin), t })).map(({ u, t }) => ({ host: bare(u.hostname), port: portOf(u), secure: u.protocol === "https:", public: t.public }));
  }

  /** Whether a host is one of the targets. Its paths and exclusions are checked by `decide`. */
  isTarget(url: URL): boolean {
    const secure = /^(https|wss):$/.test(url.protocol);
    return this.targets.some((t) => t.host === bare(url.hostname) && t.port === portOf(url) && t.secure === secure);
  }

  /** For the dialer, which knows only a host and a port. */
  reach(host: string, port: number): Reach {
    host = bare(host).toLowerCase();
    const target = this.targets.filter((t) => t.host === host && t.port === port);
    if (target.length) return target.some((t) => t.public) ? "external" : "local";
    if (this.config.scope.localSignIn.includes(host)) return "local";
    return this.config.scope.signIn.includes(host) || this.isAssetHost(host) ? "external" : "refuse";
  }

  group(url: URL, method: string, destination: string, signingIn: boolean): Group {
    if (this.isTarget(url)) return "target";
    if (this.config.scope.signIn.includes(url.hostname)) return signingIn ? "sign-in" : "other";
    return this.isAssetHost(url.hostname) && looksLikeAsset(url, method, destination) ? "asset" : "other";
  }

  private isAssetHost(host: string): boolean {
    return this.config.scope.assets.includes(host) || this.config.scope.unlistedAssets === "allow" || this.addedAssets.has(host);
  }

  /** Notes an asset host that a person could add. False when they cannot, or have refused it. */
  wantAsset(url: URL, method: string, destination: string, state: string): boolean {
    if (this.config.scope.unlistedAssets !== "ask" || this.config.scope.signIn.includes(url.hostname) || !looksLikeAsset(url, method, destination)) return false;
    const known = this.wantedAssets.get(url.hostname);
    if (known) known.count++;
    else if (this.wantedAssets.size < 100) this.wantedAssets.set(url.hostname, { count: 1, example: url.href.slice(0, 500), state });
    return !this.wantedAssets.get(url.hostname)?.refused;
  }

  decide(method: string, url: URL, classified: Classified): Decision {
    const outside = this.scope.check({ url, classified });
    if (outside) return { action: "refuse", rule: outsideOf(outside), layer: outside.layer };
    return this.byRules(method, url, classified);
  }

  /**
   * Whether a request is a sign-in and no change: a POST to where a State signs in, with a password and nothing else
   * that names a credential or a privilege. It gives no account a new password, so it is no change of identity.
   */
  private signsIn(method: string, url: URL, { identity }: Classified): boolean {
    if (!identity || method.toUpperCase() !== "POST" || !onlySignsIn(identity) || !this.isTarget(url)) return false;
    return pathForms(url.pathname).permitted.every((p) => this.signIns.some((re) => re.test(p)));
  }

  /** What the rules say, for something that the scope was asked about already. */
  byRules(method: string, url: URL, classified: Classified): Decision {
    if (this.signsIn(method, url, classified)) {
      const { identity: _, ...rest } = classified;
      classified = rest;
    }
    const decision = decide(this.rules, { method, url, classified });
    return decision.action === "ask" && !this.protections.approvals ? { ...decision, action: "allow", rule: `${decision.rule}, approvals are off` } : decision;
  }

  protect(change: Partial<Protections>) {
    this.protections = { ...this.protections, ...change };
    // What waits would not have to wait now. The agent sees it as approved.
    const open = this.approvals.open.map((a) => a.id);
    if (!this.protections.approvals && open.length) this.approvals.decide(open, "once");
  }

  /**
   * Whether a request may go out: by the scope, the rules, a sign-in's excuse, and a person, in that order.
   * Whoever acts in the State's window is that person.
   * `undo` gives back an approval for one request that was not sent after all.
   */
  async permit(asked: Omit<Asked, "rule">, mayHold: boolean, byPerson: boolean, excused: () => Promise<boolean> = async () => false): Promise<Outcome> {
    const { method, url, classified } = asked;
    const { action, rule, layer } = this.decide(method, url, classified);
    if (action === "allow") return { allowed: true, rule, undo: () => {} };
    // A sign-in is excused from the rules, and never from the scope.
    if (layer === "rules" && (await excused())) return { allowed: true, rule: "part of the sign-in", undo: () => {} };
    if (action === "refuse") return { allowed: false, rule };
    if (byPerson) return { allowed: true, rule: `${rule}, sent by a person`, undo: () => {} };
    const outcome = await this.approvals.ask({ ...asked, rule }, mayHold);
    // The scope may have become narrower while a person was deciding.
    const outside = this.scope.check({ url, classified });
    return outside ? { allowed: false, rule: outsideOf(outside) } : outcome;
  }

  changeRules(rules: readonly RuleConfig[]) {
    this.rules = rules;
    this.rulesVersion++;
  }

  /** Whether a page loads this as a part of itself. It does not count against the limits. */
  isFile(method: string, url: URL, destination: string, classified: Classified, prefetched = false): boolean {
    return classified.kinds.has("read") && isStatic(url, method, destination, prefetched);
  }

  /** Adds what tells the application whose requests these are. */
  identify<T>(headers: Record<string, T | string>) {
    this.identifyHeaders(headers);
    if (this.config.identify.userAgent) headers["user-agent"] = this.userAgent(String(headers["user-agent"] ?? ""));
  }

  identifyHeaders<T>(headers: Record<string, T | string>) {
    for (const [name, value] of Object.entries(this.config.identify.headers)) headers[name.toLowerCase()] = value;
  }

  userAgent(browser: string): string {
    return `${browser} ${this.config.identify.userAgent ?? ""}`.trim();
  }

  /** Nothing goes out any more, whatever it is. */
  private get stopped(): string | undefined {
    return this.ended ? "the run is ending" : this.scope.ended ? `out of scope: the engagement ended at ${this.scope.config.until}` : this.paused ? PAUSED : undefined;
  }

  /** What holds for a host besides the limits of the run. Hosts of a sign-in only have a limit that names them. */
  private budgetsOf(host: string, forSignIn: boolean): Budget[] {
    const { all, hosts } = this.config.limits;
    const budget = (key: string, rate: typeof all, whom: string) => {
      if (!rate) return [];
      const known = this.budgets.get(key) ?? new Budget(rate, whom);
      this.budgets.set(key, known);
      return [known];
    };
    const own = Object.hasOwn(hosts, host) ? hosts[host] : forSignIn ? undefined : hosts["*"];
    return [...(forSignIn ? [] : budget("", all, "in all")), ...budget(host, own, `to ${host}`)];
  }

  /**
   * What a write is known by if a page may repeat it whenever it is open. The limit of writes counts such a one once.
   * `learn` when the page sent it on its own. What a click sends always counts, so that pressing a button again counts again.
   * What a person in the window sends is not learned either, but the page goes on asking for news while they work.
   */
  routineOf(state: string, how: string, classified: Classified, like: () => string): Routine | undefined {
    if (classified.kinds.size !== 1 || !classified.kinds.has("write") || classified.signsOut || ACTS.test(how)) return undefined;
    return { key: `${state} ${like()}`, learn: OPENS.has(how) };
  }

  /**
   * Counts a request against the limits, and waits while one is full. Returns the limit that refuses it, if one does.
   * `held` is asked at the last moment, since what was true before the wait may have changed.
   * A page without its files shows nothing, so a file waits as long as it takes. So does what a sign-in host gets,
   * unless that host itself asks for a long wait: a person may be looking at the page.
   */
  async spend(classified: Classified, held: () => string | undefined, url: URL, kind: "request" | "file" | "sign-in" = "request", routine?: Routine): Promise<string | undefined> {
    const { limits } = this.config;
    const host = bare(url.hostname);
    const budgets = this.budgetsOf(host, kind === "sign-in");
    const counts = kind === "request";
    const writes = counts && !(routine && this.routine.has(routine.key)) && !classified.kinds.has("read");
    const windows = [...(counts ? this.recent : kind === "file" ? this.recentFiles : []), ...budgets.flatMap((b) => [...b.all, ...(kind === "file" ? b.files : [])])];
    const deadline = Date.now() + 20_000;
    /** The budgets whose files let this request go first. */
    let queued: Budget[] = [];
    const queue = (next: Budget[]) => {
      for (const b of queued) b.waiting--;
      for (const b of next) b.waiting++;
      queued = next;
    };
    try {
      for (;;) {
        const why = this.stopped ?? held();
        if (why) return why;
        if (counts && this.used.total >= limits.total) return `limit of ${limits.total} requests reached`;
        if (writes && this.used.writes >= limits.writes) return `limit of ${limits.writes} writes reached`;
        const now = Date.now();
        const waits = windows.map((w) => ({ ms: w.wait(now), what: `limit of ${w.what} reached` }));
        const alone = this.backOff.wait(host, now);
        if (alone) waits.push({ ms: alone.ms, what: `limit of the application: ${host} answered ${alone.status} and is left alone` });
        // A request that waits for the same limit goes first.
        if (kind === "file" && budgets.some((b) => b.waiting)) waits.push({ ms: 50, what: "" });
        const longest = waits.reduce((a, b) => (b.ms > a.ms ? b : a), { ms: 0, what: "" });
        if (longest.ms <= 0) {
          for (const w of windows) w.add(now);
          break;
        }
        if ((counts || (kind === "sign-in" && alone)) && now + longest.ms > deadline) return `${longest.what}; try again in ${Math.ceil(longest.ms / 1000)} seconds`;
        // Only where this budget is what it waits for. Files of other hosts would otherwise wait for nothing.
        if (counts) queue(budgets.filter((b) => b.all.some((w) => w.wait(now) === longest.ms)));
        // Not longer than a second at once, since a pause or the end of the run may come in between.
        await new Promise((r) => setTimeout(r, Math.min(longest.ms + 5, 1000)));
      }
    } finally {
      queue([]);
    }
    if (kind === "file") this.used.files++;
    if (counts) this.used.total++;
    if (writes) this.used.writes++;
    // Only now, since one that was refused has not counted yet.
    if (writes && routine?.learn) this.routine.add(routine.key);
    return undefined;
  }

  /** Notes an answer, since it can say that the application gets too much. */
  answered(url: URL, status: number, retryAfter: string | undefined) {
    if (!this.config.limits.backOff) return;
    const host = bare(url.hostname);
    const wait = this.backOff.answered(host, status, retryAfter);
    if (wait) this.recorder.log("back-off", { host, status, seconds: Math.ceil(wait / 1000), ...(retryAfter ? { retryAfter: retryAfter.slice(0, 100) } : {}) });
  }

  refuse(refusal: Omit<Refusal, "at">, group: Group, classified?: Classified) {
    this.refusals.push({ ...refusal, at: Date.now() });
    if (this.refusals.length > 500) this.refusals.shift();
    if (group === "other") {
      const host = new URL(refusal.url).host;
      this.refusedHosts.set(host, (this.refusedHosts.get(host) ?? 0) + 1);
    }
    this.recorder.log("refused", { ...refusal, group });
    if (group === "target" && refusal.method !== "MESSAGE") this.onRefuse(refusal, classified);
  }
}

