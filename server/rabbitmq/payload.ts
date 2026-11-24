import xmlFormatter from 'xml-formatter';

// Its typings describe the CJS namespace under NodeNext; at runtime the default import is the function.
const format = xmlFormatter as unknown as (xml: string, options?: Record<string, unknown>) => string;

export type PayloadFormat = 'json' | 'xml' | 'text' | 'binary';

export interface FormattedPayload {
  format: PayloadFormat;
  text: string;
}

const HEX_LIMIT = 4096;
/** Larger payloads are cut in the UI copy; `size` still carries the real length. */
export const TEXT_LIMIT = 256 * 1024;

export function formatPayload(body: Buffer): FormattedPayload {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    return { format: 'binary', text: hexDump(body) };
  }

  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return { format: 'json', text: cut(JSON.stringify(JSON.parse(trimmed), null, 2)) };
    } catch {
      // not valid JSON, fall through to plain text
    }
  } else if (trimmed.startsWith('<') && isBalancedXml(trimmed)) {
    try {
      return { format: 'xml', text: cut(format(trimmed, { indentation: '  ', collapseContent: true, lineSeparator: '\n' })) };
    } catch {
      // not well-formed XML, fall through to plain text
    }
  }
  return { format: 'text', text: cut(text) };
}

function cut(text: string): string {
  return text.length > TEXT_LIMIT ? `${text.slice(0, TEXT_LIMIT)}\n... ${text.length - TEXT_LIMIT} more characters` : text;
}

/** xml-formatter silently repairs malformed input, which would misrepresent the message. */
export function isBalancedXml(xml: string): boolean {
  const stack: string[] = [];
  let ok = true;
  const markup = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<(\/?)([A-Za-z_:][^\s/>]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi;
  const rest = xml.replace(markup, (_m, closing: string | undefined, name: string | undefined, attrs: string | undefined) => {
    if (name === undefined) {
      return '';
    }
    if (closing) {
      ok = ok && stack.pop() === name;
    } else if (!attrs?.endsWith('/')) {
      stack.push(name);
    }
    return '';
  });
  return ok && stack.length === 0 && !rest.includes('<');
}

function hexDump(body: Buffer): string {
  const shown = body.subarray(0, HEX_LIMIT);
  const lines: string[] = [];
  for (let i = 0; i < shown.length; i += 16) {
    const chunk = shown.subarray(i, i + 16);
    const hex = Array.from(chunk, (b) => b.toString(16).padStart(2, '0')).join(' ');
    const ascii = Array.from(chunk, (b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '.')).join('');
    lines.push(`${i.toString(16).padStart(8, '0')}  ${hex.padEnd(47)}  ${ascii}`);
  }
  if (body.length > HEX_LIMIT) {
    lines.push(`... ${body.length - HEX_LIMIT} more bytes`);
  }
  return lines.join('\n');
}
