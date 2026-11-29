import { useSyncExternalStore } from 'react';
import { post, useEvents } from '../api';

export type NotificationKind = 'agentInput' | 'prReady' | 'deployment' | 'flow' | 'dependabot' | 'review' | 'update' | 'e2e' | 'automation';

export const NOTIFICATION_KINDS: { kind: NotificationKind; label: string; hint: string }[] = [
  { kind: 'agentInput', label: 'An agent needs you', hint: 'A run asks a question or a permission, or a flow step needs your action.' },
  { kind: 'prReady', label: 'Pull request ready to merge', hint: 'A flow PR or a release PR is approved and mergeable.' },
  { kind: 'deployment', label: 'Deployment updates', hint: 'Release pipeline done, release PR opened, merged, live, failed or cancelled.' },
  { kind: 'flow', label: 'Flow completed', hint: 'Every step of a flow is done.' },
  { kind: 'dependabot', label: 'Dependabot', hint: 'The daily Dependabot run linked the pull requests to a sprint task, or needs attention.' },
  { kind: 'review', label: 'Team review requested', hint: 'A pull request waits for a review of a team you watch (Settings > Team review requests).' },
  { kind: 'update', label: 'Orrery updates', hint: 'New commits on main of the app repository, and the outcome of an in-app update.' },
  { kind: 'e2e', label: 'End-to-end tests', hint: 'A test run finished, or a manual check waits for you.' },
  { kind: 'automation', label: 'Automation finished', hint: 'A scheduled or manual automation run ended, with its summary.' },
];

interface AppNotification {
  kind: NotificationKind;
  title: string;
  body: string;
  link: string;
  tag: string;
}

const KEY = 'orrery:notifications';
const listeners = new Set<() => void>();
let prefs = read();

function read(): Record<NotificationKind, boolean> {
  const all = Object.fromEntries(NOTIFICATION_KINDS.map((k) => [k.kind, true])) as Record<NotificationKind, boolean>;
  try {
    return { ...all, ...(JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Record<NotificationKind, boolean>>) };
  } catch {
    return all;
  }
}

export function setNotificationEnabled(kind: NotificationKind, on: boolean): void {
  prefs = { ...prefs, [kind]: on };
  localStorage.setItem(KEY, JSON.stringify(prefs));
  listeners.forEach((l) => l());
}

export function useNotificationPrefs(): Record<NotificationKind, boolean> {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => prefs,
  );
}

// Badge colors of the sidebar (warning, success, info) and the brand indigo of the favicon.
const STYLE: Record<NotificationKind | 'brand', { color: [string, string]; label: string }> = {
  agentInput: { color: ['#f59e0b', '#d97706'], label: 'Needs you' },
  prReady: { color: ['#10b981', '#059669'], label: 'Ready to merge' },
  deployment: { color: ['#0ea5e9', '#0284c7'], label: 'Deployment' },
  flow: { color: ['#6366f1', '#4f46e5'], label: 'Flow' },
  dependabot: { color: ['#8b5cf6', '#7c3aed'], label: 'Dependabot' },
  review: { color: ['#f43f5e', '#e11d48'], label: 'Review requested' },
  update: { color: ['#14b8a6', '#0d9488'], label: 'Update' },
  e2e: { color: ['#a855f7', '#9333ea'], label: 'E2E test' },
  automation: { color: ['#64748b', '#475569'], label: 'Automation' },
  brand: { color: ['#6366f1', '#4f46e5'], label: 'Orrery' },
};

// Lucide glyphs (24x24, stroke): message-circle-question, git-merge, rocket, circle-check, git-pull-request, eye, download.
const GLYPHS: Record<NotificationKind, { paths: string[]; circles?: [number, number, number][] }> = {
  agentInput: { paths: ['M7.9 20A9 9 0 1 0 4 16.1L2 22Z', 'M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3', 'M12 17h.01'] },
  prReady: {
    paths: ['M6 21V9a9 9 0 0 0 9 9'],
    circles: [
      [18, 18, 3],
      [6, 6, 3],
    ],
  },
  deployment: {
    paths: [
      'M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z',
      'm12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z',
      'M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0',
      'M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5',
    ],
  },
  flow: { paths: ['m9 12 2 2 4-4'], circles: [[12, 12, 10]] },
  dependabot: {
    paths: ['M13 6h3a2 2 0 0 1 2 2v7', 'M6 9v12'],
    circles: [
      [18, 18, 3],
      [6, 6, 3],
    ],
  },
  review: { paths: ['M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0'], circles: [[12, 12, 3]] },
  update: { paths: ['M12 15V3', 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'm7 10 5 5 5-5'] },
  e2e: { paths: ['M14 2v6a2 2 0 0 0 .245.96l5.51 10.08A2 2 0 0 1 18 22H6a2 2 0 0 1-1.755-2.96l5.51-10.08A2 2 0 0 0 10 8V2', 'M6.453 15h11.094', 'M8.5 2h7'] },
  automation: { paths: ['M12 6v6l4 2'], circles: [[12, 12, 10]] },
};

const icons = new Map<string, string>();

/** Rounded app tile in the kind's color with its white glyph, as a PNG (Windows does not render SVG icons). */
function iconFor(kind: NotificationKind | 'brand'): string | undefined {
  const cached = icons.get(kind);
  if (cached) {
    return cached;
  }
  const size = 192;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return undefined;
  }
  const [from, to] = STYLE[kind].color;
  const gradient = ctx.createLinearGradient(0, 0, size, size);
  gradient.addColorStop(0, from);
  gradient.addColorStop(1, to);
  ctx.fillStyle = gradient;
  ctx.beginPath();
  ctx.roundRect(0, 0, size, size, 44);
  ctx.fill();
  ctx.strokeStyle = ctx.fillStyle = '#ffffff';
  if (kind === 'brand') {
    ctx.font = '600 84px Inter, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('DA', size / 2, size / 2 + 4);
  } else {
    const glyph = GLYPHS[kind];
    const scale = 4.6;
    ctx.translate((size - 24 * scale) / 2, (size - 24 * scale) / 2);
    ctx.scale(scale, scale);
    ctx.lineWidth = 2;
    ctx.lineCap = ctx.lineJoin = 'round';
    glyph.paths.forEach((p) => ctx.stroke(new Path2D(p)));
    glyph.circles?.forEach(([x, y, r]) => {
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.stroke();
    });
  }
  const url = canvas.toDataURL('image/png');
  icons.set(kind, url);
  return url;
}

function plain(text: string, max = 180): string {
  const t = text
    .replace(/[*_`#>]+/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

export function showNotification(
  n: Pick<AppNotification, 'title' | 'body' | 'tag'> & { kind?: NotificationKind; link?: string },
  navigate?: (p: string) => void,
): Notification | undefined {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') {
    return undefined;
  }
  const kind = n.kind ?? 'brand';
  const note = new Notification(plain(n.title, 90), {
    body: `${STYLE[kind].label} · ${plain(n.body) || 'Open Orrery for details.'}`,
    tag: n.tag,
    icon: iconFor(kind),
    // Questions, mergeable PRs and review requests wait for you instead of fading away.
    requireInteraction: kind === 'agentInput' || kind === 'prReady' || kind === 'review',
  });
  note.onclick = () => {
    window.focus();
    if (n.link && /^https:\/\//.test(n.link)) {
      window.open(n.link, '_blank', 'noopener');
    } else if (n.link) {
      navigate?.(n.link);
    }
    note.close();
  };
  return note;
}

const pendingTests = new Map<string, () => void>();

function displayed(note: Notification): Promise<string> {
  return new Promise((resolve) => {
    const timer = setTimeout(
      () =>
        resolve(
          'The browser accepted the notification but did not confirm it was shown. Check that your OS allows notifications from the browser (Windows: Settings > System > Notifications, and Do not disturb / Focus assist; macOS: System Settings > Notifications).',
        ),
      3000,
    );
    note.onshow = () => {
      clearTimeout(timer);
      resolve(
        'Delivered and shown by the browser. If you do not see it, your OS hides browser notifications (Do not disturb / Focus assist, or notifications turned off for the browser).',
      );
    };
    note.onerror = () => {
      clearTimeout(timer);
      resolve('The browser refused to show the notification.');
    };
  });
}

/** Sends a test notification through the server and reports where it got stuck. */
export async function testNotification(): Promise<string> {
  if (typeof Notification === 'undefined') {
    return 'This browser (or embedded view) does not support notifications. Open the app in Chrome, Edge or Firefox.';
  }
  if (!window.isSecureContext) {
    return `Notifications need a secure origin (https or localhost); this page is served from ${window.location.origin}.`;
  }
  if (Notification.permission !== 'granted') {
    return `Notification permission is "${Notification.permission}". ${Notification.permission === 'denied' ? 'Allow it in the browser site settings (lock icon in the address bar).' : 'Click Allow notifications.'}`;
  }
  // A unique tag, so a previous test still in the notification center is not replaced silently.
  const tag = `test-${Date.now()}`;
  const received = new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      pendingTests.delete(tag);
      resolve(false);
    }, 5000);
    pendingTests.set(tag, () => {
      clearTimeout(timer);
      pendingTests.delete(tag);
      resolve(true);
    });
  });
  try {
    await post('/api/notifications/test', { tag });
  } catch (e) {
    pendingTests.delete(tag);
    return `The server could not send the test: ${(e as Error).message}`;
  }
  if (!(await received)) {
    return 'The server sent the test but it did not reach this page over the live events connection (/api/events). Reload the page and try again.';
  }
  const note = showNotification({ title: 'You are all set', body: 'Agents, pull requests and deployments will reach you here.', tag });
  return note ? displayed(note) : 'The notification could not be created.';
}

/** Shows server notifications as browser notifications, filtered by the user's preferences. */
export function useBrowserNotifications(navigate: (p: string) => void): void {
  useEvents('notify', (e) => {
    const n = e.data as AppNotification;
    const test = pendingTests.get(n.tag);
    if (test) {
      test();
      return;
    }
    if (!prefs[n.kind]) {
      return;
    }
    // Already looking at it.
    if (document.visibilityState === 'visible' && document.hasFocus() && window.location.hash.replace(/^#/, '') === n.link) {
      return;
    }
    try {
      showNotification(n, navigate);
    } catch (e) {
      console.warn('Could not show the notification', e);
    }
  });
}
