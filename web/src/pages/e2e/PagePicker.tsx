import { CheckSquareIcon, HeadingIcon, LinkIcon, MousePointerClickIcon, SearchIcon, TextCursorInputIcon, TypeIcon } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import { useLoad } from '../../api';
import type { PageElement, PageSnapshot, PageSource } from './model';

const KINDS: { id: 'all' | PageElement['kind']; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'text', label: 'Text' },
  { id: 'heading', label: 'Headings' },
  { id: 'field', label: 'Fields' },
  { id: 'button', label: 'Buttons' },
  { id: 'link', label: 'Links' },
];

const ICON: Record<PageElement['kind'], typeof TypeIcon> = {
  text: TypeIcon,
  heading: HeadingIcon,
  field: TextCursorInputIcon,
  button: MousePointerClickIcon,
  link: LinkIcon,
};

const haystack = (e: PageElement): string => {
  const text = `${e.text} ${e.value ?? ''} ${e.label ?? ''} ${e.context ?? ''} ${e.selector} ${e.tag}`.toLowerCase();

  // "primarycontact" finds "Primary Contact" too.
  return `${text} ${text.replace(/[\s_-]+/g, '')}`;
};

/** What to assert on for an element: a field's value, otherwise its text. */
export const checkOf = (e: PageElement): { path: 'text' | 'value'; expected: string } =>
  e.kind === 'field' ? { path: 'value', expected: e.value ?? '' } : { path: 'text', expected: e.text };

/**
 * The elements the page showed after an earlier browser step of the last run, searchable by what they say,
 * their label or their section. Picking one gives its selector, so nothing has to be written by hand.
 */
export function PagePicker({
  open,
  onClose,
  sources,
  title = 'Pick an element of the page',
  hint,
  onPick,
}: {
  open: boolean;
  onClose: () => void;
  sources: PageSource[];
  title?: string;
  hint?: string;
  onPick: (element: PageElement) => void;
}) {
  const [source, setSource] = useState<string>();
  const [q, setQ] = useState('');
  const [kind, setKind] = useState<(typeof KINDS)[number]['id']>('all');
  // A page kept before it finished rendering has no elements: start on the nearest one that has some.
  const current = sources.find((s) => s.stepId === source) ?? sources.find((s) => s.elements > 0) ?? sources[0];
  const snapshot = useLoad<PageSnapshot>(open && current ? `/api/e2e/runs/${current.runId}/steps/${current.stepId}/page` : undefined);
  const shown = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);

    return (snapshot.data?.elements ?? []).filter((e) => (kind === 'all' || e.kind === kind) && words.every((w) => haystack(e).includes(w)));
  }, [snapshot.data, q, kind]);

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{hint ?? 'Search what the page shows, a label or a section name, then click the element.'}</DialogDescription>
        </DialogHeader>
        {sources.length === 0 ? (
          <Alert variant="info">
            <AlertDescription>
              No page is kept yet. Run the test (or only the browser step that opens the page) once; every browser step keeps the elements of the page it ends
              on.
            </AlertDescription>
          </Alert>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-60 flex-1">
                <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  autoFocus
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                  placeholder="Search: Arax, Full name, Primary contact..."
                  className="h-9 pl-8"
                  aria-label="Search the page"
                />
              </div>
              {sources.length > 1 && (
                <NativeSelect size="sm" value={current.stepId} onChange={(e) => setSource(e.target.value)} className="w-64" aria-label="Page after the step">
                  {sources.map((s) => (
                    <option key={s.stepId} value={s.stepId}>
                      Page after step {s.index + 1}: {s.title} ({s.elements})
                    </option>
                  ))}
                </NativeSelect>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1">
              {KINDS.map((k) => (
                <button
                  key={k.id}
                  type="button"
                  data-slot="e2e-button"
                  onClick={() => setKind(k.id)}
                  className={cn(
                    'cursor-pointer rounded-full border px-2.5 py-0.5 text-xs hover:bg-muted',
                    kind === k.id && 'border-primary bg-primary/10 text-primary',
                  )}
                >
                  {k.label}
                </button>
              ))}
              {snapshot.data && (
                <span className="ml-auto truncate text-xs text-muted-foreground" title={snapshot.data.url}>
                  {shown.length} of {snapshot.data.elements.length}
                  {snapshot.data.truncated ? ` (first ${snapshot.data.elements.length} of ${snapshot.data.total})` : ''} ·{' '}
                  {snapshot.data.title || snapshot.data.url}
                </span>
              )}
            </div>
            {snapshot.error && (
              <Alert variant="destructive">
                <AlertDescription>{snapshot.error}</AlertDescription>
              </Alert>
            )}
            {snapshot.loading && !snapshot.data && <Spinner />}
            {snapshot.data && (
              <div className="max-h-[50vh] overflow-y-auto rounded-md border" role="listbox" aria-label="Elements of the page">
                {shown.length === 0 && (
                  <div className="p-4 text-sm text-muted-foreground">
                    {snapshot.data.elements.length === 0
                      ? 'This page was kept before it showed anything (it was still loading). Pick another page above, or run the test again.'
                      : 'Nothing matches. Elements hidden on the page are not listed.'}
                  </div>
                )}
                {shown.map((e, i) => {
                  const Icon = ICON[e.kind];
                  const main = e.kind === 'field' ? (e.value ? e.value : '(empty)') : e.text;

                  return (
                    <button
                      key={`${e.selector}-${i}`}
                      type="button"
                      data-slot="e2e-button"
                      role="option"
                      aria-selected={false}
                      onClick={() => onPick(e)}
                      className="flex w-full cursor-pointer items-start gap-2.5 border-b px-3 py-2 text-left last:border-0 hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:outline-none"
                    >
                      <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded bg-muted text-muted-foreground [&_svg]:size-3.5">
                        {e.kind === 'field' && e.value === 'checked' ? <CheckSquareIcon /> : <Icon />}
                      </span>
                      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="flex min-w-0 items-center gap-2">
                          <span className="truncate text-sm font-medium" title={main}>
                            {main}
                          </span>
                          {(e.label || e.context) && (
                            <span className="truncate text-xs text-muted-foreground">
                              {e.context}
                              {e.context && e.label ? ' › ' : ''}
                              {e.label}
                            </span>
                          )}
                        </span>
                        <code className="truncate text-[11px] text-muted-foreground" title={e.selector}>
                          {e.selector}
                        </code>
                      </span>
                      <Badge variant="outline" className="shrink-0 px-1.5 py-0 text-[10px]">
                        {e.kind === 'field' ? 'field' : e.tag}
                      </Badge>
                    </button>
                  );
                })}
              </div>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
