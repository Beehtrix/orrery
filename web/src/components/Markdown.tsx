import DOMPurify from 'dompurify';
import { DownloadIcon } from 'lucide-react';
import { marked } from 'marked';
import { useMemo } from 'react';
import { Button } from '@/components/ui/button';

const CSV_BLOCK = /```csv\s*\n([\s\S]*?)```/g;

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
  return (
    <div className="markdown">
      <div dangerouslySetInnerHTML={{ __html: html }} />
      {csvBlocks.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-2">
          {csvBlocks.map((csv, i) => (
            <Button key={i} variant="outline" size="sm" onClick={() => download(`report-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}-${i + 1}.csv`, csv)}>
              <DownloadIcon /> Download CSV {csvBlocks.length > 1 ? i + 1 : ''}
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}
