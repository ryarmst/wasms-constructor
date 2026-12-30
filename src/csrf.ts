// Tokens against cross-site request forgery: where an application hands them out, and how a request sends one back.
import { normaliseField } from "./classify.js";
import type { Exchange } from "./recorder.js";

/** What a page gives a client to send back with a write. */
export interface PageToken {
  value: string;
  /** The form field that carries it. */
  field: string;
  /** The header that carries it, for requests without a form. */
  header: string;
  /** Matches the token in a page, with the value as its group. */
  regex: string;
}

/** Fields of the common frameworks, and the headers that they read instead. */
const HEADERS: Record<string, string> = {
  authenticity_token: "X-CSRF-Token",
  csrfmiddlewaretoken: "X-CSRFToken",
  csrf_token: "X-CSRFToken",
  __RequestVerificationToken: "RequestVerificationToken",
};
const FIELD = /^(authenticity_token|_token|[_-]*[xc]srf[\w-]*|__RequestVerificationToken)$/i;
const NAMES = /^x?(csrf|xsrf|authenticitytoken|requestverificationtoken)/;

export const isTokenName = (name: string) => name === "_token" || NAMES.test(normaliseField(name).replace(/^x(?!srf)/, ""));

const attribute = (tag: string, name: string) => {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i").exec(tag);
  return (m?.[1] ?? m?.[2] ?? m?.[3])?.replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCharCode(Number.parseInt(n, 16))).replace(/&quot;/g, '"').replace(/&amp;/g, "&");
};
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Matches the token in a page, with its value as the group, whichever of the two attributes comes first. */
const finds = (tag: string, attr: "content" | "value") => {
  // As the page writes them, since the pattern tells capitals apart.
  const [name, value] = [/\s(name)\s*=/i.exec(tag)!, (attr === "content" ? /\s(content)\s*=/i : /\s(value)\s*=/i).exec(tag)!];
  const n = `${name[1]}\\s*=\\s*["']?${escape(attribute(tag, "name")!)}(?=["'\\s/>])`;
  const v = `${value[1]}\\s*=\\s*["']?([^"'\\s>]+)`;
  return name.index < value.index ? `${n}[^>]*?\\s${v}` : `${v}["']?[^>]*?\\s${n}`;
};

/** The token of a page: that of its `meta` element, which holds for all of it, or that of its first form with one. */
export function pageToken(html: string): PageToken | undefined {
  const meta = new Map<string, string>();
  const tags = new Map<string, string>();
  let input: { name: string; value: string; tag: string } | undefined;
  for (const [tag, kind] of html.matchAll(/<(meta|input)\b[^>]*>/gi)) {
    const name = attribute(tag, "name");
    if (!name) continue;
    if (kind!.toLowerCase() === "meta") {
      const content = attribute(tag, "content");
      if (!content || !/^[_-]*[xc]srf/i.test(name)) continue;
      meta.set(name.toLowerCase().replace(/^_/, ""), content);
      tags.set(name.toLowerCase().replace(/^_/, ""), tag);
    } else if (!input && FIELD.test(name) && /^hidden$/i.test(attribute(tag, "type") ?? "")) {
      const value = attribute(tag, "value");
      if (value) input = { name, value, tag };
    }
  }
  const [name, value] = [...meta].find(([n]) => /^(csrf|xsrf)([-_]?token)?$/.test(n)) ?? [];
  if (name && value) {
    // Rails names the field in csrf-param, and Spring in _csrf_parameter and _csrf_header.
    const field = meta.get("csrf-param") ?? meta.get("csrf_parameter") ?? input?.name ?? "_token";
    return { value, field, header: meta.get("csrf_header") ?? HEADERS[field] ?? "X-CSRF-Token", regex: finds(tags.get(name)!, "content") };
  }
  return input && { value: input.value, field: input.name, header: HEADERS[input.name] ?? "X-CSRF-Token", regex: finds(input.tag, "value") };
}

/** The header in which a client repeats a cookie, when its name says that it is there for that. */
export function cookieHeader(cookie: string): string | undefined {
  if (/^(__(Host|Secure)-)?xsrf-token$/i.test(cookie)) return "X-XSRF-TOKEN";
  if (/^csrftoken$/i.test(cookie)) return "X-CSRFToken";
  return /^(__(Host|Secure)-)?(x-)?csrf[-_]token$/i.test(cookie) ? "X-CSRF-Token" : undefined;
}

const decoded = (value: string) => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

export interface Outgoing {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body?: string | undefined;
}

/** Whether a request brings a token of its own, in a header, its address or its body. */
export function hasToken({ url, headers, body = "" }: Outgoing): boolean {
  if ([...Object.keys(headers), ...url.searchParams.keys()].some(isTokenName)) return true;
  const names = [...body.matchAll(/(?:^|[&?])([^=&]+)=|\bname="([^"]+)"|"([\w-]+)"\s*:/g)].map((m) => decoded(m[1] ?? m[2] ?? m[3]!));
  return names.some(isTokenName);
}

/** Adds the tokens to a write as a page of the application would, and says what was added. */
export function addToken(request: Outgoing, page: PageToken | undefined, cookies: Array<{ name: string; value: string }>): { headers: Record<string, string>; body?: string | undefined; added: string[] } {
  const headers = { ...request.headers };
  let { body } = request;
  const added: string[] = [];
  const type = Object.entries(headers).find(([n]) => n.toLowerCase() === "content-type")?.[1] ?? "";
  if (page) {
    headers[page.header] = page.value;
    added.push(`header ${page.header}`);
    if (body && /^application\/x-www-form-urlencoded/i.test(type)) {
      body += `&${new URLSearchParams([[page.field, page.value]])}`;
      added.push(`field ${page.field}`);
    }
  }
  for (const { name, value } of cookies) {
    const header = cookieHeader(name);
    if (!header || headers[header]) continue;
    headers[header] = decoded(value);
    added.push(`header ${header} from the cookie ${name}`);
  }
  return { headers, body, added };
}

/** The lines of a multipart body end with CRLF, which is easy to forget. What a part holds is left as it is. */
export function crlf(body: string, boundary: string): string {
  const mark = `--${boundary}`;
  const parts = body.split(new RegExp(`(?:^|\\r?\\n)${escape(mark)}(?=--|\\r?\\n)`));
  const bare = /(^|[^\r])\n/;
  const heads = parts.slice(1).map((part) => /^\r?\n[\s\S]*?(\r?\n\r?\n|$)/.exec(part)?.[0] ?? "");
  if (!new RegExp(`${bare.source}${escape(mark)}`).test(body) && !heads.some((h) => bare.test(h))) return body;
  return parts
    .map((part, i) => {
      if (i === 0) return part;
      if (part.startsWith("--")) return `${i === 1 && !parts[0] ? "" : "\r\n"}${mark}--\r\n`;
      const [, head = "", gap = "", content = ""] = /^\r?\n([\s\S]*?)(\r?\n\r?\n|$)([\s\S]*)$/.exec(part) ?? [];
      return `${i === 1 && !parts[0] ? "" : "\r\n"}${mark}\r\n${head.replace(/\r?\n/g, "\r\n")}${gap && "\r\n\r\n"}${content}`;
    })
    .join("");
}

/** How an application protects its writes, as the traffic shows it, in the terms of a WASMS Auth Scheme. */
export interface CsrfFacts {
  /** For `companionTokens`. */
  tokens: Array<{ name: string; issuedIn: { location: "body"; regex: string } | { location: "cookie"; name: string }; sendAs: Array<{ location: "header" | "body"; name: string }>; seenOn: string }>;
  /** Writes that were sent without a token, and what they got. */
  without: Array<{ request: string; status: number }>;
  /** `SameSite` of the cookies that the application set. */
  sameSite: Record<string, string>;
}

export function csrfFacts(exchanges: Exchange[], isWrite: (e: Exchange) => boolean): CsrfFacts {
  const facts: CsrfFacts = { tokens: [], without: [], sameSite: {} };
  const token = (t: CsrfFacts["tokens"][number]) => void (facts.tokens.some((k) => k.name === t.name) || facts.tokens.push(t));
  for (const e of exchanges) {
    const type = e.response?.headers.find((h) => h.name.toLowerCase() === "content-type")?.value ?? "";
    const at = `${e.method} ${new URL(e.url).pathname}`;
    const page = /html/i.test(type) && e.response?.body ? pageToken(e.response.body.toString("utf8")) : undefined;
    if (page) token({ name: page.field, issuedIn: { location: "body", regex: page.regex }, sendAs: [{ location: "body", name: page.field }, { location: "header", name: page.header }], seenOn: at });
    for (const h of e.response?.headers ?? []) {
      if (h.name.toLowerCase() !== "set-cookie") continue;
      const name = h.value.slice(0, h.value.indexOf("="));
      facts.sameSite[name] = /;\s*samesite=(\w+)/i.exec(h.value)?.[1] ?? "not set";
      const header = cookieHeader(name);
      if (header) token({ name, issuedIn: { location: "cookie", name }, sendAs: [{ location: "header", name: header }], seenOn: at });
    }
    if (!e.response || facts.without.length >= 50 || !isWrite(e)) continue;
    if (!hasToken({ method: e.method, url: new URL(e.url), headers: Object.fromEntries(e.requestHeaders.map((h) => [h.name, h.value])), body: e.requestBody?.toString("utf8") })) facts.without.push({ request: at, status: e.response.status });
  }
  return facts;
}
