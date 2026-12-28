import { AsyncLocalStorage } from "node:async_hooks";
import type { Secret, StateConfig } from "./config.js";

export type Owner = "agent" | "sign-in" | "person";

/** The id of the tool call that is running, which joins the lines of the log. */
export const currentCall = new AsyncLocalStorage<string>();

export class BusyError extends Error {}

/** One test identity: who is using it now, and what its proxy needs to know. */
export class StateSession {
  owner: Owner = "agent";
  session: "none" | "signed in" | "waiting" | "failed" = "none";
  detail = "";
  signedInAt?: number;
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
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly config: StateConfig,
    readonly secret: Secret | undefined,
  ) {
    if (config.signIn === "static") this.session = "signed in";
  }

  get name() {
    return this.config.name;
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

  release() {
    this.owner = "agent";
    this.signInValues = [];
  }

  private refuseIfTaken() {
    if (this.owner !== "agent") throw new BusyError(`${this.name} is busy: ${this.owner === "sign-in" ? "it is signing in" : "a person has it"}. Work with another State, or use wait.`);
  }
}
