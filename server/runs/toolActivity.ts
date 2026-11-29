export type ToolCategory = 'shell' | 'api' | 'browser' | 'datadog' | 'confluence' | 'ado' | 'github' | 'database' | 'file' | 'think' | 'tool';

export interface ApiCall {
  method: string;
  url: string;
  /** HTTP status, or ERR when the call failed before a response. */
  status: string;
  ms?: number;
}

/** One tool call of the agent, as shown in the chat panel. */
export interface ToolActivity {
  id: string;
  title: string;
  category: ToolCategory;
  status: string;
  /** What the tool was asked to do: the command, URL, query or file. */
  detail?: string;
  output?: string;
  startedAt: number;
  endedAt?: number;
  api?: ApiCall[];
}

export interface ToolUpdate {
  id: string;
  title?: string;
  status?: string;
  toolKind?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: unknown;
}

export interface ToolImage {
  mimeType: string;
  data: string;
}

const MAX_DETAIL = 300;
const OUTPUT_HEAD = 1000;
const OUTPUT_TAIL = 3000;
const HTTP_TOOL = /\bcurl(\.exe)?\b|Invoke-(RestMethod|WebRequest)\b|\birm\b|\biwr\b/i;
const API_LINE = /^API\s+([A-Z]+)\s+(\S+)\s+->\s+(\d{3}|ERR)(?:\s+(\d+(?:\.\d+)?)\s*ms)?\s*$/gm;

export function categorize(title: string, toolKind: string | undefined, command: string | undefined): ToolCategory {
  const t = title.toLowerCase();
  if (/playwright|browser_|\bbrowser\b/.test(t)) {
    return 'browser';
  }
  if (/datadog/.test(t)) {
    return 'datadog';
  }
  if (/atlassian|confluence|jira/.test(t)) {
    return 'confluence';
  }
  if (/azure[-_ ]?devops|\bado[-_ ]/.test(t)) {
    return 'ado';
  }
  if (/github/.test(t)) {
    return 'github';
  }
  if (/mssql|postgres|flex_pg|\bsql\b|query_data/.test(t)) {
    return 'database';
  }
  if (toolKind === 'execute') {
    return command && HTTP_TOOL.test(command) ? 'api' : 'shell';
  }
  if (toolKind === 'read' || toolKind === 'edit' || toolKind === 'delete' || toolKind === 'move' || toolKind === 'search') {
    return 'file';
  }
  if (toolKind === 'think') {
    return 'think';
  }
  return 'tool';
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

/** Start and end of a long output: failures of builds and tests are printed last. */
export function clipOutput(text: string): string {
  return text.length > OUTPUT_HEAD + OUTPUT_TAIL
    ? `${text.slice(0, OUTPUT_HEAD)}\n... (${text.length - OUTPUT_HEAD - OUTPUT_TAIL} characters omitted) ...\n${text.slice(-OUTPUT_TAIL)}`
    : text;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Short description of what the tool was asked to do, taken from its raw input. Secrets passed on the command line are masked. */
export function summarizeInput(rawInput: unknown): string | undefined {
  if (rawInput === undefined || rawInput === null) {
    return undefined;
  }
  if (typeof rawInput === 'string') {
    return clip(mask(oneLine(rawInput)), MAX_DETAIL);
  }
  if (typeof rawInput !== 'object') {
    return String(rawInput);
  }
  const r = rawInput as Record<string, unknown>;
  for (const key of ['command', 'cmd', 'script', 'url', 'query', 'path', 'filePath', 'pattern', 'code', 'expression']) {
    if (typeof r[key] === 'string' && r[key]) {
      return clip(mask(oneLine(r[key] as string)), MAX_DETAIL);
    }
  }
  try {
    return clip(mask(oneLine(JSON.stringify(r))), MAX_DETAIL);
  } catch {
    return undefined;
  }
}

export function commandOfInput(rawInput: unknown): string | undefined {
  if (rawInput && typeof rawInput === 'object') {
    const r = rawInput as Record<string, unknown>;
    for (const key of ['command', 'cmd', 'script']) {
      if (typeof r[key] === 'string') {
        return r[key] as string;
      }
    }
  }
  return typeof rawInput === 'string' ? rawInput : undefined;
}

const SECRET_PATTERNS: [RegExp, string][] = [
  [/(client_secret=)[^\s&"']+/gi, '$1***'],
  [/(Authorization:\s*Bearer\s+)[^\s"']+/gi, '$1***'],
  [/(-Secret\s+)[^\s"']+/gi, '$1***'],
  [/(password=)[^\s&"']+/gi, '$1***'],
  [/(eyJ[A-Za-z0-9_-]{10,})\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '***jwt***'],
];

export function mask(text: string): string {
  return SECRET_PATTERNS.reduce((acc, [re, to]) => acc.replace(re, to), text);
}

/** Text and the last image of a tool result (ACP content blocks, or the raw output as a fallback). */
export function readOutput(content: unknown, rawOutput: unknown): { text?: string; image?: ToolImage } {
  const parts: string[] = [];
  let image: ToolImage | undefined;
  if (Array.isArray(content)) {
    for (const entry of content) {
      const block =
        (entry as { type?: string; content?: Record<string, unknown> }).type === 'content'
          ? (entry as { content?: Record<string, unknown> }).content
          : undefined;
      if (block?.type === 'text' && typeof block.text === 'string') {
        parts.push(block.text);
      } else if (block?.type === 'image' && typeof block.data === 'string' && typeof block.mimeType === 'string') {
        image = { mimeType: block.mimeType, data: block.data };
      }
    }
  }
  if (parts.length === 0 && rawOutput !== undefined && rawOutput !== null) {
    if (typeof rawOutput === 'string') {
      parts.push(rawOutput);
    } else {
      const r = rawOutput as Record<string, unknown>;
      const picked = ['output', 'stdout', 'content', 'result', 'text'].map((k) => r[k]).find((v) => typeof v === 'string');
      if (typeof picked === 'string') {
        parts.push(picked);
      }
    }
  }
  const text = parts.join('\n').trim();
  return { text: text ? text : undefined, image };
}

/** Lines the tester agent prints for every HTTP request: `API GET https://host/path -> 200 123ms`. */
export function parseApiCalls(text: string | undefined): ApiCall[] {
  if (!text) {
    return [];
  }
  return [...text.matchAll(API_LINE)].map((m) => ({
    method: m[1],
    url: m[2],
    status: m[3],
    ms: m[4] === undefined ? undefined : Number(m[4]),
  }));
}

/** Creates or updates a tool activity from an ACP tool_call / tool_call_update. */
export function applyToolUpdate(previous: ToolActivity | undefined, u: ToolUpdate, now: number): { activity: ToolActivity; image?: ToolImage } {
  const command = commandOfInput(u.rawInput);
  const title = u.title ?? previous?.title ?? 'tool call';
  const status = u.status ?? previous?.status ?? 'pending';
  const { text, image } = readOutput(u.content, u.rawOutput);
  const finished = status === 'completed' || status === 'failed';
  const output = text ? clipOutput(mask(text)) : previous?.output;
  const api = text ? parseApiCalls(text) : previous?.api;
  const activity: ToolActivity = {
    id: u.id,
    title,
    status,
    category: previous && !u.toolKind ? previous.category : categorize(title, u.toolKind, command ?? previous?.detail),
    detail: summarizeInput(u.rawInput) ?? previous?.detail,
    output,
    api: api && api.length > 0 ? api : undefined,
    startedAt: previous?.startedAt ?? now,
    endedAt: finished ? (previous?.endedAt ?? now) : undefined,
  };
  return { activity, image };
}

export function describeActivity(a: ToolActivity): string {
  return a.detail ? `${a.title}: ${a.detail}` : a.title;
}
