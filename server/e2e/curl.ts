import type { HttpConfig, KeyValue } from './types.js';

/** Splits a shell command line: quotes, backslash escapes and line continuations (bash `\`, cmd `^`, PowerShell backtick). */
export function shellWords(input: string): string[] {
  const text = input
    .replace(/\\\r?\n/g, ' ')
    .replace(/\^\r?\n/g, ' ')
    .replace(/`\r?\n/g, ' ');
  const words: string[] = [];
  let cur = '';
  let has = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (/\s/.test(ch)) {
      if (has) {
        words.push(cur);
        cur = '';
        has = false;
      }
      i++;
    } else if (ch === "'") {
      const end = text.indexOf("'", i + 1);
      cur += text.slice(i + 1, end < 0 ? text.length : end);
      has = true;
      i = end < 0 ? text.length : end + 1;
    } else if (ch === '"') {
      i++;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === '\\' && i + 1 < text.length && '"\\$`'.includes(text[i + 1])) {
          i++;
        }
        cur += text[i];
        i++;
      }
      has = true;
      i++;
    } else if (ch === '\\' && i + 1 < text.length) {
      cur += text[i + 1];
      has = true;
      i += 2;
    } else {
      cur += ch;
      has = true;
      i++;
    }
  }
  if (has) {
    words.push(cur);
  }

  return words;
}

const DATA = new Set(['-d', '--data', '--data-raw', '--data-binary', '--data-ascii', '--data-urlencode']);

/** Turns a `curl ...` command (as copied from browser DevTools or docs) into an HTTP step. */
export function parseCurl(command: string): HttpConfig {
  const words = shellWords(command.trim());
  if (!words.length || !/^curl(\.exe)?$/i.test(words[0])) {
    throw new Error('Paste a command that starts with curl');
  }
  let method: string | undefined;
  let url = '';
  const headers: KeyValue[] = [];
  const data: string[] = [];
  let json = false;
  let get = false;
  let auth: HttpConfig['auth'] = { type: 'none' };
  for (let i = 1; i < words.length; i++) {
    const w = words[i];
    const next = (): string => words[++i] ?? '';
    const [flag, inline] = w.startsWith('--') && w.includes('=') ? [w.slice(0, w.indexOf('=')), w.slice(w.indexOf('=') + 1)] : [w, undefined];
    const value = (): string => inline ?? next();
    if (flag === '-X' || flag === '--request') {
      method = value().toUpperCase();
    } else if (/^-X[A-Za-z]+$/.test(w)) {
      method = w.slice(2).toUpperCase();
    } else if (flag === '-H' || flag === '--header') {
      const h = value();
      const at = h.indexOf(':');
      if (at > 0) {
        headers.push({ key: h.slice(0, at).trim(), value: h.slice(at + 1).trim(), enabled: true });
      }
    } else if (DATA.has(flag)) {
      data.push(value());
    } else if (flag === '--json') {
      data.push(value());
      json = true;
    } else if (flag === '-u' || flag === '--user') {
      const u = value();
      const at = u.indexOf(':');
      auth = { type: 'basic', username: at < 0 ? u : u.slice(0, at), password: at < 0 ? '' : u.slice(at + 1) };
    } else if (flag === '-b' || flag === '--cookie') {
      headers.push({ key: 'Cookie', value: value(), enabled: true });
    } else if (flag === '-A' || flag === '--user-agent') {
      headers.push({ key: 'User-Agent', value: value(), enabled: true });
    } else if (flag === '-e' || flag === '--referer') {
      headers.push({ key: 'Referer', value: value(), enabled: true });
    } else if (flag === '--url') {
      url = value();
    } else if (flag === '-G' || flag === '--get') {
      get = true;
    } else if (
      [
        '-o',
        '--output',
        '-w',
        '--write-out',
        '--connect-timeout',
        '-m',
        '--max-time',
        '--retry',
        '-x',
        '--proxy',
        '--cacert',
        '--cert',
        '--key',
        '-F',
        '--form',
      ].includes(flag)
    ) {
      if (inline === undefined) {
        i++;
      }
    } else if (!w.startsWith('-') && !url) {
      url = w;
    }
  }
  if (!url) {
    throw new Error('No URL found in the curl command');
  }
  const bearer = headers.find((h) => h.key.toLowerCase() === 'authorization' && /^Bearer\s+/i.test(h.value));
  if (bearer && auth.type === 'none') {
    auth = { type: 'bearer', token: bearer.value.replace(/^Bearer\s+/i, '') };
    headers.splice(headers.indexOf(bearer), 1);
  }
  const query: KeyValue[] = [];
  let body = data.join('&');
  if (get && body) {
    new URLSearchParams(body).forEach((value, key) => query.push({ key, value, enabled: true }));
    body = '';
  }
  const contentType = headers.find((h) => h.key.toLowerCase() === 'content-type')?.value ?? '';
  let mode: HttpConfig['body']['mode'] = 'none';
  if (body) {
    const looksJson = /^\s*[[{]/.test(body);
    mode =
      json || /json/i.test(contentType) || (looksJson && !contentType)
        ? 'json'
        : /x-www-form-urlencoded/i.test(contentType) || (!contentType && !looksJson)
          ? 'form'
          : 'text';
    if (mode === 'json') {
      try {
        body = JSON.stringify(JSON.parse(body), null, 2);
      } catch {
        // Kept as typed; the step reports invalid JSON when it runs.
      }
    } else if (mode === 'form') {
      body = [...new URLSearchParams(body).entries()].map(([k, v]) => `${k}=${v}`).join('\n');
    }
    if (json && !contentType) {
      headers.push({ key: 'Accept', value: 'application/json', enabled: true });
    }
  }

  return {
    method: method ?? (body ? 'POST' : 'GET'),
    url,
    query,
    headers: headers.filter((h) => !(mode === 'json' && h.key.toLowerCase() === 'content-type' && /json/i.test(h.value))),
    body: { mode, text: body },
    auth,
    followRedirects: true,
  };
}
