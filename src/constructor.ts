import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import { generateCACertificate } from "mockttp";
import type { Browser, Locator, Page, Response } from "playwright";
import type { Approval } from "./approvals.js";
import { analyze, factsOf, type Analysis, type KnownScript } from "./analysis.js";
import { goTo, hasDisplay, isBlank, launch, StateBrowser, timersPending, unwatchTimers, watchTimers, type StorageState, type StoredValue } from "./browser.js";
import { classify, effectiveMethod, namesOf, SIGN_OUT } from "./classify.js";
import { chosenIn } from "./dispatch.js";
import { ConfigError, duration, type Config } from "./config.js";
import { addressKind } from "./address.js";
import { addToken, crlf, hasToken, pageToken } from "./csrf.js";
import { Dialer, systemLookup, type Lookup } from "./dialer.js";
import { isThere } from "./upstream.js";
import { Leads, pageTemplate, routeOf, shortest, withoutAnchor, type Lead } from "./leads.js";
import { Loans, type Lender } from "./loans.js";
import { PersonRequests, type PersonRequest } from "./person.js";
import { ACTS, bare, outsideOf, Policy } from "./policy.js";
import { CALL_HEADER, StateProxy } from "./proxy.js";
import type { Heard } from "./relay.js";
import { decode, type Decision } from "./rules.js";
import { isScript, locationOf, Recorder, typeOf } from "./recorder.js";
import { readHtml } from "./responses.js";
import type { Exclusion } from "./scope.js";
import { StateSecrets, type SecretProvider } from "./secrets.js";
import { signInWithForm } from "./signin.js";
import { BusyError, StateSession } from "./state.js";

export interface Options {
  headless?: boolean;
  /** For tests on a machine without a display: the windows for a person open where nobody sees them. */
  hiddenWindows?: boolean;
  tell?: (request: PersonRequest) => void;
  lookup?: Lookup;
  maxBody?: number;
  /** What the WASMS model leaves out. */
  exclusions?: Exclusion[];
  /** Told of each request that waits for approval. */
  tellApproval?: (approval: Approval) => void;
  /** How long a request is held while someone is watching, in milliseconds. */
  hold?: number;
  /** How long `crawl` works before it answers, in milliseconds. */
  crawlFor?: number;
}

export interface DirectRequest {
  state: string;
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
  /** The lead that this request tries. */
  lead?: string;
  /** False sends a write without the token that protects the application against forged requests. */
  csrf?: boolean;
}

export interface DirectMessages {
  state: string;
  url: string;
  messages: string[];
  /** The Origin header. Without it, that of the first target. */
  origin?: string;
  /** The subprotocol to offer. */
  protocol?: string;
  /** How long to listen after the last message. */
  seconds: number;
}

export type Sent = { status: number; headers: Record<string, string>; body: Buffer; note?: string } | { refused: string };

interface Frontier {
  queue: string[];
  seen: Set<string>;
  /** Left out, and told once. A link can still lead there. */
  held: Set<string>;
  /** How many pages of a kind were opened: with the same parameters, and at the same path. */
  opened: Map<string, number>;
  /** By the first name in the path, how many pages led out of the scope, less those that did not. */
  left: Map<string, number>;
  /** Pages whose scripts the limits held back until the call ended, and how often. A later call opens them again, with what the cache has by then. */
  slow: Map<string, number>;
}

/** A page whose scripts wait for the limits, when the time of a call is over. Without a status, not even its document has arrived. */
class StillLoading extends Error {
  constructor(
    waiting: number,
    readonly status: number | undefined,
  ) {
    super(`still loading, because ${waiting} of its requests wait for the limits`);
  }
}

export interface Crawled {
  /** The status is 0 when only the route changed, so that nothing was loaded. */
  pages: Array<{ url: string; status: number; title: string }>;
  waiting: number;
  /** How many of them are not like any page that was opened. */
  fresh: number;
  notOpened: Array<{ url: string; why: string }>;
  requests: string[];
}

interface Runtime {
  session: StateSession;
  proxy: StateProxy;
  browser?: Promise<StateBrowser>;
  frontier?: Frontier;
  /** Its browser is a window on the display, from the first time a person needed one. */
  windowed?: boolean;
  /** Settles when the window for a person is open. */
  opening?: Promise<void> | undefined;
  /** Settles when a person has given the State back. */
  returning?: Promise<void> | undefined;
  takenAt?: number;
}

/** Asks a person for something during a sign-in. */
type Ask = (kind: PersonRequest["kind"], host: string, question: string, validFor: number) => ReturnType<PersonRequests["raise"]>["answer"];

/** Headers of a direct request that belong to the constructor, the connection or the session. */
const NOT_YOURS = /^(host|content-length|connection|transfer-encoding|upgrade|cookie|proxy-.*|sec-.*|x-wasms-constructor-.*)$/i;
const READY = 10 * 60_000;
/** How long a person has for a sign-in in the window. */
const SIGN_IN = 20 * 60_000;
const NO_DISPLAY = "a window needs a display, and there is none here (DISPLAY is not set)";
/** Below the time after which MCP clients give up. */
const ANSWER_WITHIN = 40_000;
/** The tools that open a page, which may still be empty when its document has arrived. */
const OPENS_PAGE = /^browser_(navigate|back)$/;
/** What a lead has in its path where a value belongs: `{}`, `{id}`, `{user_id}`. */
const GAP = /\{[\w.-]*\}/;
/** How often a page is opened again. One whose scripts have other addresses each time would bring new files for ever. */
const REOPENED = 10;
const PER_PATTERN = 3;
/** Of one path, whatever its parameters. Sorting and filtering a list gives no end of addresses. */
const PER_PATH = 8;
const FETCH_SCRIPTS = 60;

/** The end of a path up to its second name. `-/issues/{id}` is the same page below every project. */
function endOf(path: string): string {
  const [address = "", chosen] = path.replace(/^\w+:\/\/[^/]*/, "").split("?");
  const parts = address.split("/").filter(Boolean);
  let from = parts.length;
  for (let names = 0; from > 0 && names < 2; ) if (!parts[--from]!.includes("{")) names++;
  return `end ${parts.slice(from).join("/")}?${chosen}`;
}

const sectionOf = (address: string) => /^\w+:\/\/[^/]*\/[^/?#]*/.exec(address)?.[0] ?? address;

/** The kinds of page that an address is one of. */
function kindsOf(address: string): { path: string; full: string; end: string } {
  const url = new URL(address);
  const path = `${pageTemplate(url)}?${chosenIn(url.searchParams)}`;
  return { path, full: `${path}&${[...url.searchParams.keys()].sort()}`, end: endOf(path) };
}

const waitingOf = ({ queue, opened }: Frontier) =>
  queue.map((url) => ({ url, ...kindsOf(url) })).filter(({ path, full }) => (opened.get(path) ?? 0) < PER_PATH && (opened.get(full) ?? 0) < PER_PATTERN);

function countOpened({ opened }: Frontier, address: string) {
  const { path, full, end } = kindsOf(address);
  for (const kind of [path, full, end]) opened.set(kind, (opened.get(kind) ?? 0) + 1);
}

/** Help that only leads to another site, for example. Such pages come last. */
const isLeaving = ({ left }: Frontier, address: string) => (left.get(sectionOf(address)) ?? 0) >= 3;

/**
 * The next address to open: the first of those whose path was opened least. Among equals, one that ends like no page so far.
 * Otherwise every project, branch and folder brings all of its pages again before a new kind has its turn.
 */
function nextOf(frontier: Frontier): string | undefined {
  const { opened } = frontier;
  const waiting = waitingOf(frontier);
  const count = (path: string) => opened.get(path) ?? 0;
  const order = (w: (typeof waiting)[number]) => [isLeaving(frontier, w.url) ? 1 : 0, count(w.path), count(w.end)] as const;
  let best = waiting[0];
  let first = best && order(best);
  for (const w of waiting) {
    const own = order(w);
    const at = own.findIndex((n, i) => n !== first![i]);
    if (at >= 0 && own[at]! < first![at]!) [best, first] = [w, own];
  }
  frontier.queue = waiting.filter((w) => w !== best).map((w) => w.url);
  if (best) countOpened(frontier, best.url);
  return best?.url;
}

export class Constructor {
  readonly recorder: Recorder;
  readonly policy: Policy;
  readonly people: PersonRequests;
  readonly loans: Loans;
  /** The first target, where addresses without a host lead. */
  readonly origin: string;
  readonly leads: Leads;
  private analysis?: Promise<Analysis>;
  private unread: Analysis | Error | undefined;
  lastAnalysis?: Analysis | { error: string };
  readonly tokens: { agent: string; operator: string };
  private readonly states = new Map<string, Runtime>();
  private readonly channels = new Map<string, Promise<void>>();
  private readonly dialer: Dialer;
  /** The agent's browser, and the one with the windows for a person, which starts when the first one is needed. */
  private readonly browsers = new Map<"agent" | "windows", Promise<Browser>>();
  private stopping = false;
  /** Where the application's routes begin, once a page had an address with one behind `#`. */
  private routeBase: string | undefined;
  /** Routes that were opened, and as which State. A lead for one may come later. */
  private readonly routes = new Map<string, string>();

  constructor(
    readonly config: Config,
    private readonly secrets: SecretProvider,
    readonly folder: string,
    private readonly options: Options = {},
  ) {
    this.recorder = new Recorder(folder);
    this.policy = new Policy(config, this.recorder, options.exclusions, { ...(options.tellApproval ? { onApproval: options.tellApproval } : {}), ...(options.hold === undefined ? {} : { hold: options.hold }) });
    this.recorder.scope = this.policy.scope.hash;
    this.origin = config.scope.targets[0]!.origin;
    this.checkStart();
    this.leads = new Leads(folder);
    this.recorder.onExchange = (e) => {
      const url = new URL(e.url);
      if (!this.policy.isTarget(url)) return;
      const facts = factsOf(e);
      this.leads.observe({ id: e.id, state: e.state, method: effectiveMethod(facts), url: e.url, status: e.response!.status, type: typeOf(e), operations: facts.operations, chosen: facts.chosen, location: locationOf(e) });
      if (/html/i.test(typeOf(e)) && e.response!.body?.length) {
        const token = pageToken(e.response!.body.toString("utf8"));
        // Not with `runtime`, which refuses while the run is paused. What was under way still arrives then.
        const pageTokens = this.states.get(e.state.toLowerCase())?.session.pageTokens;
        // A page without one, such as an error, does not take back that of the page before.
        if (pageTokens && (token || !pageTokens.has(url.origin))) pageTokens.set(url.origin, token ?? null);
      }
    };
    // A limit or a crawl refuses for the moment, and says nothing about the request.
    this.policy.onRefuse = (r, facts) => void (/^(limit of|the State is read-only|out of scope: the engagement ended|the secret |the run is paused|the run is ending|the session of this State is lent)/.test(r.rule) || this.leads.refused({ method: facts ? effectiveMethod(facts) : r.method, url: r.url, operations: facts?.operations ?? [], chosen: facts?.chosen ?? [] }, r.rule));
    this.people = new PersonRequests(this.recorder, options.tell);
    this.loans = new Loans(this.lender());
    this.dialer = new Dialer(
      (host, port) => this.policy.reach(host, port),
      (host, port, why) => this.recorder.log("connection-refused", { host, port, why }),
      options.lookup,
      config.upstreamProxy,
    );
    mkdirSync(join(folder, "sessions"), { recursive: true, mode: 0o700 });
    this.tokens = this.loadTokens();
  }

  /** What could only fail later, in the middle of a run. */
  private checkStart() {
    const { scope } = this.policy;
    if (scope.ended) throw new ConfigError(`the engagement ended at ${this.config.scope.until}`);
    for (const s of this.config.states) {
      if (s.signIn !== "form" && s.signIn !== "person") continue;
      if (s.signIn === "person" && !this.canShow) throw new ConfigError(`${s.name} is signed in by a person: ${NO_DISPLAY}`);
      const at = (address: string) => {
        const url = new URL(address, this.origin);
        return { url, classified: classify({ method: "GET", url, headers: {}, body: Buffer.alloc(0) }) };
      };
      const checked = s.checkUrl === undefined ? undefined : at(s.checkUrl);
      const unchecked = checked && scope.check(checked);
      if (unchecked) throw new ConfigError(`the session of ${s.name} cannot be checked at ${checked.url.href}: ${unchecked.why}`);
      const subject = at(s.loginUrl);
      const { url } = subject;
      const outside = this.config.scope.signIn.includes(url.hostname) ? scope.excluded(subject) : scope.check(subject);
      if (outside) throw new ConfigError(`${s.name} cannot sign in at ${url.href}: ${outside.why}`);
    }
  }

  /** Says at the start what the dialer would refuse later. A name that is not known here yet may be known then. */
  private async checkAddress({ origin, public: onInternet }: Config["scope"]["targets"][number]) {
    const host = bare(new URL(origin).hostname);
    // The proxy looks names up. Asking here as well would tell the local network what is being tested.
    if (this.config.upstreamProxy?.resolves && !isIP(host)) return;
    let timer!: NodeJS.Timeout;
    const addresses = isIP(host) ? [host] : await Promise.race([(this.options.lookup ?? systemLookup)(host).catch(() => []), new Promise<string[]>((done) => (timer = setTimeout(() => done([]), 5000)))]).finally(() => clearTimeout(timer));
    const kinds = addresses.map(addressKind);
    if (!kinds.length || kinds.includes(onInternet ? "public" : "local")) return;
    if (kinds.includes("public")) throw new ConfigError(`${origin} is on the internet (${addresses[kinds.indexOf("public")]}). If you may test it there, add \`public: true\` to this target.`);
    throw new ConfigError(`${origin} has the address ${addresses[0]}, ${onInternet ? "which is not on the internet, and the target says `public: true`" : "which is never connected to"}`);
  }

  /** The tokens stay the same over a restart, so a harness does not have to be set up again. */
  private loadTokens() {
    const file = join(this.folder, "tokens.json");
    if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8")) as { agent: string; operator: string };
    const tokens = { agent: randomBytes(24).toString("hex"), operator: randomBytes(24).toString("hex") };
    writeFileSync(file, JSON.stringify(tokens), { mode: 0o600 });
    return tokens;
  }

  async start() {
    const handles = [...new Set(this.config.states.flatMap((s) => s.secret ?? []))];
    const missing = handles.length ? await this.secrets.missing(handles) : [];
    if (missing.length) throw new ConfigError(`no secret named ${missing.join(", ")}`);
    const { upstreamProxy: proxy } = this.config;
    if (proxy && !(await isThere(proxy))) throw new ConfigError(`the proxy ${proxy.host}:${proxy.port} cannot be reached. Nothing is sent without it.`);
    await Promise.all(this.config.scope.targets.map((t) => this.checkAddress(t)));
    try {
      await this.open();
    } catch (err) {
      // What is open already would keep its ports.
      await this.stop();
      throw err;
    }
  }

  private async open() {
    const upstream = await this.dialer.listen();
    const ca = await generateCACertificate({ subject: { commonName: "wasms-constructor" } });
    for (const config of this.config.states) {
      const session = new StateSession(config, new StateSecrets(config.name, config.secret ? [config.secret] : [], this.secrets, (type, data) => this.recorder.log(type, data)));
      const proxy = new StateProxy(session, this.policy, this.recorder, this.dialer, upstream, ca, this.options.maxBody);
      this.states.set(config.name.toLowerCase(), { session, proxy });
      await proxy.start();
      if (config.signIn && existsSync(this.sessionFile(session))) {
        session.session = "signed in";
        session.detail = "restored from the last run, not checked";
      }
    }
    await this.browserFor(false);
    this.recorder.log("start", { name: this.config.name, scope: { hash: this.policy.scope.hash, ...this.config.scope, exclude: this.policy.scope.exclusions }, states: this.config.states.map((s) => s.name) });
  }

  async stop() {
    this.stopping = true;
    this.people.close();
    this.policy.approvals.release();
    // Closing the browser ends the sign-ins that a loan may be waiting for.
    const loans = this.loans.stop();
    await Promise.all([...this.browsers.values()].map((b) => b.then((x) => x.close()).catch(() => {})));
    let timer!: NodeJS.Timeout;
    await Promise.race([loans, new Promise((done) => (timer = setTimeout(done, 5000)))]);
    clearTimeout(timer);
    this.policy.ended = true;
    await Promise.all([...this.states.values()].map((s) => s.proxy.stop()));
    await this.dialer.close();
    for (const { session } of this.states.values()) session.forget();
    this.recorder.log("stop", {});
  }

  get sessions() {
    return [...this.states.values()].map((s) => s.session);
  }

  private runtime(name: string): Runtime {
    const found = this.states.get(name.toLowerCase());
    if (!found) throw new Error(`no State named ${name}. States: ${this.sessions.map((s) => s.name).join(", ")}`);
    if (this.policy.paused) throw new BusyError("the run is paused. Nothing is sent until a person resumes it. Use wait.");
    return found;
  }

  private sessionFile(session: StateSession) {
    return join(this.folder, "sessions", `${session.name.toLowerCase().replace(/ /g, "_")}.json`);
  }

  private browserOf(runtime: Runtime): Promise<StateBrowser> {
    if (runtime.browser) return runtime.browser;
    const file = this.sessionFile(runtime.session);
    const opening = (async () => this.newBrowser(runtime, runtime.windowed ?? false, existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as StorageState) : undefined))();
    // The next use tries again.
    opening.catch(() => {
      if (runtime.browser === opening) delete runtime.browser;
    });
    return (runtime.browser = opening);
  }

  private async newBrowser({ session, proxy }: Runtime, window: boolean, storageState: StorageState | undefined): Promise<StateBrowser> {
    return StateBrowser.open(await this.browserFor(window), session.name, proxy.access, this.recorder, { storageState, window, attended: () => session.window, serviceWorkers: this.config.serviceWorkers });
  }

  /** Whether a person could see a window here. */
  get canShow(): boolean {
    return this.options.hiddenWindows || hasDisplay();
  }

  /** With --show-browser there is one browser for both. */
  private browserFor(window: boolean): Promise<Browser> {
    const shown = this.options.headless === false;
    const kind = window && !shown ? "windows" : "agent";
    const known = this.browsers.get(kind);
    if (known) return known;
    if (this.stopping) return Promise.reject(new Error("the run stopped"));
    const starting = launch(kind === "agent" ? !shown : (this.options.hiddenWindows ?? false)).then((browser) => {
      browser.on("disconnected", () => {
        this.browsers.delete(kind);
        if (!this.stopping) this.browserGone(shown || kind === "windows", shown || kind === "agent");
      });
      return browser;
    });
    starting.catch(() => this.browsers.delete(kind));
    this.browsers.set(kind, starting);
    return starting;
  }

  /** A person quit a browser, or it crashed. The next use starts it again with the sessions that were saved. */
  private browserGone(windows: boolean, others: boolean) {
    this.recorder.log("browser-gone", { windows });
    for (const runtime of this.states.values()) {
      if (!(runtime.windowed ? windows : others)) continue;
      const { session } = runtime;
      delete runtime.browser;
      if (session.owner === "sign-in") this.people.cancel(session.name);
      // What the agent asked for stays open. The person can show the window again, or answer.
      if (session.owner === "person" && session.window && !this.askedFor(session)) void this.returnState(runtime).catch(() => {});
    }
    this.changed();
  }

  private askedFor({ name }: StateSession): PersonRequest | undefined {
    return this.people.open.find((r) => r.state === name);
  }

  /** Wakes whoever waits for a person. */
  changed() {
    this.people.changed();
  }

  /** The page that a person has before them. For tests. */
  async personsPage(state: string): Promise<Page> {
    return (await this.browserOf(this.runtime(state))).page();
  }

  /** The proxy settings of a State's browser. For tests. */
  accessOf(state: string) {
    return this.runtime(state).proxy.access;
  }

  // ---- Browser ----

  /** Runs one step in a State's page, waits for the page to settle, and reports what the step caused. */
  async inPage(state: string, tool: string, step: (page: Page) => Promise<unknown>): Promise<{ page: Page; notes: string[]; requests: string[]; refused: string[] }> {
    const runtime = this.runtime(state);
    const { session } = runtime;
    return session.use(tool, async () => {
      const browser = await this.browserOf(runtime);
      const page = await browser.page();
      const since = Date.now();
      const acts = ACTS.test(tool);
      const opens = OPENS_PAGE.test(tool);
      if (acts) await watchTimers(page);
      let note: Awaited<ReturnType<typeof step>>;
      try {
        note = await step(page);
        // A click may ask the application a moment later, and an application may draw its page after it has loaded.
        await this.settle(session.name, undefined, acts ? () => timersPending(page) : opens ? () => isBlank(page) : undefined);
      } finally {
        // Also when the step failed, so that the page gets its timers back.
        if (acts) await unwatchTimers(page);
      }
      const blank = opens && (await isBlank(page)) ? ["The page shows nothing yet. Use browser_wait, then browser_snapshot."] : [];
      this.sawPage(page.url(), session.name);
      const requests = this.recorder.recent.filter((r) => r.state === session.name && r.at >= since).map((r) => r.line);
      const refused = this.policy.refusals.filter((r) => r.state === session.name && r.at >= since).map((r) => `${r.method} ${r.url}: ${r.rule}`);
      return { page: await browser.page(), notes: [...(typeof note === "string" ? [note] : []), ...blank, ...browser.takeMessages()], requests, refused };
    });
  }

  /**
   * Until no request has been open for 300 ms, or 3 seconds, since an event stream never ends. A request held for a person is waited for.
   * So is one that waits for a limit, up to `latest`: otherwise a slow run never sees what a page asks for after it was opened.
   * `busy` says that the page itself has not come to rest. It is asked until it says no once, so a page at rest costs one question.
   */
  private async settle(state: string, latest = Date.now() + 15_000, busy?: () => Promise<boolean>) {
    // Not by `runtime`, which refuses during a pause. A State is handed back then too.
    const { proxy } = this.states.get(state.toLowerCase())!;
    let quiet = Date.now();
    let end = Date.now() + 3000;
    const held = () => this.policy.approvals.held(state) > 0;
    for (; Date.now() < (held() ? end + 9000 : end) && Date.now() - quiet < 300; await new Promise((r) => setTimeout(r, 50))) {
      const { code, requests } = proxy.heldBack;
      if (code + requests) end = Math.max(end, Math.min(Date.now() + 3000, latest));
      if (busy && !(await busy())) busy = undefined;
      if (this.recorder.unsaved(state).open || code + requests || held() || busy) quiet = Date.now();
    }
  }

  /** Opens an address in a State's page. A page that the limits slow down is shown as far as it got. */
  navigate(state: string, url: string) {
    return (page: Page) =>
      this.load(page, this.runtime(state), url, 20_000, Date.now() + 25_000).then(
        () => undefined,
        (err: Error) => {
          if (err instanceof StillLoading && err.status !== undefined) return `The page is ${err.message}. Use browser_wait, then browser_snapshot.`;
          throw err;
        },
      );
  }

  /** Opens an address and waits for its document, and for the scripts and styles that the limits hold back. What waits for a limit does not use up `patience`. */
  private async load(page: Page, { proxy }: Runtime, url: string, patience: number, end: number) {
    const { all, hosts, filesPerSecond } = this.config.limits;
    // The first scripts of a page ask a moment after its document has arrived.
    const calm = all || filesPerSecond || Object.keys(hosts).length ? 300 : 0;
    let quiet = Date.now();
    let busy = 0;
    let arrived = false;
    const check = () => {
      const { code, requests } = proxy.heldBack;
      if (code + requests) quiet = Date.now();
      if (code || !arrived) busy = Date.now();
      if (Date.now() > end && code + requests) throw new StillLoading(code + requests, status);
      if (Date.now() - quiet > patience) throw new Error(`it did not load within ${patience / 1000} seconds`);
      return arrived && Date.now() - busy >= calm;
    };
    let response: Awaited<ReturnType<typeof goTo>> | undefined;
    let failed: Error | undefined;
    let left = false;
    let status: number | undefined;
    const onResponse = (r: Response) => void (r.request().isNavigationRequest() && r.frame() === page.mainFrame() && (status = r.status()));
    page.on("response", onResponse);
    // Without a time limit of its own. Whatever is opened next takes its place.
    goTo(page, url, { waitUntil: "domcontentloaded", timeout: 0 }, undefined, () => left).then(
      (r) => ((response = r), (arrived = true)),
      (err: Error) => (failed = err),
    );
    try {
      for (;;) {
        if (failed) throw failed;
        // Scripts marked `async` and those that other scripts ask for do not hold the document up.
        if (check()) return response ?? null;
        await new Promise((r) => setTimeout(r, 50));
      }
    } finally {
      left = true;
      page.off("response", onResponse);
    }
  }

  /** What the address of a page says about routes that no request shows. */
  private sawPage(address: string, state: string) {
    const url = URL.canParse(address) ? new URL(address) : undefined;
    const route = url && this.policy.isTarget(url) ? routeOf(url) : undefined;
    if (route === undefined) return;
    // The scripts are read as those of the first target.
    if (url!.origin === this.origin) this.routeBase = shortest([this.routeBase, url!.href.slice(0, -route.length).replace(url!.search, "")]);
    if (this.routes.size < 5000) this.routes.set(address, state);
    this.leads.opened(address, state);
  }

  pageUrl(url: string): string {
    const full = new URL(url, this.origin);
    if (!/^https?:$/.test(full.protocol)) throw new Error("only http and https addresses can be opened");
    return full.href;
  }

  // ---- Direct requests ----

  async send(request: DirectRequest): Promise<Sent> {
    const runtime = this.runtime(request.state);
    const { session, proxy } = runtime;
    const url = new URL(request.url, this.origin);
    if (!this.policy.isTarget(url)) return { refused: `${url.origin} is not a target. Direct requests go to targets only.` };
    // A lead writes what it does not know as {} or {id}. Sent like that, it asks for something that cannot exist and proves nothing.
    const gap = GAP.exec(request.url.replace(/^https?:\/\/[^/]*/i, "").split(/[?#]/)[0]!)?.[0];
    if (gap) return { refused: `the path still has the gap ${gap}. Put a real value in its place, such as an id from an answer of the application, and send it again. Write braces that belong to the path as %7B and %7D.` };
    const headers = Object.fromEntries(Object.entries(request.headers ?? {}).filter(([name]) => !NOT_YOURS.test(name)));
    const named = Object.keys(headers).some((h) => h.toLowerCase() === "authorization");
    const lead = request.lead ? this.leads.get(request.lead) : undefined;
    const multipart = Object.entries(headers).find(([n]) => n.toLowerCase() === "content-type")?.[1];
    const boundary = /^multipart\/.*boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(multipart ?? "");
    let body = request.body !== undefined && boundary ? crlf(request.body, boundary[1] ?? boundary[2]!) : request.body;
    const facts = classify({ method: request.method, url, headers: Object.fromEntries(Object.entries(headers).map(([n, v]) => [n.toLowerCase(), v])), body: Buffer.from(body ?? "") }, this.config.reads);
    const isRead = facts.kinds.has("read");
    return session.use(lead ? `send_request for lead ${lead.id}` : "send_request", async () => {
      const { context } = await this.browserOf(runtime);
      const notes: string[] = [];
      if (!isRead && request.csrf !== false && !hasToken({ method: request.method, url, headers, body })) {
        const held = await context.cookies(url.href);
        // No page was seen since the sign-in. A write without the token can end the session, so one is asked for first.
        if (held.length && !session.pageTokens.has(url.origin) && this.policy.decide(request.method, url, facts).action === "allow") {
          await this.fetchDirect(runtime, `${url.origin}/`).catch(() => {});
          if (!session.pageTokens.has(url.origin)) session.pageTokens.set(url.origin, null);
        }
        const given = addToken({ method: request.method, url, headers, body }, session.pageTokens.get(url.origin) ?? undefined, held);
        Object.assign(headers, given.headers);
        body = given.body;
        if (given.added.length) notes.push(`The application's token against forged requests was added: ${given.added.join(", ")}.`);
      }
      const cookies = async () => JSON.stringify(await context.cookies(url.href));
      const once = async () => {
        const call = proxy.expect();
        const token = named ? undefined : session.tokens.get(url.origin);
        const used = `${token} ${await cookies()}`;
        try {
          const response = await context.request.fetch(url.href, {
            method: request.method,
            headers: { ...headers, ...(token ? { authorization: token } : {}), [CALL_HEADER]: call.id },
            ...(body === undefined ? {} : { data: Buffer.from(body) }),
            maxRedirects: 0,
            timeout: 30_000,
          });
          const result = { status: response.status(), headers: response.headers(), body: await response.body() };
          await response.dispose();
          const { refused } = call.outcome();
          return { used, result: refused ? { refused } : result };
        } finally {
          call.outcome();
        }
      };
      const { used, result } = await once();
      // A request from the page may have replaced the session while this one was on its way.
      if ("status" in result && result.status === 401 && isRead && !named && used !== `${session.tokens.get(url.origin)} ${await cookies()}`) return (await once()).result;
      if (lead && isRead && !facts.declared && "status" in result && (result.status === 401 || result.status === 403)) return { ...result, note: await this.compareWithMadeUp(runtime, lead, url, result.status, headers) };
      return "status" in result && notes.length ? { ...result, note: notes.join("\n") } : result;
    });
  }

  /** Opens a WebSocket as a State, sends messages one after another, and returns what passed. */
  async sendMessage({ state, messages, origin, protocol, seconds, ...request }: DirectMessages): Promise<Heard> {
    const runtime = this.runtime(state);
    const url = new URL(request.url, this.origin);
    url.protocol = url.protocol.replace(/^http/, "ws");
    url.hash = "";
    if (!/^wss?:$/.test(url.protocol)) throw new Error("only ws and wss addresses can be connected to");
    if (!this.policy.isTarget(url)) return { refused: `${url.origin} is not a target. Messages go to targets only.`, lines: [] };
    return runtime.session.use("send_message", async () => {
      const browser = await this.browserOf(runtime);
      const cookies = await browser.context.cookies(url.href.replace(/^ws/, "http"));
      const headers = { origin: origin ?? this.origin, "user-agent": await browser.userAgent(), ...(cookies.length ? { cookie: cookies.map((c) => `${c.name}=${c.value}`).join("; ") } : {}) };
      return runtime.proxy.talk(url, { headers, messages, listen: seconds * 1000, ...(protocol ? { protocol } : {}) });
    });
  }

  /** A 401 or 403 shows that a route exists only if a path that cannot exist gets another answer. */
  private async compareWithMadeUp(runtime: Runtime, lead: Lead, url: URL, status: number, headers: Record<string, string>): Promise<string> {
    const segments = url.pathname.split("/");
    const [address = "", chosen] = lead.url.replace(/^https?:\/\/[^/]*/, "").split("?");
    const template = address.split("/");
    // The last fixed part of the path. An unknown beginning makes the template shorter than the path.
    const fixed = template.findLastIndex((s) => s && !s.includes("{"));
    const at = fixed < 0 ? -1 : fixed + segments.length - template.length;
    if (at < 0 && !chosen) return "";
    const madeUp = `no-such-${randomBytes(4).toString("hex")}`;
    // Where a parameter chooses, every value of it has the same path.
    const beside = new URL(url);
    if (chosen) beside.searchParams.set(chosen.split("=")[0]!, madeUp);
    else segments[at] = madeUp;
    runtime.session.how = `made-up path for lead ${lead.id}`;
    const other = await this.fetchDirect(runtime, chosen ? beside.href : new URL(segments.join("/"), url).href, headers);
    if ("refused" in other) return "";
    if (other.status === status) return `A made-up path beside it also gets ${status}, so this does not show that the route exists.`;
    this.leads.settle(lead.id, "confirmed", "a made-up path", `${status} for ${runtime.session.name}, and ${other.status} for a made-up path beside it`);
    return `A made-up path beside it gets ${other.status}, so the route exists. The lead is confirmed.`;
  }

  /** One plain GET through the State's proxy. */
  private async fetchDirect(runtime: Runtime, url: string, headers: Record<string, string> = {}, kind: { script?: boolean; check?: boolean } = {}): Promise<Sent> {
    const { context } = await this.browserOf(runtime);
    const call = runtime.proxy.expect(kind);
    try {
      const token = this.policy.isTarget(new URL(url)) ? runtime.session.tokens.get(new URL(url).origin) : undefined;
      const response = await context.request.fetch(url, { headers: { ...(token ? { authorization: token } : {}), ...headers, [CALL_HEADER]: call.id }, maxRedirects: 0, timeout: 20_000 });
      const result = { status: response.status(), headers: response.headers(), body: await response.body() };
      await response.dispose();
      const { refused } = call.outcome();
      return refused ? { refused } : result;
    } finally {
      call.outcome();
    }
  }

  // ---- Crawling ----

  /** Follows links as a State. Opens pages only: no button is clicked and no form is sent. Goes on where the last call stopped. */
  async crawl(state: string, maxPages: number, start?: string): Promise<Crawled> {
    const runtime = this.runtime(state);
    const { session } = runtime;
    const frontier: Frontier = (runtime.frontier ??= { queue: [], seen: new Set(), held: new Set(), opened: new Map(), left: new Map(), slow: new Map() });
    const notOpened: Crawled["notOpened"] = [];
    const add = (address: string, onlyInScripts = false) => {
      const url = withoutAnchor(new URL(address, this.origin));
      const route = routeOf(url);
      if (frontier.seen.has(url.href) || !this.policy.isTarget(url) || /\{/.test(decode(url.pathname + url.hash))) return;
      frontier.seen.add(url.href);
      if (/\.(m?js|css|map|png|jpe?g|gif|svg|ico|webp|woff2?|pdf|zip|csv|xlsx?|docx?|mp[34])$/i.test(url.pathname)) return;
      let { action, rule, signsOut, operations } = this.checkRules("GET", url.href, {}, "");
      // The proxy never sees a route such as #/logout, and the page may carry it out without a request.
      if (action === "allow" && route !== undefined) ({ action, rule, signsOut } = this.checkRoute(url.origin, route));
      if (action !== "allow") {
        notOpened.push({ url: url.href, why: rule });
        this.leads.refused({ method: "GET", url: url.href, operations: [] }, rule);
        return;
      }
      // Scripts name the address that ends the session more often than any other. While approvals are off, no rule holds a link to it.
      if (this.policy.protections.signOut && (onlyInScripts || !this.policy.protections.approvals) && (signsOut || SIGN_OUT.test(decode(url.pathname + url.search + url.hash)))) return void notOpened.push({ url: url.href, why: "it looks like a sign-out" });
      // Nobody offers it as a link, and `?action=host.delete` may do it on a GET too. Once a page links to it, it is opened.
      if (this.policy.protections.readOnlyCrawl && onlyInScripts && operations.length) {
        frontier.seen.delete(url.href);
        if (!frontier.held.has(url.href)) notOpened.push({ url: url.href, why: "only a script names it, and it may do more than show a page" });
        frontier.held.add(url.href);
        return;
      }
      frontier.queue.push(url.href);
    };
    return session.use("crawl", async () => {
      session.readOnly = this.policy.protections.readOnlyCrawl;
      const since = Date.now();
      const within = this.options.crawlFor ?? ANSWER_WITHIN;
      const pages: Crawled["pages"] = [];
      let named: string | undefined;
      try {
        const page = await (await this.browserOf(runtime)).page();
        if (start || !frontier.seen.size) {
          const url = withoutAnchor(new URL(start ?? "/", this.origin)).href;
          // Who names a page wants it now, also when it was seen or waits behind others.
          frontier.seen.delete(url);
          frontier.queue = frontier.queue.filter((u) => u !== url);
          add(url);
          if (frontier.queue.at(-1) === url) {
            named = frontier.queue.pop()!;
            countOpened(frontier, named);
          }
        }
        for (const l of this.leads.all) if (l.kind === "page" && l.status === "open" && !l.baseUnknown && (!l.states.length || l.states.includes(session.name))) add(l.example ?? l.url, l.from.every((f) => f.how === "script"));
        while (pages.length < maxPages && !this.policy.paused && Date.now() - since < within - 8000) {
          const again: string | undefined = named ? undefined : frontier.slow.keys().next().value;
          const url: string | undefined = named ?? again ?? nextOf(frontier);
          named = undefined;
          if (!url) break;
          const times = frontier.slow.get(url) ?? 0;
          frontier.slow.delete(url);
          try {
            const { files } = session;
            const before = files.count;
            const end = since + within - 4000;
            const response = await this.load(page, runtime, url, 8000, end).catch((err: Error) => err);
            if (response instanceof StillLoading) {
              // Opened again only while that brings new files. Otherwise its links are read as far as it got.
              if (times < REOPENED && (files.count > before || (!times && response.status === undefined))) {
                frontier.slow.set(url, times + 1);
                notOpened.push({ url, why: `${response.message}. The next call goes on with it` });
                break;
              }
              if (response.status === undefined) throw response;
            } else if (response instanceof Error) throw response;
            // Only the route changed, so nothing was loaded and the page draws itself again.
            if (!response) await new Promise((r) => setTimeout(r, 300));
            await this.settle(session.name, end);
            const section = sectionOf(url);
            const at = withoutAnchor(new URL(page.url()));
            const outside = /^https?:/.test(at.href) ? this.policy.scope.check({ url: at, classified: classify({ method: "GET", url: at, headers: {}, body: Buffer.alloc(0) }, this.config.reads) }) : undefined;
            frontier.left.set(section, (frontier.left.get(section) ?? 0) + (outside ? 1 : -1));
            if (outside) {
              notOpened.push({ url, why: this.policy.isTarget(at) ? `it leads to ${at.pathname}: ${outside.why}` : `it leads to ${at.origin}, which is not in the scope` });
              continue;
            }
            // Another address may have led here, and this one need not be opened again. It counts once, however many lead to it.
            if (at.href !== url && (!frontier.seen.has(at.href) || frontier.queue.includes(at.href))) countOpened(frontier, at.href);
            frontier.seen.add(at.href);
            frontier.queue = frontier.queue.filter((u) => u !== at.href);
            this.sawPage(page.url(), session.name);
            pages.push({ url: page.url(), status: response instanceof StillLoading ? response.status! : (response?.status() ?? 0), title: await page.title() });
            for (const frame of page.frames()) if (/^https?:/.test(frame.url())) for (const link of readHtml(await frame.content(), frame.url()).links) add(link);
          } catch (err) {
            // A download ends a navigation with an error, and was recorded all the same.
            notOpened.push({ url, why: (err as Error).message.split("\n")[0]!.slice(0, 200) });
          }
        }
        // Whatever the last page still has to send goes out now, while writes are held back.
        await page.goto("about:blank").catch(() => {});
      } finally {
        session.readOnly = false;
      }
      const requests = [...new Set(this.recorder.recent.filter((r) => r.state === session.name && r.at >= since && !r.isPage).map((r) => r.line))];
      const waiting = waitingOf(frontier);
      const slow = frontier.slow.size;
      return { pages, waiting: waiting.length + slow, fresh: waiting.filter((w) => !frontier.opened.has(w.path) && !frontier.opened.has(w.end) && !isLeaving(frontier, w.url)).length + slow, notOpened, requests };
    });
  }

  // ---- Analysis ----

  /** Reads all scripts and traffic for leads. Resolves with undefined when it takes longer than a client waits. */
  async analyze(state: string): Promise<Analysis | undefined> {
    const runtime = this.runtime(state);
    // One that took longer than the call that began it. To begin another would go on for ever.
    const { unread } = this;
    this.unread = undefined;
    if (unread instanceof Error) throw unread;
    if (unread) return unread;
    this.analysis ??= this.runAnalysis(runtime)
      .then(
        (a) => (this.lastAnalysis = this.unread = a),
        (err: Error) => {
          this.lastAnalysis = { error: err.message };
          this.unread = err;
          throw err;
        },
      )
      .finally(() => {
        delete this.analysis;
        this.people.changed();
      });
    const running = this.analysis;
    running.catch(() => {});
    let timer!: NodeJS.Timeout;
    return Promise.race([running, new Promise<undefined>((done) => (timer = setTimeout(() => done(undefined), ANSWER_WITHIN)))]).finally(() => {
      clearTimeout(timer);
      if (!this.analysis) this.unread = undefined;
    });
  }

  get analyzing() {
    return Boolean(this.analysis);
  }

  /** An analysis has ended and nobody was told what it found. */
  get hasAnalysis() {
    return Boolean(this.unread);
  }

  private async runAnalysis(runtime: Runtime): Promise<Analysis> {
    const { session } = runtime;
    let result = await this.readAll();
    // Scripts that are named and were not loaded, such as an administrator's. They can name more.
    const tried = new Set<string>();
    for (let round = 0; round < 2; round++) {
      const next = result.notLoaded.filter((u) => !tried.has(u) && URL.canParse(u) && (this.policy.isTarget(new URL(u)) || this.policy.group(new URL(u), "GET", "script", false) === "asset")).slice(0, FETCH_SCRIPTS - tried.size);
      if (!next.length) break;
      let found = 0;
      await session.use("analyze", async () => {
        for (const url of next) {
          tried.add(url);
          const r = await this.fetchDirect(runtime, url, {}, { script: true }).catch(() => undefined);
          if (r && "status" in r && r.status === 200 && isScript(r.headers["content-type"] ?? "")) found++;
        }
      });
      await this.fetchMaps(runtime);
      if (!found) break;
      const { added } = result;
      result = await this.readAll();
      result.added += added;
    }
    if (!tried.size && (await this.fetchMaps(runtime))) result = { ...(await this.readAll()), added: result.added };
    writeFileSync(join(this.folder, "client.json"), JSON.stringify({ client: result.client, hosts: result.hosts, secrets: result.secrets, unresolved: result.unresolved, notLoaded: result.notLoaded, skipped: result.skipped, csrf: result.csrf }, null, 2), { mode: 0o600 });
    return result;
  }

  /** Source maps, as text. The names in them are never used as paths. */
  private async fetchMaps(runtime: Runtime): Promise<number> {
    let fetched = 0;
    for (const { url, hash } of this.recorder.scriptIndex()) {
      const file = this.recorder.scriptFile(hash, "map");
      if (existsSync(file) || fetched >= FETCH_SCRIPTS) continue;
      const source = readFileSync(this.recorder.scriptFile(hash, "js"), "utf8");
      const named = /\/\/[#@] ?sourceMappingURL=(\S+)\s*$/.exec(source.slice(-2_000_000))?.[1];
      let text = "";
      if (named?.startsWith("data:")) text = Buffer.from(named.slice(named.indexOf(",") + 1), "base64").toString("utf8");
      else if (named && URL.canParse(named, url)) {
        const r = await runtime.session.use("analyze", () => this.fetchDirect(runtime, new URL(named, url).href, {}, { script: true })).catch(() => undefined);
        if (r && "status" in r && r.status === 200) text = r.body.toString("utf8");
      }
      // An empty file says that there is none, so that it is not asked for again.
      writeFileSync(file, text, { mode: 0o600 });
      if (text) fetched++;
    }
    return fetched;
  }

  private async readAll(): Promise<Analysis> {
    const scripts = this.recorder.scriptIndex().map((s): KnownScript => {
      const map = this.recorder.scriptFile(s.hash, "map");
      return { url: s.url, states: s.states, source: readFileSync(this.recorder.scriptFile(s.hash, "js"), "utf8"), ...(existsSync(map) ? { map: readFileSync(map, "utf8") } : {}) };
    });
    const recorded = Map.groupBy(this.recorder.exchanges(true), (e) => (/^ws/.test(e.url) ? "sockets" : "requests"));
    const found = await analyze({ scripts, exchanges: recorded.get("requests") ?? [], origin: this.origin, isTarget: (u) => this.policy.isTarget(u), leads: this.leads, reads: this.config.reads, routeBase: this.routeBase });
    for (const [address, state] of this.routes) this.leads.opened(address, state);
    // A script that names the WebSocket may have been read after it opened.
    for (const e of recorded.get("sockets") ?? []) if (this.policy.isTarget(new URL(e.url))) this.leads.observe({ id: e.id, state: e.state || "the recording", method: e.method, url: e.url, status: e.response!.status, type: typeOf(e), operations: [] });
    return found;
  }

  /** What the exclusions and the rules say about a route, read as if it were a path. `paths` of the scope are about requests. */
  private checkRoute(origin: string, route: string): Pick<Decision, "action" | "rule"> & { signsOut: boolean } {
    // Set and not resolved: `//logout` would be a host.
    const url = new URL(origin);
    const [, path, query] = /^([^?]*)(.*)$/s.exec(route)!;
    url.pathname = path!;
    url.search = query!;
    const classified = classify({ method: "GET", url, headers: {}, body: Buffer.alloc(0) });
    const excluded = this.policy.scope.excluded({ url, classified });
    return { ...(excluded ? { action: "refuse" as const, rule: outsideOf(excluded) } : this.policy.byRules("GET", url, classified)), signsOut: !!classified.signsOut };
  }

  checkRules(method: string, target: string, headers: Record<string, string>, body: string) {
    const url = new URL(target, this.origin);
    const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    const classified = classify({ method, url, headers: lower, body: Buffer.from(body) }, this.config.reads);
    return { ...this.policy.decide(method, url, classified), kinds: [...classified.kinds], operations: namesOf(classified), signsOut: !!classified.signsOut, identity: classified.identity };
  }

  // ---- Signing in ----

  /** Starts a sign-in. Resolves when it has ended, or as soon as it needs a person. */
  async signIn(name: string, again = false): Promise<{ done: true; ok: boolean; detail: string } | { done: false; request?: PersonRequest }> {
    const runtime = this.runtime(name);
    const { session } = runtime;
    const { config } = session;
    if (!config.signIn) return { done: true, ok: true, detail: `${session.name} has no sign-in` };
    if (config.signIn === "static")
      return session.staticHeader().then(
        () => ({ done: true, ok: true, detail: `${session.name} sends its ${config.header} header with every request` }),
        (err: Error) => ({ done: true, ok: false, detail: err.message }),
      );
    if (config.signIn === "person" && session.session === "signed in" && !again) {
      // A person should not be asked for what is there already.
      const { valid } = await session.use("sign_in", () => this.checkSession(runtime));
      if (valid) {
        session.checkedAt = Date.now();
        session.detail = "";
        return { done: true, ok: true, detail: "Its session is still good, so nobody was asked." };
      }
    }
    const limit = this.codeLimit(session);
    if (limit) return { done: true, ok: false, detail: limit };
    await session.take("sign-in");
    return this.startSignIn(runtime, () => session.release()).first;
  }

  private codeLimit({ config, codesUsed }: StateSession): string | undefined {
    return config.code?.from === "person" && codesUsed >= this.config.limits.codes ? `limit of ${this.config.limits.codes} codes reached` : undefined;
  }

  /** Signs a State in that is taken already. `first` resolves early when a person is needed, `flow` at the end. */
  private startSignIn(runtime: Runtime, over: () => void, cancelled = () => false) {
    const { session } = runtime;
    const { config } = session;
    session.session = "waiting";
    session.signInSince = Date.now();

    let raised!: (r: PersonRequest) => void;
    const needsPerson = new Promise<{ done: false; request?: PersonRequest }>((done) => (raised = (request) => done({ done: false, request })));
    let typed: string[] = [];
    const ask: Ask = (kind, host, question, validFor) => {
      if (cancelled()) throw new Error("the sign-in was cancelled");
      const { request, answer } = this.people.raise({ kind, state: session.name, host, question, raisedBy: "constructor" }, validFor);
      raised(request);
      return answer;
    };
    const flow = this.onChannel(config.code?.channel, async () => {
      if (cancelled()) throw new Error("the sign-in was cancelled");
      if (config.signIn === "person") await this.signInByPerson(runtime, ask);
      else await this.fillInForm(runtime, ask, (values) => (typed = values));
      await this.settle(session.name);
      await this.saveSession(runtime);
    }).then(
      () => {
        session.session = "signed in";
        session.signedInAt = Date.now();
        // The login page's files are those of somebody who is not signed in.
        session.clearFiles();
        session.detail = "";
      },
      (err: Error) => {
        session.session = "failed";
        // Playwright's messages repeat what was typed into a field.
        session.detail = typed.reduce((text, v) => (v ? text.replaceAll(v, "***") : text), err.message.split("\n")[0]!) + (config.signIn === "person" ? "" : this.refusedMeanwhile(session));
      },
    ).then(() => {
      over();
      this.recorder.log("sign-in", { state: session.name, session: session.session, detail: session.detail });
      this.people.changed();
      return { done: true as const, ok: session.session === "signed in", detail: session.detail };
    });
    let timer!: NodeJS.Timeout;
    const slow = new Promise<{ done: false }>((done) => (timer = setTimeout(() => done({ done: false }), 40_000)));
    return { flow, needsPerson, first: Promise.race([flow, needsPerson, slow]).finally(() => clearTimeout(timer)) };
  }

  /** What a rule or the scope held back while a sign-in was running, which is often why it failed. */
  private refusedMeanwhile({ name, signInSince }: StateSession): string {
    const counts = new Map<string, number>();
    for (const r of this.policy.refusals) {
      if (r.state !== name || r.at < signInSince) continue;
      // The page chooses the host, so its name is not repeated here.
      const rule = r.rule.includes("is not in scope") ? "a host that is not in scope" : r.rule;
      counts.set(rule, (counts.get(rule) ?? 0) + 1);
    }
    const shown = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([rule, n]) => `${rule}${n > 1 ? ` ${n} times` : ""}`);
    return shown.length ? `. Refused meanwhile: ${shown.join("; ")}` : "";
  }

  /** Fills in the login form with the State's secret. */
  private async fillInForm(runtime: Runtime, ask: Ask, typed: (values: string[]) => void) {
    const { session } = runtime;
    const { config } = session;
    const byPerson = config.code?.from === "person";
    if (byPerson) {
      const { via, channel } = config.code!;
      const ready = await ask("act", new URL(this.origin).host, `Ready to receive a code by ${via}${channel ? ` on ${channel}` : ""}? Nothing has been sent yet.`, READY);
      if (!ready.ok) throw new Error(`the person request was ${ready.why}`);
    }
    const secret = await session.secrets.get(config.secret!, "sign-in");
    if (byPerson) session.codesUsed++;
    // A new sign-in starts without the old session.
    const browser = await this.browserOf(runtime);
    await browser.context.clearCookies();
    session.clear();
    await signInWithForm({
      state: session,
      browser,
      loginUrl: new URL(config.loginUrl, this.origin).href,
      secret,
      typed,
      slowed: () => runtime.proxy.heldBack.code + runtime.proxy.heldBack.requests > 0,
      loading: () => this.recorder.unsaved(session.name).open + runtime.proxy.heldBack.code + runtime.proxy.heldBack.requests > 0,
      refused: (url) => this.policy.refusals.some((r) => r.state === session.name && r.at >= session.signInSince && r.url === url),
      confirm: async () => (await this.checkSession(runtime)).valid === true,
      code: async (page, attempt) => {
        const given = await ask("code", new URL(page.url()).host, attempt === 1 ? `Type the code sent by ${config.code!.via}.` : "The code was not accepted. Type it again.", duration(config.code!.validFor));
        return given.ok ? given.value.trim() : undefined;
      },
    });
    // From here on the page's own requests have to pass the rules again.
    session.signInValues = [];
  }

  /** Opens a window without the old session, and waits until a person has signed in there. */
  private async signInByPerson(runtime: Runtime, ask: Ask) {
    const { session } = runtime;
    await this.discard(runtime);
    session.session = "waiting";
    runtime.windowed = true;
    try {
      const browser = await this.browserOf(runtime);
      const start = new URL(session.config.loginUrl, this.origin);
      session.window = true;
      let question = `Sign in as ${session.name} in the window that opened on the display of the constructor's machine. Say here when the application shows that you are signed in.`;
      for (let first = true; ; first = false) {
        const answer = ask("sign-in", start.host, question, SIGN_IN);
        if (first) void browser.show(start.href);
        const given = await answer;
        if (!given.ok) throw new Error(`the person request was ${given.why}`);
        await browser.dismissDialogs();
        const missing = await this.notSignedIn(runtime, browser);
        if (!missing) return;
        question = `${session.name} is not signed in yet: ${missing}. Go on in the window, and say here when it is done.`;
      }
    } catch (err) {
      await this.discard(runtime).catch(() => {});
      throw err;
    } finally {
      session.window = false;
    }
  }

  /** What speaks against a sign-in in the window having worked, if anything does. */
  private async notSignedIn(runtime: Runtime, browser: StateBrowser): Promise<string | undefined> {
    const { session } = runtime;
    let result;
    // The page may use up a session at the same moment that changes with every answer, so one failure is not enough.
    for (let i = 0; i < 2 && result?.valid !== true; i++) {
      await this.settle(session.name);
      result = await this.checkSession(runtime);
    }
    if (result!.valid) session.checkedAt = Date.now();
    if (result!.valid === false) return result!.why;
    const at = URL.canParse(browser.address) ? new URL(browser.address) : undefined;
    return result!.valid === undefined && at && this.config.scope.signIn.includes(at.hostname) && !this.policy.isTarget(at) ? `the window still shows ${at.host}` : undefined;
  }

  // ---- A person has a State ----

  private taken(name: string): Runtime {
    try {
      return this.runtime(name);
    } catch (err) {
      throw new ConfigError((err as Error).message);
    }
  }

  /** Gives a State to a person, in a window of its own. */
  async takeOver(name: string) {
    const runtime = this.taken(name);
    const { session } = runtime;
    if (!this.canShow) throw new ConfigError(NO_DISPLAY);
    if (session.owner !== "agent") throw new ConfigError(session.busy);
    await session.take("person");
    try {
      await this.openWindow(runtime);
    } catch (err) {
      session.window = false;
      session.release();
      throw err;
    } finally {
      this.changed();
    }
    this.recorder.log("taken-over", { state: session.name });
  }

  /** Brings a person's window to the front, or opens one for what the agent asked them to do. */
  async showWindow(name: string) {
    const runtime = this.taken(name);
    const { session } = runtime;
    if (session.window) return (await this.browserOf(runtime)).show(new URL(session.owner === "sign-in" ? session.config.loginUrl : "/", this.origin).href);
    if (!this.canShow) throw new ConfigError(NO_DISPLAY);
    if (session.owner !== "person" || this.askedFor(session)?.kind !== "act") throw new ConfigError(`${session.name} has no window. Take it over first.`);
    await this.openWindow(runtime);
  }

  /** The person is done. What they did is told to the agent, since data may have changed. */
  async handBack(name: string) {
    const runtime = this.states.get(name.toLowerCase());
    await runtime?.opening?.catch(() => {});
    if (runtime?.returning) return runtime.returning;
    if (runtime?.session.owner !== "person" || !runtime.session.window) throw new ConfigError(`${name} was not taken over`);
    if (this.askedFor(runtime.session)) throw new ConfigError(`answer the request for ${runtime.session.name}, which hands it back`);
    await this.returnState(runtime);
  }

  /** Whoever asks for it while it is on its way gets the same return. A second one could take the State from its next owner. */
  private returnState(runtime: Runtime): Promise<void> {
    return (runtime.returning ??= (async () => {
      const { session } = runtime;
      try {
        await this.endWindow(runtime);
      } finally {
        session.window = false;
        runtime.returning = undefined;
        session.release();
        this.changed();
      }
    })());
  }

  private openWindow(runtime: Runtime): Promise<void> {
    return (runtime.opening ??= this.moveToWindow(runtime)
      .catch((err: Error) => {
        // Messages of the browser can repeat what is on a page.
        this.recorder.log("window-failed", { state: runtime.session.name, why: err.message.split("\n")[0] });
        throw new ConfigError("the window could not be opened. The log says why.");
      })
      .finally(() => (runtime.opening = undefined)));
  }

  /** The page is opened again at its address, with the cookies and storage it had. What it kept only in memory is lost. */
  private async moveToWindow(runtime: Runtime) {
    const { session } = runtime;
    let start = `${this.origin}/`;
    if (!runtime.windowed && runtime.browser) {
      const old = await runtime.browser;
      const { address } = old;
      try {
        const tabs = await this.stopPages(runtime);
        const next = await this.newBrowser(runtime, true, await old.context.storageState());
        await next.putStorage(tabs).catch(async (err: Error) => {
          await next.context.close();
          throw err;
        });
        // Only now is the old one not needed any more.
        runtime.browser = Promise.resolve(next);
        runtime.windowed = true;
        await old.context.close();
      } finally {
        session.lent = false;
      }
      // Nobody has decided yet to send what a rule held back from the agent.
      if (/^https?:/.test(address) && this.checkRules("GET", address, {}, "").action === "allow") start = address;
    }
    runtime.windowed = true;
    const browser = await this.browserOf(runtime);
    runtime.takenAt = Date.now();
    session.window = true;
    await browser.show(start);
  }

  private async endWindow(runtime: Runtime) {
    const { session, browser, takenAt = 0 } = runtime;
    const open = await browser?.catch(() => undefined);
    await open?.dismissDialogs();
    await this.settle(session.name);
    session.window = false;
    // The person may have signed out, or in as somebody else.
    session.clearFiles();
    open?.takeMessages();
    if (session.config.signIn === "form" || session.config.signIn === "person") {
      const { valid, why } = await this.checkSession(runtime);
      if (valid) {
        session.session = "signed in";
        session.checkedAt = Date.now();
        session.detail = "";
      } else if (valid === false) {
        if (session.session === "signed in") session.detail = `not good any more after a person had it: ${why}`;
        session.session = "none";
        rmSync(this.sessionFile(session), { force: true });
      }
      // After the browser was quit, the saved session is the newest there is, unless the check went well with it.
      if (session.session === "signed in" && (open || valid)) await this.saveSession(runtime).catch(() => {});
    }
    session.handedBack = { at: Date.now(), requests: this.recorder.recent.filter((r) => r.state === session.name && r.by === "person" && r.at >= takenAt).map((r) => r.line) };
    this.recorder.log("handed-back", { state: session.name, requests: session.handedBack.requests.length, session: session.session });
  }

  /**
   * Stops a State's pages. New requests are held back first and the running ones end, because an answer
   * that is lost on the way can hold the next value of the session. Workers can outlive their pages, so the
   * proxy lets nothing out afterwards either, until `lent` is unset.
   */
  private async stopPages(runtime: Runtime, names?: string[]): Promise<StoredValue[]> {
    const { session } = runtime;
    const browser = await this.browserOf(runtime);
    let gone!: () => void;
    session.pagesGone = new Promise<void>((done) => (gone = done));
    session.lent = true;
    try {
      await this.settle(session.name);
      const tabs = await browser.sessionValues(this.config.scope.targets.map((t) => t.origin), names);
      await browser.blank();
      return tabs;
    } finally {
      gone();
      session.pagesGone = undefined;
    }
  }

  /** Closes a State's browser and removes its session everywhere. */
  private async discard(runtime: Runtime) {
    const { session, browser } = runtime;
    delete runtime.browser;
    session.clear();
    session.session = "none";
    session.detail = "";
    delete session.signedInAt;
    delete session.checkedAt;
    rmSync(this.sessionFile(session), { force: true });
    await (await browser)?.context.close();
  }

  private async saveSession(runtime: Runtime) {
    const saved = await (await this.browserOf(runtime)).context.storageState();
    writeFileSync(this.sessionFile(runtime.session), JSON.stringify(saved), { mode: 0o600 });
  }

  // ---- Lending ----

  private lender(): Lender {
    const of = (name: string) => this.states.get(name.toLowerCase())!;
    return {
      policy: this.policy,
      recorder: this.recorder,
      find: (name) => this.taken(name).session,
      browser: (name) => this.browserOf(of(name)),
      discard: (name) => this.discard(of(name)),
      save: (name) => this.saveSession(of(name)),
      unsave: (name) => rmSync(this.sessionFile(of(name).session), { force: true }),
      stopPages: (name, names) => this.stopPages(of(name), names),
      signIn: async (name, needsPerson, cancelled) => {
        const runtime = of(name);
        const limit = this.codeLimit(runtime.session);
        if (limit) return { ok: false, detail: limit };
        runtime.session.pass("sign-in");
        const running = this.startSignIn(runtime, () => runtime.session.pass("engine"), cancelled);
        void running.needsPerson.then(needsPerson);
        return running.flow;
      },
      cancelRequests: (name) => this.people.cancel(of(name).session.name),
      check: (name) => this.checkSession(of(name)),
      changed: () => this.changed(),
    };
  }

  /** Asks the application whether the session is still good, if the State says how. */
  private async checkSession(runtime: Runtime): Promise<{ valid: boolean | undefined; why: string }> {
    const { session } = runtime;
    if (!session.config.checkUrl) return { valid: undefined, why: "there is no checkUrl to tell" };
    if (this.policy.paused) return { valid: undefined, why: "the run is paused" };
    session.how = "session check";
    try {
      const url = new URL(session.config.checkUrl, this.origin);
      // Some applications know a session by a header of their own.
      const answer = await this.fetchDirect(runtime, url.href, Object.fromEntries(session.otherHeaders.get(url.origin) ?? []), { check: true });
      if ("refused" in answer) return { valid: undefined, why: `the check was refused: ${answer.refused}` };
      const valid = answer.status >= 200 && answer.status < 300;
      return { valid, why: valid ? "" : `the check got ${answer.status}` };
    } catch {
      return { valid: undefined, why: "the application did not answer the check" };
    } finally {
      session.how = "page";
    }
  }

  /** States that share a channel sign in one after the other. */
  private onChannel(channel: string | undefined, work: () => Promise<void>): Promise<void> {
    if (!channel) return work();
    const run = (this.channels.get(channel) ?? Promise.resolve()).then(work);
    this.channels.set(channel, run.catch(() => {}));
    return run;
  }

  /** Asks a person for a code for a field, or to do something. The agent never sees the value. */
  async askPerson(state: string, kind: "code" | "act", reason: string, find?: (page: Page) => Locator): Promise<PersonRequest> {
    const runtime = this.runtime(state);
    const { session } = runtime;
    // Raised within the State's queue, so that no other call changes the page in between.
    const { page, field, host } = await session.use("ask_person", async () => {
      const page = await (await this.browserOf(runtime)).page();
      const field = find ? await find(page).elementHandle({ timeout: 5000 }) : undefined;
      const url = new URL((await field?.ownerFrame())?.url() ?? page.url());
      if (!this.policy.isTarget(url) && !this.config.scope.signIn.includes(url.hostname)) throw new Error(`${url.host || url.href} is not a target or sign-in host`);
      return { page, field, host: url.host };
    });
    await session.take("person");
    let raised;
    try {
      const picture = join(this.folder, `request-${randomBytes(4).toString("hex")}.png`);
      const shown = await page.screenshot({ path: picture }).then(() => picture, () => undefined);
      raised = this.people.raise({ kind, state: session.name, host, question: reason, raisedBy: "agent", ...(shown ? { picture: shown } : {}) }, 5 * 60_000);
    } catch (err) {
      session.release();
      throw err;
    }
    void raised.answer
      .then(async (answer) => {
        if (!answer.ok || !field) return;
        const now = await field.ownerFrame();
        if (!now || new URL(now.url()).host !== host) throw new Error("the page changed before the code was given");
        await field.fill(answer.value.trim());
      })
      .catch((err: Error) => this.recorder.log("person-answer-unused", { id: raised.request.id, why: /page changed/.test(err.message) ? err.message : "the field could not be filled in" }))
      .then(async () => {
        await runtime.opening?.catch(() => {});
        if (session.window || runtime.returning) return this.returnState(runtime);
        session.release();
        this.people.changed();
      })
      .catch((err: Error) => this.recorder.log("window-failed", { state: session.name, why: err.message.split("\n")[0] }));
    return raised.request;
  }
}
