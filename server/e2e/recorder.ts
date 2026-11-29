import { randomUUID } from 'node:crypto';
import { bus } from '../events.js';
import { BrowserSession, type LiveFrame, type LiveInput } from './browser.js';
import type { RecordedEvent } from './snapshot.js';
import { E2eError, environmentValues, getTest, loadSignIn, newId, saveSignIn } from './store.js';
import type { BrowserConfig, Step } from './types.js';

const IDLE_CLOSE_MS = 30 * 60_000;
const MAX_STEPS = 300;

export type RecordMode = 'act' | 'check';

interface Recording {
  id: string;
  testId: string;
  envId: string;
  envName: string;
  browser: BrowserSession;
  steps: Step[];
  mode: RecordMode;
  notes: string[];
  /** Variables whose value is replaced by `{{name}}` in recorded URLs and text (baseUrl...). */
  envVars: [string, string][];
  lastActivity: number;
  timer: NodeJS.Timeout;
}

export interface RecordingView {
  id: string;
  testId: string;
  envName: string;
  mode: RecordMode;
  steps: Step[];
  notes: string[];
}

const short = (s: string | undefined, n = 40): string => {
  const t = (s ?? '').replace(/\s+/g, ' ').trim();

  return t.length > n ? `${t.slice(0, n)}...` : t;
};

/** Records what a person does in a browser (shown live in the app) as test steps they can edit and replay. */
class Recorder {
  private readonly sessions = new Map<string, Recording>();

  async start(input: { testId: string; envId: string; url: string }): Promise<RecordingView> {
    const test = getTest(input.testId);
    const { env, vars } = environmentValues(input.envId);
    const url = input.url.replace(/\{\{\s*([\w-]+)\s*\}\}/g, (m, k: string) => vars[k] ?? m).trim();
    if (!/^https?:\/\//i.test(url)) {
      throw new E2eError(400, 'Start from an http(s) URL (variables of the environment are filled in)');
    }
    const browser = new BrowserSession({ ...test.settings.browser, headless: true }, loadSignIn(env.id));
    const rec: Recording = {
      id: randomUUID().replace(/-/g, '').slice(0, 16),
      testId: test.id,
      envId: env.id,
      envName: env.name,
      browser,
      steps: [],
      mode: 'act',
      notes: [],
      // Longest first, so {{baseUrl}}/api wins over a shorter overlapping value; only URL-like values, never secrets.
      envVars: Object.entries(vars)
        .filter(([k, v]) => v.length >= 8 && /^https?:\/\//i.test(v) && !env.vars.find((x) => x.key === k)?.secret)
        .sort((a, b) => b[1].length - a[1].length),
      lastActivity: Date.now(),
      timer: setTimeout(() => undefined, 0),
    };
    this.sessions.set(rec.id, rec);
    this.touch(rec);
    try {
      await browser.record((ev) => this.onEvent(rec, ev));
      await browser.open(url, 60_000);
    } catch (e) {
      await this.close(rec.id);
      throw new E2eError(502, `Could not open ${url}: ${(e as Error).message.split('\n')[0]}`);
    }
    this.add(rec, { type: 'browser', title: 'Open page', config: { action: 'navigate', url: this.templated(rec, url) } });

    return this.view(rec);
  }

  get(id: string): RecordingView {
    return this.view(this.need(id));
  }

  async frame(id: string): Promise<LiveFrame | undefined> {
    return this.need(id).browser.frame();
  }

  async input(id: string, ev: LiveInput): Promise<RecordingView> {
    const rec = this.need(id);
    this.touch(rec);
    if (rec.mode === 'check' && ev.type === 'click') {
      const el = await rec.browser.elementAt(ev.x, ev.y);
      if (!el) {
        throw new E2eError(404, 'No element there');
      }
      const field = el.kind === 'field';
      this.add(rec, {
        type: 'browser',
        title: `Check ${short(el.label || el.text || el.value || el.selector)}`,
        config: { action: 'read', selector: el.selector },
        assertions: [{ id: newId(), path: field ? 'value' : 'text', op: 'eq', expected: field ? (el.value ?? '') : el.text }],
      });

      return this.view(rec);
    }
    if (ev.type === 'navigate') {
      this.add(rec, { type: 'browser', title: 'Open page', config: { action: 'navigate', url: this.templated(rec, ev.url) } });
    } else if (ev.type === 'back') {
      rec.notes.push('Back is not recorded: add an Open page step if the test needs it.');
    }
    await rec.browser.input(ev);

    return this.view(rec);
  }

  setMode(id: string, mode: RecordMode): RecordingView {
    const rec = this.need(id);
    rec.mode = mode;
    this.publish(rec);

    return this.view(rec);
  }

  removeStep(id: string, stepId: string): RecordingView {
    const rec = this.need(id);
    rec.steps = rec.steps.filter((s) => s.id !== stepId);
    this.publish(rec);

    return this.view(rec);
  }

  /** Stops recording; the steps go back to the designer, which inserts them (so they can be undone like any edit). */
  async finish(id: string): Promise<RecordingView> {
    const rec = this.need(id);
    const view = this.view(rec);
    // A sign-in done while recording is kept like a Sign in step would, so the replay starts signed in.
    const state = await rec.browser.storageStateNow().catch(() => undefined);
    if (state && (state.cookies.length || state.origins.length)) {
      saveSignIn(rec.envId, state);
    }
    await this.close(id);

    return view;
  }

  async close(id: string): Promise<void> {
    const rec = this.sessions.get(id);
    if (!rec) {
      return;
    }
    this.sessions.delete(id);
    clearTimeout(rec.timer);
    await rec.browser.close();
    bus.publish('e2e.recording', { id, closed: true });
  }

  async shutdown(): Promise<void> {
    await Promise.all([...this.sessions.keys()].map((id) => this.close(id)));
  }

  private need(id: string): Recording {
    const rec = this.sessions.get(id);
    if (!rec) {
      throw new E2eError(404, 'The recording has ended');
    }

    return rec;
  }

  private touch(rec: Recording): void {
    rec.lastActivity = Date.now();
    clearTimeout(rec.timer);
    rec.timer = setTimeout(() => void this.close(rec.id), IDLE_CLOSE_MS);
    rec.timer.unref();
  }

  private templated(rec: Recording, text: string): string {
    for (const [k, v] of rec.envVars) {
      if (text.startsWith(v)) {
        return `{{${k}}}${text.slice(v.length)}`;
      }
    }

    return text;
  }

  private onEvent(rec: Recording, ev: RecordedEvent): void {
    this.touch(rec);
    const el = ev.el;
    const name = short(el.label || el.text || el.value || el.selector);
    const last = rec.steps.at(-1);
    const lastConfig = last?.config as BrowserConfig | undefined;
    switch (ev.kind) {
      case 'click':
        this.add(rec, { type: 'browser', title: `Click ${name}`, config: { action: 'click', selector: el.selector } });
        break;
      case 'check':
      case 'uncheck':
        this.add(rec, { type: 'browser', title: `${ev.kind === 'check' ? 'Check' : 'Uncheck'} ${name}`, config: { action: ev.kind, selector: el.selector } });
        break;
      case 'select':
        this.add(rec, {
          type: 'browser',
          title: `Select ${short(ev.value)} in ${name}`,
          config: { action: 'select', selector: el.selector, value: ev.value ?? '' },
        });
        break;
      case 'fill': {
        // Enter and the change that follows report the same value: keep one step.
        if (lastConfig?.action === 'fill' && lastConfig.selector === el.selector) {
          if (lastConfig.value === ev.value || el.secret) {
            return;
          }
          rec.steps.pop();
        }
        let value = ev.value ?? '';
        if (el.secret) {
          value = '{{password}}';
          rec.notes.push('A password was typed: it is recorded as {{password}}. Add a secret variable "password" to the environment.');
        }
        this.add(rec, { type: 'browser', title: `Fill ${name}`, config: { action: 'fill', selector: el.selector, value } });
        break;
      }
      case 'press':
        this.add(rec, { type: 'browser', title: `Press ${ev.key} in ${name}`, config: { action: 'press', selector: el.selector, key: ev.key ?? 'Enter' } });
        break;
    }
  }

  private add(rec: Recording, step: Omit<Step, 'id' | 'assertions' | 'extract'> & Partial<Pick<Step, 'assertions' | 'extract'>>): void {
    if (rec.steps.length >= MAX_STEPS) {
      return;
    }
    rec.steps.push({ id: newId(), assertions: [], extract: [], ...step });
    this.publish(rec);
  }

  private publish(rec: Recording): void {
    bus.publish('e2e.recording', { id: rec.id });
  }

  private view(rec: Recording): RecordingView {
    return { id: rec.id, testId: rec.testId, envName: rec.envName, mode: rec.mode, steps: rec.steps, notes: [...new Set(rec.notes)] };
  }
}

export const recorder = new Recorder();
