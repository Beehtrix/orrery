import type { FastifyInstance } from 'fastify';
import { upstream } from '../mcp/upstream.js';
import {
  type ConsoleKind,
  type AwsSignIn,
  clearAwsSignIn,
  saveAwsSignIn,
  cancelConsole,
  getConsole,
  refreshKerberosTicket,
  saveGithubToken,
  saveWindowsSignIn,
  signInStatus,
  signOut,
  startConsole,
} from '../signin/signin.js';
import { errorMessage } from '../util.js';
import { str } from '../validate.js';
import { HttpError, body, param } from '../http.js';

export function reconnectAfterSignIn(kind: 'windows' | 'github' | 'all' = 'all'): void {
  upstream.restartSignedIn(kind);
}

export function registerSigninsRoutes(app: FastifyInstance): void {
  // ---------- sign-ins ----------
  app.get('/api/signins', async () => signInStatus());

  app.post('/api/signins/:kind/start', async (req) => {
    const kind = param(req, 'kind') as ConsoleKind;
    if (!['github', 'azure', 'aws', 'copilot'].includes(kind)) {
      throw new HttpError(400, 'Unknown sign-in');
    }
    const tenant = body<{ tenant?: string }>(req).tenant;
    if (tenant && !/^[\w.-]{1,100}$/.test(tenant)) {
      throw new HttpError(400, 'Invalid tenant');
    }
    return startConsole(kind, { tenant }, (ok) => ok && reconnectAfterSignIn(kind === 'azure' || kind === 'aws' ? 'all' : 'github'));
  });

  app.get('/api/consoles/:id', async (req) => {
    const state = getConsole(param(req, 'id'));
    if (!state) {
      throw new HttpError(404, 'Not found');
    }
    return state;
  });

  app.post('/api/consoles/:id/cancel', async (req) => {
    cancelConsole(param(req, 'id'));
    return { ok: true };
  });

  app.post('/api/signins/github/token', async (req) => {
    saveGithubToken(str(body<{ token: string }>(req).token, 'token', 500));
    reconnectAfterSignIn('github');
    return signInStatus();
  });

  app.post('/api/signins/windows', async (req) => {
    const b = body<{ domain: string; realm: string; user: string; password?: string }>(req);
    const result = await saveWindowsSignIn({
      domain: str(b.domain, 'domain', 100),
      realm: str(b.realm, 'realm', 200),
      user: str(b.user, 'user', 200),
      password: b.password,
    });
    reconnectAfterSignIn('windows');
    return result;
  });

  app.post('/api/signins/windows/refresh', async () => refreshKerberosTicket());

  app.post('/api/signins/aws', async (req) => {
    try {
      saveAwsSignIn(body<AwsSignIn & { secretAccessKey?: string; sessionToken?: string }>(req));
    } catch (e) {
      throw new HttpError(400, errorMessage(e));
    }
    reconnectAfterSignIn('all');
    return signInStatus();
  });

  app.post('/api/signins/:kind/signout', async (req) => {
    const kind = param(req, 'kind');
    if (kind === 'aws') {
      clearAwsSignIn();
      reconnectAfterSignIn('all');
      return signInStatus();
    }
    if (!['github', 'azure', 'windows'].includes(kind)) {
      throw new HttpError(400, 'Unknown sign-in');
    }
    await signOut(kind as 'github' | 'azure' | 'windows');
    reconnectAfterSignIn(kind === 'azure' ? 'all' : (kind as 'github' | 'windows'));
    return signInStatus();
  });
}
