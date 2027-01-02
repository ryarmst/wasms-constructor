import { createHash, randomUUID } from "node:crypto";
import { getLocal, type CompletedRequest, type Mockttp } from "mockttp";
import { likeness } from "./approvals.js";
import { isStatic, type StaticCache } from "./cache.js";
import { classify, type Classified } from "./classify.js";
import { bare, outsideOf, PAUSED, type Policy, type Routine } from "./policy.js";
import { pathForms } from "./rules.js";
import { isScript, type Recorder } from "./recorder.js";
import { Gate } from "./gate.js";
import { WebSocketRelay, type Heard, type Talk } from "./relay.js";
import type { Dialer } from "./dialer.js";
import { LENT, type StateSession } from "./state.js";

/** Names a direct request on its way through the proxy. The proxy removes it. */
export const CALL_HEADER = "x-wasms-constructor-call";

export interface Outcome {
  refused?: string;
  exchange?: string;
  /** Fetched by the constructor to read it. It counts as a script, which asset hosts may serve. */
  script?: boolean;
  /** Asks whether a session is good. It passes while the session is lent. */
  check?: boolean;
}

const GONE = "nobody waits for it any more";
const MAX_BODY = 32 * 1024 * 1024;
const first = (h: string | string[] | undefined) => (Array.isArray(h) ? h[0] : h) ?? "";
const list = (headers: Record<string, string | string[] | undefined>) => Object.entries(headers).flatMap(([name, value]) => [value ?? []].flat().map((v) => ({ name, value: v })));

/**
 * The only way out for one State. Every request of its pages, scripts, workers
 * and direct calls arrives here, and is decided, recorded and forwarded.
 */
export class StateProxy {
  private readonly server: Mockttp;
  private readonly calls = new Map<string, Outcome>();
  private readonly scripts = new Map<string, string>();
  /** Where an answer that is on its way can be kept. */
  private readonly keep = new Map<string, { files: StaticCache; key: string; url: URL }>();
  private readonly started = new Map<string, { status: number; statusText: string; headers: Array<{ name: string; value: string }> }>();
  /** Where a request went that has no answer yet. */
  private readonly sent = new Map<string, URL>();
  /** What the page asked for and no longer wants, while it still waits here. */
  private readonly waiting = new Map<string, { gone: boolean; for: "code" | "request" | "other" }>();
  private readonly relays: WebSocketRelay[] = [];
  private readonly gate = new Gate();

  constructor(
    private readonly state: StateSession,
    private readonly policy: Policy,
    private readonly recorder: Recorder,
    private readonly dialer: Dialer,
    private readonly upstream: string,
    ca: { key: string; cert: string },
    private readonly maxBody = MAX_BODY,
  ) {
    // HTTP/1.1 towards the browser: a request's framing then shows whether it has a body.
    this.server = getLocal({ https: { key: ca.key, cert: ca.cert }, http2: false, maxBodySize: maxBody, recordTraffic: false });
  }

  /** What the page still needs to show itself and that a limit holds back: scripts and styles, and its other requests without images and fonts. */
  get heldBack(): { code: number; requests: number } {
    const of = (what: string) => [...this.waiting.values()].filter((w) => !w.gone && w.for === what).length;
    return { code: of("code"), requests: of("request") };
  }

  /** What a browser context needs to use this proxy. */
  get access() {
    return this.gate.access;
  }

  async start() {
    await this.server.start();
    await this.gate.listen(this.server.port);
    const viaGate = (r: { tags: string[] }) => r.tags.includes(this.gate.tag);
    const hosts = this.policy.config.invalidCertificates ? this.policy.config.scope.targets.map((t) => bare(new URL(t.origin).hostname)) : [];
    for (const secure of [false, true]) {
      const relay = new WebSocketRelay(secure, this.state, this.policy, this.recorder, this.dialer, hosts);
      this.relays.push(relay);
      const port = await relay.listen();
      await this.server
        .forAnyWebSocket()
        .withProtocol(secure ? "wss" : "ws")
        .matching(viaGate)
        .always() // mockttp otherwise uses a rule once and then goes on to the next that matches
        .thenPassThrough({ transformRequest: { setProtocol: "ws", replaceHost: { targetHost: `127.0.0.1:${port}`, updateHostHeader: false }, matchReplacePath: [[/^/, `/${relay.token}`]] } });
    }
    await this.server.forAnyWebSocket().always().thenRejectConnection(403);
    await this.server.forAnyRequest().always().thenPassThrough({ proxyConfig: { proxyUrl: this.upstream }, ignoreHostHttpsErrors: hosts, beforeRequest: (r) => this.before(r) });
    await this.server.on("response", async (r) => {
      const body = await r.body.getDecodedBuffer().catch(() => undefined);
      const mime = first(r.headers["content-type"]);
      const script = this.scripts.get(r.id);
      this.scripts.delete(r.id);
      this.started.delete(r.id);
      const keep = this.keep.get(r.id);
      this.keep.delete(r.id);
      if (keep && body?.length) keep.files.put(keep.key, keep.url, r.statusCode, r.headers, body);
      if (script && body?.length && r.statusCode === 200 && isScript(mime)) this.recorder.script(this.state.name, script, body);
      const omitted = !body ? "the body could not be decoded" : !body.length && Number(first(r.headers["content-length"])) > 0 ? "the body was too large to record" : undefined;
      this.recorder.end(r.id, { status: r.statusCode, statusText: r.statusMessage, headers: list(r.headers), ended: Date.now(), ...(body ? { body } : {}), ...(omitted ? { omitted } : {}) });
    });
    await this.server.on("response-initiated", (r) => {
      this.started.set(r.id, { status: r.statusCode, statusText: r.statusMessage, headers: list(r.headers) });
      const to = this.sent.get(r.id);
      if (to) this.policy.answered(to, r.statusCode, first(r.headers["retry-after"]) || undefined);
      this.sent.delete(r.id);
    });
    await this.server.on("abort", (r) => {
      const waiting = this.waiting.get(r.id);
      if (waiting) waiting.gone = true;
      this.sent.delete(r.id);
      // An event stream that a page closes ends this way, and still shows that the route exists.
      const response = this.started.get(r.id);
      this.started.delete(r.id);
      this.keep.delete(r.id);
      this.scripts.delete(r.id);
      if (response) this.recorder.end(r.id, { ...response, ended: Date.now(), omitted: "the connection closed before the body ended" });
      else this.recorder.abort(r.id);
    });
  }

  /** Registers a direct request, so that its outcome can be told apart from a response of the application. */
  expect({ script = false, check = false } = {}): { id: string; outcome: () => Outcome } {
    const id = randomUUID();
    this.calls.set(id, { script, check });
    return {
      id,
      outcome: () => {
        const outcome = this.calls.get(id) ?? {};
        this.calls.delete(id);
        return outcome;
      },
    };
  }

  /** Says something over a WebSocket of its own. */
  talk(url: URL, talk: Talk): Promise<Heard> {
    return this.relays[url.protocol === "wss:" ? 1 : 0]!.talk(url, talk);
  }

  private async before(r: CompletedRequest) {
    const headers = { ...r.headers };
    const callId = first(headers[CALL_HEADER]);
    const call = this.calls.get(callId);
    delete headers[CALL_HEADER];
    const { state, policy } = this;
    const url = new URL(r.url);
    const signingIn = state.owner === "sign-in";
    const destination = call?.script ? "script" : first(headers["sec-fetch-dest"]);
    const group = policy.group(url, r.method, destination, signingIn);

    let known: Classified | undefined;
    const refuse = (rule: string) => {
      if (rule === GONE) return { response: { statusCode: 403 } };
      policy.refuse({ id: r.id, call: state.call, state: state.name, method: r.method, url: r.url, rule }, group, known);
      if (call) call.refused = rule;
      return { response: { statusCode: 403, headers: { "content-type": "application/json" }, body: JSON.stringify({ refusedBy: "wasms-constructor", rule }) } };
    };

    if (!r.tags.includes(this.gate.tag)) return refuse("it did not come from this State's browser");
    // The connection was opened for one host. A request in it that names another is refused.
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    if (bare(r.destination.hostname) !== bare(url.hostname) || r.destination.port !== port) return refuse("the request names a host other than the one it connected to");
    if (policy.scope.ended) return refuse(`out of scope: the engagement ended at ${policy.scope.config.until}`);
    if (policy.paused) return refuse(PAUSED);
    if (state.lent && !call?.check) {
      await state.pagesGone;
      return refuse(LENT);
    }
    if (group === "other") return refuse(`${url.host} is not in scope${policy.wantAsset(url, r.method, destination, state.name) ? "; a person can add it as an asset host" : ""}`);

    const isCode = destination ? destination === "script" || destination === "style" : /\.(m?js|css)$/i.test(url.pathname);
    const waiting = { gone: false, for: isCode ? ("code" as const) : isStatic(url, r.method, destination) ? ("other" as const) : ("request" as const) };
    /** A page that was left would otherwise use up the limit with files that nobody waits for. */
    const spend = async (classified: Classified, held: () => string | undefined, kind: Parameters<Policy["spend"]>[3], routine?: Routine) => {
      this.waiting.set(r.id, waiting);
      const limit = await policy.spend(classified, () => (waiting.gone ? GONE : held()), url, kind, routine);
      this.waiting.delete(r.id);
      if (!limit) this.sent.set(r.id, url);
      return limit;
    };
    const sent = await this.bodyOf(r);
    const classified = classify({ method: r.method, url, headers: r.headers, body: sent }, policy.config.reads);
    known = classified;
    // A file that a page loads as a part of itself, or that `analyze` reads. What the agent asks for by name counts and is always sent.
    const isFile = (!call || call.script === true) && group !== "sign-in" && policy.isFile(r.method, url, destination, classified, /\bprefetch\b/i.test(first(r.headers["sec-purpose"])));
    const key = isFile && !call && policy.config.cache ? state.files.key(url, r.headers) : undefined;
    const { files } = state;
    const fromCache = () => {
      const kept = key && files.get(key);
      if (!kept) return undefined;
      policy.used.cached++;
      this.recorder.log("from-cache", { id: r.id, state: state.name, group, url: r.url });
      return { response: kept };
    };
    if (group !== "target") {
      const excluded = policy.scope.excluded({ url, classified });
      if (excluded) return refuse(outsideOf(excluded));
      const kept = fromCache();
      if (kept) return kept;
      if (group === "asset") {
        const limit = await spend(classified, () => state.held(classified), "file");
        if (limit) return refuse(limit);
        if (key) this.keep.set(r.id, { files, key, url });
        for (const h of ["cookie", "authorization"]) delete headers[h];
        if (destination === "script") this.scripts.set(r.id, r.url);
      } else {
        const limit = await spend(classified, () => undefined, "sign-in");
        if (limit) return refuse(limit);
      }
      this.recorder.log("request", { id: r.id, state: state.name, group, method: r.method, url: `${url.origin}${url.pathname}` });
      return { headers };
    }

    const held = state.held(classified, { url, isCheck: call?.check === true });
    if (held) return refuse(held);
    const given = first(headers.authorization);
    const foreignCredential = call && given && given !== state.tokens.get(url.origin) ? `not the session's own (${createHash("sha256").update(given).digest("hex").slice(0, 12)})` : undefined;
    const permit = await policy.permit(
      { state: state.name, method: r.method, url, headers, body: sent, classified, how: state.how, ...(foreignCredential ? { foreignCredential } : {}) },
      !state.readOnly,
      state.window && !call,
      async () => signingIn && !classified.kinds.has("destructive") && this.isSignInRequest(url, await r.body.getText().catch(() => "")),
    );
    if (!permit.allowed) return refuse(permit.rule);
    const kept = fromCache();
    if (kept) {
      permit.undo();
      return kept;
    }
    policy.identify(headers);
    if (state.config.signIn === "static") {
      const value = await state.staticHeader().catch((err: Error) => err);
      if (value instanceof Error) {
        permit.undo();
        return refuse(value.message);
      }
      headers[state.config.header.toLowerCase()] = value;
    }
    const routine = call || signingIn || sent === undefined ? undefined : policy.routineOf(state.name, state.window ? "person" : state.how, classified, () => likeness(r.method, url, sent, first(r.headers["content-type"])));
    const limit = await spend(classified, () => state.held(classified, { url, isCheck: call?.check === true }), isFile ? "file" : "request", routine);
    if (limit) {
      permit.undo();
      return refuse(limit);
    }

    if (state.config.signIn !== "static" && !call && headers.authorization) state.tokens.set(url.origin, first(headers.authorization));
    if (!call)
      for (const name of state.config.lend.headers)
        if (headers[name]) {
          const own = state.otherHeaders.get(url.origin) ?? new Map<string, string>();
          state.otherHeaders.set(url.origin, own.set(name, first(headers[name])));
        }

    const body = await r.body.getDecodedBuffer().catch(() => undefined);
    this.recorder.begin({ id: r.id, state: state.name, by: signingIn ? "sign-in" : call ? "agent" : state.window ? "person" : "page", how: signingIn ? "sign_in" : state.how, started: Date.now(), method: r.method, url: r.url, requestHeaders: list(headers), ...(body?.length ? { requestBody: body } : {}) });
    this.scripts.set(r.id, r.url);
    if (key) this.keep.set(r.id, { files, key, url });
    this.recorder.log("request", { id: r.id, state: state.name, group, method: r.method, url: r.url, rule: permit.rule, kinds: [...classified.kinds], how: state.how, call: state.call, ...(isFile ? { file: true } : {}), ...(destination ? { destination } : {}) });
    if (call) call.exchange = r.id;
    return { headers };
  }

  /** The decoded body, or undefined when there is one that could not be read whole. */
  private async bodyOf(r: CompletedRequest): Promise<Buffer | undefined> {
    const raw = r.body.buffer;
    const hasBody = r.headers["transfer-encoding"] !== undefined || Number(first(r.headers["content-length"]) || 0) > 0;
    // mockttp gives an empty buffer for a body above its limit, and still forwards the real one.
    if (!raw.length) return hasBody ? undefined : raw;
    if (raw.length > this.maxBody) return undefined;
    return r.body.getDecodedBuffer().catch(() => undefined);
  }

  private isSignInRequest(url: URL, text: string | undefined): boolean {
    const { loginRequests } = this.state.config;
    if (loginRequests && pathForms(url.pathname).permitted.every((p) => new RegExp(loginRequests, "i").test(p))) return true;
    const body = text ?? "";
    return this.state.signInValues.some((v) => v && (body.includes(v) || body.includes(encodeURIComponent(v)) || body.includes(new URLSearchParams([["", v]]).toString().slice(1)) || body.includes(JSON.stringify(v).slice(1, -1))));
  }

  async stop() {
    await Promise.all([this.gate.close(), this.server.stop(), ...this.relays.map((r) => r.close())]);
  }
}
