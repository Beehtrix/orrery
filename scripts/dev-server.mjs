// Dev supervisor: serves the app port and hands it to a new API process each time dist/server changes.
// The previous process drains: it stops its schedulers but keeps driving its agent runs until they end, so a rebuild never kills them.
// Polls because file events do not fire on bind-mounted Windows folders (node --watch would never restart).
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readdirSync, statSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';

const root = 'dist/server';
const POLL_MS = 1000;
const port = Number(process.env.PORT ?? 8080);
const host = process.env.HOST ?? (process.env.ORRERY_CONTAINER === '1' ? '0.0.0.0' : '127.0.0.1');
const publicUrl = process.env.PUBLIC_URL ?? `http://localhost:${port}`;
const internalToken = randomBytes(32).toString('hex');
// UI calls about one run go to the process driving it; agents reach their own process directly on its port.
const RUN_PATH = /^\/api\/runs\/([\w-]+)/;

/** @typedef {{ id: number; port: number; proc: import('node:child_process').ChildProcess; ready: boolean; draining: boolean; active: Set<string> }} Worker */
/** @type {Set<Worker>} */
const workers = new Set();
/** @type {Worker | undefined} */
let current;
/** @type {Worker | undefined} */
let starting;
/** @type {Set<http.ServerResponse>} */
const eventStreams = new Set();
let shuttingDown = false;
let seq = 0;

const log = (text) => console.log(`[dev-server] ${text}`);

function newest(dir) {
  let max = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    max = Math.max(max, entry.isDirectory() ? newest(full) : entry.name.endsWith('.js') ? statSync(full).mtimeMs : 0);
  }
  return max;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port: p } = /** @type {net.AddressInfo} */ (srv.address());
      srv.close(() => resolve(p));
    });
  });
}

function prefixLines(stream, out, tag) {
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (d) => {
    buf += d;
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      out.write(`${tag} ${line}\n`);
    }
  });
  stream.on('end', () => buf && out.write(`${tag} ${buf}\n`));
}

async function startWorker() {
  if (starting) {
    // Built from older files; the new build replaces it.
    starting.proc.kill('SIGTERM');
    starting = undefined;
  }
  const id = ++seq;
  const workerPort = await freePort();
  const proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/server/index.js'], {
    env: {
      ...process.env,
      PORT: String(workerPort),
      HOST: '127.0.0.1',
      PUBLIC_URL: publicUrl,
      ORRERY_SUPERVISED: '1',
      ORRERY_INTERNAL_TOKEN: internalToken,
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  /** @type {Worker} */
  const w = { id, port: workerPort, proc, ready: false, draining: false, active: new Set() };
  const tag = `[api#${id}]`;
  prefixLines(proc.stdout, process.stdout, tag);
  prefixLines(proc.stderr, process.stderr, tag);
  workers.add(w);
  starting = w;
  proc.on('message', (m) => {
    if (m?.type === 'ready') {
      promote(w);
    } else if (m?.type === 'runs' && Array.isArray(m.active)) {
      w.active = new Set(m.active);
      retireIfIdle(w);
    }
  });
  proc.on('exit', (code, signal) => {
    workers.delete(w);
    const how = signal ?? `code ${code}`;
    if (starting === w) {
      starting = undefined;
    }
    if (current === w) {
      current = undefined;
      log(`api#${id} exited (${how}), waiting for changes`);
    } else if (!w.ready) {
      log(`api#${id} did not start (${how})${current ? `; api#${current.id} keeps serving` : ', waiting for changes'}`);
    } else if (w.draining) {
      log(`api#${id} finished its runs and stopped`);
    }
  });
}

function promote(w) {
  if (starting !== w) {
    return;
  }
  starting = undefined;
  w.ready = true;
  const previous = current;
  current = w;
  log(`api#${w.id} serves http://${host}:${port}`);
  if (previous) {
    previous.draining = true;
    previous.proc.send({ type: 'drain' });
  }
  // Browsers reconnect at once and get the events of every live process.
  for (const res of eventStreams) {
    res.end();
  }
}

function retireIfIdle(w) {
  if (!w.draining || w.proc.exitCode !== null) {
    return;
  }
  if (w.active.size) {
    log(`api#${w.id} keeps running ${w.active.size} agent run(s) with the previous code`);
    return;
  }
  w.proc.kill('SIGTERM');
}

function targetFor(req) {
  const runId = RUN_PATH.exec(req.url ?? '')?.[1];
  if (runId) {
    for (const w of workers) {
      if (w.draining && w.active.has(runId)) {
        return w;
      }
    }
  }
  return current;
}

async function waitForCurrent(ms = 30_000) {
  const until = Date.now() + ms;
  while (!current && !shuttingDown && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 200));
  }
  return current;
}

function upstream(w, req, onResponse) {
  return http.request({ host: '127.0.0.1', port: w.port, method: req.method, path: req.url, headers: req.headers }, onResponse);
}

function forward(req, res, w) {
  const up = upstream(w, req, (r) => {
    res.writeHead(r.statusCode ?? 502, r.headers);
    r.pipe(res);
  });
  up.on('error', (e) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'application/json' });
    }
    res.end(JSON.stringify({ error: `API unavailable: ${e.message}` }));
  });
  res.on('close', () => up.destroy());
  req.pipe(up);
}

/** One SSE stream to the browser fed by every live process: draining ones still publish their runs' progress. */
function mergeEvents(req, res, main) {
  const ups = [];
  const relay = (w, r) => {
    let buf = '';
    r.setEncoding('utf8');
    r.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        res.write(buf.slice(0, i + 2));
        buf = buf.slice(i + 2);
      }
    });
    r.on('end', () => w === main && res.end());
  };
  const open = (w, onResponse) => {
    const up = upstream(w, req, onResponse);
    up.on('error', () => w === main && res.end());
    up.end();
    ups.push(up);
  };
  open(main, (r) => {
    if (r.statusCode !== 200) {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
      return;
    }
    res.writeHead(200, r.headers);
    eventStreams.add(res);
    relay(main, r);
    for (const w of workers) {
      if (w !== main && w.ready) {
        open(w, (r2) => (r2.statusCode === 200 ? relay(w, r2) : r2.resume()));
      }
    }
  });
  res.on('close', () => {
    eventStreams.delete(res);
    ups.forEach((u) => u.destroy());
  });
}

const server = http.createServer(async (req, res) => {
  const w = targetFor(req) ?? (await waitForCurrent());
  if (!w) {
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'The API is not running; check the dev-server output.' }));
    return;
  }
  if (req.method === 'GET' && (req.url ?? '').split('?')[0] === '/api/events') {
    mergeEvents(req, res, w);
    return;
  }
  forward(req, res, w);
});

server.listen(port, host, () => log(`listening on http://${host}:${port}`));
void startWorker();

let stamp = newest(root);
let pending = false;
setInterval(() => {
  if (pending || shuttingDown) {
    return;
  }
  let latest;
  try {
    latest = newest(root);
  } catch {
    return;
  }
  if (latest > stamp) {
    pending = true;
    // Wait for tsc to finish writing a batch of files.
    setTimeout(() => {
      stamp = newest(root);
      pending = false;
      log('change detected, starting a new API process');
      void startWorker();
    }, 800);
  }
}, POLL_MS);

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    server.close();
    for (const w of workers) {
      w.proc.kill('SIGTERM');
    }
    const exit = setTimeout(() => process.exit(0), 8000);
    const check = setInterval(() => {
      if (!workers.size) {
        clearTimeout(exit);
        clearInterval(check);
        process.exit(0);
      }
    }, 100);
  });
}
