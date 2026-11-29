import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const dir = vi.hoisted(() => {
  const fs = process.getBuiltinModule('node:fs');
  const os = process.getBuiltinModule('node:os');
  const d = fs.mkdtempSync(`${os.tmpdir()}/orrery-compare-git-`);
  process.env.ORRERY_DATA = d;
  process.env.ORRERY_AUTH = 'none';

  return d;
});

const fake = vi.hoisted(() => ({ reminders: 0, stubborn: false, envs: [] as Record<string, unknown>[], asks: [] as unknown[] }));

/** The "origin" repository the candidates work from, created by the test. */
const origin = vi.hoisted(() => ({ dir: '' }));

// The plan must not depend on the machine the tests run on: a small, busy CI runner rightly asks for a confirmation.
vi.mock('../server/compare/capacity', async (original) => ({
  ...(await original<object>()),
  sampleHost: async () => ({ cpuCores: 16, cpuBusy: 0, memTotalMb: 32_768, memAvailableMb: 24_000, limitedBy: 'host', platform: 'linux', sampledAt: 0 }),
}));

/** What the fake agents do in their checkout: one commits its work, one leaves it uncommitted, one does nothing. */
vi.mock('../server/engine/registry', async (original) => {
  const real = await original<typeof import('../server/engine/registry')>();
  type Options = Parameters<ReturnType<typeof real.engineFor>['createSession']>[0];
  const fs = process.getBuiltinModule('node:fs');
  const cp = process.getBuiltinModule('node:child_process');
  const git = (cwd: string, ...args: string[]): string =>
    cp.execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();
  const write = (cwd: string, file: string, text: string): void => {
    fs.mkdirSync(`${cwd}/${file.split('/').slice(0, -1).join('/') || '.'}`, { recursive: true });
    fs.writeFileSync(`${cwd}/${file}`, text);
  };
  return {
    ...real,
    engineFor: (id: string) => ({
      id,
      label: id,
      createSession: (o: Options) => ({
        model: `${id}-model`,
        async start() {},
        async prompt(text: string) {
          fake.envs.push(o.env ?? {});
          fake.asks.push(o.askPermission);
          if (/You ended your turn/.test(text)) {
            fake.reminders++;
            if (fake.stubborn) {
              return 'end_turn';
            }
            o.bridge.reportStatus({ summary: 'done after a reminder' });
            return 'end_turn';
          }
          if (/FRAMEWORK STEP 1/.test(text)) {
            write(o.cwd, 'specs/plan.md', 'plan\nplan\n');
            return 'end_turn';
          }
          const cwd = o.cwd;
          if (id === 'claude') {
            write(
              cwd,
              'src/feature.js',
              'export function retry(fn) {\n  for (let i = 0; i < 3; i++) {\n    try {\n      return fn();\n    } catch (e) {\n      if (i === 2) throw e;\n    }\n  }\n}\n',
            );
            write(cwd, 'test/feature.test.js', 'import { retry } from "../src/feature.js";\nretry(() => 1);\n');
            git(cwd, 'add', '-A');
            git(cwd, 'commit', '-m', 'retry');
            // While the first candidate works, the base branch moves on: later candidates must not start from it.
            write(origin.dir, 'moved.txt', 'someone else changed main\n');
            git(origin.dir, 'add', '-A');
            git(origin.dir, 'commit', '-m', 'main moved');
          } else if (id === 'codex') {
            write(cwd, 'src/feature.js', 'export const retry = (fn) => fn();\n');
            // left uncommitted, the way an agent sometimes ends
          }
          o.onUsage?.({ inputTokens: 500, outputTokens: 100 });
          if (id !== 'copilot') {
            o.bridge.reportStatus({ summary: `done by ${id}` });
          }
          return 'end_turn';
        },
        async cancel() {},
        dispose() {},
      }),
    }),
  };
});

const cp = await import('node:child_process');
const fs = await import('node:fs');
const { registerApi } = await import('../server/api');
const { openDb } = await import('../server/db');
const { settings } = await import('../server/settings');
const { initVault } = await import('../server/vault');
const { compare } = await import('../server/compare/service');
const { exportTree, shell } = await import('../server/compare/verify');
type View = import('../server/compare/types').ComparisonView;

const git = (cwd: string, ...args: string[]): string =>
  cp.execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();

let app: FastifyInstance;

beforeAll(async () => {
  origin.dir = path.join(dir, 'origin');
  fs.mkdirSync(origin.dir, { recursive: true });
  git(origin.dir, 'init', '-b', 'main');
  fs.writeFileSync(path.join(origin.dir, 'README.md'), '# sample\n');
  git(origin.dir, 'add', '-A');
  git(origin.dir, 'commit', '-m', 'initial');

  initVault(path.join(dir, 'master.key'));
  openDb(path.join(dir, 'app.db'));
  settings.set('engine', { default: 'copilot', acp: { claude: { enabled: true }, codex: { enabled: true } } });
  settings.set('repos', [{ name: 'sample', url: origin.dir }]);
  app = Fastify();
  registerApi(app);
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

async function finished(id: string): Promise<View> {
  for (let i = 0; i < 800; i++) {
    const view = compare.get(id)!;
    if (['done', 'failed', 'stopped'].includes(view.status)) {
      return view;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('The comparison did not finish');
}

const exists = `node -e "process.exit(require('fs').existsSync('src/feature.js') ? 0 : 1)"`;

describe('comparing code changes in real checkouts', () => {
  let view: View;
  let baseCommit: string;

  beforeAll(async () => {
    baseCommit = git(origin.dir, 'rev-parse', 'HEAD');
    const res = await app.inject({
      method: 'POST',
      url: '/api/compare',
      payload: {
        task: { kind: 'implement', title: 'Add retries', prompt: 'Retry three times.', repo: 'sample', verifyCommand: exists },
        candidates: [{ engine: 'claude' }, { engine: 'codex' }, { engine: 'copilot' }],
        strategy: 'sequential',
      },
    });
    expect(res.statusCode).toBe(200);
    view = await finished(res.json().id);
  }, 60_000);

  it('gives each candidate its own branch, all starting from the commit the first one started from', () => {
    expect(view.status).toBe('done');
    expect(view.baseCommit).toBe(baseCommit);
    expect(view.baseBranch).toBe('main');
    const branches = view.candidates.map((c) => c.branch);
    expect(new Set(branches).size).toBe(3);
    expect(branches.every((b) => b?.includes('compare/'))).toBe(true);
    expect(view.candidates.every((c) => c.status === 'done')).toBe(true);
  });

  it('measures what a candidate committed: files, lines, tests and complexity', () => {
    const claude = view.candidates[0].metrics;
    expect(claude.diff).toMatchObject({ files: 2, additions: 11, deletions: 0, newFiles: 2, testFiles: 1, testAdditions: 2 });
    expect(claude.complexity?.maxNesting).toBeGreaterThanOrEqual(3);
    expect(claude.complexity?.branchDensity).toBeGreaterThan(0);
  });

  it('commits what a candidate left uncommitted, and counts it', () => {
    const codex = view.candidates[1];
    expect(codex.metrics.diff).toMatchObject({ files: 1, additions: 1 });
    expect(git(codex.checkoutDir!, 'log', '-1', '--format=%s')).toBe('Uncommitted work of the candidate');
  });

  it('counts a candidate that changed nothing as exactly that', () => {
    expect(view.candidates[2].metrics.diff).toMatchObject({ files: 0, additions: 0, deletions: 0 });
    expect(view.candidates[2].metrics.complexity).toBeUndefined();
  });

  it('does not let a base branch that moved on during the comparison leak into later candidates', () => {
    // main got a new commit while the first candidate worked; the others still start from the pinned one
    expect(git(origin.dir, 'rev-parse', 'HEAD')).not.toBe(baseCommit);
    for (const c of view.candidates.slice(1)) {
      const tree = git(c.checkoutDir!, 'ls-files');
      expect(tree).not.toContain('moved.txt');
    }
    expect(view.candidates[1].metrics.diff?.fileList.map((f) => f.path)).toEqual(['src/feature.js']);
  });

  it('runs the check command in each checkout and records pass or fail', () => {
    expect(view.candidates.map((c) => c.metrics.verify?.passed)).toEqual([true, true, false]);
    expect(view.candidates[2].metrics.verify).toMatchObject({ exitCode: 1, command: exists });
  });

  it('keeps each candidate patch to read later', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/compare/${view.id}/candidates/${view.candidates[0].id}/files/patch` });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('+++ b/src/feature.js');
    expect(res.body).not.toContain('moved.txt');
  });

  it('records usage for each candidate', () => {
    expect(view.candidates[0].metrics.tokens).toMatchObject({ input: 500, output: 100 });
  });
});

describe('isolation', () => {
  it('leaves nothing to push to, and no branch of another candidate to read', async () => {
    const c = compare.list()[0].candidates;
    for (const x of c) {
      expect(git(x.checkoutDir!, 'remote')).toBe('');
      expect(git(x.checkoutDir!, 'for-each-ref', '--format=%(refname:short)')).toBe(x.branch);
    }
    expect(fake.envs.every((e) => 'NODE_ENV' in e && e.NODE_ENV === undefined)).toBe(true);
    expect(fake.asks.every((a) => a === true)).toBe(true);
  });
});

async function run(payload: Record<string, unknown>): Promise<View> {
  const res = await app.inject({ method: 'POST', url: '/api/compare', payload: { strategy: 'sequential', ...payload } });
  expect(res.json().error).toBeUndefined();
  return finished(res.json().id);
}
const base = { kind: 'implement', title: 'Add retries', prompt: 'Retry three times.', repo: 'sample' };

describe('ending too early', () => {
  it('reminds an agent that stopped without reporting, and lets it finish', async () => {
    fake.reminders = 0;
    const v = await run({ task: base, candidates: [{ engine: 'copilot' }, { engine: 'codex' }] });
    expect(fake.reminders).toBe(1);
    expect(v.candidates[0]).toMatchObject({ status: 'done', summary: 'done after a reminder' });
    expect(v.candidates[0].metrics.phases?.map((p) => p.name)).toEqual(['work', 'reminder']);
  });

  it('does not call it done when reminders do not help', async () => {
    fake.stubborn = true;
    try {
      const v = await run({ task: base, candidates: [{ engine: 'copilot' }, { engine: 'codex' }] });
      expect(v.candidates.map((c) => c.status)).toEqual(['incomplete', 'done']);
      expect(v.confidence?.level).toBe('low');
    } finally {
      fake.stubborn = false;
    }
  });
});

describe('disk space', () => {
  it('does not keep installed packages, but keeps the work', async () => {
    const setupCommand = 'mkdir -p node_modules && echo x > node_modules/big && echo node_modules > .git/info/exclude';
    const v = await run({ task: { ...base, setupCommand }, candidates: [{ engine: 'claude' }, { engine: 'codex' }] });
    for (const c of v.candidates) {
      expect(fs.existsSync(path.join(c.checkoutDir!, 'node_modules'))).toBe(false);
      expect(fs.existsSync(path.join(c.checkoutDir!, 'src/feature.js'))).toBe(true);
    }
  });
});

describe('checks', () => {
  // The candidates' test file only "passes" where src/feature.js exists.
  const verifyCommand = `node -e "const f=require('fs');process.exit(f.existsSync('test/feature.test.js')&&!f.existsSync('src/feature.js')?1:0)"`;

  it('tells tests that catch the problem from tests that prove nothing', async () => {
    const good = await run({ task: { ...base, verifyCommand }, candidates: [{ engine: 'claude' }, { engine: 'codex' }] });
    expect(good.baseline?.passed).toBe(true);
    expect(good.candidates.map((c) => c.metrics.testsDetect)).toEqual([true, undefined]);
    const blind = await run({ task: { ...base, verifyCommand: 'exit 0' }, candidates: [{ engine: 'claude' }, { engine: 'codex' }] });
    expect(blind.candidates[0].metrics.testsDetect).toBe(false);
  });

  it('runs a hidden acceptance test the candidates cannot see', async () => {
    const acceptance = {
      path: 'test/hidden/accept.js',
      content: "process.exit(require('fs').readFileSync('src/feature.js','utf8').includes('i < 3') ? 0 : 1);",
      command: 'node test/hidden/accept.js',
    };
    const v = await run({ task: { ...base, acceptance }, candidates: [{ engine: 'claude' }, { engine: 'codex' }] });
    expect(v.candidates.map((c) => c.metrics.acceptance?.passed)).toEqual([true, false]);
    for (const c of v.candidates) {
      expect(fs.existsSync(path.join(c.checkoutDir!, acceptance.path))).toBe(false);
    }
  });

  it('refuses an acceptance test outside the repository', async () => {
    for (const bad of ['../x.js', '/etc/x', 'a/../../x', 'C:\\x', '.git/hooks/x']) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/compare',
        payload: { task: { ...base, acceptance: { path: bad, content: 'x', command: 'x' } }, candidates: [{ engine: 'claude' }, { engine: 'codex' }] },
      });
      expect(res.statusCode).toBe(400);
    }
  });

  it('starts no candidate when the setup fails on the unchanged code', async () => {
    const v = await run({ task: { ...base, setupCommand: 'exit 3', verifyCommand: 'exit 0' }, candidates: [{ engine: 'claude' }, { engine: 'codex' }] });
    expect(v.candidates.map((c) => c.status)).toEqual(['skipped', 'skipped']);
    expect(v.candidates[0].error).toMatch(/setup command fails/);
  });
});

describe('with and without a framework', () => {
  const customWorkflow = {
    name: 'Plan first',
    setup: 'mkdir -p .plan && echo tool > .plan/tool.md',
    phases: ['FRAMEWORK STEP 1', 'FRAMEWORK STEP 2'],
    artifacts: ['.plan', 'specs'],
  };

  it('runs its steps, and keeps its files out of the diff, the metrics and the other candidate', async () => {
    const v = await run({ task: { ...base, customWorkflow }, candidates: [{ engine: 'codex', workflow: 'custom' }, { engine: 'codex' }] });
    const [withIt, without] = v.candidates;
    expect(withIt.label).toContain('Plan first');
    expect(withIt.metrics.phases?.map((p) => p.name)).toEqual(['Plan first 1', 'Plan first 2']);
    expect(withIt.metrics.frameworkLines).toBe(2);
    expect(withIt.metrics.diff?.fileList.map((f) => f.path)).toEqual(['src/feature.js']);
    expect(without.metrics.diff?.fileList).toEqual(withIt.metrics.diff?.fileList);
    const patch = await app.inject({ method: 'GET', url: `/api/compare/${v.id}/candidates/${withIt.id}/files/patch` });
    expect(patch.body).not.toMatch(/plan/i);
    expect(fs.existsSync(path.join(without.checkoutDir!, '.plan'))).toBe(false);
  });

  it('shows the judge neither git history nor framework files', async () => {
    const v = compare.list()[0];
    const target = path.join(dir, 'export');
    await exportTree(v.candidates.find((c) => c.spec.workflow === 'custom')!.checkoutDir!, 'HEAD', target, customWorkflow.artifacts);
    expect(fs.readdirSync(target).sort()).toEqual(expect.arrayContaining(['README.md', 'src']));
    expect(fs.readdirSync(target)).not.toEqual(expect.arrayContaining(['.git']));
    expect(fs.existsSync(path.join(target, 'specs'))).toBe(false);
    expect(fs.existsSync(path.join(target, '.plan'))).toBe(false);
  });
});

describe('commands', () => {
  it('are killed with everything they started when they take too long', async () => {
    const started = Date.now();
    const r = await shell('sleep 30 & sleep 30', dir, 300);
    expect(r).toMatchObject({ timedOut: true, passed: false, exitCode: null });
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});
