import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generateCACertificate } from "mockttp";
import type { Browser, Locator, Page } from "playwright";
import { launch, StateBrowser, type StorageState } from "./browser.js";
import { classify } from "./classify.js";
import { duration, type Config, type Secret } from "./config.js";
import { Dialer, type Lookup } from "./dialer.js";
import { PersonRequests, type PersonRequest } from "./person.js";
import { Policy } from "./policy.js";
import { CALL_HEADER, StateProxy } from "./proxy.js";
import { Recorder } from "./recorder.js";
import { signInWithForm } from "./signin.js";
import { StateSession } from "./state.js";

export interface Options {
  headless?: boolean;
  tell?: (request: PersonRequest) => void;
  lookup?: Lookup;
  maxBody?: number;
}

export interface DirectRequest {
  state: string;
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
}

interface Runtime {
  session: StateSession;
  proxy: StateProxy;
  browser?: Promise<StateBrowser>;
}

/** Headers of a direct request that belong to the constructor, the connection or the session. */
const NOT_YOURS = /^(host|content-length|connection|transfer-encoding|upgrade|cookie|proxy-.*|sec-.*|x-wasms-constructor-.*)$/i;
const READY = 10 * 60_000;

export class Constructor {
  readonly recorder: Recorder;
  readonly policy: Policy;
  readonly people: PersonRequests;
  readonly tokens: { agent: string; operator: string };
  private readonly states = new Map<string, Runtime>();
  private readonly channels = new Map<string, Promise<void>>();
  private readonly dialer: Dialer;
  private chromium?: Browser;

  constructor(
    readonly config: Config,
    private readonly secrets: Map<string, Secret>,
    readonly folder: string,
    private readonly options: Options = {},
  ) {
    this.recorder = new Recorder(folder);
    this.policy = new Policy(config, this.recorder);
    this.people = new PersonRequests(this.recorder, options.tell);
    this.dialer = new Dialer(
      (host, port) => this.policy.reach(host, port),
      (host, port, why) => this.recorder.log("connection-refused", { host, port, why }),
      options.lookup,
    );
    mkdirSync(join(folder, "sessions"), { recursive: true, mode: 0o700 });
    this.tokens = this.loadTokens();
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
    const upstream = await this.dialer.listen();
    const ca = await generateCACertificate({ subject: { commonName: "wasms-constructor" } });
    for (const config of this.config.states) {
      const session = new StateSession(config, config.secret ? this.secrets.get(config.secret) : undefined);
      const proxy = new StateProxy(session, this.policy, this.recorder, this.dialer, upstream, ca, this.options.maxBody);
      await proxy.start();
      this.states.set(config.name.toLowerCase(), { session, proxy });
      if (config.signIn && existsSync(this.sessionFile(session))) {
        session.session = "signed in";
        session.detail = "restored from the last run, not checked";
      }
    }
    this.chromium = await launch(this.options.headless ?? true);
    this.recorder.log("start", { name: this.config.name, targets: this.config.targets, states: this.config.states.map((s) => s.name) });
  }

  async stop() {
    this.people.close();
    await this.chromium?.close();
    await Promise.all([...this.states.values()].map((s) => s.proxy.stop()));
    await this.dialer.close();
    this.recorder.log("stop", {});
  }

  get sessions() {
    return [...this.states.values()].map((s) => s.session);
  }

  private runtime(name: string): Runtime {
    const found = this.states.get(name.toLowerCase());
    if (!found) throw new Error(`no State named ${name}. States: ${this.sessions.map((s) => s.name).join(", ")}`);
    return found;
  }

  private sessionFile(session: StateSession) {
    return join(this.folder, "sessions", `${session.name.toLowerCase().replace(/ /g, "_")}.json`);
  }

  private browserOf(runtime: Runtime): Promise<StateBrowser> {
    return (runtime.browser ??= (async () => {
      const file = this.sessionFile(runtime.session);
      const saved = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as StorageState) : undefined;
      return StateBrowser.open(this.chromium!, runtime.session.name, runtime.proxy.access, this.recorder, saved);
    })());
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
      await step(page);
      await this.settle(session.name);
      const requests = this.recorder.recent.filter((r) => r.state === session.name && r.at >= since).map((r) => r.line);
      const refused = this.policy.refusals.filter((r) => r.state === session.name && r.at >= since).map((r) => `${r.method} ${r.url}: ${r.rule}`);
      return { page: await browser.page(), notes: browser.takeMessages(), requests, refused };
    });
  }

  /** Until no request has been open for 300 ms, or 3 seconds, since an event stream never ends. */
  private async settle(state: string) {
    let quiet = Date.now();
    for (const end = Date.now() + 3000; Date.now() < end && Date.now() - quiet < 300; await new Promise((r) => setTimeout(r, 50))) if (this.recorder.unsaved(state).open) quiet = Date.now();
  }

  pageUrl(url: string): string {
    const full = new URL(url, this.config.targets[0]);
    if (!/^https?:$/.test(full.protocol)) throw new Error("only http and https addresses can be opened");
    return full.href;
  }

  // ---- Direct requests ----

  async send(request: DirectRequest): Promise<{ status: number; headers: Record<string, string>; body: Buffer } | { refused: string }> {
    const runtime = this.runtime(request.state);
    const { session, proxy } = runtime;
    const url = new URL(request.url, this.config.targets[0]);
    if (!this.policy.isTarget(url)) return { refused: `${url.origin} is not a target. Direct requests go to targets only.` };
    const headers = Object.fromEntries(Object.entries(request.headers ?? {}).filter(([name]) => !NOT_YOURS.test(name)));
    const named = Object.keys(headers).some((h) => h.toLowerCase() === "authorization");
    return session.use("send_request", async () => {
      const { context } = await this.browserOf(runtime);
      const cookies = async () => JSON.stringify(await context.cookies(url.href));
      const once = async () => {
        const call = proxy.expect();
        const token = named ? undefined : session.tokens.get(url.origin);
        const used = `${token} ${await cookies()}`;
        try {
          const response = await context.request.fetch(url.href, {
            method: request.method,
            headers: { ...headers, ...(token ? { authorization: token } : {}), [CALL_HEADER]: call.id },
            ...(request.body === undefined ? {} : { data: Buffer.from(request.body) }),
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
      const isRead = classify({ method: request.method, url, headers, body: Buffer.from(request.body ?? "") }).kinds.has("read");
      if ("status" in result && result.status === 401 && isRead && !named && used !== `${session.tokens.get(url.origin)} ${await cookies()}`) return (await once()).result;
      return result;
    });
  }

  checkRules(method: string, target: string, headers: Record<string, string>, body: string) {
    const url = new URL(target, this.config.targets[0]);
    if (!this.policy.isTarget(url)) return { action: "refuse" as const, rule: `${url.origin} is not a target`, kinds: [] as string[], operations: [] as string[] };
    const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    const classified = classify({ method, url, headers: lower, body: Buffer.from(body) });
    return { ...this.policy.decide(method, url, classified), kinds: [...classified.kinds], operations: classified.operations };
  }

  // ---- Signing in ----

  /** Starts a sign-in. Resolves when it has ended, or as soon as it needs a person. */
  async signIn(name: string): Promise<{ done: true; ok: boolean; detail: string } | { done: false; request?: PersonRequest }> {
    const runtime = this.runtime(name);
    const { session } = runtime;
    const { config } = session;
    if (!config.signIn) return { done: true, ok: true, detail: `${session.name} has no sign-in` };
    if (config.signIn === "static") return { done: true, ok: true, detail: `${session.name} sends its ${config.header} header with every request` };
    if (config.signIn === "person") return { done: true, ok: false, detail: "signing in by a person is not built yet (phase C3)" };
    const byPerson = config.code?.from === "person";
    if (byPerson && session.codesUsed >= this.config.limits.codes) return { done: true, ok: false, detail: `limit of ${this.config.limits.codes} codes reached` };
    await session.take("sign-in");
    session.session = "waiting";

    let raised!: (r: PersonRequest) => void;
    const needsPerson = new Promise<{ done: false; request?: PersonRequest }>((done) => (raised = (request) => done({ done: false, request })));
    const flow = this.onChannel(config.code?.channel, async () => {
      if (byPerson) {
        const { via, channel } = config.code!;
        const { request, answer } = this.people.raise({ kind: "act", state: session.name, host: new URL(this.config.targets[0]!).host, question: `Ready to receive a code by ${via}${channel ? ` on ${channel}` : ""}? Nothing has been sent yet.`, raisedBy: "constructor" }, READY);
        raised(request);
        const ready = await answer;
        if (!ready.ok) throw new Error(`the person request was ${ready.why}`);
        session.codesUsed++;
      }
      // A new sign-in starts without the old session.
      const browser = await this.browserOf(runtime);
      await browser.context.clearCookies();
      session.tokens.clear();
      await signInWithForm({
        state: session,
        browser,
        loginUrl: new URL(config.loginUrl, this.config.targets[0]).href,
        code: async (page, attempt) => {
          const { request, answer } = this.people.raise({ kind: "code", state: session.name, host: new URL(page.url()).host, question: attempt === 1 ? `Type the code sent by ${config.code!.via}.` : "The code was not accepted. Type it again.", raisedBy: "constructor" }, duration(config.code!.validFor));
          raised(request);
          const given = await answer;
          return given.ok ? given.value.trim() : undefined;
        },
      });
      await this.settle(session.name);
      const saved = await browser.context.storageState();
      writeFileSync(this.sessionFile(session), JSON.stringify(saved), { mode: 0o600 });
    }).then(
      () => {
        session.session = "signed in";
        session.signedInAt = Date.now();
        session.detail = "";
      },
      (err: Error) => {
        session.session = "failed";
        // Playwright's messages repeat what was typed into a field.
        session.detail = session.signInValues.reduce((text, v) => (v ? text.replaceAll(v, "***") : text), err.message.split("\n")[0]!);
      },
    ).then(() => {
      session.release();
      this.recorder.log("sign-in", { state: session.name, session: session.session, detail: session.detail });
      this.people.changed();
      return { done: true as const, ok: session.session === "signed in", detail: session.detail };
    });
    let timer!: NodeJS.Timeout;
    const slow = new Promise<{ done: false }>((done) => (timer = setTimeout(() => done({ done: false }), 40_000)));
    return Promise.race([flow, needsPerson, slow]).finally(() => clearTimeout(timer));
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
      if (!this.policy.isTarget(url) && !this.config.signIn.includes(url.hostname)) throw new Error(`${url.host || url.href} is not a target or sign-in host`);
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
      .finally(() => {
        session.release();
        this.people.changed();
      });
    return raised.request;
  }
}
