import type { Classified } from "./classify.js";
import type { Config } from "./config.js";
import type { Reach } from "./dialer.js";
import { decide, type Decision } from "./rules.js";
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
const portOf = (url: URL) => Number(url.port || (/^(https|wss):$/.test(url.protocol) ? 443 : 80));

/** Scope, rules and limits: the same decision for pages, scripts, direct requests and WebSocket messages. */
export const outsideOf = (v: ScopeVerdict) => `${v.layer === "model" ? "excluded by the model" : "out of scope"}: ${v.why}`;

export class Policy {
  readonly refusals: Refusal[] = [];
  readonly refusedHosts = new Map<string, number>();
  readonly used = { total: 0, writes: 0 };
  readonly scope: Scope;
  private recent: number[] = [];
  private readonly targets: Array<{ host: string; port: number; secure: boolean }>;

  /** Called for each refused request. */
  onRefuse: (refusal: Omit<Refusal, "at">, operations: string[]) => void = () => {};

  constructor(
    readonly config: Config,
    private readonly recorder: Recorder,
    fromModel: Exclusion[] = [],
  ) {
    this.scope = new Scope(config.scope, fromModel);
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
    return this.config.scope.signIn.includes(host) || this.config.scope.assets.includes(host) || this.config.scope.unlistedAssets === "allow" ? "external" : "refuse";
  }

  group(url: URL, method: string, destination: string, signingIn: boolean): Group {
    if (this.isTarget(url)) return "target";
    if (this.config.scope.signIn.includes(url.hostname)) return signingIn ? "sign-in" : "other";
    const listed = this.config.scope.assets.includes(url.hostname) || this.config.scope.unlistedAssets === "allow";
    // Browsers send Sec-Fetch-Dest only to HTTPS and loopback, and a page cannot set it.
    if (listed && method === "GET" && ASSET_DESTINATIONS.has(destination) && (url.protocol === "https:" || isLoopback(url.hostname))) return "asset";
    return "other";
  }

  decide(method: string, url: URL, classified: Classified): Decision {
    const outside = this.scope.check({ url, classified });
    if (outside) return { action: "refuse", rule: outsideOf(outside), layer: outside.layer };
    return decide(this.config.rules, { method, url, classified });
  }

  /** Counts a request against the limits. Waits when the minute is full. Returns the limit that refuses it, if one does. */
  async spend(classified: Classified): Promise<string | undefined> {
    const { limits } = this.config;
    const writes = !classified.kinds.has("read");
    const full = () => (this.scope.ended ? `out of scope: the engagement ended at ${this.config.scope.until}` : this.used.total >= limits.total ? `limit of ${limits.total} requests reached` : writes && this.used.writes >= limits.writes ? `limit of ${limits.writes} writes reached` : undefined);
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

