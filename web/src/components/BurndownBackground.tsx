import { useEffect, useId } from 'react';
import type { Iteration, SettingsView } from '../types';
import { useLoad } from '../api';

export interface Burndown {
  sprint: Iteration | null;
  points: { date: string; remaining: number }[];
}

const DAY_MS = 86_400_000;
const REFRESH_MS = 10 * 60_000;

const day = (iso: string): number => Date.parse(`${iso.slice(0, 10)}T00:00:00Z`) / DAY_MS;

/** Faint burndown of the active sprint drawn behind the main area. */
export function BurndownBackground() {
  const settings = useLoad<SettingsView>('/api/settings');
  const enabled = settings.data?.burndownBackground === true;
  const { data, reload } = useLoad<Burndown>(enabled ? '/api/workitems/burndown' : undefined);
  const gradient = useId();
  useEffect(() => {
    window.addEventListener('orrery:settings-saved', settings.reload);
    return () => window.removeEventListener('orrery:settings-saved', settings.reload);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (!enabled) {
      return;
    }
    const t = setInterval(reload, REFRESH_MS);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled]);

  const sprint = data?.sprint;
  const points = data?.points ?? [];
  if (!enabled || !sprint?.startDate || !sprint.finishDate || !points.length) {
    return null;
  }
  const start = day(sprint.startDate);
  const span = Math.max(1, day(sprint.finishDate) - start);
  const first = points[0].remaining;
  const top = Math.max(1, first, ...points.map((p) => p.remaining)) * 1.1;
  const x = (d: number): number => ((d - start) / span) * 1000;
  const y = (v: number): number => 1000 - (v / top) * 1000;
  const line = points.map((p) => `${x(day(p.date)).toFixed(1)},${y(p.remaining).toFixed(1)}`);
  const lastX = x(day(points[points.length - 1].date)).toFixed(1);
  const today = day(new Date().toISOString());
  const left = points[points.length - 1].remaining;
  const daysLeft = Math.max(0, Math.ceil(day(sprint.finishDate) - today));

  return (
    <div aria-hidden className="pointer-events-none absolute inset-0 -z-10 select-none overflow-hidden">
      <svg className="absolute inset-x-0 top-[12%] bottom-10 h-[calc(88%-2.5rem)] w-full" viewBox="0 0 1000 1000" preserveAspectRatio="none">
        <defs>
          <linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--primary)" stopOpacity="0.14" />
            <stop offset="100%" stopColor="var(--primary)" stopOpacity="0" />
          </linearGradient>
        </defs>
        <line x1="0" y1={y(first)} x2="1000" y2="1000" stroke="var(--muted-foreground)" strokeOpacity="0.25" strokeWidth="1.5" strokeDasharray="6 6" vectorEffect="non-scaling-stroke" />
        {today > start && today < start + span && <line x1={x(today)} y1="0" x2={x(today)} y2="1000" stroke="var(--primary)" strokeOpacity="0.15" strokeWidth="1" vectorEffect="non-scaling-stroke" />}
        <polygon points={`${line[0].split(',')[0]},1000 ${line.join(' ')} ${lastX},1000`} fill={`url(#${gradient})`} />
        <polyline points={line.join(' ')} fill="none" stroke="var(--primary)" strokeOpacity="0.35" strokeWidth="2" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
      </svg>
      <div className="absolute right-4 bottom-2 text-right text-[11px] leading-tight text-muted-foreground/60">
        <div className="font-medium">{sprint.name} burndown</div>
        <div className="tabular-nums">
          {Math.round(left)} h left, {daysLeft} {daysLeft === 1 ? 'day' : 'days'} to go
        </div>
      </div>
    </div>
  );
}
