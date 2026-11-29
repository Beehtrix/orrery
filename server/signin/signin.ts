import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { config, paths } from '../config.js';
import { bus } from '../events.js';
import { secrets, settings } from '../settings.js';
import { errorMessage, execText, newId } from '../util.js';

export interface WindowsIdentity {
  domain: string;
  realm: string;
  user: string;
  lastTicketAt?: number;
  lastTicketError?: string;
}

export function githubToken(): string | undefined {
  return secrets.get('github.token');
}

export function windowsIdentity(): (WindowsIdentity & { password?: string }) | undefined {
  const id = settings.get<WindowsIdentity | null>('signin.windows', null);
  return id ? { ...id, password: secrets.get('windows.password') } : undefined;
}

/** Kerberos clients (ODBC, curl --negotiate, ...) started by the app pick these up. */
export function configureKerberosEnv(): void {
  process.env.KRB5_CONFIG = paths.krb5Conf;
  process.env.KRB5CCNAME = `FILE:${paths.krb5Cache}`;
}

function writeKrb5Conf(realm: string): void {
  mkdirSync(path.dirname(paths.krb5Conf), { recursive: true });
  writeFileSync(
    paths.krb5Conf,
    [
      '[libdefaults]',
      `  default_realm = ${realm}`,
      '  dns_lookup_realm = false',
      '  dns_lookup_kdc = true',
      // URI lookups time out on the corporate DNS and UDP 88 is unreliable through Docker NAT.
      '  dns_uri_lookup = false',
      '  udp_preference_limit = 0',
      '  rdns = false',
      '  dns_canonicalize_hostname = false',
      '  forwardable = true',
      '  ticket_lifetime = 10h',
      '  renew_lifetime = 7d',
      '',
    ].join('\n'),
  );
}

/** Gets a Kerberos ticket with the stored domain password; a no-op where kinit is not installed. */
export async function refreshKerberosTicket(): Promise<{ ok: boolean; message: string }> {
  const id = windowsIdentity();
  if (!id?.password || !id.realm) {
    return { ok: false, message: 'No Windows sign-in stored.' };
  }
  writeKrb5Conf(id.realm.toUpperCase());
  const principal = `${id.user}@${id.realm.toUpperCase()}`;
  const result = await execText('kinit', [principal], { input: `${id.password}\n`, timeoutMs: 120_000 });
  const ok = result.code === 0;
  const message = ok
    ? `Kerberos ticket obtained for ${principal}`
    : (result.stderr || result.stdout || 'kinit failed').replace(/Password for [^:]+:\s*/g, '').trim() ||
      'kinit timed out (domain controllers unreachable? check the VPN)';
  const missing = result.code === -1 && /ENOENT|not found|not recognized/i.test(result.stderr);
  settings.set('signin.windows', {
    domain: id.domain,
    realm: id.realm,
    user: id.user,
    lastTicketAt: ok ? Date.now() : id.lastTicketAt,
    lastTicketError: ok || missing ? undefined : message,
  });
  return missing ? { ok: true, message: 'Stored (kinit is not installed here; NTLM is used for SQL Server).' } : { ok, message };
}

export async function saveWindowsSignIn(input: { domain: string; realm: string; user: string; password?: string }): Promise<{ ok: boolean; message: string }> {
  const user = input.user.includes('\\') ? input.user.split('\\')[1] : input.user.split('@')[0];
  settings.set('signin.windows', { domain: input.domain.trim(), realm: input.realm.trim(), user: user.trim() });
  if (input.password) {
    secrets.set('windows.password', input.password);
  }
  return refreshKerberosTicket();
}

export function clearWindowsSignIn(): void {
  settings.set('signin.windows', undefined);
  secrets.set('windows.password', undefined);
}

export interface SignInStatus {
  github: { signedIn: boolean; user?: string; error?: string };
  azure: { signedIn: boolean; user?: string; tenant?: string; subscription?: string; error?: string };
  aws: { signedIn: boolean; mode?: AwsSignIn['mode']; account?: string; arn?: string; region?: string; error?: string };
  windows: { signedIn: boolean; user?: string; domain?: string; realm?: string; lastTicketAt?: number; error?: string };
}

/** AWS sign-in: static access keys, or IAM Identity Center (SSO) with a device code. */
export interface AwsSignIn {
  mode: 'keys' | 'sso';
  region: string;
  accessKeyId?: string;
  ssoStartUrl?: string;
  ssoRegion?: string;
  accountId?: string;
  roleName?: string;
}

const AWS_PROFILE = 'orrery';
const awsDir = (): string => path.join(paths.data, 'aws');

/** Every AWS CLI and SDK started by the app (agents, awslabs MCP servers) reads this profile. */
export function configureAwsEnv(): void {
  const s = settings.get<AwsSignIn | null>('signin.aws', null);
  if (!s) {
    return;
  }
  process.env.AWS_CONFIG_FILE = path.join(awsDir(), 'config');
  process.env.AWS_SHARED_CREDENTIALS_FILE = path.join(awsDir(), 'credentials');
  process.env.AWS_PROFILE = AWS_PROFILE;
  process.env.AWS_REGION = s.region;
  process.env.AWS_DEFAULT_REGION = s.region;
}

function writeAwsFiles(s: AwsSignIn): void {
  mkdirSync(awsDir(), { recursive: true, mode: 0o700 });
  const profile =
    s.mode === 'sso'
      ? [
          `[profile ${AWS_PROFILE}]`,
          `sso_session = ${AWS_PROFILE}`,
          `sso_account_id = ${s.accountId}`,
          `sso_role_name = ${s.roleName}`,
          `region = ${s.region}`,
          '',
          `[sso-session ${AWS_PROFILE}]`,
          `sso_start_url = ${s.ssoStartUrl}`,
          `sso_region = ${s.ssoRegion || s.region}`,
          'sso_registration_scopes = sso:account:access',
        ]
      : [`[profile ${AWS_PROFILE}]`, `region = ${s.region}`];
  writeFileSync(path.join(awsDir(), 'config'), `${profile.join('\n')}\n`, { mode: 0o600 });
  const secret = secrets.get('aws.secretAccessKey');
  const token = secrets.get('aws.sessionToken');
  const creds =
    s.mode === 'keys' && s.accessKeyId && secret
      ? [`[${AWS_PROFILE}]`, `aws_access_key_id = ${s.accessKeyId}`, `aws_secret_access_key = ${secret}`, ...(token ? [`aws_session_token = ${token}`] : [])]
      : [];
  writeFileSync(path.join(awsDir(), 'credentials'), creds.length ? `${creds.join('\n')}\n` : '', { mode: 0o600 });
}

const clean = (v: string | undefined, pattern: RegExp, label: string): string => {
  const s = (v ?? '').trim();
  if (!pattern.test(s)) {
    throw new Error(`Invalid ${label}`);
  }
  return s;
};

export function saveAwsSignIn(input: AwsSignIn & { secretAccessKey?: string; sessionToken?: string }): void {
  const region = clean(input.region, /^[a-z]{2}(-[a-z]+)+-\d$/, 'region');
  const s: AwsSignIn =
    input.mode === 'sso'
      ? {
          mode: 'sso',
          region,
          ssoStartUrl: clean(input.ssoStartUrl, /^https:\/\/[\w.-]+(\/[\w./#-]*)?$/, 'start URL'),
          ssoRegion: input.ssoRegion ? clean(input.ssoRegion, /^[a-z]{2}(-[a-z]+)+-\d$/, 'SSO region') : region,
          accountId: clean(input.accountId, /^\d{12}$/, 'account id'),
          roleName: clean(input.roleName, /^[\w+=,.@-]{1,64}$/, 'role name'),
        }
      : { mode: 'keys', region, accessKeyId: clean(input.accessKeyId, /^[A-Z0-9]{16,128}$/, 'access key id') };
  if (s.mode === 'keys') {
    if (input.secretAccessKey) {
      secrets.set('aws.secretAccessKey', clean(input.secretAccessKey, /^[\w/+=]{16,128}$/, 'secret access key'));
    }
    secrets.set('aws.sessionToken', input.sessionToken?.replace(/\s+/g, '') || undefined);
  }
  settings.set('signin.aws', s);
  writeAwsFiles(s);
  configureAwsEnv();
}

export function clearAwsSignIn(): void {
  settings.set('signin.aws', undefined);
  secrets.set('aws.secretAccessKey', undefined);
  secrets.set('aws.sessionToken', undefined);
  for (const name of ['AWS_CONFIG_FILE', 'AWS_SHARED_CREDENTIALS_FILE', 'AWS_PROFILE', 'AWS_REGION', 'AWS_DEFAULT_REGION']) {
    delete process.env[name];
  }
}

export async function checkAws(): Promise<SignInStatus['aws']> {
  const s = settings.get<AwsSignIn | null>('signin.aws', null);
  if (!s) {
    return { signedIn: false };
  }
  const r = await execText('aws', ['sts', 'get-caller-identity', '--output', 'json'], { timeoutMs: 30_000 });
  if (r.code !== 0) {
    const missing = r.code === -1 || /not recognized|not found|ENOENT/i.test(r.stderr);
    return { signedIn: false, mode: s.mode, region: s.region, error: missing ? 'AWS CLI is not installed' : r.stderr.trim().split('\n').pop()?.slice(0, 200) };
  }
  try {
    const id = JSON.parse(r.stdout) as { Account?: string; Arn?: string };
    return { signedIn: true, mode: s.mode, account: id.Account, arn: id.Arn, region: s.region };
  } catch {
    return { signedIn: false, mode: s.mode, error: 'Unexpected aws output' };
  }
}

let githubCache: { at: number; token: string; user?: string; error?: string } | undefined;

export async function checkGithub(): Promise<SignInStatus['github']> {
  const token = githubToken();
  if (!token) {
    return { signedIn: false };
  }
  if (githubCache && githubCache.token === token && Date.now() - githubCache.at < 5 * 60_000) {
    return { signedIn: !githubCache.error, user: githubCache.user, error: githubCache.error };
  }
  try {
    const res = await fetch('https://api.github.com/user', { headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'orrery' } });
    const body = (await res.json()) as { login?: string; message?: string };
    githubCache = { at: Date.now(), token, user: body.login, error: res.ok ? undefined : (body.message ?? `HTTP ${res.status}`) };
  } catch (e) {
    githubCache = { at: Date.now(), token, error: errorMessage(e) };
  }
  return { signedIn: !githubCache.error, user: githubCache.user, error: githubCache.error };
}

export async function checkAzure(): Promise<SignInStatus['azure']> {
  const r = await execText('az', ['account', 'show', '-o', 'json'], { timeoutMs: 30_000 });
  if (r.code !== 0) {
    const missing = r.code === -1 || /not recognized|not found|ENOENT/i.test(r.stderr);
    return { signedIn: false, error: missing ? 'Azure CLI is not installed' : undefined };
  }
  try {
    const acc = JSON.parse(r.stdout) as { user?: { name?: string }; tenantId?: string; name?: string };
    return { signedIn: true, user: acc.user?.name, tenant: acc.tenantId, subscription: acc.name };
  } catch {
    return { signedIn: false, error: 'Unexpected az output' };
  }
}

export function checkWindows(): SignInStatus['windows'] {
  const id = windowsIdentity();
  if (!id?.password) {
    return { signedIn: false };
  }
  return { signedIn: true, user: id.user, domain: id.domain, realm: id.realm, lastTicketAt: id.lastTicketAt, error: id.lastTicketError };
}

export async function signInStatus(): Promise<SignInStatus> {
  const [github, azure, aws] = await Promise.all([checkGithub(), checkAzure(), checkAws()]);
  return { github, azure, aws, windows: checkWindows() };
}

export type ConsoleKind = 'github' | 'azure' | 'aws' | 'copilot';

export interface ConsoleState {
  id: string;
  kind: ConsoleKind;
  lines: string[];
  url?: string;
  code?: string;
  done: boolean;
  ok?: boolean;
  startedAt: number;
}

const consoles = new Map<string, { state: ConsoleState; child?: ChildProcess }>();

export function getConsole(id: string): ConsoleState | undefined {
  return consoles.get(id)?.state;
}

/**
 * Runs a device-code sign-in (gh, az, copilot) and streams its output to the UI,
 * the same flows VS Code uses when you sign in.
 */
export function startConsole(kind: ConsoleKind, options: { tenant?: string } = {}, onDone?: (ok: boolean) => void): ConsoleState {
  const id = newId();
  const state: ConsoleState = { id, kind, lines: [], done: false, startedAt: Date.now() };
  const [command, args] =
    kind === 'github'
      ? ['gh', ['auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--web', '--skip-ssh-key', '--scopes', 'read:org,repo,gist,workflow']]
      : kind === 'azure'
        ? ['az', ['login', '--use-device-code', '--output', 'none', ...(options.tenant ? ['--tenant', options.tenant] : [])]]
        : kind === 'aws'
          ? ['aws', ['sso', 'login', '--profile', AWS_PROFILE, '--use-device-code', '--no-browser']]
          : [config.copilotPath, ['login']];
  const child = spawn(command, args as string[], {
    env: { ...process.env, BROWSER: 'false', GH_BROWSER: 'false', NO_COLOR: '1' },
    shell: process.platform === 'win32',
    // Own process group so cancel also stops children (az runs python under a wrapper script).
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
  consoles.set(id, { state, child });
  const publish = (): void => bus.publish(`console:${id}`, state);
  const onData = (d: Buffer): void => {
    for (const raw of d.toString().split(/\r?\n/)) {
      // eslint-disable-next-line no-control-regex
      const line = raw.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '').trimEnd();
      if (!line) {
        continue;
      }
      state.lines.push(line);
      state.url ??=
        /(https:\/\/(?:github\.com\/login\/device|microsoft\.com\/devicelogin|login\.microsoft\.com\/device|[\w.-]+\.awsapps\.com\/start[^\s'"]*|device\.sso\.[\w-]+\.amazonaws\.com)[^\s'"]*)/i.exec(
          line,
        )?.[1];
      state.code ??= /(?:code[: ]+|code\s+)([A-Z0-9]{4}-[A-Z0-9]{4}|[A-Z0-9]{8,9})\b/i.exec(line)?.[1];
      if (/press enter/i.test(line)) {
        child.stdin?.write('\n');
      }
    }
    publish();
  };
  child.stdout?.on('data', onData);
  child.stderr?.on('data', onData);
  child.on('error', (e) => {
    state.lines.push(`Could not start ${command}: ${e.message}`);
    state.done = true;
    state.ok = false;
    publish();
  });
  child.on('close', async (code) => {
    if (state.done) {
      return;
    }
    let ok = code === 0;
    if (ok && kind === 'github') {
      const token = await execText('gh', ['auth', 'token', '--hostname', 'github.com']);
      if (token.code === 0 && token.stdout.trim()) {
        secrets.set('github.token', token.stdout.trim());
        githubCache = undefined;
      } else {
        ok = false;
        state.lines.push('Signed in, but could not read the GitHub token.');
      }
    }
    state.lines.push(ok ? 'Signed in.' : `Sign-in ended with exit code ${code}.`);
    state.done = true;
    state.ok = ok;
    publish();
    onDone?.(ok);
  });
  setTimeout(() => {
    if (!state.done) {
      cancelConsole(id);
    }
  }, 15 * 60_000).unref();
  return state;
}

export function cancelConsole(id: string): void {
  const entry = consoles.get(id);
  if (!entry || entry.state.done) {
    return;
  }
  entry.state.done = true;
  entry.state.ok = false;
  entry.state.lines.push('Cancelled.');
  bus.publish(`console:${id}`, entry.state);
  const pid = entry.child?.pid;
  if (!pid) {
    return;
  }
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
    } else {
      process.kill(-pid, 'SIGTERM');
    }
  } catch {
    entry.child?.kill();
  }
}

export async function signOut(kind: 'github' | 'azure' | 'windows'): Promise<void> {
  if (kind === 'github') {
    secrets.set('github.token', undefined);
    githubCache = undefined;
    await execText('gh', ['auth', 'logout', '--hostname', 'github.com'], { input: 'Y\n', timeoutMs: 15_000 });
  } else if (kind === 'azure') {
    await execText('az', ['logout'], { timeoutMs: 30_000 });
  } else {
    clearWindowsSignIn();
    await execText('kdestroy', [], { timeoutMs: 10_000 });
  }
}

export function saveGithubToken(token: string): void {
  secrets.set('github.token', token.trim());
  githubCache = undefined;
}
