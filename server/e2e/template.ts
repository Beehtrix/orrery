import { randomInt, randomUUID } from 'node:crypto';
import type { Assertion, AssertionResult, Extraction } from './types.js';

type Token = { key: string } | { index: number } | { wildcard: true };

/** Splits `body.items[0]["content-type"].id` into keys, indexes and `[*]` wildcards. */
export function parsePath(path: string): Token[] {
  const tokens: Token[] = [];
  const re = /\[\s*(\*|-?\d+|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\s*\]|([^.[\]]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(path.trim()))) {
    if (m[2] !== undefined) {
      tokens.push({ key: m[2].trim() });
    } else if (m[1] === '*') {
      tokens.push({ wildcard: true });
    } else if (/^-?\d+$/.test(m[1])) {
      tokens.push({ index: Number(m[1]) });
    } else {
      tokens.push({ key: m[1].slice(1, -1).replace(/\\(.)/g, '$1') });
    }
  }

  return tokens;
}

function step(value: unknown, token: Token): unknown {
  if (value === null || value === undefined) {
    return undefined;
  }
  if ('wildcard' in token) {
    return Array.isArray(value) ? value : typeof value === 'object' ? Object.values(value) : undefined;
  }
  if ('index' in token) {
    if (!Array.isArray(value) && typeof value !== 'string') {
      return undefined;
    }
    return value.at(token.index);
  }
  if (token.key === 'length' && (Array.isArray(value) || typeof value === 'string')) {
    return value.length;
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (token.key in obj) {
      return obj[token.key];
    }
    // Header names and similar keys are matched case-insensitively.
    const found = Object.keys(obj).find((k) => k.toLowerCase() === token.key.toLowerCase());

    return found === undefined ? undefined : obj[found];
  }

  return undefined;
}

/** Reads a value by path; after a `[*]` the rest of the path applies to every element. */
export function getPath(root: unknown, path: string): unknown {
  const tokens = parsePath(path);
  const walk = (value: unknown, i: number): unknown => {
    if (i >= tokens.length) {
      return value;
    }
    const t = tokens[i];
    if ('wildcard' in t) {
      const items = step(value, t);

      return Array.isArray(items) ? items.map((v) => walk(v, i + 1)).filter((v) => v !== undefined) : undefined;
    }

    return walk(step(value, t), i + 1);
  };

  return path.trim() ? walk(root, 0) : root;
}

const DYNAMIC: Record<string, () => unknown> = {
  $uuid: () => randomUUID(),
  $now: () => new Date().toISOString(),
  $today: () => new Date().toISOString().slice(0, 10),
  $timestamp: () => Date.now(),
  $unix: () => Math.floor(Date.now() / 1000),
  $randomInt: () => randomInt(0, 1_000_000),
  $randomString: () => randomUUID().replace(/-/g, '').slice(0, 12),
};

export const DYNAMIC_VARIABLES = Object.keys(DYNAMIC);

export class TemplateError extends Error {}

/** Value of `name.path` in the variables, or a dynamic `$` value. */
export function lookup(expr: string, vars: Record<string, unknown>): unknown {
  const e = expr.trim();
  if (DYNAMIC[e]) {
    return DYNAMIC[e]();
  }
  const [head] = parsePath(e);
  if (!head || !('key' in head) || !(head.key in vars)) {
    throw new TemplateError(`Unknown variable "${e}"`);
  }

  return getPath(vars, e);
}

export const stringify = (value: unknown): string =>
  value === undefined || value === null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);

/** Replaces `{{ name }}` placeholders; objects are inserted as JSON. */
export function render(template: string | undefined, vars: Record<string, unknown>): string {
  if (!template) {
    return '';
  }

  return template.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_m, expr: string) => stringify(lookup(expr, vars)));
}

/** Names used in a template, for the designer's hints. */
export function placeholders(template: string): string[] {
  return [...template.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g)].map((m) => m[1]);
}

/** `"12"` -> 12, `"true"` -> true, JSON text -> value, else the string itself. */
export function coerce(text: string): unknown {
  const t = text.trim();
  if (t === '') {
    return '';
  }
  if (/^(-?\d+(\.\d+)?([eE][+-]?\d+)?|true|false|null)$/.test(t) || /^[[{"]/.test(t)) {
    try {
      return JSON.parse(t);
    } catch {
      return text;
    }
  }

  return text;
}

function looseEqual(actual: unknown, expected: unknown): boolean {
  if (actual === expected) {
    return true;
  }
  if (typeof actual === 'object' || typeof expected === 'object') {
    return JSON.stringify(actual) === JSON.stringify(expected);
  }

  return String(actual) === String(expected);
}

const toNumber = (v: unknown): number => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);

const OP_TEXT: Record<Assertion['op'], string> = {
  eq: 'equals',
  neq: 'does not equal',
  contains: 'contains',
  not_contains: 'does not contain',
  matches: 'matches',
  exists: 'exists',
  not_exists: 'does not exist',
  gt: '>',
  gte: '>=',
  lt: '<',
  lte: '<=',
};

export function describeAssertion(a: Pick<Assertion, 'path' | 'op' | 'expected' | 'label'>): string {
  if (a.label?.trim()) {
    return a.label.trim();
  }
  const target = a.path.trim() || 'output';

  return a.op === 'exists' || a.op === 'not_exists' ? `${target} ${OP_TEXT[a.op]}` : `${target} ${OP_TEXT[a.op]} ${a.expected ?? ''}`.trim();
}

function check(op: Assertion['op'], actual: unknown, expectedText: string): boolean {
  const expected = coerce(expectedText);
  switch (op) {
    case 'eq':
      return looseEqual(actual, expected);
    case 'neq':
      return !looseEqual(actual, expected);
    case 'contains':
    case 'not_contains': {
      let has: boolean;
      if (Array.isArray(actual)) {
        has = actual.some((v) => looseEqual(v, expected) || (typeof v === 'string' && typeof expected === 'string' && v === expected));
      } else if (actual && typeof actual === 'object') {
        has = JSON.stringify(actual).includes(expectedText);
      } else {
        has = actual !== undefined && actual !== null && String(actual).includes(expectedText);
      }

      return op === 'contains' ? has : !has;
    }
    case 'matches':
      return actual !== undefined && actual !== null && new RegExp(expectedText).test(typeof actual === 'object' ? JSON.stringify(actual) : String(actual));
    case 'exists':
      return actual !== undefined && actual !== null;
    case 'not_exists':
      return actual === undefined || actual === null;
    case 'gt':
      return toNumber(actual) > toNumber(expected);
    case 'gte':
      return toNumber(actual) >= toNumber(expected);
    case 'lt':
      return toNumber(actual) < toNumber(expected);
    case 'lte':
      return toNumber(actual) <= toNumber(expected);
  }
}

export function preview(value: unknown, max = 200): string {
  const text = value === undefined ? 'undefined' : typeof value === 'string' ? JSON.stringify(value) : (JSON.stringify(value) ?? String(value));

  return text.length > max ? `${text.slice(0, max)}...` : text;
}

export function evaluate(a: Assertion, output: unknown, vars: Record<string, unknown>): AssertionResult {
  const label = describeAssertion(a);
  const actual = getPath(output, a.path);
  let expected: string | undefined;
  try {
    expected = a.op === 'exists' || a.op === 'not_exists' ? undefined : render(a.expected ?? '', vars);
    const passed = check(a.op, actual, expected ?? '');

    return {
      id: a.id,
      label,
      path: a.path,
      op: a.op,
      expected,
      actual,
      passed,
      message: passed
        ? undefined
        : `Expected ${a.path || 'output'} ${OP_TEXT[a.op]}${expected !== undefined ? ` ${preview(a.op === 'matches' || a.op.includes('contains') ? expected : coerce(expected))}` : ''}, got ${preview(actual)}`,
    };
  } catch (e) {
    return { id: a.id, label, path: a.path, op: a.op, expected: expected ?? a.expected, actual, passed: false, message: (e as Error).message };
  }
}

export function extractValue(x: Extraction, output: unknown): unknown {
  const value = getPath(output, x.path);
  if (!x.regex?.trim()) {
    return value;
  }
  const m = new RegExp(x.regex).exec(typeof value === 'object' ? JSON.stringify(value) : String(value ?? ''));

  return m ? (m[1] ?? m[0]) : undefined;
}

const MASK = '••••••';

/** Replaces every secret value (and common token patterns) in strings nested anywhere in the value. */
export function maskSecrets<T>(value: T, secretValues: string[]): T {
  const secrets = secretValues.filter((s) => s.length >= 3).sort((a, b) => b.length - a.length);
  const maskText = (text: string): string => {
    let out = text;
    for (const s of secrets) {
      out = out.split(s).join(MASK);
    }

    return out
      .replace(/((?:^|[\s"'])(?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{8,}/g, `$1${MASK}`)
      .replace(/\b(gh[opsu]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, MASK);
  };
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') {
      return maskText(v);
    }
    if (Array.isArray(v)) {
      return v.map(walk);
    }
    if (v && typeof v === 'object' && !(v instanceof Buffer)) {
      return Object.fromEntries(
        Object.entries(v).map(([k, x]) => [k, /^(authorization|cookie|set-cookie|x-api-key|api-key)$/i.test(k) && typeof x === 'string' && x ? MASK : walk(x)]),
      );
    }

    return v;
  };

  return walk(value) as T;
}

const MAX_TEXT = 100_000;

/** Keeps stored evidence bounded: long strings are cut, the rest is kept as is. */
export function clipDeep<T>(value: T, max = MAX_TEXT): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') {
      return v.length > max ? `${v.slice(0, max)}\n... (${v.length - max} more characters)` : v;
    }
    if (Array.isArray(v)) {
      return v.length > 2000 ? [...v.slice(0, 2000).map(walk), `... ${v.length - 2000} more items`] : v.map(walk);
    }
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    }

    return v;
  };

  return walk(value) as T;
}
