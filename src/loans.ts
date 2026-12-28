// Lends the session of a State to the scan engine, and takes it back. Only the operator interface reaches this.
import { randomBytes } from "node:crypto";
import type { Cookie } from "playwright";
import type { StateBrowser, StoredValue } from "./browser.js";
import { ConfigError } from "./config.js";
import { bare, type Policy } from "./policy.js";
import type { Recorder } from "./recorder.js";
import type { StateSession } from "./state.js";

/** What makes a request the State's own. The same form goes out and comes back. */
export interface LentSession {
  cookies: Cookie[];
  /** By origin, then by name in lower case. */
  headers: Record<string, Record<string, string>>;
  storage: StoredValue[];
}

export interface Lent extends LentSession {
  userAgent: string;
  signedInAt?: number;
  /** When checkUrl last answered as it does for a signed-in user. */
  checkedAt?: number;
  /** Names of cookies that a sign-in host would get as well, which are not lent. */
  leftOut: string[];
}

export interface Loan {
  id: string;
  state: string;
  /** What it is for, in the words of whoever borrowed it. */
  for?: string;
  /** waiting: a sign-in is running, perhaps for a person. */
  status: "waiting" | "lent" | "returning" | "ended";
  detail: string;
  since: number;
  expires: number;
  renewals: number;
}

/** What a loan needs from the constructor. */
export interface Lender {
  policy: Policy;
  recorder: Recorder;
  /** Throws a ConfigError when there is no such State, or the run is paused. */
  find(state: string): StateSession;
  browser(state: string): Promise<StateBrowser>;
  /** Closes the State's browser and removes its session everywhere. */
  discard(state: string): Promise<void>;
  /** Writes the session down for the next start. */
  save(state: string): Promise<void>;
  /** Removes what was written down, and leaves the browser alone. */
  unsave(state: string): void;
  settle(state: string): Promise<void>;
  /** Signs in while the loan goes on. `needsPerson` is called when that will take a while. Nobody is asked once it is `cancelled`. */
  signIn(state: string, needsPerson: () => void, cancelled: () => boolean): Promise<{ ok: boolean; detail: string }>;
  /** Takes back what a sign-in asks a person for. */
  cancelRequests(state: string): void;
  /** Whether the session is good. Undefined, with the reason, when that cannot be told. */
  check(state: string): Promise<{ valid: boolean | undefined; why: string }>;
  changed(): void;
}

interface Accepted {
  cookies: Cookie[];
  headers: Array<{ origin: string; name: string; value: string }>;
  storage: StoredValue[];
}

interface Entry {
  loan: Loan;
  session: StateSession;
  lent?: Lent;
  minutes: number;
  /** From sessionStorage, read when the pages were stopped. */
  tabs?: StoredValue[];
  timer?: NodeJS.Timeout;
  /** Somebody else has had the present session. */
  out: boolean;
  dropped: boolean;
  /** Settles when the running sign-in or return is over. */
  work: Promise<void>;
}

const ANSWER_WITHIN = 25_000;
const KEEP = 100;

const cookieName = (c: Cookie) => `cookie ${c.name} of ${c.domain}`;
const cookieKey = (c: Cookie) => `${c.name} ${c.domain.toLowerCase()} ${c.path}`;
const covers = (domain: string, host: string) => (domain.startsWith(".") ? host === domain.slice(1) || host.endsWith(domain) : host === domain);

export class Loans {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly host: Lender) {}

  get open(): Loan[] {
    return [...this.entries.values()].map((e) => e.loan).filter((l) => l.status !== "ended");
  }

  /** The loan, and the session while it is lent. */
  get(id: string): { loan: Loan; session?: Lent } {
    const { loan, lent } = this.entry(id);
    return { loan: { ...loan }, ...(loan.status === "lent" && lent ? { session: lent } : {}) };
  }

  /** Lends a State's session. Signs in first when there is none, or when it is not good any more. */
  async borrow({ state, minutes, for: purpose }: { state: string; minutes: number; for?: string | undefined }) {
    const { recorder } = this.host;
    const session = this.host.find(state);
    const { config, name } = session;
    if (config.signIn === "static") throw new ConfigError(`${name} sends a fixed header. The scan can take it from the same secret.`);
    if (config.signIn !== "form") throw new ConfigError(config.signIn ? "signing in by a person is not built yet (phase C3)" : `${name} has no session to lend`);
    this.scopeIsOpen();
    if (session.owner !== "agent") throw new ConfigError(session.busy);
    // From here on the agent's calls for this State are refused. One that is running ends first.
    const free = session.take("engine");
    const loan: Loan = { id: randomBytes(8).toString("hex"), state: name, ...(purpose ? { for: purpose } : {}), status: "waiting", detail: "", since: Date.now(), expires: 0, renewals: 0 };
    const entry: Entry = { loan, session, minutes, out: false, dropped: false, work: Promise.resolve() };
    this.entries.set(loan.id, entry);
    for (const [id, old] of this.entries) if (this.entries.size > KEEP && old.loan.status === "ended") this.entries.delete(id);
    this.prolong(entry, minutes);
    recorder.log("loan", { id: loan.id, state: name, for: purpose, expires: new Date(loan.expires).toISOString() });
    return this.answer(entry, async (needsPerson) => {
      await free;
      let good = session.session === "signed in";
      if (good) {
        // A page that sends at the same moment could use up a session that changes with every answer.
        await this.stopPages(entry);
        const { valid } = await this.host.check(name);
        if (valid) {
          session.checkedAt = Date.now();
          session.detail = "";
        }
        good = valid !== false;
      }
      if (!good) await this.signIn(entry, needsPerson);
    });
  }

  /** Signs in again and lends the new session under the same loan. */
  async renew(id: string, minutes: number) {
    const entry = this.entry(id);
    const { loan } = entry;
    this.host.find(loan.state);
    if (loan.status !== "lent") throw new ConfigError(`the loan is ${loan.status}${loan.detail ? `: ${loan.detail}` : ""}`);
    this.scopeIsOpen();
    loan.status = "waiting";
    loan.renewals++;
    delete entry.lent;
    this.prolong(entry, minutes);
    this.host.recorder.log("loan-renewed", { id, state: loan.state });
    return this.answer(entry, async (needsPerson) => {
      await this.signIn(entry, needsPerson);
    });
  }

  extend(id: string, minutes: number): { loan: Loan } {
    const entry = this.entry(id);
    if (entry.loan.status !== "lent" && entry.loan.status !== "waiting") throw new ConfigError(`the loan is ${entry.loan.status}`);
    this.scopeIsOpen();
    this.prolong(entry, minutes);
    return { loan: { ...entry.loan } };
  }

  /**
   * Gives the State back to the agent. Without values the session as it was lent is tried, if it can be checked.
   * `drop` gives it up, for when the scan may still be using it.
   */
  async giveBack(id: string, given: LentSession | undefined, drop = false): Promise<{ valid: boolean; ignored: string[] }> {
    const entry = this.entry(id);
    const { loan, session } = entry;
    if (loan.status === "ended" || loan.status === "returning") throw new ConfigError(`the loan is ${loan.status}`);
    if (drop || loan.status === "waiting") {
      entry.dropped = drop;
      await this.end(entry, drop ? "taken back" : "returned before it was lent");
      return { valid: session.owner === "agent" && session.session === "signed in", ignored: [] };
    }
    const { accepted, ignored } = this.select(session, given);
    const nothing = !accepted.cookies.length && !accepted.headers.length && !accepted.storage.length;
    // The check is a request. Without it, only values can show that the session goes on.
    if (this.host.policy.paused && nothing) throw new ConfigError("the run is paused, so the session cannot be checked. Return it with its values, or after the run is resumed.");
    loan.status = "returning";
    clearTimeout(entry.timer);
    this.host.changed();
    let valid = false;
    entry.work = (async () => {
      let detail = "";
      try {
        const taken = await this.put(entry, accepted, ignored);
        const result = await this.host.check(loan.state);
        // Without a check, values that came back are believed, and a session that may have moved on is not.
        valid = result.valid ?? taken > 0;
        if (result.valid) session.checkedAt = Date.now();
        detail = valid ? (result.valid ? "" : "returned by a scan, not checked") : `not good any more after a scan${result.why ? `: ${result.why}` : ""}`;
        if (valid) await this.host.save(loan.state);
      } catch {
        valid = false;
        detail = "the values from the scan could not be used";
      }
      if (valid) session.detail = detail;
      else await this.forget(entry, detail);
      this.host.recorder.log("loan-returned", { id, state: loan.state, valid, detail, ignored });
      this.close(entry, valid ? "returned" : detail);
    })();
    await entry.work;
    return { valid, ignored };
  }

  /** The engagement may end earlier now. */
  scopeChanged() {
    const { until } = this.host.policy.scope.config;
    for (const e of this.entries.values()) if (until && ["waiting", "lent"].includes(e.loan.status) && e.loan.expires > Date.parse(until)) this.prolong(e, e.minutes);
  }

  /** The run stops: whatever is lent has to be signed in again. */
  async stop() {
    for (const e of this.entries.values()) {
      e.dropped ||= e.loan.status === "waiting";
      void this.end(e, "the run stopped");
    }
    await Promise.all([...this.entries.values()].map((e) => e.work));
  }

  // ----

  private entry(id: string): Entry {
    const found = this.entries.get(id);
    if (!found) throw new ConfigError("no such loan");
    return found;
  }

  private scopeIsOpen() {
    if (this.host.policy.scope.ended) throw new ConfigError(`the engagement ended at ${this.host.policy.scope.config.until}`);
  }

  private prolong(entry: Entry, minutes: number) {
    const { until } = this.host.policy.scope.config;
    entry.minutes = minutes;
    entry.loan.expires = Math.min(Date.now() + minutes * 60_000, until ? Date.parse(until) : Infinity);
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => void this.end(entry, "it ran out"), Math.max(0, entry.loan.expires - Date.now())).unref();
    this.host.changed();
  }

  /** Runs a borrowing or renewal, and answers when it is done, needs a person, or takes long. */
  private async answer(entry: Entry, prepare: (needsPerson: () => void) => Promise<void>) {
    const { loan } = entry;
    let later!: () => void;
    const slow = new Promise<void>((done) => (later = done));
    const timer = setTimeout(later, ANSWER_WITHIN);
    entry.work = (async () => {
      await prepare(later);
      if (loan.status !== "waiting") return;
      entry.lent = await this.collect(entry);
      // It may have run out in the meantime.
      if (loan.status !== "waiting") return;
      loan.status = "lent";
      entry.out = true;
      // Waiting for a person does not use up the time.
      this.prolong(entry, entry.minutes);
      this.host.recorder.log("loan-lent", { id: loan.id, state: loan.state, cookies: entry.lent.cookies.map((c) => c.name), headers: Object.keys(entry.lent.headers), storage: entry.lent.storage.map((s) => s.name), leftOut: entry.lent.leftOut });
      this.host.changed();
    })();
    entry.work = entry.work.catch(async (err: Error) => {
      if (loan.status !== "waiting") return;
      // Messages of the browser can repeat values.
      const why = err instanceof ConfigError ? err.message : "the session could not be read";
      if (entry.session.session !== "failed") await this.forget(entry, why);
      this.close(entry, why);
    });
    await Promise.race([entry.work, slow]);
    clearTimeout(timer);
    // The status can have changed while waiting, which the compiler does not see.
    if ((loan.status as Loan["status"]) === "ended") throw new ConfigError(loan.detail);
    return this.get(loan.id);
  }

  private async signIn(entry: Entry, needsPerson: () => void) {
    entry.session.lent = false;
    delete entry.tabs;
    // An old session in the browser could hide the login form.
    await this.host.discard(entry.loan.state);
    entry.out = false;
    if (entry.loan.status !== "waiting") return;
    const { ok, detail } = await this.host.signIn(entry.loan.state, needsPerson, () => entry.dropped);
    if (!ok) throw new ConfigError(detail);
  }

  private get origins() {
    return this.host.policy.scope.config.targets.map((t) => t.origin);
  }

  /**
   * Stops the State's pages. New requests are held back first and the running ones end, because an answer
   * that is lost on the way can hold the next value of the session. Workers can outlive their pages, so the
   * proxy lets nothing out afterwards either.
   */
  private async stopPages(entry: Entry) {
    const { loan, session } = entry;
    if (!entry.tabs) {
      const browser = await this.host.browser(loan.state);
      let gone!: () => void;
      session.pagesGone = new Promise<void>((done) => (gone = done));
      session.lent = true;
      try {
        await this.host.settle(loan.state);
        entry.tabs = await browser.sessionValues(this.origins, session.config.lend.sessionStorage);
        await browser.blank();
      } finally {
        gone();
        session.pagesGone = undefined;
      }
    }
    session.lent = true;
  }

  /** Reads what makes up the State's session. */
  private async collect(entry: Entry): Promise<Lent> {
    const { loan, session } = entry;
    const { lend } = session.config;
    const { origins } = this;
    await this.stopPages(entry);
    const browser = await this.host.browser(loan.state);
    const saved = await browser.context.storageState();
    const reaching = saved.cookies.filter((c) => this.reachesTarget(c.domain));
    const leftOut = reaching.filter((c) => !this.mayLend(session, c));
    const headers: Lent["headers"] = {};
    for (const origin of origins) {
      const own = { ...Object.fromEntries(session.otherHeaders.get(origin) ?? []), ...(session.tokens.has(origin) ? { authorization: session.tokens.get(origin)! } : {}) };
      if (Object.keys(own).length) headers[origin] = own;
    }
    const lent: Lent = {
      cookies: reaching.filter((c) => !leftOut.includes(c)),
      headers,
      storage: [
        ...saved.origins.filter((o) => origins.includes(o.origin)).flatMap((o) => o.localStorage.filter((v) => lend.localStorage.includes(v.name)).map((v) => ({ origin: o.origin, area: "local" as const, name: v.name, value: v.value }))),
        ...entry.tabs!,
      ],
      userAgent: await browser.userAgent(),
      ...(session.signedInAt ? { signedInAt: session.signedInAt } : {}),
      ...(session.checkedAt ? { checkedAt: session.checkedAt } : {}),
      leftOut: leftOut.map((c) => c.name),
    };
    if (!lent.cookies.length && !Object.keys(headers).length && !lent.storage.length) throw new ConfigError(`${loan.state} is signed in, but nothing of its session was found${leftOut.length ? `. Left out, because a sign-in host gets them too: ${lent.leftOut.join(", ")}` : ". If it is in localStorage or a header, name it under lend"}`);
    // After a crash the agent must not go on with a session that the scan has.
    this.host.unsave(loan.state);
    return lent;
  }

  private reachesTarget(domain: string): boolean {
    return this.host.policy.scope.config.targets.some((t) => covers(domain.toLowerCase(), bare(new URL(t.origin).hostname)));
  }

  /** A cookie that a sign-in host gets as well could open the person's other applications. */
  private mayLend(session: StateSession, { domain, name }: Pick<Cookie, "domain" | "name">): boolean {
    const { signIn, targets } = this.host.policy.scope.config;
    if (session.config.lend.cookies.includes(name)) return true;
    return !signIn.some((h) => covers(domain.toLowerCase(), h) && !targets.some((t) => new URL(t.origin).hostname === h));
  }

  /** Of what a scan returns: the values for targets, and only the kinds that are lent. */
  private select(session: StateSession, given: LentSession | undefined): { accepted: Accepted; ignored: string[] } {
    const { lend } = session.config;
    const { origins } = this;
    const ignored: string[] = [];
    const only = <T>(values: T[], ok: (v: T) => boolean, name: (v: T) => string) =>
      values.filter((v) => {
        const good = ok(v);
        if (!good) ignored.push(name(v));
        return good;
      });
    const headers = Object.entries(given?.headers ?? {}).flatMap(([origin, own]) => Object.entries(own).map(([name, value]) => ({ origin, name: name.toLowerCase(), value })));
    return {
      accepted: {
        cookies: only(given?.cookies ?? [], (c) => this.reachesTarget(c.domain) && this.mayLend(session, c), cookieName),
        headers: only(headers, (h) => origins.includes(h.origin) && (h.name === "authorization" || lend.headers.includes(h.name)), (h) => `header ${h.name} of ${h.origin}`),
        storage: only(given?.storage ?? [], (v) => origins.includes(v.origin) && lend[v.area === "local" ? "localStorage" : "sessionStorage"].includes(v.name), (v) => `${v.area} storage ${v.name} of ${v.origin}`),
      },
      ignored,
    };
  }

  /** Puts a scan's values into the browser. Returns how many it took, and adds those it could not to `ignored`. */
  private async put({ loan, session }: Entry, { cookies, headers, storage }: Accepted, ignored: string[]): Promise<number> {
    const browser = await this.host.browser(loan.state);
    const { context } = browser;
    const before = (await context.cookies()).filter((c) => this.reachesTarget(c.domain) && this.mayLend(session, c));
    const taken = new Set<string>();
    for (const cookie of cookies) {
      if (await context.addCookies([cookie]).then(() => true, () => false)) taken.add(cookieKey(cookie));
      else ignored.push(cookieName(cookie));
    }
    // What the scan does not have any more was deleted by the application. That shows only if it returned cookies at all.
    if (taken.size) for (const c of before) if (!taken.has(cookieKey(c))) await context.clearCookies({ name: c.name, domain: c.domain, path: c.path });
    for (const { origin, name, value } of headers) {
      if (name === "authorization") session.tokens.set(origin, value);
      else session.otherHeaders.set(origin, (session.otherHeaders.get(origin) ?? new Map<string, string>()).set(name, value));
    }
    await browser.putStorage(storage);
    return taken.size + headers.length + storage.length;
  }

  /** Ends a loan without a return. The scan may go on with the session, so the State does not. */
  private async end(entry: Entry, why: string) {
    const { loan, session } = entry;
    if (loan.status === "ended" || loan.status === "returning") return entry.work;
    loan.status = "ended";
    loan.detail = why;
    clearTimeout(entry.timer);
    this.host.recorder.log("loan-ended", { id: loan.id, state: loan.state, why });
    this.host.changed();
    if (entry.dropped) this.host.cancelRequests(loan.state);
    const signingIn = session.owner === "sign-in";
    entry.work = entry.work.then(async () => {
      if (entry.out) await this.forget(entry, `the session was lent, and ${why}`);
      // Nobody else has had this session, so the agent can have it.
      else if (session.session === "signed in") await this.host.save(loan.state).catch(() => {});
      this.close(entry, why);
    });
    // A sign-in goes on for the agent, and may still wait for a person. Nobody has to wait for that here.
    if (signingIn && !entry.dropped) return;
    let timer!: NodeJS.Timeout;
    await Promise.race([entry.work, new Promise<void>((done) => (timer = setTimeout(done, ANSWER_WITHIN)))]);
    clearTimeout(timer);
  }

  private async forget({ loan, session }: Entry, detail: string) {
    await this.host.discard(loan.state).catch(() => {});
    session.session = "none";
    session.detail = detail;
  }

  private close(entry: Entry, detail: string) {
    const { loan, session } = entry;
    clearTimeout(entry.timer);
    loan.status = "ended";
    loan.detail = detail;
    delete entry.lent;
    session.lent = false;
    session.release();
    this.host.changed();
  }
}
