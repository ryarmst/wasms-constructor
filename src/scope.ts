import { createHash } from "node:crypto";
import { namesOf, type Classified } from "./classify.js";
import { ConfigError, type ExclusionConfig, type ScopeConfig } from "./config.js";
import { decode, pathForms } from "./rules.js";

/** One thing that must not be requested. A request is excluded when everything that is given matches. */
export interface Exclusion extends ExclusionConfig {
  /** It comes from the WASMS model, not from the engagement. */
  fromModel?: true;
}

export interface ScopeVerdict {
  layer: "scope" | "model";
  why: string;
}

export interface ScopeSubject {
  url: URL;
  classified: Pick<Classified, "operations" | "actions" | "methods" | "kinds" | "declared" | "handshake">;
}

export const originOf = (url: URL) => url.origin.replace(/^ws/, "http");

/**
 * What the client agreed to. It is checked before the rules and apart from
 * them, and nothing that happens during a run can widen it.
 */
export class Scope {
  /** Names this scope in the log and in context files. */
  readonly hash: string;
  readonly exclusions: Exclusion[];
  private readonly targets: Map<string, RegExp[] | undefined>;
  private readonly compiled: Array<{ exclusion: Exclusion } & Record<"url" | "path" | "operation", RegExp[] | undefined>>;

  constructor(
    readonly config: ScopeConfig,
    private readonly fromModel: Exclusion[] = [],
  ) {
    this.exclusions = [...config.exclude, ...fromModel];
    this.hash = createHash("sha256").update(JSON.stringify({ ...config, exclude: this.exclusions })).digest("hex").slice(0, 16);
    // An origin that is listed twice has the paths of both.
    this.targets = new Map();
    for (const { origin, paths } of config.targets) {
      const known = this.targets.get(origin);
      const more = paths?.map((p) => new RegExp(p));
      this.targets.set(origin, this.targets.has(origin) && !known ? undefined : more && [...(known ?? []), ...more]);
    }
    // Either reading of the case excludes: some servers ignore it, and `(?!public)` means less without it.
    const compile = (p: string | undefined) => (p === undefined ? undefined : [new RegExp(p), new RegExp(p, "i")]);
    this.compiled = this.exclusions.map((exclusion) => ({ exclusion, url: compile(exclusion.url), path: compile(exclusion.path), operation: compile(exclusion.operation) }));
  }

  /** The same scope with more exclusions or an earlier end. There is no way to make it wider: a later end is an error. */
  narrow({ exclude = [], until }: { exclude?: ExclusionConfig[]; until?: string }): Scope {
    if (until !== undefined && this.config.until !== undefined && Date.parse(until) > Date.parse(this.config.until)) throw new ConfigError(`the engagement ends at ${this.config.until}, and a run cannot make that later`);
    return new Scope({ ...this.config, ...(until === undefined ? {} : { until }), exclude: [...this.config.exclude, ...exclude] }, this.fromModel);
  }

  get ended(): boolean {
    return this.config.until !== undefined && Date.now() >= Date.parse(this.config.until);
  }

  /** Why a request must not be sent, or undefined when it is in scope. */
  check({ url, classified }: ScopeSubject): ScopeVerdict | undefined {
    const refuse = (why: string): ScopeVerdict => ({ layer: "scope", why });
    if (this.ended) return refuse(`the engagement ended at ${this.config.until}`);
    const origin = originOf(url);
    if (!this.targets.has(origin)) return refuse(`${origin} is not a target`);
    const paths = this.targets.get(origin);
    // Every way of reading the path has to be allowed, from its first character on.
    if (paths && !pathForms(url.pathname).permitted.every((p) => paths.some((re) => re.exec(p)?.index === 0))) return refuse(`no path of ${origin} in the scope covers ${url.pathname}`);
    return this.excluded({ url, classified });
  }

  /** The exclusion that covers a request, whatever host it goes to. */
  excluded({ url, classified }: ScopeSubject): ScopeVerdict | undefined {
    if (!this.compiled.length) return undefined;
    const { all } = pathForms(url.pathname);
    const queries = ["", url.search, decode(url.search)];
    const urls = originForms(url).flatMap((o) => all.flatMap((p) => queries.map((q) => o + p + q)));
    // A request that names no operation may be any operation, unless it is one that cannot carry any.
    const plain = classified.handshake || classified.methods.every((m) => m === "OPTIONS") || (classified.kinds.has("read") && !classified.declared && /^(\?(single)?wsdl)?$/i.test(url.search));
    const hidden = classified.kinds.has("opaque") || (!classified.operations.length && !plain);
    const any = (patterns: RegExp[], values: string[]) => values.some((v) => patterns.some((re) => re.test(v)));
    for (const { exclusion, url: address, path, operation } of this.compiled) {
      if (address && !any(address, urls)) continue;
      if (path && !any(path, all)) continue;
      if (exclusion.method && !classified.methods.some((m) => sameMethod(m, exclusion.method!))) continue;
      if (operation && !hidden && !any(operation, namesOf(classified))) continue;
      return { layer: exclusion.fromModel ? "model" : "scope", why: exclusion.reason };
    }
    return undefined;
  }
}

/** The ways a pattern may write an origin: as HTTP or as a WebSocket, with and without the default port. */
function originForms(url: URL): string[] {
  const secure = /^(https|wss):$/.test(url.protocol);
  const hosts = url.port ? [url.host] : [url.host, `${url.host}:${secure ? 443 : 80}`];
  return (secure ? ["https", "wss"] : ["http", "ws"]).flatMap((s) => hosts.map((h) => `${s}://${h}`));
}

/** A server answers HEAD with what it does for GET. */
const sameMethod = (a: string, b: string) => a.toUpperCase().replace(/^HEAD$/, "GET") === b.toUpperCase().replace(/^HEAD$/, "GET");
