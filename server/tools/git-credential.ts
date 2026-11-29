// Git credential helper (git config credential.helper "!node .../git-credential.js"):
// answers with the GitHub sign-in token for github.com and an Azure CLI token for Azure DevOps.
import { config, paths } from '../config.js';
import { openDb } from '../db.js';
import { secrets } from '../settings.js';
import { execText } from '../util.js';
import { initVault } from '../vault.js';

async function readInput(): Promise<Record<string, string>> {
  let text = '';
  for await (const chunk of process.stdin) {
    text += chunk;
  }
  return Object.fromEntries(
    text
      .split(/\r?\n/)
      .filter((l) => l.includes('='))
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  );
}

async function main(): Promise<void> {
  if (process.argv[2] !== 'get') {
    return;
  }
  const input = await readInput();
  const host = (input.host ?? '').toLowerCase();
  initVault(paths.masterKey, config.masterKey);
  openDb(paths.db);
  if (host === 'github.com') {
    const token = secrets.get('github.token');
    if (token) {
      process.stdout.write(`username=x-access-token\npassword=${token}\n`);
    }
    return;
  }
  if (host === 'dev.azure.com' || host.endsWith('.visualstudio.com')) {
    const pat = secrets.get('tracker.azure-devops.token');
    if (pat) {
      process.stdout.write(`username=pat\npassword=${pat}\n`);
      return;
    }
    // 499b84ac-... is the Azure DevOps resource id.
    const r = await execText('az', [
      'account',
      'get-access-token',
      '--resource',
      '499b84ac-1321-427f-aa17-267ca6975798',
      '--query',
      'accessToken',
      '-o',
      'tsv',
    ]);
    if (r.code === 0 && r.stdout.trim()) {
      process.stdout.write(`username=azcli\npassword=${r.stdout.trim()}\n`);
    }
  }
}

main().catch(() => process.exit(0));
