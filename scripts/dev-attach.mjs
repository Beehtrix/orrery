// Dev container postAttachCommand: VS Code runs it on every attach (window reload, reconnect), not once per container start.
// A second `npm run dev` would rebuild dist/server under the running one, restarting its API, before Vite's strictPort stops it.
import { spawn } from 'node:child_process';
import net from 'node:net';

const VITE_PORT = 5173;
const API_PORT = Number(process.env.PORT ?? 8080);

function isListening(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

const ports = [VITE_PORT, API_PORT];
const listening = await Promise.all(ports.map(isListening));
const busy = ports.filter((_, i) => listening[i]);

if (busy.length) {
  console.log(`[dev-attach] port ${busy.join(' and ')} already in use, so npm run dev is already running; not starting another.`);
} else {
  const child = spawn('npm', ['run', 'dev'], { stdio: 'inherit' });
  child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
}
