import { StaticCache } from "./cache.js";
import type { Classified } from "./classify.js";
import { AsyncLocalStorage } from "node:async_hooks";
import type { PageToken } from "./csrf.js";
import type { StateConfig } from "./config.js";
import type { StateSecrets } from "./secrets.js";

export type Owner = "agent" | "sign-in" | "person" | "engine";

/** The id of the tool call that is running, which joins the lines of the log. */
export const currentCall = new AsyncLocalStorage<string>();

export class BusyError extends Error {}

/** One test identity: who is using it now, and what its proxy needs to know. */
export class StateSession {
  owner: Owner = "agent";
  session: "none" | "signed in" | "waiting" | "failed" = "none";
  detail = "";
  signedInAt?: number;
  /** When checkUrl last answered as it does for a signed-in user. */
  checkedAt?: number;
  /** The scan engine has the session. Nothing of this State goes out meanwhile, not even from a worker. */
  lent = false;
  /** While its pages are being stopped, their requests wait for the end of that, so that no page sees a refusal and signs out. */
  pagesGone: Promise<void> | undefined;
  /** A person acts in the State's window, during a sign-in or because they took the State over. */
  window = false;
  /** What a person did with the State when they last had it. */
  handedBack?: { at: number; requests: string[] };
  /** When the running or last sign-in began. */
  signInSince = 0;
  codesUsed = 0;
  /** The tool that is running, recorded as how its requests were found. */
  how = "page";
  call: string | undefined;
  /** Set during a crawl: nothing but reads gets out. */
  readOnly = false;
  /** Values the running sign-in submits. A request that carries one is part of the sign-in. */
  signInValues: string[] = [];
  /** The latest Authorization header the browser sent, by origin. */
  readonly tokens = new Map<string, string>();
  /** What the latest page gave it against forged requests, by origin. Null when that page had nothing. */
  readonly pageTokens = new Map<string, PageToken | null>();
  /** The latest values of the headers named under `lend`, by origin. */
  readonly otherHeaders = new Map<string, Map<string, string>>();
  /** Static files it has received. An answer goes to the cache that was in use when it was asked for. */
  files = new StaticCache();
  private header: Promise<string> | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly config: StateConfig,
    readonly secrets: StateSecrets,
  ) {
    if (config.signIn === "static") this.session = "signed in";
  }

  get name() {
    return this.config.name;
  }

  /** static: what its header holds. Fetched for the first request that needs it, and kept until the run stops. */
  staticHeader(): Promise<string> {
    const handle = this.config.secret!;
    if (this.header) return this.header;
    const pending = this.secrets.get(handle, "header").then(({ value }) => {
      if (!value) throw new Error(`the secret ${handle} has no value`);
      return value;
    });
    // The next request asks again. A failure that comes late leaves a newer answer alone.
    pending.catch(() => {
      if (this.header === pending) this.header = undefined;
    });
    return (this.header = pending);
  }

  /** Why a request must not go out now, although it was allowed. It may have waited since for a person or for a limit. */
  held(classified: Classified, { url, isCheck = false }: { url?: URL; isCheck?: boolean } = {}): string | undefined {
    if (this.lent && !isCheck) return LENT;
    if (!this.readOnly || classified.kinds.has("read")) return undefined;
    // Without the refresh of its token the State would be signed out in the middle of a crawl.
    return url && new RegExp(this.config.refreshRequests, "i").test(url.pathname) ? undefined : READ_ONLY;
  }

  /** Before a sign-in: nothing of the old session may be used or shown in the new one. */
  clear() {
    this.tokens.clear();
    this.otherHeaders.clear();
    this.pageTokens.clear();
    this.clearFiles();
  }

  /** A new one, so that an answer still on its way does not get into it. */
  clearFiles() {
    this.files = new StaticCache();
  }

  forget() {
    this.header = undefined;
    this.signInValues = [];
  }

  /** Runs one agent call at a time, and none while someone else has the State. */
  async use<T>(how: string, work: () => Promise<T>): Promise<T> {
    this.refuseIfTaken();
    const run = this.queue.then(async () => {
      this.refuseIfTaken();
      this.how = how;
      this.call = currentCall.getStore();
      try {
        return await work();
      } finally {
        this.how = "page";
        this.call = undefined;
      }
    });
    this.queue = run.catch(() => {});
    return run;
  }

  /** Gives the State to a sign-in once the running call has ended. */
  async take(owner: Exclude<Owner, "agent">): Promise<void> {
    this.refuseIfTaken();
    this.owner = owner;
    await this.queue;
  }

  /** Hands a State that is taken already to someone else. */
  pass(owner: Owner) {
    this.owner = owner;
    this.signInValues = [];
  }

  release() {
    this.pass("agent");
  }

  get busy(): string {
    const why = { agent: "", "sign-in": "it is signing in", person: "a person has it", engine: "a scan has borrowed its session" }[this.owner];
    return `${this.name} is busy: ${why}. Work with another State, or use wait.`;
  }

  private refuseIfTaken() {
    if (this.owner !== "agent") throw new BusyError(this.busy);
  }
}

export const READ_ONLY = "the State is read-only during a crawl";
export const LENT = "the session of this State is lent to a scan";
