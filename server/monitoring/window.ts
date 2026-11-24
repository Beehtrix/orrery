/** Offset (ms) of a time zone from UTC at a given instant. */
export function tzOffsetMs(date: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(date);
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second')) - Math.floor(date.getTime() / 1000) * 1000;
}

/** The instant of a local wall-clock time in a time zone (day may overflow, e.g. -1). */
export function zonedTime(year: number, month: number, day: number, hour: number, timeZone: string): Date {
  const guess = Date.UTC(year, month, day, hour);
  const first = guess - tzOffsetMs(new Date(guess), timeZone);
  // A second pass settles the offset when the guess crossed a DST change.
  return new Date(guess - tzOffsetMs(new Date(first), timeZone));
}

/**
 * Default monitoring window: from <startHour> on the previous day to <startHour> today (local time).
 * On Mondays it starts on Friday at <startHour>, so the weekend is covered.
 */
export function monitoringWindow(now: Date, startHour: number, timeZone: string): { from: Date; to: Date } {
  const local = new Date(now.getTime() + tzOffsetMs(now, timeZone));
  let year = local.getUTCFullYear();
  let month = local.getUTCMonth();
  let day = local.getUTCDate();
  if (local.getUTCHours() < startHour) {
    const previous = new Date(Date.UTC(year, month, day - 1));
    year = previous.getUTCFullYear();
    month = previous.getUTCMonth();
    day = previous.getUTCDate();
  }
  const weekday = new Date(Date.UTC(year, month, day)).getUTCDay();
  return {
    from: zonedTime(year, month, day - (weekday === 1 ? 3 : 1), startHour, timeZone),
    to: zonedTime(year, month, day, startHour, timeZone),
  };
}

/** Maps Datadog env tags (prod, production, staging, ...) to the app's environment tags. */
export function normalizeEnv(env: string): string {
  const e = env.toLowerCase();
  if (/^(prd|prod|production)$/.test(e)) {
    return 'prd';
  }
  if (/^(stg|stage|staging)$/.test(e)) {
    return 'stg';
  }
  if (/^(dev|develop|development)$/.test(e)) {
    return 'dev';
  }
  return e;
}
