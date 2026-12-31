/** At most `n` of something in any `ms`. */
export class Window {
  private times: number[] = [];
  constructor(
    readonly n: number,
    readonly ms: number,
    readonly what: string,
  ) {}

  /** How long until one more fits. */
  wait(now: number): number {
    this.times = this.times.filter((t) => t > now - this.ms);
    return this.times.length < this.n ? 0 : this.times.at(-this.n)! + this.ms - now;
  }

  add(now: number) {
    this.times.push(now);
  }
}

export interface Rate {
  perSecond?: number | undefined;
  perMinute?: number | undefined;
}

/** The host counts what arrives. Requests that had to connect first arrive later, and so closer to the next ones. */
const SLACK = 100;

/** Everything that one host gets, or all of them together, the files of pages included. */
export class Budget {
  /** Requests that wait for it. Files let them go first. */
  waiting = 0;
  readonly all: Window[];
  /** Files leave a quarter of each minute to other requests. A page can have more files than a minute has room for. */
  readonly files: Window[];

  constructor({ perSecond, perMinute }: Rate, whom: string) {
    this.all = [...(perMinute ? [new Window(perMinute, 60_000 + SLACK, `${perMinute} requests a minute ${whom}`)] : []), ...(perSecond ? [new Window(perSecond, 1000 + SLACK, `${perSecond} requests a second ${whom}`)] : [])];
    this.files = perMinute ? [new Window(Math.max(1, perMinute - Math.ceil(perMinute / 4)), 60_000 + SLACK, `files for ${whom}`)] : [];
  }
}

const SECOND = 1000;
const FIRST_WAIT = 10 * SECOND;
const LONGEST_OWN = 5 * 60 * SECOND;
const LONGEST_ASKED = 60 * 60 * SECOND;

/** What Retry-After asks for in ms: a number of seconds or a date. */
export function retryAfter(value: string | undefined, now = Date.now()): number | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  const ms = /^\d+$/.test(text) ? Number(text) * SECOND : /[a-z]/i.test(text) ? Date.parse(text) - now : NaN;
  return Number.isNaN(ms) ? undefined : Math.min(Math.max(ms, SECOND), LONGEST_ASKED);
}

/**
 * Leaves a host alone that says it gets too much. A 429 says so by itself. A 503 can be about one request, so without
 * Retry-After it takes three in a row.
 */
export class BackOff {
  private readonly hosts = new Map<string, { until: number; inARow: number; status: number }>();

  /** Gives how long the host is left alone, if this answer began that. */
  answered(host: string, status: number, header: string | undefined, now = Date.now()): number | undefined {
    const known = this.hosts.get(host) ?? { until: 0, inARow: 0, status };
    const held = known.until > now;
    if (status !== 429 && status !== 503) {
      if (!held) this.hosts.delete(host);
      return undefined;
    }
    this.hosts.set(host, known);
    const asked = retryAfter(header, now);
    // Of several that were on their way together, only the first counts as a new one.
    if (held) {
      if (asked) known.until = Math.max(known.until, now + asked);
      return undefined;
    }
    known.inARow++;
    const nth = status === 429 ? known.inARow : known.inARow - 2;
    if (!asked && nth < 1) return undefined;
    const wait = asked ?? Math.min(FIRST_WAIT * 2 ** (nth - 1), LONGEST_OWN);
    Object.assign(known, { until: now + wait, status });
    return wait;
  }

  wait(host: string, now = Date.now()): { ms: number; status: number } | undefined {
    const known = this.hosts.get(host);
    return known && known.until > now ? { ms: known.until - now, status: known.status } : undefined;
  }

  /** The hosts that are left alone now. */
  list(now = Date.now()) {
    return [...this.hosts].filter(([, h]) => h.until > now).map(([host, h]) => ({ host, status: h.status, seconds: Math.ceil((h.until - now) / SECOND) }));
  }
}
