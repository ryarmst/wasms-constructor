import { randomBytes } from "node:crypto";
import type { Recorder } from "./recorder.js";

export interface PersonRequest {
  id: string;
  /** code: gives a value. act: does something and says so. sign-in: signs in in the State's window and says so. */
  kind: "code" | "act" | "sign-in";
  state: string;
  host: string;
  question: string;
  /** Who raised it. The agent's words are shown as the agent's. */
  raisedBy: "constructor" | "agent";
  picture?: string;
  created: number;
  expires: number;
  status: "open" | "answered" | "refused" | "expired" | "cancelled";
}

type Answer = { ok: true; value: string } | { ok: false; why: "refused" | "expired" | "cancelled" };

/** Things only a person can do. Each blocks one State; the rest goes on. */
export class PersonRequests {
  readonly all: PersonRequest[] = [];
  private readonly settle = new Map<string, (a: Answer) => void>();
  private readonly watchers = new Set<() => void>();
  private closed = false;

  constructor(
    private readonly recorder: Recorder,
    private readonly tell: (r: PersonRequest) => void = () => {},
  ) {}

  raise(request: Omit<PersonRequest, "id" | "created" | "expires" | "status">, validFor: number): { request: PersonRequest; answer: Promise<Answer> } {
    if (this.closed) throw new Error("the run stopped");
    const now = Date.now();
    const full: PersonRequest = { ...request, id: randomBytes(3).toString("hex"), created: now, expires: now + validFor, status: "open" };
    this.all.push(full);
    this.recorder.log("person-request", { ...full });
    const answer = new Promise<Answer>((done) => {
      const timer = setTimeout(() => this.finish(full, { ok: false, why: "expired" }), validFor);
      this.settle.set(full.id, (a) => {
        clearTimeout(timer);
        done(a);
      });
    });
    this.tell(full);
    this.changed();
    return { request: full, answer };
  }

  /** Returns why it could not be answered, if so. The value is never logged. */
  answer(id: string, value: string | undefined): string | undefined {
    const request = this.all.find((r) => r.id === id);
    if (!request) return `no request ${id}`;
    if (request.status !== "open") return `request ${id} is already ${request.status}`;
    if (request.kind === "code" && value === "") return "a code is needed";
    this.finish(request, value === undefined ? { ok: false, why: "refused" } : { ok: true, value });
    return undefined;
  }

  get open() {
    return this.all.filter((r) => r.status === "open");
  }

  /** Takes back what the constructor asked for a State. */
  cancel(state: string) {
    for (const r of this.open) if (r.state === state && r.raisedBy === "constructor") this.finish(r, { ok: false, why: "cancelled" });
  }

  close() {
    this.closed = true;
    for (const r of this.open) this.finish(r, { ok: false, why: "expired" });
  }

  /** Resolves true on the next change, false after the time has passed. */
  change(within: number): Promise<boolean> {
    return new Promise((done) => {
      const end = (changed: boolean) => {
        clearTimeout(timer);
        this.watchers.delete(on);
        done(changed);
      };
      const on = () => end(true);
      const timer = setTimeout(() => end(false), within);
      this.watchers.add(on);
    });
  }

  changed() {
    for (const w of [...this.watchers]) w();
  }

  private finish(request: PersonRequest, answer: Answer) {
    request.status = answer.ok ? "answered" : answer.why;
    this.recorder.log("person-answer", { id: request.id, state: request.state, status: request.status });
    this.settle.get(request.id)?.(answer);
    this.settle.delete(request.id);
    this.changed();
  }
}
