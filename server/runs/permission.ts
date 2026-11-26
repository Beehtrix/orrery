import * as path from 'node:path';
import type { PermissionCall } from '../engine/types.js';

export type Decision = 'allow' | 'deny' | 'ask';

/** strict: ask for every risky command; balanced: only critical ones; autonomous: never ask, deny what is critical. */
export type PermissionLevel = 'strict' | 'balanced' | 'autonomous';
export const PERMISSION_LEVELS: PermissionLevel[] = ['strict', 'balanced', 'autonomous'];

export interface PolicyContext {
  /** Folder the agent may edit. */
  workdir: string;
  /** Work item branch the agent may push (implement runs only). */
  branch?: string;
  readOnly: boolean;
  noPush: boolean;
  level?: PermissionLevel;
  /** Folders whose content the agent may delete freely besides the working folder. */
  scratch?: string[];
}

const DANGEROUS =
  /\brm\s+-[a-z]*r[a-z]*f|\brm\s+-[a-z]*f[a-z]*r|Remove-Item\b.*-Recurse|\bgit\s+reset\s+--hard|\bgit\s+clean\b|\bgit\s+branch\s+-D\b|\bgit\s+worktree\s+remove|\bnpm\s+publish|\bdel\s+\/[sq]|\brmdir\s+\/s|\bmkfs\b|\bdd\s+if=|\bshutdown\b|\breboot\b|\bkubectl\s+(delete|apply|scale)|\baz\s+\S+\s+(delete|create|update|set)\b/i;
const FORCE_PUSH = /--force|--force-with-lease|\s-f(\s|$)|--delete|\s:[^\s]+/i;

export function commandOf(call: PermissionCall): string {
  const raw = call.rawInput;
  if (raw && typeof raw === 'object') {
    const r = raw as Record<string, unknown>;
    for (const key of ['command', 'cmd', 'script']) {
      if (typeof r[key] === 'string') {
        return r[key] as string;
      }
    }
  }
  if (typeof raw === 'string') {
    return raw;
  }
  return call.title ?? '';
}

export function isInside(root: string, target: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(root, target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

const DELETE = /^(rm|Remove-Item|rmdir|del)$/i;

function tokens(segment: string): string[] {
  return (segment.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((t) => t.replace(/^["']|["']$/g, ''));
}

/** True when every destructive part of the command only deletes paths inside the working folder or a scratch folder. */
export function isScratchCleanup(command: string, workdir: string, scratch: string[] = []): boolean {
  let cwd = path.posix.resolve(workdir);
  const roots = [cwd, ...scratch.map((s) => path.posix.resolve(s))];
  for (const segment of command.split(/&&|\|\||;|\||\n/)) {
    const words = tokens(segment.trim()).filter((w) => !/^\d?>{1,2}|^</.test(w));
    if (words[0] === 'cd' && words[1]) {
      if (/[$~`*]/.test(words[1])) {
        return false;
      }
      cwd = path.posix.resolve(cwd, words[1]);
      continue;
    }
    if (!DANGEROUS.test(segment)) {
      continue;
    }
    if (!words[0] || !DELETE.test(words[0])) {
      return false;
    }
    const targets = words.slice(1).filter((w) => !w.startsWith('-') && !w.startsWith('/dev/null'));
    if (!targets.length) {
      return false;
    }
    for (const t of targets) {
      if (/[$~`]/.test(t)) {
        return false;
      }
      // A glob counts as its folder, so "rm -rf *" in the working folder still asks.
      const abs = path.posix.resolve(cwd, t.includes('*') ? path.posix.dirname(t) : t);
      if (!roots.some((r) => abs !== r && isInside(r, abs))) {
        return false;
      }
    }
  }

  return true;
}

/** Applies the permission level to a decision that would ask by default. */
function critical(level: PermissionLevel, reason: string): { decision: Decision; reason: string } {
  return level === 'autonomous' ? { decision: 'deny', reason: `${reason}; denied in autonomous mode` } : { decision: 'ask', reason };
}

export function decide(ctx: PolicyContext, call: PermissionCall): { decision: Decision; reason: string } {
  const level = ctx.level ?? 'balanced';
  const kind = call.kind ?? 'other';
  if (['read', 'search', 'think', 'fetch', 'switch_mode'].includes(kind)) {
    return { decision: 'allow', reason: 'read-only operation' };
  }
  if (['edit', 'delete', 'move'].includes(kind)) {
    if (ctx.readOnly) {
      return { decision: 'deny', reason: 'this session is read-only' };
    }
    const outside = call.paths.filter((p) => !isInside(ctx.workdir, p));
    return outside.length === 0 ? { decision: 'allow', reason: 'inside the working folder' } : { decision: 'deny', reason: `path outside the working folder: ${outside[0]}` };
  }
  if (kind === 'execute') {
    const command = commandOf(call);
    if (/\bgit\s+push\b/i.test(command)) {
      if (ctx.noPush) {
        return { decision: 'deny', reason: 'this session never pushes code' };
      }
      if (!ctx.branch) {
        return critical(level, 'git push');
      }
      return FORCE_PUSH.test(command) || !command.includes(ctx.branch)
        ? critical(level, 'git push outside the work item branch or forced')
        : { decision: 'allow', reason: 'push of the work item branch' };
    }
    if (DANGEROUS.test(command)) {
      if (level !== 'strict' && isScratchCleanup(command, ctx.workdir, ctx.scratch)) {
        return { decision: 'allow', reason: 'deletes only inside the working or temp folder' };
      }

      return critical(level, 'potentially destructive command');
    }
    return { decision: 'allow', reason: 'command allowed by policy' };
  }
  // MCP tool calls: the gateway enforces each server's own policy.
  return { decision: 'allow', reason: 'tool call' };
}
