import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { bus, notify } from '../events.js';
import { rabbitmq } from '../rabbitmq/service.js';
import { errorMessage } from '../util.js';
import { BrowserSession, type LiveFrame, type LiveInput, type SignInCheck } from './browser.js';
import {
  type StepOutcome,
  runCommand,
  runHttp,
  runMcp,
  runRabbitExpect,
  runRabbitPublish,
  runSet,
  sleep,
  type TapWatch,
  watchQueue,
  withTimeout,
} from './steps.js';
import { writePageSnapshot } from './snapshot.js';
import { E2eError, ensureRunDir, environmentValues, getRun, getTest, loadSignIn, newId, pruneRuns, saveRun, saveSignIn, closeInterrupted } from './store.js';
import { clipDeep, coerce, evaluate, extractValue, maskSecrets, render } from './template.js';
import type {
  Artifact,
  BrowserConfig,
  CommandConfig,
  E2eRun,
  HttpConfig,
  ManualConfig,
  McpConfig,
  RabbitExpectConfig,
  RabbitPublishConfig,
  SetConfig,
  Step,
  StepResult,
  WaitConfig,
  WorkItemRef,
} from './types.js';

export interface StartOptions {
  envId: string;
  inputs?: Record<string, string>;
  /** Run only these steps (designer "run this step"). */
  only?: string[];
  /** Skip the steps before this one. */
  fromStepId?: string;
  /** Partial runs: variables the earlier steps produced in this run are reused. */
  seedFromRunId?: string;
  /** Records the run on this work item (a Technical or FA test task) instead of the test's own. */
  workItem?: WorkItemRef;
}

interface ManualDecision {
  passed: boolean;
  note?: string;
  images?: { mimeType: string; data: string }[];
}

interface Active {
  run: E2eRun;
  abort: AbortController;
  manual?: { stepId: string; resolve: (d: ManualDecision) => void };
  browser?: BrowserSession;
}

const SIGN_IN_WAIT_SEC = 600;
const SIGN_IN_SETTLE_MS = 5000;

const IMAGE_EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

const fileSlug = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'step';

const UNTRUSTED_CERT = /ERR_CERT_|CERT_AUTHORITY|UNABLE_TO_(GET_ISSUER|VERIFY_LEAF)|SELF_SIGNED_CERT|unable to verify the first certificate/i;

/** Adds what to do to errors people hit on internal sites. */
export function explainError(message: string, type: Step['type'], ignoreHttpsErrors: boolean): string {
  if (!UNTRUSTED_CERT.test(message)) {
    return message;
  }
  const hint =
    type === 'browser' && !ignoreHttpsErrors
      ? 'The site uses a certificate the browser does not trust (often an internal certificate authority). Click "Accept the certificate and run again" in the step Result tab, or turn on "Accept invalid HTTPS certificates" in the test settings (click Start on the canvas).'
      : 'The site uses a certificate that is not trusted here (often an internal certificate authority). Add the CA certificate to the Orrery container (NODE_EXTRA_CA_CERTS) or call the service over http.';

  return `${message}\n\n${hint}`;
}

const opensPage = (s: Step): boolean => s.type === 'browser' && !s.disabled && ['navigate', 'login'].includes((s.config as BrowserConfig).action);

/**
 * A browser step run alone has no page: each chosen browser step brings the browser steps from the nearest Open page
 * (or Sign in) before it, so it acts on the same page as in a full run.
 */
export function withPageSetup(plan: Step[], chosen?: string[]): { only?: string[]; replayed: Set<string> } {
  const replayed = new Set<string>();
  if (!chosen?.length) {
    return { only: chosen, replayed };
  }
  const set = new Set(chosen);
  for (const [i, s] of plan.entries()) {
    if (!chosen.includes(s.id) || s.type !== 'browser' || opensPage(s)) {
      continue;
    }
    let start = i - 1;
    while (start >= 0 && !opensPage(plan[start])) {
      start--;
    }
    for (let k = Math.max(0, start); start >= 0 && k < i; k++) {
      if (plan[k].type === 'browser' && !plan[k].disabled && !set.has(plan[k].id)) {
        set.add(plan[k].id);
        replayed.add(plan[k].id);
      }
    }
  }

  return { only: [...set], replayed };
}

class E2eRunner {
  private readonly active = new Map<string, Active>();

  init(): void {
    closeInterrupted();
  }

  shutdown(): void {
    for (const a of this.active.values()) {
      a.abort.abort();
    }
  }

  activeIds(): string[] {
    return [...this.active.keys()];
  }

  start(testId: string, options: StartOptions): E2eRun {
    const test = getTest(testId);
    const { env, vars: envVars } = environmentValues(options.envId);
    const plan = test.steps;
    if (options.only?.length && !plan.some((s) => options.only!.includes(s.id))) {
      throw new E2eError(400, 'None of the chosen steps is in the test');
    }
    if (options.fromStepId && !plan.some((s) => s.id === options.fromStepId)) {
      throw new E2eError(400, 'The start step is not in the test');
    }
    const fromIndex = options.fromStepId ? plan.findIndex((s) => s.id === options.fromStepId) : 0;
    const { only, replayed } = withPageSetup(plan, options.only);
    const now = Date.now();
    const inputs = Object.fromEntries(Object.entries(options.inputs ?? {}).filter(([k, v]) => typeof v === 'string' && test.vars.some((tv) => tv.key === k)));
    const run: E2eRun = {
      id: newId(),
      testId: test.id,
      testName: test.name,
      env: { id: env.id, name: env.name, vars: env.vars.map((v) => ({ key: v.key, value: v.secret ? '' : v.value, secret: v.secret })) },
      status: 'running',
      trigger: only?.length || fromIndex > 0 ? 'partial' : 'manual',
      workItem: options.workItem ?? test.workItem,
      story: options.workItem ? (test.story ?? test.workItem) : test.story,
      inputs,
      test,
      steps: plan.map((s, i) => {
        const excluded = s.disabled
          ? 'Disabled in the test'
          : only?.length
            ? !only.includes(s.id)
              ? 'Not part of this run'
              : undefined
            : i < fromIndex
              ? 'Before the start step of this run'
              : undefined;

        return {
          stepId: s.id,
          title: s.title,
          type: s.type,
          status: excluded ? 'skipped' : 'pending',
          attempts: 0,
          assertions: [],
          extracted: {},
          artifacts: [],
          logs: excluded ? [excluded] : replayed.has(s.id) ? ['Replayed to reach the page of the chosen step'] : [],
          manual: s.type === 'manual' ? { instructions: (s.config as ManualConfig).instructions } : undefined,
        } satisfies StepResult;
      }),
      vars: {},
      createdAt: now,
      startedAt: now,
      appVersion: config.version,
    };
    saveRun(run);
    const active: Active = { run, abort: new AbortController() };
    this.active.set(run.id, active);
    this.publish(run);
    let seed: Record<string, unknown> = {};
    if (options.seedFromRunId && run.trigger === 'partial') {
      try {
        const previous = getRun(options.seedFromRunId);
        if (previous.testId === test.id) {
          seed = previous.vars;
          run.seededFrom = previous.id;
        }
      } catch {
        // The previous run was deleted: the steps run without its values.
      }
    }
    void this.execute(active, envVars, seed).finally(() => {
      this.active.delete(run.id);
      pruneRuns(test.id);
    });

    return run;
  }

  cancel(runId: string): E2eRun {
    const a = this.active.get(runId);
    if (!a) {
      return getRun(runId);
    }
    a.abort.abort();

    return a.run;
  }

  decide(runId: string, stepId: string, decision: ManualDecision): E2eRun {
    const a = this.active.get(runId);
    if (!a?.manual || a.manual.stepId !== stepId) {
      throw new E2eError(409, 'This step is not waiting for a decision');
    }
    a.manual.resolve(decision);

    return a.run;
  }

  /** Screenshot of the run's browser for the live view; none when the run has no open browser. */
  async liveFrame(runId: string): Promise<LiveFrame | undefined> {
    const browser = this.active.get(runId)?.browser;

    return browser?.opened ? browser.frame() : undefined;
  }

  /** Only while the run waits for the person, so a click never races the steps. */
  async liveInput(runId: string, ev: LiveInput): Promise<void> {
    const a = this.active.get(runId);
    if (!a?.browser?.opened) {
      throw new E2eError(404, 'The run has no open browser');
    }
    if (a.run.status !== 'waiting') {
      throw new E2eError(409, 'The browser can be used while the run waits for you');
    }
    await a.browser.input(ev);
  }

  private publish(run: E2eRun): void {
    bus.publish('e2e.run', { id: run.id, testId: run.testId, status: run.status });
  }

  private save(run: E2eRun): void {
    saveRun(run);
    this.publish(run);
  }

  private async execute(a: Active, envVars: Record<string, string>, seed: Record<string, unknown>): Promise<void> {
    const { run } = a;
    const test = run.test;
    const { secretValues } = environmentValues(run.env.id);
    const secure = <T>(v: T): T => clipDeep(maskSecrets(v, secretValues));
    const vars: Record<string, unknown> = { envName: run.env.name, ...envVars };
    const browser = new BrowserSession(test.settings.browser, loadSignIn(run.env.id));
    a.browser = browser;
    const watches = new Map<string, TapWatch>();
    const usedMessages = new Set<string>();
    const dir = ensureRunDir(run.id);
    try {
      for (const v of test.vars) {
        vars[v.key] = coerce(render(run.inputs[v.key] ?? v.value, vars));
      }
      // Only values the earlier steps produced: environment and inputs (and masked secrets) are never taken from the old run.
      for (const [k, v] of Object.entries(seed)) {
        if (!(k in vars) && !(typeof v === 'string' && v.includes('••••••'))) {
          vars[k] = v;
        }
      }
      // Queues are watched from the start, so a message caused by an earlier step is not missed.
      for (const [i, step] of test.steps.entries()) {
        if (step.type !== 'rabbit-expect' || run.steps[i].status === 'skipped') {
          continue;
        }
        const c = step.config as RabbitExpectConfig;
        try {
          const target = { connectionId: c.connectionId, vhost: render(c.vhost, vars), queue: render(c.queue, vars) };
          const key = `${target.connectionId}|${target.vhost}|${target.queue}`;
          if (!watches.has(key)) {
            watches.set(key, await watchQueue(target, a.abort.signal));
            run.steps[i].logs.push(`Listening on ${target.queue} since the start of the run`);
          }
        } catch (e) {
          run.steps[i].logs.push(`Could not listen on the queue at the start: ${errorMessage(e)}`);
        }
      }

      let failed = false;
      for (const [i, step] of test.steps.entries()) {
        const result = run.steps[i];
        if (result.status === 'skipped') {
          continue;
        }
        if (a.abort.signal.aborted) {
          result.status = 'skipped';
          result.logs.push('Run cancelled');
          continue;
        }
        if (failed && test.settings.stopOnFailure && !step.alwaysRun) {
          result.status = 'skipped';
          result.logs.push('Skipped after an earlier failure');
          continue;
        }
        await this.runStep(a, step, result, i, vars, { browser, watches, usedMessages, dir, secure });
        run.vars = secure({ ...vars });
        this.save(run);
        if (result.status === 'failed' && !step.continueOnFail) {
          failed = true;
        }
      }
      run.status = a.abort.signal.aborted ? 'cancelled' : run.steps.some((s) => s.status === 'failed') ? 'failed' : 'passed';
    } catch (e) {
      run.status = a.abort.signal.aborted ? 'cancelled' : 'error';
      run.error = secure(errorMessage(e));
      run.steps.forEach((s) => {
        if (s.status === 'pending' || s.status === 'running' || s.status === 'waiting') {
          s.status = 'skipped';
        }
      });
    } finally {
      await browser.close();
      a.browser = undefined;
      for (const w of watches.values()) {
        if (w.startedByRun) {
          const [connId, vhost, queue] = w.key.split('|');
          await rabbitmq.stopTap(connId, vhost, queue).catch(() => undefined);
        }
      }
      run.endedAt = Date.now();
      run.vars = secure({ ...vars });
      this.save(run);
      if (run.trigger === 'manual') {
        const passed = run.steps.filter((s) => s.status === 'passed').length;
        notify({
          kind: 'e2e',
          title: `${run.testName}: ${run.status}`,
          body: `${passed}/${run.steps.length} steps passed on ${run.env.name}`,
          link: `/e2e/runs/${run.id}`,
          tag: `e2e-${run.id}`,
        });
      }
    }
  }

  private async runStep(
    a: Active,
    step: Step,
    result: StepResult,
    index: number,
    vars: Record<string, unknown>,
    ctx: { browser: BrowserSession; watches: Map<string, TapWatch>; usedMessages: Set<string>; dir: string; secure: <T>(v: T) => T },
  ): Promise<void> {
    const { run } = a;
    const test = run.test;
    const signal = a.abort.signal;
    const timeoutMs = (step.timeoutSec ?? test.settings.defaultTimeoutSec) * 1000;
    const attempts = step.retry?.attempts ?? 1;
    result.status = 'running';
    result.startedAt = Date.now();
    this.save(run);

    const addImage = (data: Buffer, mimeType: string, caption: string): void => {
      const file = `${String(index + 1).padStart(2, '0')}-${fileSlug(step.title)}-${result.artifacts.length + 1}.${IMAGE_EXT[mimeType] ?? 'png'}`;
      writeFileSync(path.join(ctx.dir, file), data);
      result.artifacts.push({ file, kind: mimeType.startsWith('image/') ? 'screenshot' : 'attachment', mimeType, caption, at: Date.now() } satisfies Artifact);
    };
    const screenshot = async (caption: string, fullPage = false, selector?: string): Promise<void> => {
      const file = `${String(index + 1).padStart(2, '0')}-${fileSlug(step.title)}-${result.artifacts.length + 1}.png`;
      if (await ctx.browser.screenshot(path.join(ctx.dir, file), { fullPage, selector })) {
        result.artifacts.push({ file, kind: 'screenshot', mimeType: 'image/png', caption, at: Date.now() });
      }
    };

    if (step.type === 'manual') {
      await this.manualStep(a, step, result, vars, (img, i) => addImage(Buffer.from(img.data, 'base64'), img.mimeType, `Evidence ${i + 1}`));
      result.endedAt = Date.now();
      result.durationMs = result.endedAt - result.startedAt;

      return;
    }
    if (step.type === 'browser' && (step.config as BrowserConfig).action === 'login') {
      await this.signInStep(a, step, result, vars, ctx.browser, ctx.secure, screenshot);
      await this.capturePage(result, ctx.browser, ctx.dir, step.id, ctx.secure);
      result.status = result.error ? 'failed' : 'passed';
      result.endedAt = Date.now();
      result.durationMs = result.endedAt - result.startedAt;

      return;
    }

    for (let attempt = 1; attempt <= attempts; attempt++) {
      result.attempts = attempt;
      result.error = undefined;
      let outcome: StepOutcome | undefined;
      try {
        outcome = await this.execStep(step, vars, ctx, signal, timeoutMs, run.id);
        if (step.type === 'browser' && (step.config as BrowserConfig).action === 'navigate' && (step.config as BrowserConfig).signIn !== 'off') {
          outcome = await this.signInAfterRedirect(a, step, result, (outcome.input as { url: string }).url, ctx.browser, outcome, ctx.secure);
        }
        // Checking an element waits like Playwright's expect(): the page may still be rendering after the previous action.
        if (step.type === 'browser' && (step.config as BrowserConfig).action === 'read' && step.assertions.length) {
          const until = Date.now() + (step.timeoutSec ? timeoutMs : Math.min(timeoutMs, 10_000));
          while (!step.assertions.every((x) => evaluate(x, outcome!.output, vars).passed) && Date.now() < until && !signal.aborted) {
            await sleep(250, signal).catch(() => undefined);
            outcome = await this.execStep(step, vars, ctx, signal, timeoutMs, run.id);
          }
        }
        result.input = ctx.secure(outcome.input);
        result.output = ctx.secure(outcome.output);
        outcome.logs?.forEach((l) => result.logs.push(ctx.secure(l)));
        outcome.images?.forEach((img) => addImage(Buffer.from(img.data, 'base64'), img.mimeType, img.caption ?? 'Image'));
        if (step.type === 'browser') {
          ctx.browser.takeLogs().forEach((l) => result.logs.push(ctx.secure(l)));
        }
        result.assertions = step.assertions.map((x) => ctx.secure(evaluate(x, outcome!.output, vars)));
        const extracted: Record<string, unknown> = {};
        const missing: string[] = [];
        if (!outcome.error && result.assertions.every((x) => x.passed)) {
          for (const x of step.extract.filter((e) => e.name)) {
            try {
              const value = extractValue(x, outcome.output);
              if (value === undefined) {
                missing.push(`${x.name} (nothing at "${x.path}"${x.regex ? ` matching /${x.regex}/` : ''})`);
              } else {
                extracted[x.name] = value;
              }
            } catch (e) {
              missing.push(`${x.name} (${errorMessage(e)})`);
            }
          }
        }
        const failedAssertions = result.assertions.filter((x) => !x.passed);
        result.error = outcome.error
          ? ctx.secure(outcome.error)
          : failedAssertions.length
            ? `${failedAssertions.length} of ${result.assertions.length} assertion(s) failed`
            : missing.length
              ? `Could not extract ${missing.join(', ')}`
              : undefined;
        if (!result.error) {
          Object.assign(vars, extracted);
          result.extracted = ctx.secure(extracted);
        }
      } catch (e) {
        result.error = ctx.secure(explainError(errorMessage(e), step.type, test.settings.browser.ignoreHttpsErrors));
        if (step.type === 'browser') {
          ctx.browser.takeLogs().forEach((l) => result.logs.push(ctx.secure(l)));
        }
      }
      if (step.type === 'browser') {
        const c = step.config as BrowserConfig;
        if (c.action === 'screenshot') {
          await screenshot(step.title, c.fullPage, c.selector);
        } else if (test.settings.screenshots === 'browser-steps' || (result.error && attempt === attempts)) {
          await screenshot(result.error ? `Failure (attempt ${attempt})` : `After ${c.action}`);
        }
        // The elements of the page, so checks can be picked instead of written (also after a failure: what was on the page?).
        await this.capturePage(result, ctx.browser, ctx.dir, step.id, ctx.secure);
      }
      if (!result.error || signal.aborted) {
        break;
      }
      if (attempt < attempts) {
        result.logs.push(`Attempt ${attempt} of ${attempts} failed: ${result.error}. Retrying in ${step.retry!.intervalSec}s.`);
        this.save(run);
        try {
          await sleep(step.retry!.intervalSec * 1000, signal);
        } catch {
          break;
        }
      }
    }
    result.status = result.error ? 'failed' : 'passed';
    if (signal.aborted && result.error) {
      result.error = 'Cancelled';
    }
    result.endedAt = Date.now();
    result.durationMs = result.endedAt - result.startedAt!;
  }

  private async execStep(
    step: Step,
    vars: Record<string, unknown>,
    ctx: { browser: BrowserSession; watches: Map<string, TapWatch>; usedMessages: Set<string> },
    signal: AbortSignal,
    timeoutMs: number,
    runId: string,
  ): Promise<StepOutcome> {
    switch (step.type) {
      case 'http':
        return runHttp(step.config as HttpConfig, vars, signal, timeoutMs);
      case 'browser': {
        const c = step.config as BrowserConfig;
        const resolved: BrowserConfig = {
          ...c,
          url: c.url !== undefined ? render(c.url, vars) : undefined,
          selector: c.selector !== undefined ? render(c.selector, vars) : undefined,
          value: c.value !== undefined ? render(c.value, vars) : undefined,
          key: c.key !== undefined ? render(c.key, vars) : undefined,
          script: c.script !== undefined ? render(c.script, vars) : undefined,
        };
        const started = Date.now();
        const output = await ctx.browser.run(resolved, timeoutMs);
        const { script, ...shown } = resolved;

        return { input: c.action === 'evaluate' ? resolved : shown, output: { ...output, durationMs: Date.now() - started } };
      }
      case 'mcp':
        return runMcp(step.config as McpConfig, vars, `e2e:${runId}`, timeoutMs);
      case 'rabbit-publish':
        return runRabbitPublish(step.config as RabbitPublishConfig, vars, signal);
      case 'rabbit-expect': {
        const c = step.config as RabbitExpectConfig;
        const target = { connectionId: c.connectionId, vhost: render(c.vhost, vars), queue: render(c.queue, vars) };
        const key = `${target.connectionId}|${target.vhost}|${target.queue}`;
        let watch = ctx.watches.get(key);
        if (!watch) {
          // Not watched from the start (queue name from an extracted value): existing messages count too.
          watch = { ...(await watchQueue(target, signal)), baseline: 0 };
          ctx.watches.set(key, watch);
        }

        return runRabbitExpect(c, vars, watch, ctx.usedMessages, signal, timeoutMs);
      }
      case 'command': {
        const assertsExit = step.assertions.some((x) => x.path.trim() === 'exitCode');

        return runCommand(step.config as CommandConfig, vars, signal, timeoutMs, assertsExit);
      }
      case 'wait': {
        const seconds = (step.config as WaitConfig).seconds;
        await sleep(seconds * 1000, signal);

        return { input: { seconds }, output: { waitedMs: seconds * 1000 } };
      }
      case 'set':
        return runSet(step.config as SetConfig, vars);
      case 'manual':
        throw new Error('Manual steps are handled separately');
    }
  }

  /**
   * Opens the page; when it is not signed in (a saved sign-in may still be valid), waits for the person to sign in in the
   * live view (any identity provider, MFA included), then keeps the cookies for the next runs on the environment.
   */
  private async signInStep(
    a: Active,
    step: Step,
    result: StepResult,
    vars: Record<string, unknown>,
    browser: BrowserSession,
    secure: <T>(v: T) => T,
    screenshot: (caption: string) => Promise<void>,
  ): Promise<void> {
    const { run } = a;
    const c = step.config as BrowserConfig;
    result.attempts = 1;
    let check: SignInCheck;
    try {
      check = {
        startUrl: render(c.url, vars).trim(),
        doneUrl: c.doneUrl ? render(c.doneUrl, vars) : undefined,
        doneSelector: c.doneSelector ? render(c.doneSelector, vars) : undefined,
      };
      new URL(check.startUrl);
    } catch (e) {
      result.error = e instanceof TypeError ? 'The sign-in step needs the absolute URL of a page that requires the sign-in' : errorMessage(e);
      return;
    }
    result.input = secure(check);
    try {
      await browser.open(check.startUrl, 60_000);
    } catch (e) {
      result.error = secure(explainError(errorMessage(e), 'browser', run.test.settings.browser.ignoreHttpsErrors));
      browser.takeLogs().forEach((l) => result.logs.push(secure(l)));
      await screenshot('Failure');
      return;
    }
    // Redirects to the identity provider (or back, with a saved sign-in) take a moment.
    let signedIn = false;
    for (const until = Date.now() + SIGN_IN_SETTLE_MS; Date.now() < until && !signedIn;) {
      await sleep(500, a.abort.signal).catch(() => undefined);
      signedIn = await browser.signedIn(check);
    }
    const reused = signedIn;
    let reason = '';
    if (!signedIn && !a.abort.signal.aborted) {
      ({ signedIn, reason } = await this.waitForSignIn(a, step, result, check, browser));
    }
    browser.takeLogs().forEach((l) => result.logs.push(secure(l)));
    await screenshot(signedIn ? 'Signed in' : 'Not signed in');
    const saved = signedIn && c.keepSession !== false && (await this.keepSignIn(run, browser));
    result.signIn = { url: check.startUrl, waiting: false, reused, saved };
    result.logs.push(reused ? 'Already signed in (saved sign-in of the environment).' : signedIn ? 'Signed in.' : reason);
    if (saved && !reused) {
      result.logs.push(`Sign-in kept for the next runs on ${run.env.name}.`);
    }
    const page = await browser.run({ action: 'read' }, 5000).catch(() => undefined);
    result.output = secure({ ...page, signedIn, reusedSignIn: reused });
    if (!signedIn) {
      result.error = reason || 'Not signed in';
      return;
    }
    result.assertions = step.assertions.map((x) => secure(evaluate(x, result.output, vars)));
    const failed = result.assertions.filter((x) => !x.passed).length;
    result.error = failed ? `${failed} of ${result.assertions.length} assertion(s) failed` : undefined;
  }

  private async capturePage(result: StepResult, browser: BrowserSession, dir: string, stepId: string, secure: <T>(v: T) => T): Promise<void> {
    try {
      const snapshot = await withTimeout(browser.snapshot(), 12_000, 'Page snapshot');
      if (snapshot) {
        writePageSnapshot(dir, stepId, secure(snapshot));
        result.page = { elements: snapshot.elements.length, truncated: snapshot.truncated };
      }
    } catch {
      // Evidence only: a page that cannot be read does not fail the step.
    }
  }

  /** Pauses the run until the person signs in in the live browser (or decides), up to the step timeout or 10 minutes. */
  private async waitForSignIn(
    a: Active,
    step: Step,
    result: StepResult,
    check: SignInCheck,
    browser: BrowserSession,
  ): Promise<{ signedIn: boolean; reason: string }> {
    const { run } = a;
    const waitSec = step.timeoutSec && step.type === 'browser' && (step.config as BrowserConfig).action === 'login' ? step.timeoutSec : SIGN_IN_WAIT_SEC;
    result.status = 'waiting';
    run.status = 'waiting';
    result.signIn = { url: check.startUrl, waiting: true };
    result.logs.push('Waiting for you to sign in in the live browser.');
    this.save(run);
    notify({ kind: 'e2e', title: `${run.testName} needs you`, body: `Sign in: ${step.title}`, link: `/e2e/runs/${run.id}`, tag: `e2e-${run.id}-${step.id}` });
    let reason = '';
    const signedIn = await new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (value: boolean, why = ''): void => {
        if (!done) {
          done = true;
          reason = why;
          clearInterval(poll);
          clearTimeout(timer);
          a.abort.signal.removeEventListener('abort', onAbort);
          resolve(value);
        }
      };
      const poll = setInterval(() => void browser.signedIn(check).then((ok) => ok && finish(true)), 1000);
      const timer = setTimeout(() => finish(false, `Not signed in within ${Math.round(waitSec / 60)} min`), waitSec * 1000);
      const onAbort = (): void => finish(false, 'Cancelled');
      a.abort.signal.addEventListener('abort', onAbort, { once: true });
      a.manual = { stepId: step.id, resolve: (d) => finish(d.passed, d.passed ? '' : `Marked as not signed in${d.note ? `: ${d.note}` : ''}`) };
    });
    a.manual = undefined;
    run.status = 'running';
    result.status = 'running';
    result.signIn = { url: check.startUrl, waiting: false };
    this.save(run);

    return { signedIn, reason };
  }

  private async keepSignIn(run: E2eRun, browser: BrowserSession): Promise<boolean> {
    const state = await browser.storageStateNow().catch(() => undefined);
    if (state) {
      saveSignIn(run.env.id, state);
    }

    return !!state;
  }

  /**
   * "Open page" that lands on a sign-in page (the app redirected to its identity provider): the run pauses for the person
   * to sign in, then goes on from the page that was asked for.
   */
  private async signInAfterRedirect(
    a: Active,
    step: Step,
    result: StepResult,
    requested: string,
    browser: BrowserSession,
    outcome: StepOutcome,
    secure: <T>(v: T) => T,
  ): Promise<StepOutcome> {
    if (!(await browser.landedOnSignIn(requested))) {
      return outcome;
    }
    const at = (outcome.output as { url?: string }).url ?? '';
    result.logs.push(`Redirected to a sign-in page (${at.split('?')[0]}).`);
    const { signedIn, reason } = await this.waitForSignIn(a, step, result, { startUrl: requested, samePage: true }, browser);
    if (!signedIn) {
      result.signIn = { url: requested, waiting: false };

      return { ...outcome, error: reason || 'Not signed in' };
    }
    // Back on the page that was asked for; the identity provider may have sent the browser elsewhere.
    if (!(await browser.signedIn({ startUrl: requested, samePage: true, strict: true }))) {
      await browser.open(requested, 60_000).catch(() => undefined);
    }
    const saved = await this.keepSignIn(a.run, browser);
    result.signIn = { url: requested, waiting: false, reused: false, saved };
    result.logs.push(`Signed in.${saved ? ` Sign-in kept for the next runs on ${a.run.env.name}.` : ''}`);
    browser.takeLogs().forEach((l) => result.logs.push(secure(l)));
    const page = await browser.run({ action: 'read' }, 5000);

    return { ...outcome, output: { ...page, durationMs: (outcome.output as { durationMs?: number }).durationMs, signedIn: true } };
  }

  private async manualStep(
    a: Active,
    step: Step,
    result: StepResult,
    vars: Record<string, unknown>,
    addImage: (img: { mimeType: string; data: string }, i: number) => void,
  ): Promise<void> {
    const { run } = a;
    result.status = 'waiting';
    run.status = 'waiting';
    const instructions = (step.config as ManualConfig).instructions;
    let shown = instructions;
    try {
      shown = render(instructions, vars);
    } catch (e) {
      result.logs.push(`Instructions shown as written: ${errorMessage(e)}`);
    }
    const { secretValues } = environmentValues(run.env.id);
    result.manual = { instructions: maskSecrets(shown, secretValues) };
    this.save(run);
    notify({
      kind: 'e2e',
      title: `${run.testName} needs you`,
      body: `Manual check: ${step.title}`,
      link: `/e2e/runs/${run.id}`,
      tag: `e2e-${run.id}-${step.id}`,
    });
    try {
      const decision = await new Promise<ManualDecision>((resolve, reject) => {
        a.manual = { stepId: step.id, resolve };
        a.abort.signal.addEventListener('abort', () => reject(new Error('Cancelled')), { once: true });
      });
      decision.images?.forEach(addImage);
      result.manual = { ...result.manual, passed: decision.passed, note: decision.note, at: Date.now() };
      result.status = decision.passed ? 'passed' : 'failed';
      result.error = decision.passed ? undefined : `Marked as failed${decision.note ? `: ${decision.note}` : ''}`;
    } catch {
      result.status = 'failed';
      result.error = 'Cancelled';
    } finally {
      a.manual = undefined;
      run.status = 'running';
    }
  }
}

export const e2eRunner = new E2eRunner();
