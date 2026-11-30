import { existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { config, paths } from './config.js';
import type { RepoConfig } from './settings.js';
import { errorMessage, execText, slug } from './util.js';

const branchDir = (branch: string): string => branch.replace(/[^A-Za-z0-9._-]+/g, '-');

export const HOST_FOLDER = '_orrery';

/** Windows path of a folder inside the mounted host workspace. */
export function toHostPath(dir: string): string | undefined {
  const ws = config.hostWorkspace;
  if (!ws || !(dir === ws.dir || dir.startsWith(`${ws.dir}/`))) {
    return undefined;
  }
  const rest = dir.slice(ws.dir.length).replace(/^\//, '');
  const root = ws.hostPath.replace(/[\\/]+$/, '');
  const sep = root.includes('\\') || /^[A-Za-z]:/.test(root) ? '\\' : '/';
  return rest ? `${root}${sep}${rest.split('/').join(sep)}` : root;
}

/** Container path of a Windows path inside the host workspace (inverse of toHostPath). */
export function fromHostPath(hostPath: string): string | undefined {
  const ws = config.hostWorkspace;
  if (!ws) {
    return undefined;
  }
  const root = ws.hostPath.replace(/[\\/]+$/, '').replace(/\\/g, '/');
  const p = hostPath.replace(/\\/g, '/');
  if (p.toLowerCase() === root.toLowerCase()) {
    return ws.dir;
  }
  return p.toLowerCase().startsWith(`${root.toLowerCase()}/`) ? `${ws.dir}${p.slice(root.length)}` : undefined;
}

/** `vscode://file/...` link that opens a host folder in a new VS Code window. */
export function vscodeFolderUrl(hostPath: string): string {
  return `vscode://file/${encodeURI(hostPath.replace(/\\/g, '/').replace(/^\/+/, ''))}?windowId=_blank`;
}

/** Dev Containers link that opens a folder of this container in VS Code ("Attach to Running Container"). */
export function vscodeContainerUrl(dir: string): string {
  const hex = Buffer.from(JSON.stringify({ containerName: `/${config.containerName}` })).toString('hex');
  return `vscode://vscode-remote/attached-container+${hex}${encodeURI(dir)}?windowId=_blank`;
}

/** Link for "Open in VS Code": the host folder when the code is in the mounted host workspace, else Dev Containers (the only way to reach the data volume). */
export function vscodeUrlFor(dir: string): string {
  const host = toHostPath(dir);
  return host ? vscodeFolderUrl(host) : vscodeContainerUrl(dir);
}

/** Clone in the mounted host workspace (created on first use) with origin fetched. */
async function ensureHostClone(repo: RepoConfig, name: string): Promise<string> {
  if (!config.hostWorkspace) {
    throw new Error('No host folder is mounted. Set HOST_WORKSPACE_PATH and mount it (see the README).');
  }
  const dir = path.join(config.hostWorkspace.dir, HOST_FOLDER, slug(repo.name), name);
  await dropIncompleteClone(dir);
  if (!existsSync(path.join(dir, '.git'))) {
    mkdirSync(path.dirname(dir), { recursive: true });
    await git(['clone', '--filter=blob:none', '--no-checkout', repo.url, dir]);
    // Windows git reads this clone too: ignore permission bits it cannot represent.
    await git(['config', 'core.fileMode', 'false'], dir);
  }
  await fetchOrigin(dir);
  return dir;
}

/** Work folder for a branch: a host clone when a host folder is mounted (so VS Code on the host can open it), else a worktree in the data volume. */
export async function ensureBranchCheckout(repo: RepoConfig, branch: string): Promise<{ dir: string; base: string; note: string }> {
  if (config.hostWorkspace) {
    return ensureHostCheckout(repo, branch);
  }
  const repoDir = await ensureRepo(repo);
  const base = await defaultBranch(repoDir);
  return { base, ...(await ensureWorktree(repoDir, repo.name, branch, base)) };
}

/** Detached host clone of origin/<branch> for testing; always moved to the latest commit. */
export async function ensureHostTestCheckout(repo: RepoConfig, branch: string): Promise<{ dir: string; commit: string }> {
  const dir = await ensureHostClone(repo, `test-${branchDir(branch)}`);
  await git(['checkout', '--detach', '--force', `origin/${branch}`], dir);
  return { dir, commit: await git(['rev-parse', '--short', 'HEAD'], dir) };
}

/**
 * Separate clone in the mounted host workspace, so the code is visible from Windows.
 * A worktree would store container paths that Windows git cannot follow.
 */
export async function ensureHostCheckout(repo: RepoConfig, branch: string): Promise<{ dir: string; base: string; note: string }> {
  const dir = await ensureHostClone(repo, branchDir(branch));
  const base = await defaultBranch(dir);
  const current = await git(['rev-parse', '--abbrev-ref', 'HEAD'], dir).catch(() => '');
  if (current !== branch) {
    const local = await git(['rev-parse', '--verify', `refs/heads/${branch}`], dir).then(
      () => true,
      () => false,
    );
    const remote = await git(['rev-parse', '--verify', `refs/remotes/origin/${branch}`], dir).then(
      () => true,
      () => false,
    );
    await git(
      local
        ? ['checkout', branch]
        : remote
          ? ['checkout', '-b', branch, '--track', `origin/${branch}`]
          : ['checkout', '-b', branch, '--no-track', `origin/${base}`],
      dir,
    );
  }
  return { dir, base, note: await syncBranch(dir, base) };
}

export async function git(args: string[], cwd?: string, timeoutMs = 600_000): Promise<string> {
  const r = await execText('git', args, { cwd, timeoutMs, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  if (r.code !== 0) {
    throw new Error(`git ${args[0]} failed: ${(r.stderr || r.stdout).trim().slice(-1500)}`);
  }
  return r.stdout.trim();
}

/** Hosts the app's credential helper answers (see tools/git-credential.ts). */
const CREDENTIAL_URLS = ['https://github.com', 'https://dev.azure.com', 'https://*.visualstudio.com'];

/** Uses the app's credential helper so clones and agent pushes reuse the GitHub/Azure sign-ins. */
export async function configureGit(identity: { name?: string; email?: string }): Promise<void> {
  if (!config.inContainer) {
    return;
  }
  const helper = `!node ${paths.gitCredentialHelper}`;
  const configure = (...args: string[]): Promise<void> =>
    git(['config', '--global', ...args]).then(
      () => undefined,
      (e: unknown) => console.warn(`git config ${args.join(' ')} failed: ${errorMessage(e)}`),
    );
  // The empty entry drops helpers from lower-priority config for these hosts, such as the one VS Code Dev Containers
  // adds to /etc/gitconfig: it forwards to the host's Git Credential Manager, which asks to pick an account when several are stored.
  for (const url of CREDENTIAL_URLS) {
    await configure('--replace-all', `credential.${url}.helper`, '');
    await configure('--add', `credential.${url}.helper`, helper);
  }
  // Earlier versions set the helper for every host, after the Dev Containers one.
  await git(['config', '--global', '--fixed-value', '--unset-all', 'credential.helper', helper]).catch(() => undefined);
  await configure('credential.useHttpPath', 'true');
  await configure('init.defaultBranch', 'main');
  // Folders mounted from Windows belong to another uid; git would refuse them as "dubious ownership".
  await configure('--replace-all', 'safe.directory', '*');
  if (identity.name) {
    await configure('user.name', identity.name);
  }
  if (identity.email) {
    await configure('user.email', identity.email);
  }
}

export function repoPath(repo: RepoConfig): string {
  return path.join(paths.repos, slug(repo.name));
}

/** Why the repository cannot be read with the app's sign-ins (git ls-remote), or undefined when it can. */
export async function repoReadError(url: string): Promise<string | undefined> {
  const r = await execText('git', ['ls-remote', '--heads', url], {
    timeoutMs: 30_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
  });

  return r.code === 0 ? undefined : (r.stderr || r.stdout || 'git ls-remote failed').trim().split('\n').slice(-2).join(' ').slice(0, 300);
}

/** Clones the repo on first use, then fetches so origin/* is current. */
export async function ensureRepo(repo: RepoConfig): Promise<string> {
  const dir = repoPath(repo);
  await dropIncompleteClone(dir);
  if (!existsSync(path.join(dir, '.git'))) {
    mkdirSync(paths.repos, { recursive: true });
    await git(['clone', repo.url, dir]);
  }
  await fetchOrigin(dir);
  return dir;
}

/** A clone cut short (e.g. by an app restart) has a .git folder but no commit yet; clone it again. */
async function dropIncompleteClone(dir: string): Promise<void> {
  if (!existsSync(path.join(dir, '.git'))) {
    return;
  }
  // Exit code 1 only means "no such commit"; other failures (128) must not delete anything.
  const r = await execText('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: dir, timeoutMs: 30_000 });
  if (r.code === 1) {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Fetch must succeed: a stale origin/<base> would silently start the work from old code. */
async function fetchOrigin(dir: string): Promise<void> {
  await git(['fetch', '--prune', 'origin'], dir);
  // Picks up a changed default branch; the clone-time origin/HEAD is otherwise never updated.
  await git(['remote', 'set-head', 'origin', '--auto'], dir).catch(() => undefined);
}

export async function defaultBranch(dir: string): Promise<string> {
  try {
    return (await git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], dir)).replace(/^origin\//, '');
  } catch {
    for (const b of ['main', 'master', 'develop']) {
      try {
        await git(['rev-parse', '--verify', `origin/${b}`], dir);
        return b;
      } catch {
        continue;
      }
    }
    throw new Error('Could not determine the default branch');
  }
}

/** Detached because the implement worktree may already hold the branch; always moved to the latest origin/<branch>. */
export async function ensureTestCheckout(dir: string, repoName: string, branch: string): Promise<{ dir: string; commit: string }> {
  const target = path.join(paths.worktrees, slug(repoName), `test-${branchDir(branch)}`);
  if (existsSync(path.join(target, '.git'))) {
    // Throwaway checkout: discard whatever a previous test run changed in tracked files.
    await git(['checkout', '--detach', '--force', `origin/${branch}`], target);
  } else {
    mkdirSync(path.dirname(target), { recursive: true });
    await git(['worktree', 'add', '--detach', target, `origin/${branch}`], dir);
  }
  return { dir: target, commit: await git(['rev-parse', '--short', 'HEAD'], target) };
}

/** First of `branches` that exists on origin (call after ensureRepo has fetched). */
export async function firstRemoteBranch(dir: string, branches: string[]): Promise<string | undefined> {
  for (const b of branches) {
    const found = await git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${b}`], dir).then(
      () => true,
      () => false,
    );
    if (found) {
      return b;
    }
  }
  return undefined;
}

/** Creates (or reuses) a worktree on `branch` started from origin/<base>; a reused branch is brought up to date when it has no work of its own. */
export async function ensureWorktree(dir: string, repoName: string, branch: string, base: string): Promise<{ dir: string; note: string }> {
  const target = path.join(paths.worktrees, slug(repoName), branchDir(branch));
  if (existsSync(path.join(target, '.git'))) {
    return { dir: target, note: await syncBranch(target, base) };
  }
  mkdirSync(path.dirname(target), { recursive: true });
  const exists = await git(['rev-parse', '--verify', `refs/heads/${branch}`], dir).then(
    () => true,
    () => false,
  );
  await git(exists ? ['worktree', 'add', target, branch] : ['worktree', 'add', '--no-track', '-b', branch, target, `origin/${base}`], dir);
  return { dir: target, note: await syncBranch(target, base) };
}

/** Fast-forwards the checked-out branch to origin/<base> unless it has commits or edits of its own, and describes the result. */
export async function syncBranch(cwd: string, base: string): Promise<string> {
  const target = `origin/${base}`;
  const ok = (args: string[]): Promise<boolean> =>
    git(args, cwd).then(
      () => true,
      () => false,
    );
  if (await ok(['merge-base', '--is-ancestor', 'HEAD', target])) {
    if (!(await ok(['merge', '--ff-only', target]))) {
      return `Could not fast-forward to ${target} (local changes in the way); left as is.`;
    }
  } else {
    const behind = await git(['rev-list', '--count', `HEAD..${target}`], cwd);
    if (behind === '0') {
      return `Branch has its own commits on top of ${target}.`;
    }
    if (await ok(['merge', '--no-edit', target])) {
      return `Branch had its own commits and was ${behind} commit(s) behind ${target}; merged ${target} into it.`;
    }
    await ok(['merge', '--abort']);
    return `Branch has its own commits and is ${behind} commit(s) behind ${target}; it could not be merged automatically, so the agent must merge and resolve.`;
  }
  return `Branch is at ${target} (${await git(['rev-parse', '--short', 'HEAD'], cwd)}).`;
}
