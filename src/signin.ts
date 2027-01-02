import type { Locator, Page } from "playwright";
import { goTo, type StateBrowser } from "./browser.js";
import type { StateConfig } from "./config.js";
import type { Secret } from "./secrets.js";
import type { StateSession } from "./state.js";
import { totp } from "./totp.js";

const USERNAME = ['input[autocomplete="username"]', 'input[type="email"]', 'input[name*="user" i]', 'input[name*="email" i]', 'input[name*="login" i]', 'input[type="text"]', "input:not([type])"];
const PASSWORD = ['input[type="password"]'];
const CODE = ['input[autocomplete="one-time-code"]', 'input[name*="otp" i]', 'input[name*="code" i]', 'input[id*="otp" i]', 'input[id*="code" i]'];
const SUBMIT = 'button[type="submit"], input[type="submit"], button:not([type])';
const REMEMBER = /remember|trust this|keep me signed in/i;

export interface SignInContext {
  /** Whether checkUrl says that the session is good. Without a checkUrl there is nobody to ask. */
  confirm: () => Promise<boolean>;
  /** Whether a request for this address was refused during this sign-in. */
  refused: (url: string) => boolean;
  state: StateSession;
  browser: StateBrowser;
  loginUrl: string;
  secret: Secret;
  /** Told what may stand in a page or an error from now on. */
  typed: (values: string[]) => void;
  /** Asks a person for the code that was just sent. Undefined when none comes. */
  code: (page: Page, attempt: number) => Promise<string | undefined>;
  /** Whether requests of this State wait for a limit now. The time that they do is not the page's. */
  slowed?: () => boolean;
  /** Whether a request of this State is on its way or waits for a limit now. */
  loading?: () => boolean;
}

/** The longest that a sign-in waits for files which the limits hold back. */
const SLOWED_FOR = 120_000;

async function visible(page: Page, selectors: string[]): Promise<Locator | undefined> {
  for (const s of selectors) {
    const found = page.locator(s).filter({ visible: true }).first();
    if (await found.count().catch(() => 0)) return found;
  }
  return undefined;
}

async function until<T>(page: Page, within: number, look: () => Promise<T | undefined | false>, slowed?: () => boolean): Promise<T | undefined> {
  const latest = Date.now() + SLOWED_FOR;
  // While the limits hold back the files of the page, it has `within` again: several States that sign in at once share a limit.
  for (let end = Date.now() + within; Date.now() < end; await new Promise((r) => setTimeout(r, 150))) {
    if (slowed?.()) end = Math.max(end, Math.min(Date.now() + within, latest));
    if (page.isClosed()) throw new Error("the page was closed during the sign-in");
    // The page may be between two documents.
    const found = await look().catch(() => undefined);
    if (found) return found;
  }
  return undefined;
}

/**
 * Until the page has asked for nothing for half a second. An application that the server draws shows its form before its
 * scripts have taken it over, and they empty the fields when they do. Five seconds at most, since an event stream never
 * ends, and longer only while the limits hold back what the page asks for.
 */
async function calm(page: Page, loading: () => boolean, slowed?: () => boolean) {
  let quiet = Date.now();
  await until(page, 5000, async () => ((loading() ? (quiet = Date.now()) : quiet), Date.now() - quiet >= 500), slowed);
}

/** Types into a field, again if the page emptied it meanwhile. */
async function fillIn(field: Locator, value: string) {
  for (let tries = 3; tries--; ) {
    await field.fill(value);
    await new Promise((r) => setTimeout(r, 150));
    if ((await field.inputValue().catch(() => value)) === value) return;
  }
}

async function submit(field: Locator, page: Page, selector: string | undefined) {
  const button = selector ? page.locator(selector).first() : field.locator("xpath=ancestor::form[1]").locator(SUBMIT).filter({ visible: true }).first();
  if (!(await button.count())) return void (await field.press("Enter"));
  await button.click({ timeout: 3000 }).catch(async (err: Error) => {
    // A cookie notice or a greeting lies over the form. The button works all the same, and closing the notice could agree to something.
    if (!/intercepts pointer events/.test(err.message)) throw err;
    await button.dispatchEvent("click");
  });
}

/** Whether the page itself is an answer of the proxy, and not only something that it asked for at the same address. */
const isRefusal = (page: Page) => page.evaluate(() => document.contentType === "application/json" && Boolean(document.body?.textContent?.includes('"refusedBy":"wasms-constructor"')));

async function remember(page: Page) {
  const box = page.getByLabel(REMEMBER).filter({ visible: true }).first();
  if (await box.count()) await box.check({ timeout: 2000 }).catch(() => {});
}

/** The status of the latest page that the server sent to the window itself, from now on. Redirects are passed over. */
function pageStatus(page: Page): () => number | undefined {
  let status: number | undefined;
  page.on("response", (r) => {
    if (r.request().isNavigationRequest() && r.frame() === page.mainFrame() && (r.status() < 300 || r.status() >= 400)) status = r.status();
  });
  return () => status;
}

/** Fills in a login form. Throws with the reason when it did not work. */
export async function signInWithForm({ state, browser, loginUrl, secret, typed, code, refused, confirm, slowed, loading }: SignInContext): Promise<void> {
  const config: StateConfig = state.config;
  const { username, password } = secret;
  if (!username || !password) throw new Error(`the secret ${config.secret} needs a username and a password`);
  const page = await browser.page();
  state.signInValues = [username, password];
  typed([username, password]);
  // Not until the document is ready: scripts that a limit holds back keep it from that for longer than a navigation may take.
  // The form is waited for below, for as long as the limits hold them back.
  await goTo(page, loginUrl, { waitUntil: "commit" });

  const passwordField = () => visible(page, config.fields.password ? [config.fields.password] : PASSWORD);
  const codeField = () => visible(page, config.fields.code ? [config.fields.code] : CODE);
  const findName = () => visible(page, config.fields.username ? [config.fields.username] : USERNAME);
  // A form that the server sent is there before the scripts that handle it. Sent then, it would go to the wrong place.
  // Not `readyState`: it says "interactive" before the deferred scripts have run.
  const parsed = () => page.evaluate(() => ((performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined)?.domContentLoadedEventEnd ?? 1) > 0);
  const nameField = (await until(page, 10_000, async () => (await parsed()) && (await findName()), slowed)) || (await findName());
  if (!nameField) throw new Error(`no user name field on ${loginUrl}; set fields.username`);
  if (loading) await calm(page, loading, slowed);
  await fillIn(nameField, username);
  let second = await passwordField();
  if (!second) {
    // Some applications ask for the name first and for the password on the next page.
    await submit(nameField, page, config.fields.submit);
    second = await until(page, 10_000, passwordField, slowed);
    if (!second) throw new Error("no password field appeared; set fields.password");
  }
  await fillIn(second, password);
  // Scripts that arrived while the password was typed may have emptied the name.
  if ((await nameField.inputValue().catch(() => username)) !== username) await fillIn(nameField, username).catch(() => {});
  await remember(page);
  // The request to come carries the password. A user name such as "admin" is too common to mark the ones after it.
  state.signInValues = [password];
  const triggered = Date.now();
  const answered = pageStatus(page);
  // An error page has no form either. Only then is checkUrl asked: asked beside a page that works, it can use up a
  // session that changes with every answer.
  const signedIn = async () => {
    const status = answered();
    if (status === undefined || status < 400 || (await confirm())) return;
    throw new Error(`the page that answered the sign-in has the status ${status}; if that is where a sign-in leads here, set a checkUrl that answers with 2xx`);
  };
  await submit(second, page, config.fields.submit);

  let emptySince = 0;
  let goneSince = 0;
  const after = await until(page, 15_000, async () => {
    // The browser shows the refusal as a page, which has no form either.
    if (refused(page.url()) && (await isRefusal(page))) return "refused";
    if (await codeField()) return "code";
    const form = await passwordField();
    if (!form) {
      // Between two pages there is no form either, and the next one may show it again.
      goneSince ||= Date.now();
      await page.waitForLoadState("domcontentloaded", { timeout: 5000 }).catch(() => {});
      return Date.now() - goneSince > 500 && !(await passwordField()) ? "in" : undefined;
    }
    goneSince = 0;
    // The application showed an empty form again.
    if (await form.inputValue()) emptySince = 0;
    else if (Date.now() - (emptySince ||= Date.now()) > 2000) return "again";
    return undefined;
    // The page that follows a sign-in has files of its own, and the form stays until they have arrived.
  }, slowed);
  if (after === "refused") throw new Error("a rule or a limit refused the request of the login form");
  if (!after || after === "again") throw new Error("the login form is still there; the user name or password may be wrong, or a rule refused the request");
  if (after === "in") {
    // The form is gone. Wait a little in case the code field is still to come.
    if (!config.code || !(await until(page, 5000, codeField))) return signedIn();
  }
  if (!config.code) throw new Error("the application asks for a code; add `code` to this State");

  for (const attempt of [1, 2]) {
    const field = await codeField();
    if (!field) return signedIn();
    const value = config.code.from === "totp" ? totp(secret.totp ?? "") : await code(page, attempt);
    if (!value) throw new Error(`no code was given for the message sent at ${new Date(triggered).toISOString()}`);
    state.signInValues.push(value);
    typed([username, password, value]);
    await field.fill(value);
    await remember(page);
    await submit(field, page, config.fields.submit);
    if (await until(page, 8000, async () => !(await codeField()))) return signedIn();
  }
  throw new Error("the application did not accept the code");
}
