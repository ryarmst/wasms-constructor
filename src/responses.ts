// Finds leads in what an application answered. Works offline.
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { parse as parseYaml } from "yaml";
import { effectiveMethod } from "./classify.js";
import { chosenIn, withChosen } from "./dispatch.js";
import { generalise, pageTemplate, withoutAnchor, type NewLead } from "./leads.js";

type Element = DefaultTreeAdapterTypes.Element;
type Found = Omit<NewLead, "from" | "states"> & { how: "response" | "document" };

const METHODS = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);
const STATIC = /\.(m?js|css|map|png|jpe?g|gif|svg|ico|webp|avif|woff2?|ttf|eot|mp[34]|webm)$/i;

export interface Links {
  /** Addresses that a click would open. */
  links: string[];
  /** `chosen` has the fixed values of fields such as `action`, once for each button that has its own. */
  forms: Array<{ method: "GET" | "POST"; url: string; fields: string[]; asks?: string; chosen: string[][] }>;
  /** What sends another request than its address says, by a script of the page. */
  actions: Array<{ method: string; url: string; fields: string[]; asks?: string }>;
  /** Scripts that stand in the page, and those in attributes such as `onclick`. */
  scripts: string[];
  /** Addresses in attributes such as `data-url`, for a script to use. */
  named: string[];
}

/** Attributes with which libraries give a link a method: Rails and those after it, Turbo, Unpoly. */
const LINK_METHOD = ["data-method", "data-turbo-method", "up-method"];
/** htmx sends from any element. */
const HTMX = /^(?:data-)?hx-(get|post|put|patch|delete)$/;

type Form = Links["forms"][number];

/** What a form can choose: all of its hidden fields together, and one of its buttons, which replaces a field of its name. */
function choices(hidden: string[], buttons: string[]): string[][] {
  const named = (c: string) => c.split("=")[0]!;
  const fixed = [...Map.groupBy(hidden, named).values()].reduce<string[][]>((all, values) => all.flatMap((a) => values.map((v) => [...a, v])).slice(0, 40), [[]]);
  return buttons.length ? buttons.flatMap((b) => [...new Set(fixed.map((f) => [...f.filter((c) => named(c) !== named(b)), b].join("&")))].map((c) => c.split("&"))) : fixed;
}

export function readHtml(html: string, base: string): Links {
  const out: Links = { links: [], forms: [], actions: [], scripts: [], named: [] };
  const attribute = (e: Element, name: string) => e.attrs.find((a) => a.name === name)?.value;
  const resolve = (href: string | undefined) => {
    try {
      const url = withoutAnchor(new URL(href ?? "", base));
      return /^https?:$/.test(url.protocol) ? url.href : undefined;
    } catch {
      return undefined;
    }
  };
  /** The request of an element that a library handles, or nothing when it is an ordinary one. */
  const action = (e: Element): Links["actions"][number] | undefined => {
    const htmx = e.attrs.find((a) => HTMX.test(a.name));
    if (htmx) {
      const url = resolve(htmx.value);
      return url ? { method: HTMX.exec(htmx.name)![1]!.toUpperCase(), url, fields: [] } : undefined;
    }
    const by = LINK_METHOD.find((name) => attribute(e, name));
    const method = (by && attribute(e, by)!.toUpperCase()) || "GET";
    const remote = ["", "true"].includes(attribute(e, "data-remote") ?? "false");
    // With data-remote, other elements than links name their address in data-url.
    const address = e.tagName === "a" || e.tagName === "area" ? attribute(e, "href") : remote ? attribute(e, "data-url") : undefined;
    if (address === undefined || !METHODS.has(method.toLowerCase()) || (method === "GET" && e.tagName === "a")) return undefined;
    const url = resolve(address);
    if (!url) return undefined;
    const fields = [...new URLSearchParams(attribute(e, "data-params") ?? "").keys()];
    if (e.tagName !== "a" && attribute(e, "name")) fields.push(attribute(e, "name")!);
    // Without data-remote the script fills in a form, which can only send POST. With it, or with Turbo, the request has the method itself.
    return by === "data-method" && !remote && method !== "POST" && method !== "GET" ? { method: "POST", url, fields: ["_method", ...fields], asks: method } : { method, url, fields };
  };
  const hidden = new Map<Form, string[]>();
  const buttons = new Map<Form, string[]>();
  // A stack, because a page can nest its elements as deeply as it likes.
  const stack: Array<{ node: DefaultTreeAdapterTypes.Node; form?: Form }> = [{ node: parse(html) }];
  while (stack.length) {
    const { node, form: outer } = stack.pop()!;
    let form = outer;
    if ("tagName" in node) {
      const { tagName } = node;
      if (tagName === "base" && attribute(node, "href")) base = resolve(attribute(node, "href")) ?? base;
      const sends = action(node);
      if (sends) out.actions.push(sends);
      for (const a of node.attrs) if (/^data-/.test(a.name) && /^[\w./~-]+\?\S+$/.test(a.value)) out.named.push(resolve(a.value) ?? "");
      if (tagName === "script" && !attribute(node, "src") && /^$|module|(java|ecma)script/i.test(attribute(node, "type") ?? "")) out.scripts.push(node.childNodes.map((c) => ("value" in c ? c.value : "")).join(""));
      for (const a of node.attrs) if ((/^on[a-z]+$/.test(a.name) || (a.name === "href" && /^javascript:/i.test(a.value))) && a.value.includes("(")) out.scripts.push(a.value.replace(/^javascript:/i, ""));
      // A link that htmx loads into the page is a page of its own as well.
      if ((!sends || sends.method === "GET") && (tagName === "a" || tagName === "area") && attribute(node, "href")) out.links.push(resolve(attribute(node, "href")) ?? "");
      if ((tagName === "iframe" || tagName === "frame") && attribute(node, "src")) out.links.push(resolve(attribute(node, "src")) ?? "");
      if (tagName === "form") out.forms.push((form = { method: /^post$/i.test(attribute(node, "method") ?? "") ? "POST" : "GET", url: resolve(attribute(node, "action")) ?? base, fields: [], chosen: [[]] }));
      if (form && /^(input|select|textarea|button)$/.test(tagName) && attribute(node, "name")) {
        const name = attribute(node, "name")!;
        const type = attribute(node, "type") ?? (tagName === "button" ? "submit" : "text");
        form.fields.push(name);
        const [own] = chosenIn([[name, attribute(node, "value") ?? ""]]);
        if (own && /^hidden$/i.test(type)) hidden.set(form, [...(hidden.get(form) ?? []), own]);
        if (own && /^submit$/i.test(type)) buttons.set(form, [...(buttons.get(form) ?? []), own]);
        if (attribute(node, "name") === "_method" && form.method === "POST") form.asks = (attribute(node, "value") ?? "").toUpperCase();
      }
    }
    const below = "childNodes" in node ? node.childNodes : [];
    for (let i = below.length - 1; i >= 0; i--) stack.push({ node: below[i]!, ...(form ? { form } : {}) });
  }
  for (const form of out.forms) form.chosen = choices(hidden.get(form) ?? [], buttons.get(form) ?? []);
  out.links = [...new Set(out.links.filter(Boolean))];
  return out;
}

const page = (url: string, how: Found["how"]): Found => {
  const u = new URL(url);
  return { kind: "page", method: "GET", url: withChosen(pageTemplate(u), chosenIn(u.searchParams)), example: url, query: [...new Set(u.searchParams.keys())], how };
};

interface OpenApi {
  servers?: Array<{ url?: string }>;
  basePath?: string;
  paths?: Record<string, Record<string, unknown>>;
}

function openApi(doc: OpenApi, base: string): Found[] {
  const server = new URL(doc.servers?.[0]?.url ?? doc.basePath ?? "/", base).href.replace(/\/$/, "");
  const ref = (x: unknown): Record<string, unknown> => {
    const target = (x as { $ref?: unknown })?.$ref;
    if (typeof target !== "string" || !target.startsWith("#/")) return (x ?? {}) as Record<string, unknown>;
    return (target.slice(2).split("/").reduce<unknown>((o, k) => (o as Record<string, unknown>)?.[k.replace(/~1/g, "/").replace(/~0/g, "~")], doc) ?? {}) as Record<string, unknown>;
  };
  return Object.entries(doc.paths ?? {}).flatMap(([path, item]) =>
    Object.entries(item ?? {}).filter(([m]) => METHODS.has(m)).map(([method, o]): Found => {
      const operation = o as { parameters?: unknown[]; requestBody?: unknown };
      const parameters = [...((item.parameters as unknown[]) ?? []), ...(operation.parameters ?? [])].map(ref);
      const content = Object.values((ref(operation.requestBody).content as Record<string, { schema?: unknown }>) ?? {})[0];
      const schema = ref(content?.schema ?? parameters.find((p) => p.in === "body")?.schema);
      return {
        kind: "request",
        method: method.toUpperCase(),
        url: server + path,
        query: parameters.filter((p) => p.in === "query").map((p) => String(p.name)),
        body: [...Object.keys((schema.properties as object) ?? {}), ...parameters.filter((p) => p.in === "formData").map((p) => String(p.name))],
        how: "document",
      };
    }),
  );
}

function introspection(schema: { types?: Array<{ name: string; fields?: Array<{ name: string }> }>; queryType?: { name: string }; mutationType?: { name: string } }, url: string): Found[] {
  return (["queryType", "mutationType"] as const).flatMap((t) => (schema.types?.find((x) => x.name === schema[t]?.name)?.fields ?? []).map((f): Found => ({ kind: "operation", method: "POST", url, operation: f.name, how: "document" })));
}

/** Strings in a JSON answer that are addresses. */
function jsonPaths(value: unknown, base: string): string[] {
  const found: string[] = [];
  const stack = [value];
  while (stack.length && found.length < 200) {
    const v = stack.pop();
    if (typeof v === "string") {
      if (v.length < 500 && (/^\/[A-Za-z][\w.~-]*(\/[\w.~%-]+)+(\?\S*)?$/.test(v) || /^https?:\/\/\S+$/.test(v))) found.push(new URL(v, base).href);
    } else if (v && typeof v === "object") stack.push(...Object.values(v));
  }
  return found;
}

const HTML = /<(form|a|button|input|script|div|table|ul|span)\b[^>]*>/i;

/** HTML and scripts that stand in JSON, as applications answer that build their dialogs on the server. */
function inJson(value: unknown): { html: string[]; scripts: string[] } {
  const out = { html: [] as string[], scripts: [] as string[] };
  const stack: Array<[string, unknown]> = [["", value]];
  while (stack.length && out.html.length + out.scripts.length < 200) {
    const [name, v] = stack.pop()!;
    if (typeof v === "string") {
      if (HTML.test(v)) out.html.push(v);
      else if (/script|(^|[_-])js$/i.test(name) && v.includes("(")) out.scripts.push(v);
    } else if (v && typeof v === "object") stack.push(...Object.entries(v).map(([k, x]): [string, unknown] => [Array.isArray(v) ? name : k, x]));
  }
  return out;
}

/** The scripts that an answer holds itself. Those with an address of their own are not among them. */
export function inlineScripts(url: string, type: string, text: string): string[] {
  if (/html/i.test(type)) return readHtml(text, url).scripts;
  if (!/json/i.test(type) || text.length > 10_000_000 || !/<|script/i.test(text)) return [];
  try {
    const { html, scripts } = inJson(JSON.parse(text));
    return [...scripts, ...html.flatMap((h) => readHtml(h, url).scripts)];
  } catch {
    return [];
  }
}

export function readResponse(url: string, type: string, text: string, isTarget: (url: URL) => boolean): Found[] {
  const inScope = (href: string) => {
    try {
      const u = new URL(href);
      return isTarget(u) && !STATIC.test(u.pathname);
    } catch {
      return false;
    }
  };
  const { pathname, origin } = new URL(url);
  if (/html/i.test(type)) {
    const { links, forms, actions, named } = readHtml(text, url);
    const request = (f: Links["actions"][number], chosen: string[] = []): Found => {
      const u = new URL(f.url);
      const method = effectiveMethod({ methods: [f.method, f.asks ?? ""] });
      const inAddress = [...new Set(u.searchParams.keys())];
      return { kind: "request", method, ...(method === f.method ? {} : { sentAs: "POST" as const }), url: withChosen(`${u.origin}${generalise(u.pathname)}`, [...new Set([...chosenIn(u.searchParams), ...chosen])].sort()), ...(method === "GET" ? { query: [...inAddress, ...f.fields] } : { query: inAddress, body: f.fields }), how: "response" };
    };
    return [
      ...links.filter(inScope).map((l) => page(l, "response")),
      // Only where the address says what it is for. What a script does with it is not known.
      ...[...new Set(named)].filter((l) => l && inScope(l) && chosenIn(new URL(l).searchParams).length).map((l): Found => ({ kind: "path", url: withChosen(pageTemplate(new URL(l)), chosenIn(new URL(l).searchParams)), example: l, how: "response" })),
      ...forms.filter((f) => inScope(f.url)).flatMap((f) => f.chosen.map((c) => request(f, c))),
      // One address shows how the parameters are filled in.
      ...actions.filter((a) => inScope(a.url)).map((a): Found => ({ ...request(a), example: a.url })),
    ];
  }
  if (pathname === "/robots.txt" && /text\/plain/i.test(type)) return [...text.matchAll(/^\s*(?:dis)?allow:\s*(\/[^\s*$#]*)/gim)].map((m) => new URL(m[1]!, origin).href).filter((h) => inScope(h) && new URL(h).pathname !== "/").map((h) => page(h, "document"));
  if (/xml/i.test(type) || /^\s*<\?xml/.test(text)) {
    if (/<(\w+:)?definitions\b/.test(text)) {
      const address = /<(?:\w+:)?address\b[^>]*\blocation="([^"]+)"/.exec(text)?.[1] ?? url;
      const operations = new Set([...text.matchAll(/<(?:\w+:)?operation\b[^>]*\bname="([^"]+)"/g)].map((m) => m[1]!));
      return inScope(address) ? [...operations].map((o): Found => ({ kind: "operation", method: "POST", url: address, operation: o, how: "document", note: "SOAP operation" })) : [];
    }
    return [...text.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) => m[1]!.replace(/&amp;/g, "&")).filter(inScope).slice(0, 500).map((h) => page(h, "document"));
  }
  if (!/json|yaml/i.test(type) || text.length > 10_000_000) return [];
  let value: unknown;
  try {
    value = /yaml/i.test(type) ? parseYaml(text, { maxAliasCount: 100 }) : JSON.parse(text);
  } catch {
    return [];
  }
  if (!value || typeof value !== "object") return [];
  const doc = value as OpenApi & { openapi?: unknown; swagger?: unknown; data?: { __schema?: object } };
  if ((doc.openapi || doc.swagger) && doc.paths) return openApi(doc, url).filter((f) => inScope(f.url.replace(/[{}]/g, "")));
  if (doc.data?.__schema) return introspection(doc.data.__schema, url);
  const paths = jsonPaths(value, url).filter(inScope).map((h): Found => {
    const u = new URL(h);
    return { kind: "path", url: `${u.origin}${generalise(u.pathname)}`, example: h, how: "response" };
  });
  return [...paths, ...inJson(value).html.flatMap((h) => readResponse(url, "text/html", h, isTarget))];
}
