import {
  appendFileSync,
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { paths } from '../config.js';
import { bus } from '../events.js';
import type { ToolActivity } from './toolActivity.js';

/** One screenshot of the agent's browser, taken after a browser action. */
export interface BrowserFrame {
  n: number;
  at: number;
  action: string;
  detail?: string;
  mimeType: string;
}

const MAX_FRAMES = 300;
const MAX_CONSOLE_READ = 256 * 1024;
const RUN_ID = /^[\w-]{1,64}$/;
// Actions that do not change what the page shows.
const PASSIVE = /^browser_(take_screenshot|snapshot|console_messages|network_requests|close|install)$/;

export const liveBinDir = (): string => path.join(paths.data, 'bin');

function liveDir(runId: string): string {
  if (!RUN_ID.test(runId)) {
    throw new Error('Invalid run id');
  }

  return path.join(paths.data, 'live', runId);
}

export function consoleLogPath(runId: string): string {
  const dir = liveDir(runId);
  mkdirSync(dir, { recursive: true });

  return path.join(dir, 'console.log');
}

/** `orrery-live <command>`: runs a command and copies its output to the run's live console (ORRERY_LIVE_LOG). */
export function installLiveTool(): void {
  if (process.platform === 'win32') {
    return;
  }
  mkdirSync(liveBinDir(), { recursive: true });
  const file = path.join(liveBinDir(), 'orrery-live');
  writeFileSync(
    file,
    [
      '#!/usr/bin/env bash',
      '# Runs a command (one quoted string goes through bash -c) and copies its output to the Orrery live console.',
      'log="${ORRERY_LIVE_LOG:-/dev/null}"',
      'printf \'\\n$ %s\\n\' "$*" >> "$log"',
      '[ "$#" -eq 1 ] && set -- bash -c "$1"',
      '"$@" 2>&1 | tee -a "$log"',
      'code=${PIPESTATUS[0]}',
      'printf \'[exit %s]\\n\' "$code" >> "$log"',
      'exit "$code"',
      '',
    ].join('\n'),
  );
  chmodSync(file, 0o755);
}

/** Output kept per tool call in the console: commands print in full, other tools (browser snapshots, MCP results) only a short start. */
const SHELL_OUTPUT_MAX = 4000;
const OTHER_OUTPUT_MAX = 300;
const VIA_ORRERY_LIVE = /\borrery-live\b/;

/**
 * Copies what the agent's tools do to the run's console as it happens: the command or request started, the output it
 * prints and how it ended. The console follows the work without the agent having to use `orrery-live`; commands that do use
 * it already print their own output there, so only their start and end are copied.
 */
export class ToolConsole {
  private readonly calls = new Map<string, { headed: boolean; printed: string; ended: boolean }>();

  constructor(private readonly runId: string) {}

  update(a: ToolActivity): void {
    const call = this.calls.get(a.id) ?? { headed: false, printed: '', ended: false };
    this.calls.set(a.id, call);
    if (call.ended) {
      return;
    }
    let text = '';
    if (!call.headed && (a.detail || a.status !== 'pending')) {
      call.headed = true;
      text += `\n> ${a.category}: ${a.detail ?? a.title}\n`;
    }
    const shell = a.category === 'shell' || a.category === 'api';
    if (a.output && !(a.detail && VIA_ORRERY_LIVE.test(a.detail))) {
      const limit = shell ? SHELL_OUTPUT_MAX : OTHER_OUTPUT_MAX;
      const output = a.output.length > limit ? `${a.output.slice(0, limit)}...` : a.output;
      // Output grows while a command runs: print the new part only.
      if (output.startsWith(call.printed) && output.length > call.printed.length) {
        text += output.slice(call.printed.length);
        call.printed = output;
      }
    }
    if (a.status === 'completed' || a.status === 'failed') {
      call.ended = true;
      text += `${call.printed && !call.printed.endsWith('\n') ? '\n' : ''}[${a.status}${a.endedAt ? ` ${((a.endedAt - a.startedAt) / 1000).toFixed(1)}s` : ''}]\n`;
    }
    if (text) {
      this.write(text);
    }
  }

  private write(text: string): void {
    try {
      appendFileSync(consoleLogPath(this.runId), text);
    } catch {
      // The console is a view of the run: never let it break the run.
    }
  }
}

/** Console text from `offset`; a first read of a large log starts near its end. */
export function readConsole(runId: string, offset: number): { offset: number; text: string; skipped: boolean } {
  const file = path.join(liveDir(runId), 'console.log');
  if (!existsSync(file)) {
    return { offset: 0, text: '', skipped: false };
  }
  const size = statSync(file).size;
  const start = offset > size ? 0 : offset;
  const from = Math.max(start, size - MAX_CONSOLE_READ);
  const length = size - from;
  if (length <= 0) {
    return { offset: size, text: '', skipped: false };
  }
  const buffer = Buffer.alloc(length);
  const fd = openSync(file, 'r');
  try {
    readSync(fd, buffer, 0, length, from);
  } finally {
    closeSync(fd);
  }

  return { offset: size, text: buffer.toString('utf8'), skipped: from > start };
}

const indexFile = (runId: string): string => path.join(liveDir(runId), 'browser', 'frames.json');
const frameFile = (runId: string, f: BrowserFrame): string => path.join(liveDir(runId), 'browser', `${f.n}.${f.mimeType === 'image/png' ? 'png' : 'jpg'}`);

export function listBrowserFrames(runId: string): BrowserFrame[] {
  const file = indexFile(runId);

  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as BrowserFrame[]) : [];
}

export function browserFrame(runId: string, n: number): { file: string; mimeType: string } | undefined {
  const f = listBrowserFrames(runId).find((x) => x.n === n);

  return f && { file: frameFile(runId, f), mimeType: f.mimeType };
}

function addBrowserFrame(runId: string, image: { data: string; mimeType: string }, action: string, detail?: string): void {
  mkdirSync(path.dirname(indexFile(runId)), { recursive: true });
  const frames = listBrowserFrames(runId);
  const frame: BrowserFrame = { n: (frames[frames.length - 1]?.n ?? 0) + 1, at: Date.now(), action, detail, mimeType: image.mimeType };
  writeFileSync(frameFile(runId, frame), Buffer.from(image.data, 'base64'));
  frames.push(frame);
  for (const old of frames.splice(0, Math.max(0, frames.length - MAX_FRAMES))) {
    rmSync(frameFile(runId, old), { force: true });
  }
  writeFileSync(indexFile(runId), JSON.stringify(frames));
  bus.publish('live.browser', { id: runId, frame });
}

export const IMAGE_TYPES: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const IMAGE_NAME = /^[\w-]{1,64}\.(png|jpg|gif|webp)$/;

/** Saves an image pasted in the chat; returns its file name and path. */
export function saveRunImage(runId: string, image: { data: string; mimeType: string }): { name: string; path: string } {
  const ext = IMAGE_TYPES[image.mimeType];
  if (!ext) {
    throw new Error(`Unsupported image type ${image.mimeType}`);
  }
  const dir = path.join(liveDir(runId), 'images');
  mkdirSync(dir, { recursive: true });
  const name = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
  const file = path.join(dir, name);
  writeFileSync(file, Buffer.from(image.data, 'base64'));

  return { name, path: file };
}

export function runImage(runId: string, name: string): { file: string; mimeType: string } | undefined {
  if (!IMAGE_NAME.test(name)) {
    return undefined;
  }
  const ext = name.slice(name.lastIndexOf('.') + 1);

  return { file: path.join(liveDir(runId), 'images', name), mimeType: Object.keys(IMAGE_TYPES).find((t) => IMAGE_TYPES[t] === ext)! };
}

/** Copies images of one run to another under the same names, so a forked chat shows them too. */
export function copyRunImages(from: string, to: string, names: string[]): void {
  for (const name of names) {
    const source = runImage(from, name);
    const target = runImage(to, name);
    if (source && target && existsSync(source.file)) {
      mkdirSync(path.dirname(target.file), { recursive: true });
      copyFileSync(source.file, target.file);
    }
  }
}

export function deleteLive(runId: string): void {
  if (RUN_ID.test(runId)) {
    rmSync(liveDir(runId), { recursive: true, force: true });
  }
}

type ToolResult = { content?: { type: string; data?: string; mimeType?: string }[] };
const imageOf = (r: ToolResult): { data: string; mimeType: string } | undefined => {
  const block = r.content?.find((c) => c.type === 'image' && c.data && c.mimeType);

  return block && { data: block.data!, mimeType: block.mimeType! };
};

/** What the action was about, without typed text (it may be a password). */
function describeAction(args: Record<string, unknown> | undefined): string | undefined {
  const value = ['url', 'element', 'key', 'function'].map((k) => args?.[k]).find((v) => typeof v === 'string');

  return typeof value === 'string' ? value.slice(0, 200) : undefined;
}

const capturing = new Map<string, { pending?: () => Promise<void> }>();

/**
 * Keeps a screenshot after each browser action so the user can follow the agent's browser.
 * `screenshot` takes one through the same server; failures never affect the agent.
 */
export function recordBrowserAction(
  runId: string,
  tool: string,
  args: Record<string, unknown> | undefined,
  result: ToolResult,
  screenshot: () => Promise<ToolResult>,
): void {
  if (!tool.startsWith('browser_') || !RUN_ID.test(runId)) {
    return;
  }
  const action = tool.replace(/^browser_/, '').replace(/_/g, ' ');
  if (tool === 'browser_take_screenshot') {
    const own = imageOf(result);
    if (own) {
      addBrowserFrame(runId, own, action, describeAction(args));
    }
    return;
  }
  if (PASSIVE.test(tool)) {
    return;
  }
  const take = async (): Promise<void> => {
    const image = imageOf(await screenshot());
    if (image) {
      addBrowserFrame(runId, image, action, describeAction(args));
    }
  };
  // One screenshot at a time per run; a burst of actions collapses into the latest one.
  const slot = capturing.get(runId);
  if (slot) {
    slot.pending = take;
    return;
  }
  const state: { pending?: () => Promise<void> } = {};
  capturing.set(runId, state);
  void (async () => {
    let next: (() => Promise<void>) | undefined = take;
    while (next) {
      state.pending = undefined;
      await next().catch(() => undefined);
      next = state.pending;
    }
    capturing.delete(runId);
  })();
}
