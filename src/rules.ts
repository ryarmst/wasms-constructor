import { namesOf, normaliseField, type Classified, type RequestKind } from "./classify.js";
import type { RuleConfig } from "./config.js";

export interface Decision {
  action: "allow" | "ask" | "refuse";
  /** The rule's name, or what decided when no rule did. */
  rule: string;
  /** What decided. Only a rule can give way to a sign-in or to a person's approval. */
  layer: "scope" | "model" | "rules";
}

export interface Subject {
  method: string;
  url: URL;
  classified: Classified;
}

/** Decodes what can be decoded. One malformed escape must not hide the rest of a path. */
export const decode = (path: string) =>
  path.replace(/(%[0-9a-f]{2})+/gi, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return Buffer.from(run.replaceAll("%", ""), "hex").toString("latin1");
    }
  });

/**
 * The ways a server may read a path. A rule about /logout has to hold for
 * /%6cogout, //logout and /x/../logout as well.
 *
 * A restriction applies when any of `all` matches. A permission needs every one of
 * `permitted`, which leaves out the path without its last slash.
 */
export function pathForms(pathname: string): { all: string[]; permitted: string[] } {
  const forms = new Set([pathname]);
  let current = pathname;
  for (let i = 0; i < 3; i++) {
    const decoded = decode(current);
    if (decoded === current) break;
    forms.add((current = decoded));
  }
  const permitted = [...forms];
  const all = [...forms];
  // A server may decode once and then resolve, so each form is resolved, not only the last.
  for (const form of forms) {
    const parts: string[] = [];
    for (const part of form.replace(/\\/g, "/").split("/").map((p) => p.replace(/;.*$/, ""))) {
      if (part === "..") parts.pop();
      else if (part && part !== ".") parts.push(part);
    }
    const clean = `/${parts.join("/")}`;
    const same = parts.length && /[/\\]$/.test(form) ? `${clean}/` : clean;
    permitted.push(same);
    all.push(same, clean);
  }
  return { all: [...new Set(all)], permitted: [...new Set(permitted)] };
}

export const portOf = (url: URL) => Number(url.port || (/^(https|wss):$/.test(url.protocol) ? 443 : 80));

const has = (kinds: ReadonlySet<RequestKind>, ...wanted: RequestKind[]) => wanted.some((k) => kinds.has(k));

function matches(rule: RuleConfig, subject: Subject): boolean {
  const { match, then } = rule;
  const { classified, url } = subject;
  // Permission must hold for every reading of the path; a restriction applies if any reading matches.
  const paths = pathForms(url.pathname);
  const onPath = (re: RegExp) => (then === "allow" ? paths.permitted.every((p) => re.test(p)) : paths.all.some((p) => re.test(p)));
  if (match.writes !== undefined && match.writes !== has(classified.kinds, "write", "destructive")) return false;
  if (match.kind && !classified.kinds.has(match.kind)) return false;
  if (match.signOut !== undefined && match.signOut !== !!classified.signsOut) return false;
  if (match.identityChange !== undefined && match.identityChange !== !!classified.identity) return false;
  if (match.method && match.method.toUpperCase() !== subject.method.toUpperCase()) return false;
  if (match.host && match.host.toLowerCase() !== url.hostname) return false;
  if (match.port && match.port !== portOf(url)) return false;
  if (match.path && !onPath(new RegExp(match.path, "i"))) return false;
  if (match.operation) {
    const re = new RegExp(match.operation, "i");
    const operations = namesOf(classified);
    if (!operations.length || !(then === "allow" ? operations.every((o) => re.test(o)) : operations.some((o) => re.test(o)))) return false;
  }
  if (match.bodyField && ![match.bodyField].flat().some((f) => classified.fields.has(normaliseField(f)))) return false;
  // Allowing writes of a kind does not allow one that also deletes, such as a POST that asks for a DELETE.
  if (then === "allow" && match.kind === "write" && classified.kinds.has("destructive")) return false;
  // What cannot be read is allowed only by a rule that says so.
  if (then === "allow" && classified.kinds.has("opaque") && match.kind !== "opaque") return false;
  return true;
}

/** The first matching rule wins. Without one, the request needs a person. */
export function decide(rules: readonly RuleConfig[], subject: Subject): Decision {
  const rule = rules.find((r) => matches(r, subject));
  if (rule) return { action: rule.then, rule: rule.name, layer: "rules" };
  return { action: "ask", rule: classifiedDefault(subject.classified), layer: "rules" };
}

const classifiedDefault = (c: Classified) => (c.opaque ? `no rule allows ${c.opaque}` : "no rule matches");
