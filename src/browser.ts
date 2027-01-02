import { chromium, type Browser, type BrowserContext, type Dialog, type Frame, type Page, type Route } from "playwright";
import type { Recorder } from "./recorder.js";

export type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

export interface StoredValue {
  origin: string;
  area: "local" | "session";
  name: string;
  value: string;
}

const ARGS = [
  // Without these, WebRTC sends UDP past the proxy. The headless shell obeys only the first, full Chromium only the second.
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  "--webrtc-ip-handling-policy=disable_non_proxied_udp",
  "--disable-quic",
  "--dns-prefetch-disable",
];

/** Whether a window could be seen on this machine. */
export const hasDisplay = () => process.platform !== "linux" || Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);

export interface BrowserOptions {
  storageState?: StorageState | undefined;
  /** It is a window for a person, who can change its size. */
  window: boolean;
  /** Whether a person acts in it now, and answers its dialogs. */
  attended: () => boolean;
  /** Whether pages may start a service worker. */
  serviceWorkers?: boolean | undefined;
}

export async function launch(headless = true): Promise<Browser> {
  // Contexts have proxies of their own. Whatever does not belong to one gets a port where nothing listens.
  const executablePath = process.env.WASMS_CONSTRUCTOR_CHROMIUM;
  // The command line saves the traffic when it is stopped, so Playwright must not end the process itself.
  return chromium.launch({ headless, args: ARGS, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false, proxy: { server: "http://127.0.0.1:9", bypass: "<-loopback>" }, ...(executablePath ? { executablePath } : {}) });
}

interface CallFrame {
  url: string;
  functionName: string;
  lineNumber: number;
  columnNumber: number;
}
interface StackTrace {
  callFrames: CallFrame[];
  parent?: StackTrace;
}

const TIMERS = "__wasmsTimers";
type Watch = { due: Map<number, number>; stop: () => void };

/**
 * Notes the timers of at most a second that a page sets while it handles a click, a key or an input.
 * Many pages ask the application only after such a delay, and that request belongs to the step.
 * A timer that the page sets at any other time is not noted, so a page that ticks does not hold a step up.
 */
export const watchTimers = (page: Page) =>
  page
    .evaluate((key) => {
      const w = window as unknown as Record<string, Watch | undefined>;
      if (w[key]) return;
      const { setTimeout: set, clearTimeout: clear } = window;
      const due = new Map<number, number>();
      let on = true;
      // A framework may set its timer a moment after the handler has returned, such as a watcher of Vue that runs in a microtask.
      let last = -Infinity;
      const EVENTS = ["click", "dblclick", "mousedown", "mouseup", "pointerdown", "pointerup", "keydown", "keyup", "input", "change", "submit", "touchstart", "touchend"];
      const mark = () => void (last = performance.now());
      for (const type of EVENTS) window.addEventListener(type, mark, true);
      const watched = ((...args: Parameters<typeof set>) => {
        const id = set.apply(window, args) as unknown as number;
        const ms = Number(args[1] ?? 0);
        if (on && ms > 0 && ms <= 1000 && (/^(click|dblclick|mouse|pointer|key|input|change|submit|touch)/.test(window.event?.type ?? "") || performance.now() - last < 50)) due.set(id, performance.now() + ms);
        return id;
      }) as typeof set;
      const cleared = ((id?: number) => {
        // A page may clear a timer by its number as text.
        if (id !== undefined) due.delete(Number(id));
        clear.call(window, id);
      }) as typeof clear;
      const stop = () => {
        on = false;
        for (const type of EVENTS) window.removeEventListener(type, mark, true);
        // Not when the page has put something of its own around them meanwhile.
        if (window.setTimeout === watched) window.setTimeout = set;
        if (window.clearTimeout === cleared) window.clearTimeout = clear;
        delete w[key];
      };
      window.setTimeout = watched;
      window.clearTimeout = cleared;
      w[key] = { due, stop };
    }, TIMERS)
    .catch(() => {});

/** Whether one of those timers has still to run, or has only just run. False for a page that came since. */
export const timersPending = (page: Page) => page.evaluate((key) => [...((window as unknown as Record<string, Watch | undefined>)[key]?.due.values() ?? [])].some((at) => at > performance.now() - 50), TIMERS).catch(() => false);

export const unwatchTimers = (page: Page) => page.evaluate((key) => (window as unknown as Record<string, Watch | undefined>)[key]?.stop(), TIMERS).catch(() => {});

/** Whether a page shows nothing yet: a document without text, fields or pictures. Many applications draw themselves after they have loaded. */
export const isBlank = (page: Page) =>
  page.evaluate(() => document.contentType === "text/html" && !document.body?.innerText.trim() && !document.body?.querySelector("img, svg, canvas, video, iframe, object, embed, input, button, select, textarea")).catch(() => false);

/**
 * Opens an address. For an error without a body Chrome shows a page of its own, a moment after the navigation has failed.
 * Playwright's headless shell does not. A navigation that starts before that is lost, and so is each one after it. So this
 * waits for that page, up to `patience` ms, and opens an address again when the page of an earlier error came in between.
 * Not once `left` says that nobody waits for it any more: it would take the place of the page that came after it.
 */
export async function goTo(page: Page, url: string, options: Parameters<Page["goto"]>[1] = {}, patience = 3000, left = () => false) {
  for (let tries = 3; ; tries--) {
    let shown = () => {};
    const errorPage = new Promise<void>((done) => (shown = done));
    // An event, since the address does not tell the page of this error from that of the last one.
    const onNavigated = (f: Frame) => void (f === page.mainFrame() && f.url().startsWith("chrome-error:") && shown());
    page.on("framenavigated", onNavigated);
    try {
      return await page.goto(url, options);
    } catch (err) {
      const { message } = err as Error;
      // A download and an answer without content are aborted, and leave the page as it was.
      if (/net::ERR_(?!ABORTED)/.test(message)) await Promise.race([errorPage, new Promise((done) => setTimeout(done, patience))]);
      if (!tries || left() || !/interrupted by another navigation to "chrome-error:/.test(message)) throw err;
      await new Promise((done) => setTimeout(done, 200));
    } finally {
      page.off("framenavigated", onNavigated);
    }
  }
}

/** The browser of one State: a context, and the page the agent is looking at. */
export class StateBrowser {
  private current?: Page;
  private opening: Promise<Page> | undefined;
  private messages: string[] = [];
  private readonly dialogs = new Set<Dialog>();

  private constructor(
    readonly context: BrowserContext,
    private readonly state: string,
    private readonly recorder: Recorder,
    private readonly attended: () => boolean,
  ) {}

  static async open(browser: Browser, state: string, proxy: { server: string; username: string; password: string }, recorder: Recorder, { storageState, window, attended, serviceWorkers }: BrowserOptions): Promise<StateBrowser> {
    const context = await browser.newContext({ proxy: { ...proxy, bypass: "<-loopback>" }, ignoreHTTPSErrors: true, acceptDownloads: false, serviceWorkers: serviceWorkers ? "allow" : "block", viewport: window ? null : { width: 1280, height: 900 }, ...(storageState ? { storageState } : {}) });
    context.setDefaultTimeout(10_000);
    const self = new StateBrowser(context, state, recorder, attended);
    context.on("page", (page) => void self.watch(page));
    return self;
  }

  async page(): Promise<Page> {
    if (this.current && !this.current.isClosed()) return this.current;
    // Two callers at once get the same new page.
    return (this.opening ??= (async () => {
      const open = this.context.pages().filter((p) => !p.isClosed()).at(-1);
      const page = open ?? (await this.context.newPage());
      await this.watch(page);
      return (this.current = page);
    })().finally(() => (this.opening = undefined)));
  }

  /** What happened beside the page since the last call: dialogs and new windows. */
  takeMessages(): string[] {
    return this.messages.splice(0);
  }

  /** The address of the page, or nothing when there is none. */
  get address(): string {
    return (this.current && !this.current.isClosed() ? this.current : this.context.pages().at(-1))?.url() ?? "";
  }

  /** Brings the page to the front of a person's screen. An empty one goes to `start`. */
  async show(start: string) {
    const page = await this.page();
    // Whatever goes wrong with the address, the person sees it in the window.
    if (!/^https?:/.test(page.url())) await page.goto(start, { waitUntil: "commit", timeout: 20_000 }).catch(() => {});
    await page.bringToFront().catch(() => {});
  }

  /** Closes the dialogs that a person left open. The page stands still until then. */
  async dismissDialogs() {
    for (const dialog of this.dialogs) await dialog.dismiss().catch(() => {});
    this.dialogs.clear();
  }

  /** What the open tabs hold in sessionStorage, under these names or all of it. */
  async sessionValues(origins: string[], names?: string[]): Promise<StoredValue[]> {
    const found = new Map<string, StoredValue>();
    if (names?.length !== 0)
      for (const page of this.context.pages()) {
        const origin = URL.canParse(page.url()) ? new URL(page.url()).origin : "";
        if (!origins.includes(origin)) continue;
        const read = () => page.evaluate((names) => (names ?? Object.keys(sessionStorage)).map((n) => [n, sessionStorage.getItem(n)] as const), names);
        // A tab may be between two pages, or closed off by a sandbox. The others count all the same.
        const values = await read().catch(read).catch(() => {
          this.recorder.log("storage-unread", { state: this.state, origin });
          return [];
        });
        for (const [name, value] of values) if (value !== null) found.set(`${origin} ${name}`, { origin, area: "session", name, value });
      }
    return [...found.values()];
  }

  /** Ends the scripts of all pages. One empty tab stays, with its sessionStorage. */
  async blank() {
    const page = await this.page();
    for (const other of this.context.pages()) if (other !== page) await other.close();
    this.current = page;
    await page.goto("about:blank");
  }

  /** Sets values in the storage of origins, without a request to them. */
  async putStorage(values: StoredValue[]) {
    if (!values.length) return;
    const page = await this.page();
    const empty = (route: Route) => route.fulfill({ contentType: "text/html", body: "" });
    await page.route("**/*", empty);
    try {
      for (const [origin, own] of Map.groupBy(values, (v) => v.origin)) {
        await page.goto(`${origin}/`);
        await page.evaluate((own) => {
          for (const { area, name, value } of own) (area === "local" ? localStorage : sessionStorage).setItem(name, value);
        }, own);
      }
      await page.goto("about:blank");
    } finally {
      await page.unroute("**/*", empty);
    }
  }

  async userAgent(): Promise<string> {
    return (await this.page()).evaluate(() => navigator.userAgent);
  }

  private readonly watched = new WeakMap<Page, Promise<void>>();

  private watch(page: Page): Promise<void> {
    let done = this.watched.get(page);
    if (!done) this.watched.set(page, (done = this.attach(page)));
    return done;
  }

  private async attach(page: Page) {
    if (this.current && !this.current.isClosed()) {
      this.messages.push("A new window opened. The tools now act on it; when it closes they return to the one before.");
      this.current = page;
    }
    page.on("dialog", (dialog) => {
      if (this.attended()) return void this.dialogs.add(dialog);
      this.messages.push(`The page showed a ${dialog.type()} dialog, which was accepted: ${JSON.stringify(dialog.message().slice(0, 300))}`);
      dialog.accept().catch(() => {});
    });
    // Script positions are for discovery only. A page that breaks this loses nothing but them.
    try {
      const cdp = await this.context.newCDPSession(page);
      cdp.on("Network.requestWillBeSent", (e) => {
        const frames = [];
        for (let stack = e.initiator.stack as StackTrace | undefined; stack && frames.length < 20; stack = stack.parent) for (const f of stack.callFrames) frames.push({ url: f.url, function: f.functionName, line: f.lineNumber + 1, column: f.columnNumber + 1 });
        this.recorder.initiator(this.state, { method: e.request.method, url: e.request.url, at: Date.now(), type: (e.type ?? "Other").toLowerCase(), frames: frames.slice(0, 20) });
      });
      await cdp.send("Network.enable");
      await cdp.send("Debugger.enable");
      // Otherwise a `debugger` statement would stop the page for good.
      await cdp.send("Debugger.setSkipAllPauses", { skip: true });
      await cdp.send("Runtime.setAsyncCallStackDepth", { maxDepth: 16 });
    } catch (err) {
      if (!page.isClosed()) this.recorder.log("script-positions-unavailable", { state: this.state, error: (err as Error).message });
    }
  }
}
