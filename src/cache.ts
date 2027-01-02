// Static files that a State has received already, so that no page load asks the application for them again.
import { decode } from "./rules.js";

type Headers = Record<string, string | string[] | undefined>;
interface Kept {
  headers: Record<string, string | string[]>;
  body: Buffer;
}

const DESTINATIONS = new Set(["script", "style", "font", "image", "manifest"]);
const FILE = /\.(m?js|css|map|png|jpe?g|gif|svg|ico|webp|avif|bmp|woff2?|ttf|otf|eot|webmanifest)$/i;
/** They describe the connection or an encoding that is undone here. */
const DROPPED = new Set(["connection", "keep-alive", "transfer-encoding", "content-encoding", "content-length", "trailer", "upgrade"]);
const text = (h: string | string[] | undefined) => (Array.isArray(h) ? h.join(", ") : (h ?? "")).toLowerCase();

/** Whether a page loads this as a part of itself. Browsers leave out Sec-Fetch-Dest on plain HTTP, except on this machine. */
export function isStatic(url: URL, method: string, destination: string, prefetched = false): boolean {
  if (method !== "GET") return false;
  // A prefetch (`<link rel="prefetch">`) has the destination "empty", as a request of a script has. Its purpose tells
  // them apart, and the name says that it is a file. A single-page application prefetches its chunks by the hundred.
  if (destination === "empty" && prefetched) return FILE.test(decode(url.pathname));
  return destination ? DESTINATIONS.has(destination) : FILE.test(decode(url.pathname));
}

/**
 * One for each State: what one identity received says nothing about another.
 * It goes further than a browser's cache, since it keeps a file by its name when the application does not say for how long.
 */
export class StaticCache {
  private readonly kept = new Map<string, Kept>();
  private size = 0;

  constructor(private readonly most = 64 * 1024 * 1024) {}

  get count() {
    return this.kept.size;
  }

  /** Undefined when the answer depends on more than the address. */
  key(url: URL, headers: Headers): string | undefined {
    if (headers.range) return undefined;
    // A server may answer another origin or another list of image formats differently.
    return [url.href.split("#")[0], text(headers.origin), text(headers.accept)].join("\n");
  }

  get(key: string): { statusCode: 200; headers: Kept["headers"]; body: Buffer } | undefined {
    const found = this.kept.get(key);
    return found && { statusCode: 200, headers: { ...found.headers }, body: found.body };
  }

  /** Keeps an answer, unless it is made for one request, such as the picture of a CAPTCHA. */
  put(key: string, url: URL, status: number, headers: Headers, body: Buffer) {
    const control = text(headers["cache-control"]);
    if (status !== 200 || headers["set-cookie"] || /\b(no-store|no-cache)\b/.test(control) || /\bno-cache\b/.test(text(headers.pragma))) return;
    if (/\*|cookie|authorization/.test(text(headers.vary)) || /^text\/html/.test(text(headers["content-type"]))) return;
    // Without the name of a file it can be anything, so the application has to say that it lasts, or that a script or style is the same for everyone.
    const isCode = /^(text|application)\/((x-)?(java|ecma)script|css)\b/.test(text(headers["content-type"]));
    if (!FILE.test(decode(url.pathname)) && !/\bimmutable\b|\bmax-age=[1-9]/.test(control) && !(isCode && /\bpublic\b/.test(control) && !/\bmax-age=0/.test(control))) return;
    if (body.length > this.most / 4) return;
    this.size += body.length - (this.kept.get(key)?.body.length ?? 0);
    this.kept.delete(key);
    this.kept.set(key, { headers: Object.fromEntries(Object.entries(headers).flatMap(([n, v]) => (v === undefined || DROPPED.has(n.toLowerCase()) ? [] : [[n, v]]))), body });
    for (const [oldest, { body }] of this.kept) {
      if (this.size <= this.most) break;
      this.kept.delete(oldest);
      this.size -= body.length;
    }
  }
}
