import { CheckIcon, CircleAlertIcon, CloudIcon } from 'lucide-react';
import { createContext, type ReactNode, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';

export type SaveState = 'idle' | 'pending' | 'saving' | 'saved' | 'invalid' | 'error';

/** A page that shows one save status for the forms inside it (Settings sections). */
export const SaveStatusSlot = createContext<((s: { state: SaveState; message?: string }) => void) | undefined>(undefined);

/** Sends the status to the enclosing SaveStatusSlot; false when there is none and the form shows its own. */
export function useSaveStatusSlot(state: SaveState, message?: string): boolean {
  const report = useContext(SaveStatusSlot);
  useEffect(() => report?.({ state, message }), [report, state, message]);
  return !!report;
}

const SAVE_DELAY_MS = 800;

/**
 * Saves `value` a moment after it stops changing; the first value seen is the baseline and is not saved.
 * Secrets are left out of `value` and saved with `flush` (on blur), so a half-typed secret is never sent.
 */
export function useAutoSave<T>(value: T | undefined, save: (v: T) => Promise<void>, validate?: (v: T) => string | undefined) {
  const key = value === undefined ? undefined : JSON.stringify(value);
  const baseline = useRef<string>(undefined);
  const latest = useRef({ value, save, validate });
  latest.current = { value, save, validate };
  const queue = useRef<Promise<void>>(Promise.resolve());
  const dirty = useRef(false);
  const [state, setState] = useState<SaveState>('idle');
  const [message, setMessage] = useState<string>();

  const flush = useCallback((): Promise<void> => {
    queue.current = queue.current.then(async () => {
      const { value: v, save: s, validate: check } = latest.current;
      if (v === undefined) {
        return;
      }
      const invalid = check?.(v);
      if (invalid) {
        setState('invalid');
        setMessage(invalid);
        return;
      }
      dirty.current = false;
      setState('saving');
      try {
        await s(v);
        baseline.current = JSON.stringify(v);
        setState('saved');
        setMessage(undefined);
      } catch (e) {
        setState('error');
        setMessage((e as Error).message);
      }
    });
    return queue.current;
  }, []);

  useEffect(() => {
    if (key === undefined) {
      return;
    }
    if (baseline.current === undefined) {
      baseline.current = key;
      return;
    }
    if (key === baseline.current) {
      // Changed back (undo) before the save ran: nothing left to save.
      if (dirty.current) {
        dirty.current = false;
        setState('saved');
      }
      return;
    }
    dirty.current = true;
    setState('pending');
    const t = setTimeout(() => void flush(), SAVE_DELAY_MS);
    return () => clearTimeout(t);
  }, [key, flush]);

  // Leaving the page right after a change still saves it.
  useEffect(
    () => () => {
      if (dirty.current) {
        void flush();
      }
    },
    [flush],
  );

  return { state, message, flush };
}

export function SaveStatus({ state, message, className }: { state: SaveState; message?: string; className?: string }) {
  const content: Record<SaveState, ReactNode> = {
    idle: (
      <>
        <CloudIcon className="size-3.5" /> Changes save automatically
      </>
    ),
    pending: (
      <>
        <Spinner className="size-3.5" /> Saving...
      </>
    ),
    saving: (
      <>
        <Spinner className="size-3.5" /> Saving...
      </>
    ),
    saved: (
      <>
        <CheckIcon className="size-3.5 text-emerald-500" /> Saved
      </>
    ),
    invalid: (
      <>
        <CircleAlertIcon className="size-3.5 shrink-0" /> Not saved: {message}
      </>
    ),
    error: (
      <>
        <CircleAlertIcon className="size-3.5 shrink-0" /> Not saved: {message}
      </>
    ),
  };
  return (
    <span
      role="status"
      aria-live="polite"
      className={cn(
        'inline-flex items-center gap-1.5 text-xs text-muted-foreground',
        state === 'invalid' && 'text-amber-700 dark:text-amber-300',
        state === 'error' && 'text-destructive',
        className,
      )}
    >
      {content[state]}
    </span>
  );
}
