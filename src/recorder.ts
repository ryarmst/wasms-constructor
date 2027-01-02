import { createHash } from "node:crypto";
import { appendFileSync, closeSync, copyFileSync, existsSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { isStatic } from "./cache.js";

type Headers = Array<{ name: string; value: string }>;

export interface Exchange {
  id: string;
  state: string;
  /** agent, sign-in, page, or person for a page that a person has in a window: what made the request. */
  by: string;
  /** How it was found, such as "browser_click" or "send_request". */
  how: string;
  started: number;
  method: string;
  url: string;
  requestHeaders: Headers;
  requestBody?: Buffer;
  /** The hash of the scope it was sent under. */
  scope?: string;
  response?: { status: number; statusText: string; headers: Headers; body?: Buffer; omitted?: string; ended: number };
  /** What a WebSocket carried since the last save, when this is the request that opened it. */
  messages?: SocketMessage[];
  /** How many more there were than are kept. */
  notKept?: number;
}

export interface SocketMessage {
  from: "client" | "server";
  at: number;
  binary: boolean;
  data: Buffer;
  /** The whole size, when `data` is only the beginning. */
  size?: number;
}

/** How much of one message is kept, and how many messages and bytes of one connection between two saves. */
const MESSAGE_KEPT = 64 * 1024;
const MESSAGES_KEPT = 2000;
const SOCKET_KEPT = 4 * 1024 * 1024;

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

/** Where `wasms mcp --captures` may read. It holds the HAR files and their context, and nothing else of the run folder. */
export const capturesFolder = (runFolder: string) => join(runFolder, "captures");

/**
 * Puts the saved HAR files and their context into the captures folder, as links where the file system allows them.
 * The run folder itself also holds tokens and sessions, so a program that reads files by name never gets it.
 */
export function shareCaptures(runFolder: string): string {
  const folder = capturesFolder(runFolder);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(runFolder)) {
    if (!/^\d+-.*\.(har|context\.jsonl)$/.test(name) || existsSync(join(folder, name))) continue;
    try {
      linkSync(join(runFolder, name), join(folder, name));
    } catch {
      copyFileSync(join(runFolder, name), join(folder, name));
    }
  }
  return folder;
}

/** The run folder: the log, HAR files with their context, and scripts. */
export class Recorder {
  private readonly pending = new Map<string, Exchange>();
  private finished: Exchange[] = [];
  /** Open connections, and closed ones with messages that are not saved. */
  private readonly sockets = new Map<string, { exchange: Exchange; messages: SocketMessage[]; bytes: number; notKept: number; saved: boolean; open: boolean }>();
  private readonly initiators = new Map<string, Initiator[]>();
  private saves: number;
  /** One line for each finished exchange, for telling the agent what its action caused. */
  readonly recent: Array<{ state: string; by: string; at: number; line: string; isPage: boolean }> = [];

  /** The hash of the scope under which everything is sent. */
  scope = "";

  /** Called for each line of the log. */
  onLog: (entry: Record<string, unknown>) => void = () => {};

  /** Called for each finished exchange. */
  onExchange: (e: Exchange) => void = () => {};

  constructor(readonly folder: string, private readonly mostInFile = 64 * 1024 * 1024) {
    for (const dir of [folder, join(folder, "scripts")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    // The folder is kept over a restart, so numbering goes on from the last file.
    this.saves = Math.max(0, ...readdirSync(folder).map((f) => Number(/^(\d+)-.*\.har$/.exec(f)?.[1] ?? 0)));
    // From the start, so that `wasms mcp --captures` can be started before anything is recorded. Captures of an earlier start are in it again.
    shareCaptures(folder);
  }

  log(type: string, data: Record<string, unknown>) {
    const entry = { at: new Date().toISOString(), type, scope: this.scope, ...data };
    appendFileSync(join(this.folder, "log.jsonl"), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    this.onLog(entry);
  }

  begin(exchange: Exchange) {
    this.pending.set(exchange.id, { ...exchange, scope: this.scope });
  }

  end(id: string, response: NonNullable<Exchange["response"]>) {
    const exchange = this.pending.get(id);
    if (!exchange) return;
    this.pending.delete(id);
    this.finished.push({ ...exchange, response });
    this.onExchange({ ...exchange, response });
    // Files that a page loads or fetches ahead say nothing about what it does, and a report has room for 60 lines.
    const url = new URL(exchange.url);
    const destination = headerValue(exchange.requestHeaders, "sec-fetch-dest");
    // Only a file, as for the limits: a request to the application that was fetched ahead was still sent, and its answer counts.
    const aheadFile = /\bprefetch\b/i.test(headerValue(exchange.requestHeaders, "sec-purpose")) && isStatic(url, exchange.method, destination, true);
    if (!/^(script|style|image|font)$/.test(destination) && !aheadFile) {
      this.recent.push({ state: exchange.state, by: exchange.by, at: exchange.started, line: `${exchange.method} ${url.pathname}${url.search} ${response.status}`, isPage: /^(document|iframe|frame)$/.test(headerValue(exchange.requestHeaders, "sec-fetch-dest")) });
      if (this.recent.length > 500) this.recent.shift();
    }
  }

  abort(id: string) {
    this.pending.delete(id);
  }

  /** A WebSocket that the server accepted. Its messages follow, and it may stay open over several saves. */
  socketOpened(exchange: Exchange) {
    const kept = { ...exchange, scope: this.scope };
    this.sockets.set(exchange.id, { exchange: kept, messages: [], bytes: 0, notKept: 0, saved: false, open: true });
    this.onExchange(kept);
  }

  socketMessage(id: string, from: SocketMessage["from"], data: Buffer, binary: boolean) {
    const socket = this.sockets.get(id);
    if (!socket) return;
    if (socket.messages.length >= MESSAGES_KEPT || socket.bytes + Math.min(data.length, MESSAGE_KEPT) > SOCKET_KEPT) return void socket.notKept++;
    socket.bytes += Math.min(data.length, MESSAGE_KEPT);
    // A copy, since what is received can be a part of a larger buffer.
    socket.messages.push({ from, at: Date.now(), binary, data: Buffer.from(data.subarray(0, MESSAGE_KEPT)), ...(data.length > MESSAGE_KEPT ? { size: data.length } : {}) });
  }

  socketClosed(id: string) {
    const socket = this.sockets.get(id);
    if (!socket) return;
    socket.open = false;
    if (socket.saved && !socket.messages.length) this.sockets.delete(id);
  }

  private unsavedSockets(state?: string) {
    return [...this.sockets.values()].filter((s) => (!s.saved || s.messages.length > 0) && (!state || s.exchange.state === state));
  }

  /** The connections with what they carried since the last save. Those that are open go on. */
  private takeSockets(state?: string): Exchange[] {
    return this.unsavedSockets(state).map((s) => {
      const taken = { ...s.exchange, messages: s.messages, ...(s.notKept ? { notKept: s.notKept } : {}) };
      Object.assign(s, { messages: [], bytes: 0, notKept: 0, saved: true });
      if (!s.open) this.sockets.delete(s.exchange.id);
      return taken;
    });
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

  /** Every script by address, with the States that received it. The latest content counts. */
  scriptIndex(): Array<{ url: string; hash: string; states: string[] }> {
    const file = join(this.folder, "scripts", "index.jsonl");
    const scripts = new Map<string, { url: string; hash: string; states: string[] }>();
    if (existsSync(file))
      for (const line of readFileSync(file, "utf8").split("\n")) {
        if (!line) continue;
        const { url, hash, state } = JSON.parse(line) as { url: string; hash: string; state: string };
        scripts.set(url, { url, hash, states: [...new Set([...(scripts.get(url)?.states ?? []), state])] });
      }
    return [...scripts.values()];
  }

  scriptFile(hash: string, extension: "js" | "map") {
    return join(this.folder, "scripts", `${hash.replace("sha256:", "")}.${extension}`);
  }

  /** Everything recorded in this folder, saved or not. The requests that opened a WebSocket only with `sockets`. */
  exchanges(sockets = false): Exchange[] {
    const saved = readdirSync(this.folder).filter((f) => f.endsWith(".har")).sort().flatMap((f) => {
      // The program may have ended between writing the two files.
      const beside = join(this.folder, f.replace(/\.har$/, ".context.jsonl"));
      const context = (existsSync(beside) ? readFileSync(beside, "utf8") : "").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { id: string; state: string; by: string; how: string });
      return readHar(readFileSync(join(this.folder, f), "utf8"), sockets).map((e) => ({ ...e, ...context[Number(e.id)] }));
    });
    return [...saved, ...this.finished, ...(sockets ? [...this.sockets.values()].filter((s) => !s.saved).map((s) => s.exchange) : [])];
  }

  unsaved(state?: string): { finished: number; open: number } {
    const of = (e: Exchange) => !state || e.state === state;
    return { finished: this.finished.filter(of).length + this.unsavedSockets(state).length, open: [...this.pending.values()].filter(of).length };
  }

  /** Writes what has finished since the last save: one HAR file and one context file per State. */
  save(state?: string): Array<{ state: string; har: string; context: string; entries: number; addresses: number; statuses: Array<[status: number, count: number]> }> {
    // Until its file is written, everything stays where a later save finds it.
    this.finished.push(...this.takeSockets(state));
    const taken = this.finished.filter((e) => !state || e.state === state).sort((a, b) => a.started - b.started);
    if (!taken.length) return [];
    const parts = [...Map.groupBy(taken, (e) => e.state)].flatMap(([name, exchanges]) => inParts(exchanges, this.mostInFile).map((part): [string, Exchange[], number] => [name, part, 0]));
    let before = "";
    for (const part of parts) {
      // Files of one save share a number. What does not fit into one file goes on in the next number.
      if (!before || before === part[0]) this.saves++;
      before = part[0];
      part[2] = this.saves;
    }
    const saved = parts.map(([name, exchanges, number]) => {
      const base = join(this.folder, `${String(number).padStart(3, "0")}-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`);
      writeHar(`${base}.har`, exchanges);
      const written = new Set(exchanges);
      this.finished = this.finished.filter((e) => !written.has(e));
      const context = exchanges.map((e, entry) => ({ entry, id: e.id, state: e.state, by: e.by, how: e.how, scope: e.scope, ...this.takeInitiator(e) }));
      writeFileSync(`${base}.context.jsonl`, `${context.map((c) => JSON.stringify(c)).join("\n")}\n`, { mode: 0o600 });
      const addresses = new Set(exchanges.map((e) => `${e.method} ${new URL(e.url).origin}${new URL(e.url).pathname}`)).size;
      const statuses = [...Map.groupBy(exchanges, (e) => e.response!.status)].map(([status, found]): [number, number] => [status, found.length]).sort(([a], [b]) => a - b);
      this.log("save", { state: name, har: `${base}.har`, entries: exchanges.length });
      return { state: name, har: `${base}.har`, context: `${base}.context.jsonl`, entries: exchanges.length, addresses, statuses };
    });
    shareCaptures(this.folder);
    return saved;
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

/** Where a redirect leads. */
export const locationOf = (e: Exchange): string | undefined => {
  const to = e.response!.status >= 300 && e.response!.status < 400 ? e.response!.headers.find((h) => h.name.toLowerCase() === "location")?.value : undefined;
  return to && URL.canParse(to, e.url) ? new URL(to, e.url).href : undefined;
};

/** Exchanges in files of at most `most` bytes, since a program can read only so much as one text. */
function inParts(exchanges: Exchange[], most: number): Exchange[][] {
  const parts: Exchange[][] = [[]];
  let size = 0;
  for (const e of exchanges) {
    const own = (e.requestBody?.length ?? 0) + (e.response?.body?.length ?? 0) + (e.messages ?? []).reduce((n, m) => n + m.data.length, 0);
    if (size && size + own > most) {
      parts.push([]);
      size = 0;
    }
    parts.at(-1)!.push(e);
    size += own;
  }
  return parts;
}

/** Writes entry by entry, and gives the file its name when it is whole. */
function writeHar(file: string, exchanges: Exchange[]) {
  const fd = openSync(`${file}.part`, "w", 0o600);
  try {
    writeSync(fd, `{"log":{"version":"1.2","creator":{"name":"wasms-constructor","version":"0.1.0"},"entries":[`);
    exchanges.forEach((e, i) => writeFileSync(fd, `${i ? "," : ""}${JSON.stringify(harEntry(e))}`));
    writeSync(fd, "]}}");
  } finally {
    closeSync(fd);
  }
  renameSync(`${file}.part`, file);
}

/** The exchanges of a HAR file, from here or from another tool. */
export function readHar(text: string, sockets = false): Exchange[] {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const entries: any[] = JSON.parse(text)?.log?.entries;
  if (!Array.isArray(entries)) throw new Error("this is not a HAR file");
  return entries.flatMap((e, i) => {
    // The analysis reads requests and answers. What a WebSocket carried is for the import into a model.
    if (!(sockets ? /^(http|ws)s?:/ : /^https?:/).test(e?.request?.url)) return [];
    const { postData } = e.request;
    const content = e.response?.content ?? {};
    const started = Date.parse(e.startedDateTime) || 0;
    return {
      id: String(i), state: "", by: "", how: "", started,
      method: String(e.request.method).toUpperCase(),
      url: e.request.url,
      requestHeaders: e.request.headers ?? [],
      ...(typeof postData?.text === "string" ? { requestBody: Buffer.from(postData.text, postData.encoding === "base64" ? "base64" : "utf8") } : {}),
      response: { status: Number(e.response?.status) || 0, statusText: "", headers: [...(e.response?.headers ?? []), ...(content.mimeType ? [{ name: "content-type", value: content.mimeType }] : [])], ended: started, ...(typeof content.text === "string" ? { body: Buffer.from(content.text, content.encoding === "base64" ? "base64" : "utf8") } : {}) },
    };
  });
}

export const typeOf = (e: Exchange) => headerValue(e.response?.headers ?? [], "content-type");

const harMessage = (m: SocketMessage) => ({
  type: m.from === "client" ? "send" : "receive",
  time: m.at / 1000,
  opcode: m.binary ? 2 : 1,
  data: m.data.toString(m.binary ? "base64" : "utf8"),
  ...(m.size ? { size: m.size } : {}),
});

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
    // HAR has no place for these. The names are those that Chrome's developer tools use in their export.
    ...(e.messages ? { _resourceType: "websocket", _webSocketMessages: e.messages.map(harMessage), ...(e.notKept ? { comment: `${e.notKept} more messages were not kept` } : {}) } : {}),
  };
}
