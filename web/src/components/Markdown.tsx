import DOMPurify from 'dompurify';
import { DownloadIcon } from 'lucide-react';
import { marked } from 'marked';
import { useEffect, useMemo, useRef } from 'react';
import { Button } from '@/components/ui/button';
import { repairFlowchart } from '@/lib/mermaidRepair';

const CSV_BLOCK = /```csv\s*\n([\s\S]*?)```/g;

const MERMAID_START = /^\s*(flowchart|graph|sequenceDiagram|classDiagram|stateDiagram(-v2)?|erDiagram|gantt|pie|journey|gitGraph|mindmap|timeline)\b/;
const svgCache = new Map<string, string>();
let diagramId = 0;

/** Replaces rendered ```mermaid code blocks with SVG diagrams; invalid or still-streaming ones stay as code. */
async function renderMermaid(root: HTMLElement): Promise<void> {
  const blocks = [...root.querySelectorAll<HTMLElement>('pre > code')].filter(
    (c) => c.classList.contains('language-mermaid') || (!c.className && MERMAID_START.test(c.textContent ?? '')),
  );
  if (!blocks.length) return;
  const { default: mermaid } = await import('mermaid');
  const theme = document.documentElement.classList.contains('dark') ? 'dark' : 'default';
  mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme });
  for (const code of blocks) {
    const src = code.textContent ?? '';
    const key = `${theme}\n${src}`;
    let svg = svgCache.get(key);
    if (!svg) {
      try {
        let diagram = src;
        try {
          await mermaid.parse(diagram);
        } catch (e) {
          const fixed = repairFlowchart(src);
          if (!fixed || !(await mermaid.parse(fixed, { suppressErrors: true }))) throw e;
          diagram = fixed;
        }
        svg = (await mermaid.render(`mermaid-${++diagramId}`, diagram)).svg;
      } catch (e) {
        const pre = code.parentElement;
        if (pre?.isConnected && !pre.nextElementSibling?.classList.contains('mermaid-error')) {
          const err = document.createElement('div');
          err.className = 'mermaid-error';
          err.textContent = `Mermaid diagram not rendered: ${(e as Error).message.split('\n')[0]}`;
          pre.after(err);
        }
        continue;
      }
      svgCache.set(key, svg);
    }
    const pre = code.parentElement;
    if (!pre?.isConnected) continue;
    const div = document.createElement('div');
    div.className = 'mermaid-diagram';
    div.innerHTML = svg;
    pre.replaceWith(div);
  }
}

function download(name: string, content: string): void {
  const url = URL.createObjectURL(new Blob([content], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Renders agent Markdown safely and offers ```csv blocks as downloads. */
export function Markdown({ text }: { text: string }) {
  const html = useMemo(() => DOMPurify.sanitize(marked.parse(text, { async: false, gfm: true, breaks: false }) as string), [text]);
  const csvBlocks = useMemo(() => [...text.matchAll(CSV_BLOCK)].map((m) => m[1]), [text]);
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (body.current) void renderMermaid(body.current);
  }, [html]);
  return (
    <div className="markdown">
      <div ref={body} dangerouslySetInnerHTML={{ __html: html }} />
      {csvBlocks.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-2">
          {csvBlocks.map((csv, i) => (
            <Button
              key={i}
              variant="outline"
              size="sm"
              onClick={() => download(`report-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}-${i + 1}.csv`, csv)}
            >
              <DownloadIcon /> Download CSV {csvBlocks.length > 1 ? i + 1 : ''}
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}
