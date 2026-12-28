import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import type { Recorder } from "./recorder.js";

export type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

const ARGS = [
  // Without these, WebRTC sends UDP past the proxy. The headless shell obeys only the first, full Chromium only the second.
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  "--webrtc-ip-handling-policy=disable_non_proxied_udp",
  "--disable-quic",
  "--dns-prefetch-disable",
];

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

/** The browser of one State: a context, and the page the agent is looking at. */
export class StateBrowser {
  private current?: Page;
  private messages: string[] = [];

  private constructor(
    readonly context: BrowserContext,
    private readonly state: string,
    private readonly recorder: Recorder,
  ) {}

  static async open(browser: Browser, state: string, proxy: { server: string; username: string; password: string }, recorder: Recorder, storageState?: StorageState): Promise<StateBrowser> {
    const context = await browser.newContext({ proxy: { ...proxy, bypass: "<-loopback>" }, ignoreHTTPSErrors: true, acceptDownloads: false, viewport: { width: 1280, height: 900 }, ...(storageState ? { storageState } : {}) });
    context.setDefaultTimeout(10_000);
    const self = new StateBrowser(context, state, recorder);
    context.on("page", (page) => void self.watch(page));
    return self;
  }

  async page(): Promise<Page> {
    if (!this.current || this.current.isClosed()) {
      const open = this.context.pages().filter((p) => !p.isClosed()).at(-1);
      const page = open ?? (await this.context.newPage());
      await this.watch(page);
      this.current = page;
    }
    return this.current;
  }

  /** What happened beside the page since the last call: dialogs and new windows. */
  takeMessages(): string[] {
    return this.messages.splice(0);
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
