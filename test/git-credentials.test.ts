import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'git-cred-'));
const home = path.join(tmp, 'home');
const log = path.join(tmp, 'helpers.log');
mkdirSync(home);
// Stands in for the helper VS Code Dev Containers writes to /etc/gitconfig (forwards to the host's Git Credential Manager).
const systemHelper = path.join(tmp, 'system-helper.sh');
writeFileSync(systemHelper, `#!/bin/sh\necho "system $1" >> '${log}'\n[ "$1" = get ] && printf 'username=host\\npassword=host\\n'\nexit 0\n`);
chmodSync(systemHelper, 0o755);
writeFileSync(path.join(tmp, 'system.gitconfig'), `[credential]\n\thelper = ${systemHelper}\n`);
const appHelper = path.join(tmp, 'app-helper.cjs');
writeFileSync(
  appHelper,
  `require('fs').appendFileSync(${JSON.stringify(log)}, 'app ' + process.argv[2] + '\\n');\nif (process.argv[2] === 'get') process.stdout.write('username=app\\npassword=app\\n');\n`,
);

process.env.ORRERY_CONTAINER = '1';
process.env.ORRERY_DATA = path.join(tmp, 'data');
process.env.HOME = home;
process.env.GIT_CONFIG_GLOBAL = path.join(home, '.gitconfig');
process.env.GIT_CONFIG_SYSTEM = path.join(tmp, 'system.gitconfig');
process.env.GIT_CONFIG_COUNT = '0';
process.env.GIT_TERMINAL_PROMPT = '0';
delete process.env.GIT_ASKPASS;
delete process.env.SSH_ASKPASS;

const { configureGit } = await import('../server/git');
const { paths } = await import('../server/config');
paths.gitCredentialHelper = appHelper;

function helperCallsFor(url: string): string[] {
  writeFileSync(log, '');
  spawnSync('git', ['credential', 'fill'], { input: `url=${url}\n\n`, encoding: 'utf8' });
  return readFileSync(log, 'utf8').split('\n').filter(Boolean);
}

const globalValues = (key: string): string[] =>
  spawnSync('git', ['config', '--global', '--get-all', key], { encoding: 'utf8' }).stdout.split('\n').slice(0, -1);

afterAll(() => rmSync(tmp, { recursive: true, force: true }));

// configureGit only runs in the Linux container; on Windows execText goes through cmd.exe, which drops the empty helper value.
describe.skipIf(process.platform === 'win32')('configureGit credential helpers', () => {
  it('answers GitHub and Azure DevOps with the app sign-ins only, so the host never asks to pick an account', async () => {
    // Global helper written by earlier versions, which ran after the Dev Containers one.
    writeFileSync(path.join(home, '.gitconfig'), `[credential]\n\thelper = !node ${appHelper}\n`);

    await configureGit({});
    await configureGit({});

    expect(helperCallsFor('https://github.com/org/repo')).toEqual(['app get']);
    expect(helperCallsFor('https://dev.azure.com/org/project/_git/repo')).toEqual(['app get']);
    expect(helperCallsFor('https://org.visualstudio.com/project/_git/repo')).toEqual(['app get']);
    expect(helperCallsFor('https://gitlab.com/org/repo')).toEqual(['system get']);
    // Runs on every start: entries must not pile up, and the old every-host entry is gone.
    expect(globalValues('credential.https://github.com.helper')).toEqual(['', `!node ${appHelper}`]);
    expect(globalValues('credential.helper')).toEqual([]);
  });
});
