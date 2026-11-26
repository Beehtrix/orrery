import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { type Browser, type BrowserContext, chromium, type LaunchOptions, type Page } from 'playwright-core';
import type { BrowserConfig, TestSettings } from './types.js';

const MAX_LOGS = 200;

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
    for (const candidate of ['chrome-linux64/chrome', 'chrome-linux/chrome', 'chrome-win64/chrome.exe', 'chrome-win/chrome.exe', 'chrome-mac/Chromium.app/Contents/MacOS/Chromium']) {
      const file = path.join(root, dir, candidate);
      if (existsSync(file)) {
        return file;
      }
    }
  }

  return undefined;
}

async function launch(settings: TestSettings['browser']): Promise<Browser> {
  const base: LaunchOptions = { headless: settings.headless || process.platform === 'linux', args: process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : [] };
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

  constructor(private readonly settings: TestSettings['browser']) {}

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
      case 'screenshot':
        break;
    }

    return this.describe(page, c.selector, result);
  }

  private async describe(page: Page, selector: string | undefined, result: unknown): Promise<BrowserOutput> {
    const out: BrowserOutput = { url: page.url(), title: await page.title().catch(() => '') };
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

  async close(): Promise<void> {
    const browser = this.browser;
    this.browser = undefined;
    this.context = undefined;
    this.page = undefined;
    await browser?.close().catch(() => undefined);
  }
}
