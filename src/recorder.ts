import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type Headers = Array<{ name: string; value: string }>;

export interface Exchange {
  id: string;
  state: string;
  /** agent, sign-in or page: what made the request. */
  by: string;
  /** How it was found, such as "browser_click" or "send_request". */
  how: string;
  started: number;
  method: string;
  url: string;
  requestHeaders: Headers;
  requestBody?: Buffer;
  response?: { status: number; statusText: string; headers: Headers; body?: Buffer; omitted?: string; ended: number };
}

/** A request as the browser's debugging protocol reported it. */
export interface Initiator {
  method: string;
  url: string;
  at: number;
  type: string;
  frames: Array<{ url: string; function: string; line: number; column: number }>;
}

const headerValue = (headers: Headers, name: string) => headers.find((h) => h.name.toLowerCase() === name)?.value ?? "";
const isText = (mime: string, body: Buffer) => /^text\/|json|xml|javascript|x-www-form-urlencoded|graphql/i.test(mime) || (!body.includes(0) && !/^(image|font|audio|video)\/|octet-stream/i.test(mime) && Buffer.from(body.toString("utf8")).equals(body));
export const isScript = (mime: string) => /^(text|application)\/(x-)?(java|ecma)script\b/i.test(mime);

/** The run folder: the log, HAR files with their context, and scripts. */
export class Recorder {
  private readonly pending = new Map<string, Exchange>();
  private finished: Exchange[] = [];
  private readonly initiators = new Map<string, Initiator[]>();
  private saves: number;
  /** One line for each finished exchange, for telling the agent what its action caused. */
  readonly recent: Array<{ state: string; at: number; line: string }> = [];

  constructor(readonly folder: string) {
    for (const dir of [folder, join(folder, "scripts")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    // The folder is kept over a restart, so numbering goes on from the last file.
    this.saves = Math.max(0, ...readdirSync(folder).map((f) => Number(/^(\d+)-.*\.har$/.exec(f)?.[1] ?? 0)));
  }

  log(type: string, data: Record<string, unknown>) {
    appendFileSync(join(this.folder, "log.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), type, ...data })}\n`, { mode: 0o600 });
  }

  begin(exchange: Exchange) {
    this.pending.set(exchange.id, exchange);
  }

  end(id: string, response: NonNullable<Exchange["response"]>) {
    const exchange = this.pending.get(id);
    if (!exchange) return;
    this.pending.delete(id);
    this.finished.push({ ...exchange, response });
    if (!/^(script|style|image|font)$/.test(headerValue(exchange.requestHeaders, "sec-fetch-dest"))) {
      const url = new URL(exchange.url);
      this.recent.push({ state: exchange.state, at: exchange.started, line: `${exchange.method} ${url.pathname}${url.search} ${response.status}` });
      if (this.recent.length > 500) this.recent.shift();
    }
  }

  abort(id: string) {
    this.pending.delete(id);
  }

  initiator(state: string, initiator: Initiator) {
    const list = this.initiators.get(state) ?? [];
    list.push(initiator);
    if (list.length > 5000) list.shift();
    this.initiators.set(state, list);
  }

  script(state: string, url: string, body: Buffer) {
    const hash = createHash("sha256").update(body).digest("hex");
    const file = join(this.folder, "scripts", `${hash}.js`);
    if (!existsSync(file)) writeFileSync(file, body, { mode: 0o600 });
    appendFileSync(join(this.folder, "scripts", "index.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), hash: `sha256:${hash}`, url, state, size: body.length })}\n`, { mode: 0o600 });
  }

  unsaved(state?: string): { finished: number; open: number } {
    const of = (e: Exchange) => !state || e.state === state;
    return { finished: this.finished.filter(of).length, open: [...this.pending.values()].filter(of).length };
  }

  /** Writes what has finished since the last save: one HAR file and one context file per State. */
  save(state?: string): Array<{ state: string; har: string; context: string; entries: number; summary: string[] }> {
    const taken = this.finished.filter((e) => !state || e.state === state).sort((a, b) => a.started - b.started);
    this.finished = this.finished.filter((e) => !taken.includes(e));
    if (!taken.length) return [];
    const number = String(++this.saves).padStart(3, "0");
    return [...Map.groupBy(taken, (e) => e.state)].map(([name, exchanges]) => {
      const base = join(this.folder, `${number}-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`);
      const har = { log: { version: "1.2", creator: { name: "wasms-constructor", version: "0.1.0" }, entries: exchanges.map(harEntry) } };
      writeFileSync(`${base}.har`, JSON.stringify(har), { mode: 0o600 });
      const context = exchanges.map((e, entry) => ({ entry, id: e.id, state: e.state, by: e.by, how: e.how, ...this.takeInitiator(e) }));
      writeFileSync(`${base}.context.jsonl`, `${context.map((c) => JSON.stringify(c)).join("\n")}\n`, { mode: 0o600 });
      const counts = Map.groupBy(exchanges, (e) => `${e.method} ${new URL(e.url).origin}${new URL(e.url).pathname} ${e.response!.status}`);
      this.log("save", { state: name, har: `${base}.har`, entries: exchanges.length });
      return { state: name, har: `${base}.har`, context: `${base}.context.jsonl`, entries: exchanges.length, summary: [...counts].map(([k, v]) => (v.length > 1 ? `${k} (${v.length} times)` : k)) };
    });
  }

  /** The browser's report of the same request: same method and URL, closest in time. */
  private takeInitiator(e: Exchange): { script?: Initiator["frames"]; resource?: string } {
    const list = this.initiators.get(e.state) ?? [];
    let best = -1;
    for (const [i, c] of list.entries()) {
      if (c.method !== e.method || c.url !== e.url || Math.abs(c.at - e.started) > 10_000) continue;
      if (best < 0 || Math.abs(c.at - e.started) < Math.abs(list[best]!.at - e.started)) best = i;
    }
    if (best < 0) return {};
    const [found] = list.splice(best, 1);
    return { resource: found!.type, ...(found!.frames.length ? { script: found!.frames } : {}) };
  }
}

function harEntry(e: Exchange) {
  const response = e.response!;
  const requestType = headerValue(e.requestHeaders, "content-type");
  const mimeType = headerValue(response.headers, "content-type") || "x-unknown";
  const content = (body: Buffer, mime: string) => (isText(mime, body) ? { text: body.toString("utf8") } : { text: body.toString("base64"), encoding: "base64" });
  const cookies = (headers: string[]) => headers.flatMap((h) => h.split(/;\s*/)).filter((c) => c.includes("=")).map((c) => ({ name: c.slice(0, c.indexOf("=")), value: c.slice(c.indexOf("=") + 1) }));
  const time = Math.max(0, response.ended - e.started);
  return {
    startedDateTime: new Date(e.started).toISOString(),
    time,
    request: {
      method: e.method,
      url: e.url,
      httpVersion: "HTTP/1.1",
      headers: e.requestHeaders,
      cookies: cookies(e.requestHeaders.filter((h) => h.name.toLowerCase() === "cookie").map((h) => h.value)),
      queryString: [...new URL(e.url).searchParams].map(([name, value]) => ({ name, value })),
      headersSize: -1,
      bodySize: e.requestBody?.length ?? 0,
      ...(e.requestBody?.length ? { postData: { mimeType: requestType, ...content(e.requestBody, requestType) } } : {}),
    },
    response: {
      status: response.status,
      statusText: response.statusText,
      httpVersion: "HTTP/1.1",
      headers: response.headers,
      cookies: cookies(response.headers.filter((h) => h.name.toLowerCase() === "set-cookie").map((h) => h.value.split(";")[0]!)),
      content: { size: response.body?.length ?? 0, mimeType, ...(response.body?.length ? content(response.body, mimeType) : {}), ...(response.omitted ? { comment: response.omitted } : {}) },
      redirectURL: headerValue(response.headers, "location"),
      headersSize: -1,
      bodySize: response.body?.length ?? 0,
    },
    cache: {},
    timings: { send: 0, wait: time, receive: 0 },
  };
}
