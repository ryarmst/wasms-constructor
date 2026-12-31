// What a person, the web page and the Orchestrator can see and do. The agent cannot reach any of it.
import * as z from "zod";
import type { Approval } from "./approvals.js";
import { check, ConfigError, Exclusion, PROTECTIONS, Rule, type RuleConfig } from "./config.js";
import type { Constructor } from "./constructor.js";
import type { PersonRequest } from "./person.js";

export interface OperatorOptions {
  /** Ends the program in an orderly way. */
  stop?: () => void;
  /** Keeps a rule for later runs. Without it the rule is only in the log, where the Orchestrator reads it. */
  keepRule?: (rule: RuleConfig) => void;
}

const minutes = z.number().min(1).max(240).default(15);

/** A session as a scan gives it back. Only the names and values are needed; the rest is what a browser would assume. */
const Returned = z.strictObject({
  cookies: z
    .array(
      z.object({
        name: z.string().min(1),
        value: z.string(),
        domain: z.string().min(1),
        path: z.string().default("/"),
        /** In seconds since 1970, as Playwright has it. -1: until the browser closes. */
        expires: z.number().default(-1),
        httpOnly: z.boolean().default(false),
        secure: z.boolean().default(false),
        sameSite: z.enum(["Strict", "Lax", "None"]).default("Lax"),
      }),
    )
    .max(300)
    .default([]),
  headers: z.record(z.string(), z.record(z.string(), z.string())).default({}),
  storage: z.array(z.strictObject({ origin: z.string(), area: z.enum(["local", "session"]), name: z.string(), value: z.string() })).max(300).default([]),
});

const actions = {
  "/run": z.strictObject({ action: z.enum(["pause", "resume", "stop"]) }),
  "/requests": z.strictObject({ id: z.string(), value: z.string().max(1000).optional(), refuse: z.boolean().optional() }),
  "/approvals": z.strictObject({ ids: z.array(z.string()).min(1).max(200), choice: z.enum(["once", "run", "always", "refuse"]) }),
  "/hosts": z.strictObject({ host: z.string(), allow: z.boolean() }),
  "/rules": z.strictObject({ rules: z.array(Rule).max(200), version: z.number() }),
  "/protections": z.strictObject({ approvals: z.boolean().optional(), signOut: z.boolean().optional(), readOnlyCrawl: z.boolean().optional() }),
  "/scope": z.strictObject({ exclude: z.array(Exclusion).max(100).optional(), until: z.iso.datetime({ offset: true }).optional() }),
  "/sign-in": z.strictObject({ state: z.string() }),
  "/take-over": z.strictObject({ state: z.string() }),
  "/window": z.strictObject({ state: z.string() }),
  "/hand-back": z.strictObject({ state: z.string() }),
  "/loans": z.strictObject({ state: z.string(), minutes, for: z.string().max(100).optional() }),
  "/loans/renew": z.strictObject({ id: z.string(), minutes }),
  "/loans/extend": z.strictObject({ id: z.string(), minutes }),
  "/loans/return": z.strictObject({ id: z.string(), session: Returned.optional(), drop: z.boolean().default(false) }),
};
type Path = keyof typeof actions;

export const isAction = (path: string): path is Path => Object.hasOwn(actions, path);

/** Hosts that the page of a sign-in asked for and did not get. Without them it often cannot go on, and nothing on it says so. */
function blocked(c: Constructor, r: PersonRequest): string[] {
  if (r.kind !== "sign-in") return [];
  // The person may be asked more than once for one sign-in.
  const since = c.sessions.find((s) => s.name === r.state)!.signInSince;
  return [...new Set(c.policy.refusals.filter((x) => x.state === r.state && x.at >= since && x.rule.includes("is not in scope")).map((x) => new URL(x.url).hostname))].slice(0, 20);
}

/** Everything the web page shows, apart from the log. */
export function snapshot(c: Constructor) {
  const { policy, config } = c;
  const { scope, approvals } = policy;
  const shown = ({ status, ...a }: Approval) => ({ ...a, status });
  return {
    name: config.name,
    paused: policy.paused,
    protections: policy.protections,
    /** What each of them does. */
    aboutProtections: PROTECTIONS,
    scope: { hash: scope.hash, targets: scope.config.targets, exclusions: scope.exclusions, until: scope.config.until, signIn: scope.config.signIn, assets: [...scope.config.assets, ...policy.addedAssets], unlistedAssets: scope.config.unlistedAssets },
    states: c.sessions.map((s) => ({ name: s.name, owner: s.owner, window: s.window, signIn: s.config.signIn, session: s.session, detail: s.detail, unsaved: c.recorder.unsaved(s.name).finished, codes: s.codesUsed })),
    /** Whether this machine has a display for a person's window. */
    canShow: c.canShow,
    loans: c.loans.open,
    used: policy.used,
    limits: config.limits,
    /** Hosts that said they get too much. */
    leftAlone: policy.backOff.list(),
    requests: c.people.open.map(({ picture, ...r }) => ({ ...r, hasPicture: picture !== undefined, blocked: blocked(c, r) })),
    approvals: [...approvals.open, ...approvals.all.filter((a) => a.status !== "open").sort((a, b) => b.last - a.last).slice(0, 50)].map(shown),
    hosts: [...policy.wantedAssets].filter(([host, w]) => !w.refused && !policy.addedAssets.has(host)).map(([host, w]) => ({ host, ...w })),
    rules: policy.rules,
    /** Goes back with a change of the rules. */
    rulesVersion: policy.rulesVersion,
    /** What "always allow" added in this run. A client that missed the event finds it here. */
    alwaysRules: approvals.alwaysRules,
  };
}

/** Carries out one action and returns the state after it. Throws a ConfigError with the reason when it cannot. */
export async function act(c: Constructor, path: Path, body: unknown, options: OperatorOptions): Promise<unknown> {
  const { policy, recorder } = c;
  let result: object = {};
  switch (path) {
    case "/run": {
      const { action } = check(actions[path], body, path);
      recorder.log(action, { by: "operator" });
      if (action === "stop") {
        if (!options.stop) throw new ConfigError("this run cannot be stopped from here");
        policy.paused = true;
        // After the answer to this request is out.
        setTimeout(options.stop, 50);
      } else policy.paused = action === "pause";
      if (policy.paused) policy.approvals.release();
      break;
    }
    case "/requests": {
      const { id, value, refuse } = check(actions[path], body, path);
      const problem = c.people.answer(id, refuse ? undefined : (value ?? ""));
      if (problem) throw new ConfigError(problem);
      break;
    }
    case "/approvals": {
      const { ids, choice } = check(actions[path], body, path);
      const problem = policy.approvals.decide(ids, choice);
      if (problem) throw new ConfigError(problem);
      if (choice === "always") {
        const rules = new Map(policy.approvals.all.filter((a) => ids.includes(a.id)).map((a) => [JSON.stringify(a.always), a.always!]));
        // All of them hold for this run before any is written to a file, which can fail.
        policy.changeRules([...rules.values(), ...policy.rules]);
        const failed = new Set<string>();
        for (const rule of rules.values()) {
          policy.approvals.alwaysRules.push(rule);
          recorder.log("rule-always", { rule });
          try {
            options.keepRule?.(rule);
          } catch (err) {
            failed.add((err as Error).message);
          }
        }
        if (failed.size) {
          c.changed();
          throw new ConfigError(`allowed for this run, but not kept for later: ${[...failed].join("; ")}`);
        }
      }
      break;
    }
    case "/hosts": {
      const { host, allow } = check(actions[path], body, path);
      const wanted = policy.wantedAssets.get(host);
      if (!wanted) throw new ConfigError(`${host} was not asked for`);
      if (allow) policy.addedAssets.add(host);
      else policy.addedAssets.delete(host);
      policy.wantedAssets.set(host, { count: wanted.count, example: wanted.example, state: wanted.state, ...(allow ? {} : { refused: true }) });
      recorder.log("asset-host", { host, allow });
      break;
    }
    case "/rules": {
      const { rules, version } = check(actions[path], body, path);
      if (version !== policy.rulesVersion) throw new ConfigError("the rules changed in the meantime. Look at them again.");
      policy.changeRules(rules);
      recorder.log("rules", { rules });
      break;
    }
    case "/protections": {
      const change = Object.fromEntries(Object.entries(check(actions[path], body, path)).filter(([, on]) => on !== undefined));
      policy.protect(change);
      recorder.log("protections", { ...policy.protections });
      break;
    }
    case "/scope": {
      const { exclude, until } = check(actions[path], body, path);
      policy.scope = policy.scope.narrow({ ...(exclude ? { exclude } : {}), ...(until ? { until } : {}) });
      recorder.scope = policy.scope.hash;
      recorder.log("scope-narrowed", { exclude, until });
      c.loans.scopeChanged();
      break;
    }
    case "/sign-in": {
      const { state } = check(actions[path], body, path);
      // It can take minutes when a person is needed. What is wrong at once is told at once, and the rest shows in the State's row.
      let answered = false;
      const result = await Promise.race([
        c.signIn(state, true).catch((err: Error) => {
          const why = err.message.split("\n")[0]!;
          if (answered) recorder.log("sign-in-failed", { state, why });
          return { done: true, ok: false, detail: why };
        }),
        new Promise<undefined>((done) => setTimeout(done, 500)),
      ]);
      answered = true;
      if (result && "ok" in result && !result.ok) throw new ConfigError(result.detail);
      break;
    }
    case "/take-over":
      await c.takeOver(check(actions[path], body, path).state);
      break;
    case "/window":
      await c.showWindow(check(actions[path], body, path).state);
      break;
    case "/hand-back":
      await c.handBack(check(actions[path], body, path).state);
      break;
    case "/loans":
      result = await c.loans.borrow(check(actions[path], body, path));
      break;
    case "/loans/renew": {
      const { id, minutes } = check(actions[path], body, path);
      result = await c.loans.renew(id, minutes);
      break;
    }
    case "/loans/extend": {
      const { id, minutes } = check(actions[path], body, path);
      result = c.loans.extend(id, minutes);
      break;
    }
    case "/loans/return": {
      const { id, session, drop } = check(actions[path], body, path);
      result = await c.loans.giveBack(id, session, drop);
      break;
    }
  }
  c.changed();
  return { ok: true, ...result, state: snapshot(c) };
}
