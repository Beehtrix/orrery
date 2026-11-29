import { useEffect, useRef, useState } from 'react';
import { isDemoMode } from './demo/mode';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const demoMode = isDemoMode();

export async function api<T = unknown>(method: string, url: string, body?: unknown): Promise<T> {
  if (demoMode) {
    const { demoApi } = await import('./demo');
    return demoApi<T>(method, url, body);
  }
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : undefined;
  if (!res.ok) {
    if (res.status === 401 && !url.startsWith('/api/auth/')) {
      window.dispatchEvent(new Event('orrery:unauthorized'));
    }
    throw new ApiError(res.status, (data as { error?: string })?.error ?? `HTTP ${res.status}`);
  }
  return data as T;
}

export const get = <T>(url: string) => api<T>('GET', url);
export const post = <T>(url: string, body: unknown = {}) => api<T>('POST', url, body);
export const put = <T>(url: string, body: unknown) => api<T>('PUT', url, body);
export const del = <T>(url: string) => api<T>('DELETE', url);

/** Reads a non-JSON response (exports). */
export async function getText(url: string): Promise<string> {
  if (demoMode) {
    const data = await api<unknown>('GET', url);
    return typeof data === 'string' ? data : JSON.stringify(data, null, 2);
  }
  return (await fetch(url, { credentials: 'same-origin' })).text();
}

/** Downloads an export; in demo mode the file is built from the simulator so nothing is read from the server. */
export async function download(url: string, fileName: string): Promise<void> {
  if (!demoMode) {
    window.location.href = url;
    return;
  }
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([await getText(url)]));
  link.download = fileName;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

export interface AppEvent {
  topic: string;
  data: unknown;
}

type Listener = (e: AppEvent) => void;
const listeners = new Set<Listener>();
let source: EventSource | undefined;

/** Delivers an event to the subscribers as if the server had sent it; demo mode's only event source. */
export function publishLocal(e: AppEvent): void {
  listeners.forEach((l) => l(e));
}

function ensureSource(): void {
  if (source || demoMode) {
    return;
  }
  source = new EventSource('/api/events');
  source.onmessage = (msg) => {
    const e = JSON.parse(msg.data) as AppEvent;
    listeners.forEach((l) => l(e));
  };
  source.onerror = () => {
    source?.close();
    source = undefined;
    setTimeout(ensureSource, 3000);
  };
}

/** Subscribes to server events (SSE); the latest callback is always used. */
export function useEvents(topicPrefix: string, callback: (e: AppEvent) => void): void {
  const ref = useRef(callback);
  ref.current = callback;
  useEffect(() => {
    ensureSource();
    const l: Listener = (e) => {
      if (e.topic.startsWith(topicPrefix)) {
        ref.current(e);
      }
    };
    listeners.add(l);
    return () => {
      listeners.delete(l);
    };
  }, [topicPrefix]);
}

/** Loads data from an endpoint; `reload` refetches. */
export function useLoad<T>(
  url: string | undefined,
  deps: unknown[] = [],
): { data?: T; error?: string; loading: boolean; reload: () => void; setData: (d: T) => void } {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!url) {
      return;
    }
    let cancelled = false;
    setLoading(true);
    get<T>(url)
      .then((d) => {
        if (!cancelled) {
          setData(d);
          setError(undefined);
        }
      })
      .catch((e: Error) => !cancelled && setError(e.message))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, tick, ...deps]);
  return { data, error, loading, reload: () => setTick((t) => t + 1), setData };
}

export function timeAgo(ts?: number): string {
  if (!ts) {
    return '';
  }
  const s = Math.round((Date.now() - ts) / 1000);
  if (Math.abs(s) < 60) {
    return s >= 0 ? `${s}s ago` : `in ${-s}s`;
  }
  const m = Math.round(s / 60);
  if (Math.abs(m) < 60) {
    return m >= 0 ? `${m}m ago` : `in ${-m}m`;
  }
  const h = Math.round(m / 60);
  if (Math.abs(h) < 48) {
    return h >= 0 ? `${h}h ago` : `in ${-h}h`;
  }
  return new Date(ts).toLocaleString();
}
