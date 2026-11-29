import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

let live: typeof import('../server/runs/live');
let clipOutput: typeof import('../server/runs/toolActivity').clipOutput;
let syncBranch: typeof import('../server/git').syncBranch;

beforeAll(async () => {
  // Given a data folder of its own (paths are fixed when the config module loads)
  process.env.ORRERY_DATA = mkdtempSync(path.join(tmpdir(), 'orrery-live-'));
  live = await import('../server/runs/live');
  ({ clipOutput } = await import('../server/runs/toolActivity'));
  ({ syncBranch } = await import('../server/git'));
});

const image = (data: string) => ({
  content: [
    { type: 'text', text: 'ok' },
    { type: 'image', data: Buffer.from(data).toString('base64'), mimeType: 'image/jpeg' },
  ],
});
const settle = () => new Promise((r) => setTimeout(r, 20));

describe('clipOutput', () => {
  it('keeps the start and the end of a long output', () => {
    // Given an output longer than the limit, ending with the failure
    const text = `start${'x'.repeat(10_000)}FAILED: 3 tests`;

    // When it is clipped
    const clipped = clipOutput(text);

    // Then both ends survive
    expect(clipped.startsWith('start')).toBe(true);
    expect(clipped.endsWith('FAILED: 3 tests')).toBe(true);
    expect(clipped).toContain('characters omitted');
    expect(clipOutput('short')).toBe('short');
  });
});

describe('live console', () => {
  it('returns only what was written since the last offset', () => {
    // Given a console log with a first command
    const file = live.consoleLogPath('run-console');
    writeFileSync(file, '$ dotnet build\nok\n');
    const first = live.readConsole('run-console', 0);

    // When more output arrives
    writeFileSync(file, '$ dotnet build\nok\n$ dotnet test\npassed\n');
    const next = live.readConsole('run-console', first.offset);

    // Then the second read has only the new part
    expect(first.text).toBe('$ dotnet build\nok\n');
    expect(next.text).toBe('$ dotnet test\npassed\n');
    expect(live.readConsole('missing-run', 0)).toEqual({ offset: 0, text: '', skipped: false });
  });

  it('rejects run ids that could leave the live folder', () => {
    expect(() => live.readConsole('../etc', 0)).toThrow('Invalid run id');
  });

  it.skipIf(process.platform === 'win32')('orrery-live mirrors output to the log and keeps the exit code', () => {
    // Given the installed tool and a log for the run
    live.installLiveTool();
    const log = live.consoleLogPath('run-tool');
    const tool = path.join(live.liveBinDir(), 'orrery-live');

    // When a failing command runs through it
    let code = 0;
    let out = '';
    try {
      execFileSync(tool, ['echo hello && exit 3'], { env: { ...process.env, ORRERY_LIVE_LOG: log } });
    } catch (e) {
      code = (e as { status: number }).status;
      out = String((e as { stdout: Buffer }).stdout);
    }

    // Then the agent still sees the output and the exit code, and the user sees it in the log
    expect(code).toBe(3);
    expect(out).toContain('hello');
    expect(readFileSync(log, 'utf8')).toBe('\n$ echo hello && exit 3\nhello\n[exit 3]\n');
  });
});

describe('ToolConsole', () => {
  const activity = (over: Partial<import('../server/runs/toolActivity').ToolActivity>): import('../server/runs/toolActivity').ToolActivity => ({
    id: 't1',
    title: 'bash',
    category: 'api',
    status: 'pending',
    startedAt: 1000,
    ...over,
  });

  it('copies a command, its growing output and its end to the console without repeating text', () => {
    // Given a test run console
    const tools = new live.ToolConsole('run-mirror');

    // When a request starts, prints a line, prints another and ends
    tools.update(activity({ status: 'in_progress', detail: 'curl https://host/x' }));
    tools.update(activity({ status: 'in_progress', detail: 'curl https://host/x', output: 'API GET https://host/x -> 200 12ms' }));
    tools.update(
      activity({
        status: 'completed',
        detail: 'curl https://host/x',
        output: 'API GET https://host/x -> 200 12ms\nAPI GET https://host/y -> 404 8ms',
        endedAt: 3500,
      }),
    );
    tools.update(activity({ status: 'completed', detail: 'curl https://host/x', endedAt: 3500 }));

    // Then every line shows once, in order, with the duration
    expect(live.readConsole('run-mirror', 0).text).toBe(
      '\n> api: curl https://host/x\nAPI GET https://host/x -> 200 12ms\nAPI GET https://host/y -> 404 8ms\n[completed 2.5s]\n',
    );
  });

  it('leaves the output of orrery-live commands to orrery-live and shortens other tools', () => {
    // Given a command through orrery-live and a browser snapshot
    const tools = new live.ToolConsole('run-mirror-2');

    // When both complete
    tools.update(
      activity({ id: 'a', category: 'shell', status: 'completed', detail: "orrery-live 'dotnet test'", output: 'already in the log', endedAt: 1000 }),
    );
    tools.update(activity({ id: 'b', category: 'browser', status: 'completed', detail: 'https://portal', output: 'x'.repeat(1000), endedAt: 1000 }));

    // Then the first prints no output, and the second a short start only
    const text = live.readConsole('run-mirror-2', 0).text;
    expect(text).not.toContain('already in the log');
    expect(text).toContain(`${'x'.repeat(300)}...`);
    expect(text).not.toContain('x'.repeat(301));
  });
});

describe('recordBrowserAction', () => {
  it('takes a screenshot after an action, without the typed text', async () => {
    // Given a browser server that returns a screenshot
    const screenshot = vi.fn(async () => image('frame'));

    // When the agent types a password into a field
    live.recordBrowserAction('run-browser', 'browser_type', { element: 'Password field', text: 'secret' }, { content: [] }, screenshot);
    await settle();

    // Then a frame is kept that names the element but not the text
    const frames = live.listBrowserFrames('run-browser');
    expect(screenshot).toHaveBeenCalledOnce();
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ n: 1, action: 'type', detail: 'Password field', mimeType: 'image/jpeg' });
    expect(JSON.stringify(frames)).not.toContain('secret');
    expect(readFileSync(live.browserFrame('run-browser', 1)!.file, 'utf8')).toBe('frame');
  });

  it('uses the image of an explicit screenshot and skips passive tools', async () => {
    // Given no extra screenshot should be needed
    const screenshot = vi.fn(async () => image('extra'));

    // When the agent takes its own screenshot and reads the page snapshot
    live.recordBrowserAction('run-own', 'browser_take_screenshot', {}, image('own'), screenshot);
    live.recordBrowserAction('run-own', 'browser_snapshot', {}, { content: [] }, screenshot);
    live.recordBrowserAction('run-own', 'datadog_search', {}, { content: [] }, screenshot);
    await settle();

    // Then only the agent's own image is kept
    expect(screenshot).not.toHaveBeenCalled();
    expect(live.listBrowserFrames('run-own').map((f) => f.action)).toEqual(['take screenshot']);
  });

  it('deletes the live data with the run', async () => {
    live.recordBrowserAction('run-gone', 'browser_take_screenshot', {}, image('x'), async () => image('y'));
    live.deleteLive('run-gone');

    expect(live.listBrowserFrames('run-gone')).toEqual([]);
  });
});

describe('syncBranch', () => {
  // syncBranch runs git itself, so the identity a merge commit needs must be in the environment (CI runners have none).
  const IDENTITY = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const before = Object.fromEntries(Object.keys(IDENTITY).map((k) => [k, process.env[k]]));
  beforeAll(() => Object.assign(process.env, IDENTITY));
  afterAll(() => {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
    }).trim();

  /** A clone on `feature` with its own commit, while origin/main moved on. */
  function setup(mainChange: string, featureChange: string): string {
    const root = mkdtempSync(path.join(tmpdir(), 'orrery-sync-'));
    const origin = path.join(root, 'origin.git');
    const work = path.join(root, 'work');
    mkdirSync(origin);
    git(origin, 'init', '--bare', '-b', 'main');
    git(root, 'clone', origin, work);
    writeFileSync(path.join(work, 'a.txt'), 'base\n');
    git(work, 'add', '.');
    git(work, 'commit', '-m', 'base');
    git(work, 'push', 'origin', 'main');
    git(work, 'checkout', '-b', 'feature');
    writeFileSync(path.join(work, 'a.txt'), featureChange);
    writeFileSync(path.join(work, 'feature.txt'), 'f\n');
    git(work, 'add', '.');
    git(work, 'commit', '-m', 'feature');
    git(work, 'checkout', 'main');
    writeFileSync(path.join(work, 'a.txt'), mainChange);
    writeFileSync(path.join(work, 'main.txt'), 'm\n');
    git(work, 'add', '.');
    git(work, 'commit', '-m', 'main moved');
    git(work, 'push', 'origin', 'main');
    git(work, 'checkout', 'feature');
    git(work, 'fetch', 'origin');

    return work;
  }

  it('merges the latest base into a branch with its own commits', async () => {
    // Given a feature branch behind origin/main without conflicting changes
    const work = setup('base\n', 'base\n');

    // When it is synced
    const note = await syncBranch(work, 'main');

    // Then it contains origin/main and keeps its own work
    expect(note).toContain('merged origin/main');
    expect(git(work, 'rev-list', '--count', 'HEAD..origin/main')).toBe('0');
    expect(existsSync(path.join(work, 'feature.txt'))).toBe(true);
  }, 60_000);

  it('leaves a conflicting merge to the agent and does not stay mid-merge', async () => {
    // Given both sides changed the same line
    const work = setup('main\n', 'feature\n');

    // When it is synced
    const note = await syncBranch(work, 'main');

    // Then the agent is told to merge, and the work tree is clean
    expect(note).toContain('could not be merged automatically');
    expect(existsSync(path.join(work, '.git', 'MERGE_HEAD'))).toBe(false);
    expect(git(work, 'status', '--porcelain')).toBe('');
  }, 60_000);
});
