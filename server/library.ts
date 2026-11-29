import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { config, paths } from './config.js';
import { repoPath } from './git.js';
import { defaults, type RepoConfig, settings } from './settings.js';

export interface LibraryFile {
  path: string;
  kind: 'agent' | 'skill';
  name: string;
  size: number;
}

const root = (): string => config.copilotHome;

/** Copies the bundled agents and skills into ~/.copilot without overwriting user edits. */
export function seedAssets(): void {
  for (const dir of ['agents', 'skills']) {
    const source = path.join(paths.assets, dir);
    if (!existsSync(source)) {
      continue;
    }
    const target = path.join(root(), dir);
    mkdirSync(target, { recursive: true });
    for (const entry of readdirSync(source)) {
      if (!existsSync(path.join(target, entry))) {
        cpSync(path.join(source, entry), path.join(target, entry), { recursive: true });
      }
    }
  }
}

export function listLibrary(): LibraryFile[] {
  const files: LibraryFile[] = [];
  const agents = path.join(root(), 'agents');
  if (existsSync(agents)) {
    for (const f of readdirSync(agents).filter((f) => f.endsWith('.md'))) {
      files.push({ path: `agents/${f}`, kind: 'agent', name: f.replace(/\.agent\.md$|\.md$/, ''), size: statSync(path.join(agents, f)).size });
    }
  }
  const skills = path.join(root(), 'skills');
  if (existsSync(skills)) {
    for (const d of readdirSync(skills)) {
      const file = path.join(skills, d, 'SKILL.md');
      if (existsSync(file)) {
        files.push({ path: `skills/${d}/SKILL.md`, kind: 'skill', name: d, size: statSync(file).size });
      }
    }
  }
  return files;
}

/** Resolves a library-relative path, refusing anything outside agents/ and skills/. */
export function libraryPath(rel: string): string {
  const normalized = path.posix.normalize(rel.replace(/\\/g, '/'));
  if (!/^(agents\/[\w.-]+\.md|skills\/[\w.-]+\/SKILL\.md)$/.test(normalized)) {
    throw new Error(`Invalid library path ${JSON.stringify(rel)}`);
  }
  return path.join(root(), ...normalized.split('/'));
}

export function readLibraryFile(rel: string): string {
  return readFileSync(libraryPath(rel), 'utf8');
}

export function writeLibraryFile(rel: string, content: string): void {
  const file = libraryPath(rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

export function deleteLibraryFile(rel: string): void {
  const file = libraryPath(rel);
  rmSync(rel.startsWith('skills/') ? path.dirname(file) : file, { recursive: true, force: true });
}

export const LIBRARY_EXPORT_FORMAT = 'orrery-library';

export interface LibraryBundle {
  format: typeof LIBRARY_EXPORT_FORMAT;
  version: 1;
  exportedAt: string;
  files: { path: string; content: string }[];
}

/** Bundles the given agents and skills (all when no path is given) into one importable JSON document. */
export function exportLibrary(paths?: string[]): LibraryBundle {
  const wanted = paths?.length ? new Set(paths) : undefined;
  const files = listLibrary()
    .filter((f) => !wanted || wanted.has(f.path))
    .map((f) => ({ path: f.path, content: readLibraryFile(f.path) }));

  return { format: LIBRARY_EXPORT_FORMAT, version: 1, exportedAt: new Date().toISOString(), files };
}

/** Writes bundled files; existing ones are skipped unless `overwrite`. Every path is validated before anything is written. */
export function importLibrary(files: { path: string; content: string }[], overwrite: boolean): { imported: string[]; skipped: string[] } {
  const targets = files.map((f) => ({ path: path.posix.normalize(f.path.replace(/\\/g, '/')), file: libraryPath(f.path), content: f.content }));
  const imported: string[] = [];
  const skipped: string[] = [];
  for (const t of targets) {
    if (!overwrite && existsSync(t.file)) {
      skipped.push(t.path);
      continue;
    }
    mkdirSync(path.dirname(t.file), { recursive: true });
    writeFileSync(t.file, t.content);
    imported.push(t.path);
  }

  return { imported, skipped };
}

export function agentNames(): string[] {
  return listLibrary()
    .filter((f) => f.kind === 'agent')
    .map((f) => f.name);
}

/** Instructions of a custom agent without its front matter, for agents that cannot load agent files themselves. */
export function agentInstructions(name: string): string | undefined {
  const file = listLibrary().find((f) => f.kind === 'agent' && f.name === name);
  if (!file) {
    return undefined;
  }
  const skills = path.join(root(), 'skills');
  return [
    readLibraryFile(file.path)
      .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '')
      .trim(),
    `Skills referenced above are Markdown files in ${skills}/<skill name>/SKILL.md: read the matching file before following a skill.`,
  ].join('\n\n');
}

const REPOS_START = '<!-- orrery:repositories -->';
const REPOS_END = '<!-- /orrery:repositories -->';

function hostOf(url: string): string {
  if (/github\.com/i.test(url)) {
    return 'GitHub';
  }
  return /dev\.azure\.com|visualstudio\.com/i.test(url) ? 'Azure Repos' : 'git';
}

export function repositoriesBlock(repos: RepoConfig[], localClone: (r: RepoConfig) => string | undefined): string {
  return [
    REPOS_START,
    '## Code repositories (from Orrery Settings > Repositories)',
    '',
    'These are the repositories of the user. When a task names one, use this list: do not search Azure DevOps (or anywhere else) for it.',
    'Clone with `git clone <url>` into your working directory (git is signed in), or browse it with the GitHub MCP server when you have no shell.',
    'Never modify the shared clones listed below; fetch from them or clone your own copy.',
    '',
    ...repos.map((r) => {
      const clone = localClone(r);
      return `- ${r.name}: ${hostOf(r.url)}, ${r.url}${clone ? ` (shared clone: ${clone})` : ''}`;
    }),
    REPOS_END,
  ].join('\n');
}

/** Keeps the configured repositories in the Copilot CLI user instructions, which every agent session reads. */
export function syncRepositoryInstructions(): void {
  const repos = settings.get<RepoConfig[]>('repos', defaults.repos);
  const file = path.join(root(), 'copilot-instructions.md');
  const current = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const start = current.indexOf(REPOS_START);
  const end = current.indexOf(REPOS_END);
  const rest = start >= 0 && end > start ? current.slice(0, start) + current.slice(end + REPOS_END.length) : current;
  const block = repos.length ? repositoriesBlock(repos, (r) => (existsSync(repoPath(r)) ? repoPath(r) : undefined)) : '';
  const next = [rest.trim(), block].filter(Boolean).join('\n\n');
  if (next.trim() !== current.trim()) {
    mkdirSync(root(), { recursive: true });
    writeFileSync(file, `${next}\n`);
  }
}
