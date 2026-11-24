import { type ChildProcess, spawn } from 'node:child_process';
import net from 'node:net';

export const LOG_LINES = 300;

export function portOpen(host: string, port: number, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (open: boolean): void => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/** Polls until the port accepts connections; resolves false on timeout or when `cancelled()` turns true. */
export async function waitForPort(host: string, port: number, timeoutMs: number, cancelled: () => boolean): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !cancelled()) {
    if (await portOpen(host, port)) {
      return true;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

/**
 * Runs the user's tunnel commands (e.g. `az aks get-credentials ...` then `kubectl port-forward ...`) in a bash script.
 * The script gets its own process group so the whole tree (kubectl included) can be stopped.
 */
export class ForwardProcess {
  private proc?: ChildProcess;
  private exited = false;

  constructor(
    private readonly commands: string,
    private readonly onLine: (line: string) => void,
    private readonly onExit: (code: number | null, signal: NodeJS.Signals | null) => void,
  ) {}

  start(): void {
    const proc = spawn('bash', ['-c', `set -eo pipefail\n${this.commands}`], { detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    this.proc = proc;
    for (const stream of [proc.stdout, proc.stderr]) {
      let buffer = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk: string) => {
        buffer += chunk;
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';
        lines.forEach((l) => this.onLine(l));
      });
      stream.on('end', () => buffer && this.onLine(buffer));
    }
    proc.on('error', (err) => {
      this.onLine(`Could not start bash: ${err.message}`);
      this.exited = true;
      this.onExit(1, null);
    });
    proc.on('exit', (code, signal) => {
      this.exited = true;
      this.onExit(code, signal);
    });
  }

  async stop(): Promise<void> {
    const proc = this.proc;
    if (!proc?.pid || this.exited) {
      return;
    }
    const gone = new Promise<void>((resolve) => proc.once('exit', () => resolve()));
    this.signal('SIGTERM');
    const timer = setTimeout(() => this.signal('SIGKILL'), 3000);
    await gone;
    clearTimeout(timer);
  }

  private signal(signal: NodeJS.Signals): void {
    try {
      process.kill(-this.proc!.pid!, signal);
    } catch {
      // already gone
    }
  }
}
