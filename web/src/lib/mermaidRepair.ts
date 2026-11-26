const SHAPES: [string, string][] = [
  ['([', '])'],
  ['[[', ']]'],
  ['[(', ')]'],
  ['((', '))'],
  ['{{', '}}'],
  ['[/', '/]'],
  ['[\\', '\\]'],
  ['[', ']'],
  ['{', '}'],
  ['(', ')'],
  ['>', ']'],
];
const AFTER_NODE = /^\s*($|-|=|~|&|;|:::|<)/;
const SKIP_LINE = /^\s*(flowchart|graph|subgraph|end\b|classDef|class |style |linkStyle|click |%%|direction )/;

function quote(label: string): string {
  const t = label.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) return label;
  return `"${label.replace(/"/g, '#quot;')}"`;
}

function repairLine(line: string): string {
  let out = '';
  let i = 0;
  while (i < line.length) {
    const id = /^[A-Za-z0-9_]+/.exec(line.slice(i));
    if (id) {
      const start = i + id[0].length;
      const shape = SHAPES.find(([open]) => line.startsWith(open, start));
      if (shape) {
        const [open, close] = shape;
        let j = line.indexOf(close, start + open.length);
        while (j !== -1 && !AFTER_NODE.test(line.slice(j + close.length))) j = line.indexOf(close, j + 1);
        if (j !== -1) {
          out += id[0] + open + quote(line.slice(start + open.length, j)) + close;
          i = j + close.length;
          continue;
        }
      }
      out += id[0];
      i = start;
      continue;
    }
    if (line[i] === '|') {
      const j = line.indexOf('|', i + 1);
      if (j !== -1) {
        out += `|${quote(line.slice(i + 1, j))}|`;
        i = j + 1;
        continue;
      }
    }
    out += line[i++];
  }
  return out;
}

/** Quotes unquoted flowchart node and edge labels, the most common cause of agent-written diagrams failing to parse. */
export function repairFlowchart(src: string): string | null {
  if (!/^\s*(flowchart|graph)\b/.test(src)) return null;
  const fixed = src
    .split('\n')
    .map((l) => (SKIP_LINE.test(l) ? l : repairLine(l)))
    .join('\n');
  return fixed === src ? null : fixed;
}
