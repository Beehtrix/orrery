import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function findAppRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 5; i++) {
    if (existsSync(path.join(dir, 'package.json'))) {
      return dir;
    }
    dir = path.dirname(dir);
  }
  return process.cwd();
}

const inContainer = process.env.ORRERY_CONTAINER === '1';
const port = Number(process.env.PORT ?? 8080);
const dataDir = path.resolve(process.env.ORRERY_DATA ?? path.join(findAppRoot(), '.data'));
const appRoot = findAppRoot();

export const config = {
  appRoot,
  inContainer,
  port,
  host: process.env.HOST ?? (inContainer ? '0.0.0.0' : '127.0.0.1'),
  /** URL the browser uses to reach the app; OAuth redirects come back here. */
  publicUrl: (process.env.PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/$/, ''),
  /** URL child processes (Copilot CLI) use to reach the gateway inside the container. */
  internalUrl: `http://127.0.0.1:${port}`,
  authDisabled: process.env.ORRERY_AUTH === 'none',
  masterKey: process.env.ORRERY_MASTER_KEY,
  copilotHome: process.env.COPILOT_HOME ?? path.join(os.homedir(), '.copilot'),
  seedAssets: process.env.ORRERY_SEED_ASSETS ? process.env.ORRERY_SEED_ASSETS === 'true' : inContainer,
  importDir: process.env.ORRERY_IMPORT_DIR ?? '/import',
  copilotPath: process.env.COPILOT_PATH ?? 'copilot',
  /** Folder with your local clones, mounted from the host (HOST_WORKSPACE inside, HOST_WORKSPACE_PATH on the host). */
  hostWorkspace: process.env.HOST_WORKSPACE_PATH ? { dir: process.env.HOST_WORKSPACE ?? '/host', hostPath: process.env.HOST_WORKSPACE_PATH } : undefined,
  /** Docker container name, for VS Code "Attach to Running Container" links. */
  containerName: process.env.ORRERY_CONTAINER_NAME ?? 'orrery',
  version: '0.1.0',
};

export const paths = {
  data: dataDir,
  db: path.join(dataDir, 'app.db'),
  masterKey: path.join(dataDir, 'master.key'),
  repos: path.join(dataDir, 'repos'),
  worktrees: path.join(dataDir, 'worktrees'),
  workspace: path.join(dataDir, 'workspace'),
  /** Per candidate of a model comparison: event log, patch, answer and verification output. */
  compare: path.join(dataDir, 'compare'),
  /** Private clones of the candidates and the clean copies they are checked in. */
  compareWork: path.join(dataDir, 'compare-work'),
  krb5Conf: path.join(dataDir, 'krb5', 'krb5.conf'),
  krb5Cache: path.join(dataDir, 'krb5', 'krb5cc'),
  web: path.join(appRoot, 'dist', 'web'),
  assets: path.join(appRoot, 'assets'),
  builtin: (name: string): string => path.join(appRoot, 'dist', 'server', 'builtin-mcp', `${name}.js`),
  gitCredentialHelper: path.join(appRoot, 'dist', 'server', 'tools', 'git-credential.js'),
};
