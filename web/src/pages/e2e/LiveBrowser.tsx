import { ArrowLeftIcon, MonitorIcon, MousePointerClickIcon } from 'lucide-react';
import { type KeyboardEvent, useEffect, useRef, useState } from 'react';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { post } from '../../api';

const FRAME_MS = 350;
const HIDDEN_FRAME_MS = 2000;
const SPECIAL_KEYS = new Set([
  'Enter',
  'Backspace',
  'Tab',
  'Escape',
  'Delete',
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'Space',
]);

type LiveInput =
  | { type: 'click'; x: number; y: number }
  | { type: 'type'; text: string }
  | { type: 'press'; key: string }
  | { type: 'scroll'; x: number; y: number; dy: number }
  | { type: 'navigate'; url: string }
  | { type: 'back' };

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * The run's (headless) browser, streamed as screenshots; clicks, typing, paste and scrolling go to the real page.
 * Shown while a run waits for you, e.g. to sign in with SSO and MFA.
 */
export function LiveBrowser({
  runId,
  endpoints,
  interactive,
  picking,
  onSent,
}: {
  runId?: string;
  /** Frame and input URLs, for a browser that is not a run's (the recorder). */
  endpoints?: { frame: string; input: string };
  interactive: boolean;
  /** Clicks pick an element (shown with a crosshair) instead of clicking it. */
  picking?: boolean;
  onSent?: (result: unknown) => void;
}) {
  const frameUrl = endpoints?.frame ?? `/api/e2e/runs/${runId}/live/frame`;
  const inputUrl = endpoints?.input ?? `/api/e2e/runs/${runId}/live/input`;
  const [src, setSrc] = useState<string>();
  const [page, setPage] = useState({ width: 1366, height: 860, url: '', title: '' });
  const [missing, setMissing] = useState(false);
  const [focused, setFocused] = useState(false);
  const [error, setError] = useState<string>();
  const [address, setAddress] = useState('');
  const editingAddress = useRef(false);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const boxRef = useRef<HTMLDivElement>(null);
  const wheel = useRef({ dy: 0, timer: 0 as unknown as ReturnType<typeof setTimeout> });

  useEffect(() => {
    let stop = false;
    let current: string | undefined;
    void (async () => {
      while (!stop) {
        try {
          const res = await fetch(frameUrl, { credentials: 'same-origin', cache: 'no-store' });
          if (res.ok) {
            const url = URL.createObjectURL(await res.blob());
            if (stop) {
              URL.revokeObjectURL(url);
              break;
            }
            if (current) {
              URL.revokeObjectURL(current);
            }
            current = url;
            setSrc(url);
            setMissing(false);
            const [w, h] = (res.headers.get('X-Viewport') ?? '').split('x').map(Number);
            const pageUrl = decodeURI(res.headers.get('X-Page-Url') ?? '');
            setPage({ width: w || 1366, height: h || 860, url: pageUrl, title: decodeURIComponent(res.headers.get('X-Page-Title') ?? '') });
            if (!editingAddress.current) {
              setAddress(pageUrl);
            }
          } else if (res.status === 404) {
            setMissing(true);
          }
        } catch {
          // The next frame tries again.
        }
        await wait(document.hidden ? HIDDEN_FRAME_MS : FRAME_MS);
      }
      if (current) {
        URL.revokeObjectURL(current);
      }
    })();

    return () => {
      stop = true;
    };
  }, [frameUrl]);

  const send = (ev: LiveInput): void => {
    if (!interactive) {
      return;
    }
    // In order: each keystroke must land after the previous one.
    queue.current = queue.current.then(() =>
      post(inputUrl, ev).then(
        (r) => {
          setError(undefined);
          onSent?.(r);
        },
        (e: Error) => setError(e.message),
      ),
    );
  };
  const point = (clientX: number, clientY: number): { x: number; y: number } => {
    const r = boxRef.current!.querySelector('img')!.getBoundingClientRect();

    return { x: Math.round(((clientX - r.left) * page.width) / r.width), y: Math.round(((clientY - r.top) * page.height) / r.height) };
  };
  const onKey = (e: KeyboardEvent): void => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') {
      return;
    }
    const mods = `${e.ctrlKey ? 'Control+' : ''}${e.altKey ? 'Alt+' : ''}${e.metaKey ? 'Meta+' : ''}`;
    if (e.key.length === 1 && !mods) {
      send({ type: 'type', text: e.key });
    } else if (SPECIAL_KEYS.has(e.key) || (e.key.length === 1 && mods)) {
      send({ type: 'press', key: `${mods}${e.shiftKey && e.key.length > 1 ? 'Shift+' : ''}${e.key.length === 1 ? e.key.toUpperCase() : e.key}` });
    } else {
      return;
    }
    e.preventDefault();
  };

  if (missing && !src) {
    return null;
  }

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-1.5">
        <MonitorIcon className="size-4 shrink-0 text-muted-foreground" />
        {interactive && (
          <Button variant="ghost" size="icon-sm" className="size-7" aria-label="Back" title="Back" onClick={() => send({ type: 'back' })}>
            <ArrowLeftIcon className="size-3.5" />
          </Button>
        )}
        <form
          className="min-w-0 flex-1"
          onSubmit={(e) => {
            e.preventDefault();
            editingAddress.current = false;
            if (/^https?:\/\//i.test(address)) {
              send({ type: 'navigate', url: address });
            }
          }}
        >
          <Input
            value={address}
            readOnly={!interactive}
            onFocus={() => (editingAddress.current = true)}
            onBlur={() => (editingAddress.current = false)}
            onChange={(e) => setAddress(e.target.value)}
            className="h-7 font-mono text-xs"
            aria-label="Address of the live browser"
            title={page.title}
          />
        </form>
      </div>
      <div
        ref={boxRef}
        tabIndex={interactive ? 0 : -1}
        role="application"
        aria-label="Live browser of the run"
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onKeyDown={interactive ? onKey : undefined}
        onPaste={(e) => {
          const text = e.clipboardData.getData('text');
          if (text) {
            e.preventDefault();
            send({ type: 'type', text });
          }
        }}
        onWheel={(e) => {
          if (!interactive) {
            return;
          }
          const p = point(e.clientX, e.clientY);
          wheel.current.dy += e.deltaY;
          clearTimeout(wheel.current.timer);
          wheel.current.timer = setTimeout(() => {
            send({ type: 'scroll', ...p, dy: Math.round(wheel.current.dy) });
            wheel.current.dy = 0;
          }, 80);
        }}
        className={cn(
          'relative mx-auto w-full overflow-hidden rounded-md border bg-muted/30 outline-none',
          interactive && (picking ? 'cursor-crosshair ring-2 ring-amber-500/60' : 'cursor-pointer'),
          focused && !picking && 'ring-[3px] ring-primary/40',
        )}
        // Fits the screen height, so the buttons under it stay visible.
        style={{ maxWidth: `calc(62vh * ${page.width / page.height})` }}
      >
        {src ? (
          <img
            src={src}
            alt={page.title || 'Live browser'}
            draggable={false}
            className={cn('block w-full select-none', picking && 'cursor-crosshair')}
            onClick={(e) => {
              boxRef.current?.focus();
              send({ type: 'click', ...point(e.clientX, e.clientY) });
            }}
          />
        ) : (
          <div className="flex aspect-video items-center justify-center text-xs text-muted-foreground">Connecting to the browser...</div>
        )}
        {interactive && src && (picking || !focused) && (
          <div className="pointer-events-none absolute right-2 bottom-2 flex items-center gap-1 rounded-md bg-background/90 px-2 py-1 text-[11px] shadow">
            <MousePointerClickIcon className="size-3" /> {picking ? 'Click the element to check' : 'Click into the page, then type. Paste works.'}
          </div>
        )}
      </div>
      {error && <div className="text-xs text-destructive">{error}</div>}
    </div>
  );
}
