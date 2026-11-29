import { spawn } from 'node:child_process';
import { cpSync, lstatSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { paths } from '../config.js';
import { defaultBranch, ensureRepo, git } from '../git.js';
import type { RepoConfig } from '../settings.js';
import { newId } from '../util.js';
import { isTestPath } from './analysis.js';
import type { TaskSpec, VerifyResult } from './types.js';

const ID = ['-c', 'user.name=Orrery', '-c', 'user.email=orrery@localhost'];
const VERIFY_TIMEOUT_MS = 15 * 60_000;

/**
 * What candidates and checks run with. The container's NODE_ENV=production makes npm leave out dev dependencies (so there is
 * no test runner), and the app's own keys are nobody else's business.
 */
export const CLEAN_ENV: Record<string, undefined> = { NODE_ENV: undefined, ORRERY_MASTER_KEY: undefined, ORRERY_INTERNAL_TOKEN: undefined };

export async function shell(command: string, cwd: string, timeoutMs = VERIFY_TIMEOUT_MS): Promise<VerifyResult & { output: string }> {
  const started = performance.now();
  const win = process.platform === 'win32';
  return new Promise((resolve) => {
    const child = spawn(win ? 'cmd' : 'sh', win ? ['/d', '/s', '/c', command] : ['-c', command], {
      cwd,
      env: { ...process.env, ...CLEAN_ENV, CI: '1' },
      detached: !win,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    let timedOut = false;
    let ended = false;
    const add = (d: Buffer): void => {
      output = (output + d.toString()).slice(-2_000_000);
    };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        // The whole group: killing only the shell leaves the test runner behind.
        process.kill(win ? child.pid! : -child.pid!, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }, timeoutMs);
    const end = (code: number | null): void => {
      if (ended) {
        return;
      }
      ended = true;
      clearTimeout(timer);
      resolve({
        command,
        exitCode: timedOut ? null : code,
        passed: code === 0 && !timedOut,
        durationMs: Math.round(performance.now() - started),
        timedOut,
        outputTail: output.slice(-4000),
        output,
      });
    };
    child.on('error', (e) => {
      output += e.message;
      end(-1);
    });
    child.on('close', end);
  });
}

/**
 * A clone of its own on the app's volume, at exactly `commit`, with no remote: nothing can be pushed, no other candidate's
 * branch can be read from it, and installing packages does not crawl over a mounted Windows folder.
 */
export async function privateClone(repo: RepoConfig, branch: string, commit?: string): Promise<{ dir: string; commit: string; base: string }> {
  const source = await ensureRepo(repo);
  const base = await defaultBranch(source);
  const at = commit ?? (await git(['rev-parse', `origin/${base}`], source));
  const dir = path.join(paths.compareWork, newId(), 'repo');
  mkdirSync(path.dirname(dir), { recursive: true });
  await git(['init', '--quiet', dir]);
  // Only this commit: the clone the app keeps also has branches of other work.
  await git(['fetch', '--quiet', '--no-tags', source, `refs/remotes/origin/${base}`], dir);
  await git(['checkout', '--quiet', '-B', branch, at], dir);
  // Without an identity the first commit of every candidate fails, and it loses a step to finding out.
  await git(['config', 'user.name', 'Candidate'], dir);
  await git(['config', 'user.email', 'candidate@localhost'], dir);
  return { dir, commit: at, base };
}

export async function commitAll(dir: string, message: string): Promise<void> {
  await git(['add', '-A'], dir);
  if (await git(['diff', '--cached', '--name-only'], dir)) {
    await git([...ID, 'commit', '--quiet', '--no-verify', '-m', message], dir);
  }
}

/** Pathspecs of everything but the framework's files. */
export const productOnly = (artifacts: string[]): string[] => ['--', '.', ...artifacts.flatMap((a) => [`:(exclude,glob)${a}`, `:(exclude,glob)${a}/**`])];

/** The result as plain files: without the framework's files and without git history, which names the candidate. */
export async function exportTree(dir: string, ref: string, target: string, artifacts: string[]): Promise<void> {
  const tmp = `${target}.tmp`;
  await git(['clone', '--quiet', '--no-hardlinks', '--no-checkout', dir, tmp]);
  try {
    await git(['checkout', '--quiet', '--detach', ref], tmp);
    const kept = (await git(['ls-files', '-z', ...productOnly(artifacts)], tmp)).split('\0').filter(Boolean);
    mkdirSync(target, { recursive: true });
    for (const file of kept) {
      // A link could point out of the folder the judge reads.
      if (lstatSync(path.join(tmp, file)).isFile()) {
        cpSync(path.join(tmp, file), path.join(target, file));
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const CONFIG_FILE =
  /(^|\/)(package\.json|tsconfig[^/]*\.json|\.?eslint[^/]*|\.prettier[^/]*|vite(st)?\.config\.[a-z]+|jest\.config\.[a-z]+|pytest\.ini|pyproject\.toml|setup\.cfg|Makefile)$|^\.github\/workflows\//;
const SUPPRESSION =
  /\b(it|test|describe)\.(skip|only|todo)\b|\bx(it|describe)\(|@ts-(ignore|nocheck)|eslint-disable|@pytest\.mark\.skip|\[Ignore\]|\[Fact\(Skip/;

/** What in a change can make a passing check meaningless. */
export function integrityOf(files: { path: string; deletions: number; isTest: boolean }[], added: string[]): string[] {
  const out: string[] = [];
  const list = (f: { path: string }[]): string =>
    f
      .map((x) => x.path)
      .slice(0, 5)
      .join(', ');
  const tests = files.filter((f) => f.isTest && f.deletions > 0);
  if (tests.length) {
    out.push(`Changed or removed existing test lines: ${list(tests)}`);
  }
  const configs = files.filter((f) => CONFIG_FILE.test(f.path));
  if (configs.length) {
    out.push(`Changed build, lint or test configuration: ${list(configs)}`);
  }
  const suppressed = added.filter((l) => SUPPRESSION.test(l)).length;
  if (suppressed) {
    out.push(`Added ${suppressed} skipped test(s) or suppressed check(s)`);
  }
  return out;
}

export interface Verification {
  verify?: VerifyResult;
  acceptance?: VerifyResult;
  testsDetect?: boolean;
  log: string;
}

/**
 * Checks a result in a clean copy of what was committed, so nothing the agent left on disk (a patched node_modules, an ignored
 * file) can make it pass: the check command, the hidden acceptance test, and whether its tests fail on the original code.
 */
export async function verifyResult(
  dir: string,
  ref: string,
  base: string,
  task: Pick<TaskSpec, 'setupCommand' | 'verifyCommand' | 'acceptance'>,
): Promise<Verification> {
  const root = path.join(paths.compareWork, newId());
  const copy = path.join(root, 'check');
  const out: Verification = { log: '' };
  const run = async (command: string): Promise<VerifyResult> => {
    const { output, ...r } = await shell(command, copy);
    out.log += `\n$ ${command}\n${output}\n[exit ${r.timedOut ? 'timeout' : r.exitCode}]\n`;
    return r;
  };
  try {
    mkdirSync(root, { recursive: true });
    await git(['clone', '--quiet', '--no-hardlinks', dir, copy]);
    await git(['checkout', '--quiet', '--detach', ref], copy);
    if (task.setupCommand) {
      const setup = await run(task.setupCommand);
      if (!setup.passed) {
        // The result cannot even be installed: a failed check, not a missing one.
        out.verify = task.verifyCommand ? setup : undefined;
        out.acceptance = task.acceptance ? setup : undefined;
        return out;
      }
    }
    if (task.verifyCommand) {
      out.verify = await run(task.verifyCommand);
      const changed = (await git(['diff', '--name-status', '--no-renames', '-z', base, ref], copy)).split('\0');
      const entries = Array.from({ length: Math.floor(changed.length / 2) }, (_, i) => ({ status: changed[2 * i], file: changed[2 * i + 1] }));
      const source = entries.filter((e) => !isTestPath(e.file));
      if (out.verify.passed && source.length && entries.some((e) => isTestPath(e.file) && e.status !== 'D')) {
        // The original code with the candidate's tests.
        for (const e of source) {
          if (e.status === 'A') {
            rmSync(path.join(copy, e.file), { force: true });
          } else {
            await git(['checkout', '--quiet', base, '--', e.file], copy);
          }
        }
        out.testsDetect = !(await run(task.verifyCommand)).passed;
        await git(['reset', '--quiet', '--hard', ref], copy);
      }
    }
    if (task.acceptance) {
      const file = path.resolve(copy, task.acceptance.path);
      mkdirSync(path.dirname(file), { recursive: true });
      // A candidate could have made that folder a link to somewhere else.
      if (!realpathSync(path.dirname(file)).startsWith(realpathSync(copy))) {
        throw new Error('The folder of the acceptance test leads out of the checkout.');
      }
      rmSync(file, { force: true });
      writeFileSync(file, task.acceptance.content);
      out.acceptance = await run(task.acceptance.command);
    }
    return out;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
