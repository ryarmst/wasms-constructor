import { Approvals, type Approval, type Asked, type Outcome } from "./approvals.js";
import type { Classified } from "./classify.js";
import type { Config, RuleConfig } from "./config.js";
import type { Reach } from "./dialer.js";
import { decide, portOf, type Decision } from "./rules.js";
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

export class Policy {
  readonly refusals: Refusal[] = [];
  readonly refusedHosts = new Map<string, number>();
  readonly used = { total: 0, writes: 0 };
  scope: Scope;
  /** The rules of this run. They begin as those of the configuration, which is never rewritten. */
  rules: readonly RuleConfig[];
  /** Counts the changes to the rules, so that one made from an old view of them is noticed. */
  rulesVersion = 0;
  readonly approvals: Approvals;
  /** Set by a person: nothing goes out until they resume. */
  paused = false;
  /** Asset hosts that a person added, and those that wait for one. */
  readonly addedAssets = new Set<string>();
  readonly wantedAssets = new Map<string, { count: number; example: string; state: string; refused?: true }>();
  private recent: number[] = [];
  private readonly targets: Array<{ host: string; port: number; secure: boolean }>;

  /** Called for each refused request. */
  onRefuse: (refusal: Omit<Refusal, "at">, operations: string[]) => void = () => {};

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
    this.targets = config.scope.targets.map((t) => new URL(t.origin)).map((u) => ({ host: bare(u.hostname), port: portOf(u), secure: u.protocol === "https:" }));
  }

  /** Whether a host is one of the targets. Its paths and exclusions are checked by `decide`. */
  isTarget(url: URL): boolean {
    const secure = /^(https|wss):$/.test(url.protocol);
    return this.targets.some((t) => t.host === bare(url.hostname) && t.port === portOf(url) && t.secure === secure);
  }

  /** For the dialer, which knows only a host and a port. */
  reach(host: string, port: number): Reach {
    host = bare(host).toLowerCase();
    if (this.targets.some((t) => t.host === host && t.port === port)) return "target";
    // A local sign-in host has to have a local address, as a target does.
    if (this.config.scope.localSignIn.includes(host)) return "target";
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
    return decide(this.rules, { method, url, classified });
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

  /** Counts a request against the limits. Waits when the minute is full. Returns the limit that refuses it, if one does. */
  async spend(classified: Classified): Promise<string | undefined> {
    const { limits } = this.config;
    const writes = !classified.kinds.has("read");
    const full = () => (this.scope.ended ? `out of scope: the engagement ended at ${this.scope.config.until}` : this.paused ? PAUSED : this.used.total >= limits.total ? `limit of ${limits.total} requests reached` : writes && this.used.writes >= limits.writes ? `limit of ${limits.writes} writes reached` : undefined);
    for (const deadline = Date.now() + 20_000; ; ) {
      const now = Date.now();
      this.recent = this.recent.filter((t) => t > now - 60_000);
      const reached = full();
      if (reached) return reached;
      if (this.recent.length < limits.perMinute) break;
      const wait = this.recent[0]! + 60_000 - now;
      if (now + wait > deadline) return `limit of ${limits.perMinute} requests a minute reached; try again in ${Math.ceil(wait / 1000)} seconds`;
      await new Promise((r) => setTimeout(r, wait + 5));
    }
    this.recent.push(Date.now());
    this.used.total++;
    if (writes) this.used.writes++;
    return undefined;
  }

  refuse(refusal: Omit<Refusal, "at">, group: Group, operations: string[] = []) {
    this.refusals.push({ ...refusal, at: Date.now() });
    if (this.refusals.length > 500) this.refusals.shift();
    if (group === "other") {
      const host = new URL(refusal.url).host;
      this.refusedHosts.set(host, (this.refusedHosts.get(host) ?? 0) + 1);
    }
    this.recorder.log("refused", { ...refusal, group });
    if (group === "target" && refusal.method !== "MESSAGE") this.onRefuse(refusal, operations);
  }
}

