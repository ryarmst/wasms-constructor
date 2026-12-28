// What a person, the web page and the Orchestrator can see and do. The agent cannot reach any of it.
import * as z from "zod";
import type { Approval } from "./approvals.js";
import { check, ConfigError, Exclusion, Rule, type RuleConfig } from "./config.js";
import type { Constructor } from "./constructor.js";

export interface OperatorOptions {
  /** Ends the program in an orderly way. */
  stop?: () => void;
  /** Keeps a rule for later runs. Without it the rule is only in the log, where the Orchestrator reads it. */
  keepRule?: (rule: RuleConfig) => void;
}

const actions = {
  "/run": z.strictObject({ action: z.enum(["pause", "resume", "stop"]) }),
  "/requests": z.strictObject({ id: z.string(), value: z.string().max(1000).optional(), refuse: z.boolean().optional() }),
  "/approvals": z.strictObject({ ids: z.array(z.string()).min(1).max(200), choice: z.enum(["once", "run", "always", "refuse"]) }),
  "/hosts": z.strictObject({ host: z.string(), allow: z.boolean() }),
  "/rules": z.strictObject({ rules: z.array(Rule).max(200) }),
  "/scope": z.strictObject({ exclude: z.array(Exclusion).max(100).optional(), until: z.iso.datetime({ offset: true }).optional() }),
  "/sign-in": z.strictObject({ state: z.string() }),
};
type Path = keyof typeof actions;

export const isAction = (path: string): path is Path => Object.hasOwn(actions, path);

/** Everything the web page shows, apart from the log. */
export function snapshot(c: Constructor) {
  const { policy, config } = c;
  const { scope, approvals } = policy;
  const shown = ({ status, ...a }: Approval) => ({ ...a, status });
  return {
    name: config.name,
    paused: policy.paused,
    scope: { hash: scope.hash, targets: scope.config.targets, exclusions: scope.exclusions, until: scope.config.until, signIn: scope.config.signIn, assets: [...scope.config.assets, ...policy.addedAssets], unlistedAssets: scope.config.unlistedAssets },
    states: c.sessions.map((s) => ({ name: s.name, owner: s.owner, signIn: s.config.signIn, session: s.session, detail: s.detail, unsaved: c.recorder.unsaved(s.name).finished, codes: s.codesUsed })),
    used: policy.used,
    limits: config.limits,
    requests: c.people.open.map(({ picture, ...r }) => ({ ...r, hasPicture: picture !== undefined })),
    approvals: [...approvals.open, ...approvals.all.filter((a) => a.status !== "open").sort((a, b) => b.last - a.last).slice(0, 50)].map(shown),
    hosts: [...policy.wantedAssets].filter(([host, w]) => !w.refused && !policy.addedAssets.has(host)).map(([host, w]) => ({ host, ...w })),
    rules: policy.rules,
  };
}

/** Carries out one action. Throws a ConfigError with the reason when it cannot. */
export async function act(c: Constructor, path: Path, body: unknown, options: OperatorOptions): Promise<unknown> {
  const { policy, recorder } = c;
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
        for (const rule of rules.values()) {
          policy.rules.unshift(rule);
          recorder.log("rule-always", { rule });
          try {
            options.keepRule?.(rule);
          } catch (err) {
            throw new ConfigError(`it holds for this run, but could not be kept for later: ${(err as Error).message}`);
          }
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
    case "/rules":
      policy.rules = check(actions[path], body, path).rules;
      recorder.log("rules", { rules: policy.rules });
      break;
    case "/scope": {
      const { exclude, until } = check(actions[path], body, path);
      policy.scope = policy.scope.narrow({ ...(exclude ? { exclude } : {}), ...(until ? { until } : {}) });
      recorder.scope = policy.scope.hash;
      recorder.log("scope-narrowed", { exclude, until });
      break;
    }
    case "/sign-in": {
      const { state } = check(actions[path], body, path);
      // The result shows in the State's row. A person may be needed for it, which can take minutes.
      void c.signIn(state).catch((err: Error) => recorder.log("sign-in-failed", { state, why: err.message.split("\n")[0] }));
      break;
    }
  }
  c.changed();
  return { ok: true };
}
