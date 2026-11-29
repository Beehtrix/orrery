import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { type Browser, type BrowserContext, chromium, type LaunchOptions, type Page } from 'playwright-core';
import type { BrowserStorageState } from './store.js';
import { type PageElement, type PageSnapshot, RECORDER_SCRIPT, type RecordedEvent, SNAPSHOT_SCRIPT } from './snapshot.js';
import type { BrowserConfig, TestSettings } from './types.js';

const MAX_LOGS = 200;
const FRAME_REUSE_MS = 150;
const LOGIN_PATH = /(log-?in|sign-?in|auth|oauth|oidc|saml|sso|adfs|\/hrd\b|\/connect\/|\/account\/)/i;
const LOGIN_HOST = /(^|\.)(login|signin|auth|sso|adfs|idp|id|account|accounts)\.|microsoftonline\.com$|okta\.com$|auth0\.com$|b2clogin\.com$/i;
const RETURN_PARAM = /[?&](returnurl|return_url|returnto|redirect_uri|redirect_url|continue|goto|next)=/i;
const REDIRECT_SETTLE_MS = 5000;
const SPA_SETTLE_MS = 5000;
const SNAPSHOT_SETTLE_MS = 6000;

export interface SignInCheck {
  startUrl: string;
  doneUrl?: string;
  doneSelector?: string;
  /** Signed in once back on the page that was asked for (same host and path). */
  samePage?: boolean;
  /** With samePage: only that, not the general "back on the site" rule. */
  strict?: boolean;
}

const samePath = (a: URL, b: URL): boolean => a.host === b.host && a.pathname.replace(/\/+$/, '') === b.pathname.replace(/\/+$/, '');

export interface LiveFrame {
  data: Buffer;
  width: number;
  height: number;
  url: string;
  title: string;
}

export type LiveInput =
  | { type: 'click'; x: number; y: number; button?: 'left' | 'right'; double?: boolean }
  | { type: 'type'; text: string }
  | { type: 'press'; key: string }
  | { type: 'scroll'; x: number; y: number; dy: number }
  | { type: 'navigate'; url: string }
  | { type: 'back' };

/** `**` any characters, `*` any except `/`; `/.../` is a regex. */
export function urlMatcher(pattern: string): RegExp {
  const p = pattern.trim();
  if (p.length > 2 && p.startsWith('/') && p.endsWith('/')) {
    return new RegExp(p.slice(1, -1));
  }
  const re = p
    .split('**')
    .map((part) =>
      part
        .split('*')
        .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
        .join('[^/]*'),
    )
    .join('.*');

  return new RegExp(`^${re}$`);
}

/** Chromium installed for the Playwright MCP server in the image; used when playwright-core's own revision is missing. */
function installedChromium(): string | undefined {
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (!root || !existsSync(root)) {
    return undefined;
  }
  const revisions = readdirSync(root)
    .filter((d) => /^chromium-\d+$/.test(d))
    .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
  for (const dir of revisions) {
    for (const candidate of [
      'chrome-linux64/chrome',
      'chrome-linux/chrome',
      'chrome-win64/chrome.exe',
      'chrome-win/chrome.exe',
      'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
    ]) {
      const file = path.join(root, dir, candidate);
      if (existsSync(file)) {
        return file;
      }
    }
  }

  return undefined;
}

async function launch(settings: TestSettings['browser']): Promise<Browser> {
  const base: LaunchOptions = {
    headless: settings.headless || process.platform === 'linux',
    args: process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : [],
  };
  const attempts: LaunchOptions[] = [];
  if (settings.channel === 'msedge' || (settings.channel === 'auto' && process.platform === 'win32')) {
    attempts.push({ ...base, channel: 'msedge' });
  }
  const installed = installedChromium();
  if (installed) {
    attempts.push({ ...base, executablePath: installed });
  }
  attempts.push(base);
  let last: unknown;
  for (const options of attempts) {
    try {
      return await chromium.launch(options);
    } catch (e) {
      last = e;
    }
  }
  throw new Error(`No browser could be started: ${(last as Error)?.message?.split('\n')[0] ?? 'unknown error'}`);
}

export interface BrowserOutput {
  url: string;
  title: string;
  text?: string;
  value?: string;
  visible?: boolean;
  count?: number;
  result?: unknown;
}

/** One browser for a run: steps share the page, so a sign-in or cookie carries over. */
export class BrowserSession {
  private browser?: Browser;
  private context?: BrowserContext;
  private page?: Page;
  private logs: string[] = [];
  private authRejectedAt?: number;
  private lastFrame?: { at: number; frame: Promise<LiveFrame | undefined> };

  constructor(
    private readonly settings: TestSettings['browser'],
    private readonly storageState?: BrowserStorageState,
  ) {}

  get opened(): boolean {
    return !!this.page;
  }

  private async ensure(): Promise<Page> {
    if (this.page && !this.page.isClosed()) {
      return this.page;
    }
    this.browser ??= await launch(this.settings);
    this.context ??= await this.browser.newContext({
      viewport: { width: this.settings.width, height: this.settings.height },
      ignoreHTTPSErrors: this.settings.ignoreHttpsErrors,
      storageState: this.storageState,
    });
    // Links that open a tab move the test to the new tab.
    this.context.on('page', (p) => this.watch(p));
    this.page = this.context.pages()[0] ?? (await this.context.newPage());
    this.watch(this.page);

    return this.page;
  }

  private watch(p: Page): void {
    if (this.page && this.page !== p) {
      this.log(`New tab opened: ${p.url() || 'about:blank'}`);
    }
    this.page = p;
    p.on('console', (m) => {
      if ((m.type() === 'error' || m.type() === 'warning') && !m.location()?.url?.includes('favicon')) {
        this.log(`console.${m.type()}: ${m.text()}`);
      }
    });
    p.on('pageerror', (e) => this.log(`page error: ${e.message}`));
    p.on('requestfailed', (r) => this.log(`request failed: ${r.method()} ${r.url()} (${r.failure()?.errorText ?? 'failed'})`));
    p.on('response', (r) => {
      if ((r.status() === 401 || r.status() === 403) && r.frame() === p.mainFrame()) {
        this.authRejectedAt = Date.now();
      }
      if (r.status() >= 400 && !r.url().includes('favicon')) {
        this.log(`HTTP ${r.status()}: ${r.request().method()} ${r.url()}`);
      }
    });
  }

  private log(line: string): void {
    this.logs.push(line.length > 1000 ? `${line.slice(0, 1000)}...` : line);
    if (this.logs.length > MAX_LOGS) {
      this.logs.shift();
    }
  }

  /** Browser console errors and failed requests since the last call. */
  takeLogs(): string[] {
    const out = this.logs;
    this.logs = [];

    return out;
  }

  async run(c: BrowserConfig, timeoutMs: number): Promise<BrowserOutput> {
    const page = await this.ensure();
    if (c.action === 'navigate') {
      this.authRejectedAt = undefined;
    }
    if (!['navigate', 'login', 'screenshot'].includes(c.action) && page.url() === 'about:blank') {
      throw new Error('No page is open in the browser yet: put an Open page (or Sign in) step before this one.');
    }
    page.setDefaultTimeout(timeoutMs);
    page.setDefaultNavigationTimeout(timeoutMs);
    const locator = (): ReturnType<Page['locator']> => {
      if (!c.selector?.trim()) {
        throw new Error(`The ${c.action} action needs a selector`);
      }

      return page.locator(c.selector).first();
    };
    let result: unknown;
    switch (c.action) {
      case 'navigate':
        if (!c.url?.trim()) {
          throw new Error('The navigate action needs a URL');
        }
        await page.goto(c.url, { waitUntil: c.waitUntil ?? 'load' });
        // Single-page apps render after `load`: give their API calls a moment so screenshots and the page snapshot show the content.
        if (!c.waitUntil || c.waitUntil === 'load') {
          await page.waitForLoadState('networkidle', { timeout: SPA_SETTLE_MS }).catch(() => undefined);
        }
        break;
      case 'click':
        await locator().click();
        break;
      case 'fill':
        await locator().fill(c.value ?? '');
        break;
      case 'select':
        await locator().selectOption(c.value ?? '');
        break;
      case 'check':
        await locator().check();
        break;
      case 'uncheck':
        await locator().uncheck();
        break;
      case 'press':
        if (!c.key?.trim()) {
          throw new Error('The press action needs a key, e.g. Enter');
        }
        if (c.selector?.trim()) {
          await locator().press(c.key);
        } else {
          await page.keyboard.press(c.key);
        }
        break;
      case 'hover':
        await locator().hover();
        break;
      case 'wait':
        if (c.selector?.trim()) {
          await locator().waitFor({ state: c.state ?? 'visible' });
        } else {
          await page.waitForLoadState(c.waitUntil === 'commit' ? 'load' : (c.waitUntil ?? 'networkidle'));
        }
        break;
      case 'waitUrl':
        if (!c.url?.trim()) {
          throw new Error('The wait for URL action needs a URL or pattern');
        }
        await page.waitForURL(c.url.startsWith('/') && c.url.endsWith('/') && c.url.length > 2 ? new RegExp(c.url.slice(1, -1)) : c.url);
        break;
      case 'evaluate':
        if (!c.script?.trim()) {
          throw new Error('The script action needs a script');
        }
        // The script runs inside the page under test, like a snippet in DevTools.
        result = await page.evaluate(`(async () => { ${c.script} })()`);
        break;
      case 'read':
      case 'login':
      case 'screenshot':
        break;
    }

    return this.describe(page, c.selector, result, c.action === 'read' && !c.selector?.trim());
  }

  private async describe(page: Page, selector: string | undefined, result: unknown, wholePage = false): Promise<BrowserOutput> {
    const out: BrowserOutput = { url: page.url(), title: await page.title().catch(() => '') };
    if (wholePage) {
      // Check element without an element: assertions on `text` look at everything the page shows.
      out.text = (
        await page
          .locator('body')
          .innerText({ timeout: 3000 })
          .catch(() => undefined)
      )?.trim();
      out.visible = !!out.text;
    }
    if (selector?.trim()) {
      const all = page.locator(selector);
      out.count = await all.count().catch(() => 0);
      const first = all.first();
      out.visible = out.count > 0 && (await first.isVisible().catch(() => false));
      if (out.count > 0) {
        out.text = (await first.innerText({ timeout: 2000 }).catch(() => undefined))?.trim();
        out.value = await first.inputValue({ timeout: 500 }).catch(() => undefined);
      }
    }
    if (result !== undefined) {
      out.result = result;
    }

    return out;
  }

  /** Reports what the person does in every page of this browser (recorder); call before the first page opens. */
  async record(onEvent: (ev: RecordedEvent) => void): Promise<void> {
    await this.ensure();
    await this.context!.exposeBinding('__daRecord', (_source, ev: RecordedEvent) => onEvent(ev));
    await this.context!.addInitScript(RECORDER_SCRIPT);
  }

  /** The element at a point of the live view, described like the page snapshot (recorder: "add a check"). */
  async elementAt(x: number, y: number): Promise<(PageElement & { secret?: boolean }) | undefined> {
    const page = this.page;
    if (!page || page.isClosed()) {
      return undefined;
    }

    return ((await page
      .evaluate(([px, py]) => (window as unknown as { __daDescribeAt?: (a: number, b: number) => unknown }).__daDescribeAt?.(px, py), [x, y])
      .catch(() => undefined)) ?? undefined) as (PageElement & { secret?: boolean }) | undefined;
  }

  /** The visible elements of the page now, each with a selector that finds exactly it; waits while the page is still (nearly) empty. */
  async snapshot(): Promise<PageSnapshot | undefined> {
    const page = this.page;
    if (!page || page.isClosed()) {
      return undefined;
    }
    const take = async (): Promise<Omit<PageSnapshot, 'capturedAt'> | undefined> =>
      (await page.evaluate(SNAPSHOT_SCRIPT).catch(() => undefined)) as Omit<PageSnapshot, 'capturedAt'> | undefined;
    let data = await take();
    for (const until = Date.now() + SNAPSHOT_SETTLE_MS; (data?.elements.length ?? 0) === 0 && Date.now() < until;) {
      await page.waitForTimeout(500).catch(() => undefined);
      data = (await take()) ?? data;
    }

    return data && { ...data, capturedAt: Date.now() };
  }

  async screenshot(file: string, options: { fullPage?: boolean; selector?: string } = {}): Promise<boolean> {
    if (!this.page || this.page.isClosed()) {
      return false;
    }
    try {
      if (options.selector?.trim()) {
        await this.page.locator(options.selector).first().screenshot({ path: file, timeout: 5000 });
      } else {
        await this.page.screenshot({ path: file, fullPage: !!options.fullPage, timeout: 10_000 });
      }

      return true;
    } catch {
      return false;
    }
  }

  /** Cookies and local storage, to reuse a sign-in in the next runs. */
  async storageStateNow(): Promise<BrowserStorageState | undefined> {
    return this.context ? ((await this.context.storageState()) as BrowserStorageState) : undefined;
  }

  /** What the page shows now, for the live view; frames requested close together share one screenshot. */
  frame(): Promise<LiveFrame | undefined> {
    if (this.lastFrame && Date.now() - this.lastFrame.at < FRAME_REUSE_MS) {
      return this.lastFrame.frame;
    }
    const page = this.page;
    const frame = (async (): Promise<LiveFrame | undefined> => {
      if (!page || page.isClosed()) {
        return undefined;
      }
      const data = await page.screenshot({ type: 'jpeg', quality: 70, timeout: 5000, animations: 'allow', caret: 'initial' }).catch(() => undefined);
      const size = page.viewportSize() ?? { width: this.settings.width, height: this.settings.height };

      return data && { data, width: size.width, height: size.height, url: page.url(), title: await page.title().catch(() => '') };
    })();
    this.lastFrame = { at: Date.now(), frame };

    return frame;
  }

  /** Mouse and keyboard from the live view, so a person can sign in (or look around) in the run's browser. */
  async input(ev: LiveInput): Promise<void> {
    const page = await this.ensure();
    switch (ev.type) {
      case 'click':
        await page.mouse.click(ev.x, ev.y, { button: ev.button ?? 'left', clickCount: ev.double ? 2 : 1 });
        break;
      case 'type':
        await page.keyboard.type(ev.text);
        break;
      case 'press':
        await page.keyboard.press(ev.key);
        break;
      case 'scroll':
        await page.mouse.move(ev.x, ev.y);
        await page.mouse.wheel(0, ev.dy);
        break;
      case 'navigate':
        await page.goto(ev.url, { waitUntil: 'commit' });
        break;
      case 'back':
        await page.goBack({ waitUntil: 'commit' }).catch(() => undefined);
        break;
    }
    this.lastFrame = undefined;
  }

  async open(url: string, timeoutMs: number): Promise<void> {
    const page = await this.ensure();
    await page.goto(url, { waitUntil: 'load', timeout: timeoutMs });
  }

  /**
   * Signed in when the URL matches `doneUrl` or `doneSelector` is visible; without either, when the page is back on the
   * start page's site, not on a sign-in path, and shows no password field.
   */
  async signedIn(check: SignInCheck): Promise<boolean> {
    const page = this.page;
    if (!page || page.isClosed()) {
      return false;
    }
    const url = page.url();
    let here: URL;
    try {
      here = new URL(url);
    } catch {
      return false;
    }
    if (check.samePage && samePath(here, new URL(check.startUrl))) {
      return true;
    }
    if (check.strict) {
      return false;
    }
    if (check.doneUrl?.trim() && urlMatcher(check.doneUrl).test(url)) {
      return true;
    }
    if (check.doneSelector?.trim()) {
      return page
        .locator(check.doneSelector)
        .first()
        .isVisible()
        .catch(() => false);
    }
    if (check.doneUrl?.trim()) {
      return false;
    }
    if (here.host !== new URL(check.startUrl).host || LOGIN_PATH.test(here.pathname) || RETURN_PARAM.test(here.search)) {
      return false;
    }
    const password = await page
      .locator('input[type=password]')
      .first()
      .isVisible()
      .catch(() => false);

    return !password && (await page.evaluate(() => document.readyState).catch(() => '')) === 'complete';
  }

  /**
   * After opening `requested`: did the app send the browser to a sign-in page? Apps that check the session in script
   * (a 401 from their API, then a redirect) get a moment to redirect.
   */
  async landedOnSignIn(requested: string): Promise<boolean> {
    const page = this.page;
    if (!page || page.isClosed()) {
      return false;
    }
    let asked: URL;
    try {
      asked = new URL(requested);
    } catch {
      return false;
    }
    const isSignIn = async (): Promise<boolean> => {
      const here = new URL(page.url());
      if (samePath(here, asked)) {
        return false;
      }
      if (LOGIN_PATH.test(here.pathname) || RETURN_PARAM.test(here.search) || (here.host !== asked.host && LOGIN_HOST.test(here.host))) {
        return true;
      }

      return page
        .locator('input[type=password]')
        .first()
        .isVisible()
        .catch(() => false);
    };
    if (await isSignIn()) {
      return true;
    }
    if (!this.authRejectedAt || Date.now() - this.authRejectedAt > 30_000) {
      return false;
    }
    for (const until = Date.now() + REDIRECT_SETTLE_MS; Date.now() < until;) {
      await page.waitForTimeout(300).catch(() => undefined);
      if (await isSignIn()) {
        return true;
      }
    }

    return false;
  }

  async close(): Promise<void> {
    const browser = this.browser;
    this.browser = undefined;
    this.context = undefined;
    this.page = undefined;
    await browser?.close().catch(() => undefined);
  }
}
