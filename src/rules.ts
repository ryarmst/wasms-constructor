import { normaliseField, type Classified, type RequestKind } from "./classify.js";
import type { RuleConfig } from "./config.js";

export interface Decision {
  action: "allow" | "ask" | "refuse";
  /** The rule's name, or what decided when no rule did. */
  rule: string;
}

export interface Subject {
  method: string;
  url: URL;
  classified: Classified;
}

/**
 * The ways a server may read a path. A rule about /logout has to hold for
 * /%6cogout, //logout and /x/../logout as well.
 */
export function pathForms(pathname: string): string[] {
  const forms = new Set([pathname]);
  let current = pathname;
  for (let i = 0; i < 3; i++) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      break;
    }
    if (decoded === current) break;
    forms.add((current = decoded));
  }
  const parts: string[] = [];
  for (const part of current.replace(/\\/g, "/").split("/").map((p) => p.replace(/;.*$/, ""))) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  forms.add(`/${parts.join("/")}`);
  return [...forms];
}

const has = (kinds: ReadonlySet<RequestKind>, ...wanted: RequestKind[]) => wanted.some((k) => kinds.has(k));

function matches(rule: RuleConfig, subject: Subject): boolean {
  const { match, then } = rule;
  const { classified, url } = subject;
  // Permission must hold for every reading of the path; a restriction applies if any reading matches.
  const paths = pathForms(url.pathname);
  const onPath = (re: RegExp) => (then === "allow" ? paths.every((p) => re.test(p)) : paths.some((p) => re.test(p)));
  if (match.writes !== undefined && match.writes !== has(classified.kinds, "write", "destructive")) return false;
  if (match.kind && !classified.kinds.has(match.kind)) return false;
  if (match.method && match.method.toUpperCase() !== subject.method.toUpperCase()) return false;
  if (match.host && match.host.toLowerCase() !== url.hostname) return false;
  if (match.path && !onPath(new RegExp(match.path, "i"))) return false;
  if (match.operation) {
    const re = new RegExp(match.operation, "i");
    const { operations } = classified;
    if (!operations.length || !(then === "allow" ? operations.every((o) => re.test(o)) : operations.some((o) => re.test(o)))) return false;
  }
  if (match.bodyField && ![match.bodyField].flat().some((f) => classified.fields.has(normaliseField(f)))) return false;
  // What cannot be read is allowed only by a rule that says so.
  if (then === "allow" && classified.kinds.has("opaque") && match.kind !== "opaque") return false;
  return true;
}

/** What a refused request is told. Phase C1 has no approvals, so "ask" refuses. */
export const reason = (d: Decision) => (d.action === "ask" ? `${d.rule} (needs a person's approval)` : d.rule);

/** The first matching rule wins. Without one, the request needs a person. */
export function decide(rules: readonly RuleConfig[], subject: Subject): Decision {
  const rule = rules.find((r) => matches(r, subject));
  if (rule) return { action: rule.then, rule: rule.name };
  return { action: "ask", rule: classifiedDefault(subject.classified) };
}

const classifiedDefault = (c: Classified) => (c.opaque ? `no rule allows ${c.opaque}` : "no rule matches");
