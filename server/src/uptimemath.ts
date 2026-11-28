/**
 * Uptime arithmetic with no imports, so the acceptance tests can load it without opening a database.
 *
 * Check status codes as stored: 1 up, 0 down, 2 maintenance (a deploy of the service was running). Paused monitors
 * (the service is stopped or asleep) record nothing. Uptime = up / (up + down): maintenance and gaps don't count.
 */

export const UP = 1;
export const DOWN = 0;
export const MAINT = 2;

/** Percent up, rounded to 3 decimals, or null when nothing was checked (only maintenance, or no data). */
export function uptimePct(up: number, down: number): number | null {
  const n = up + down;
  if (n <= 0) return null;
  return Math.round((up / n) * 100_000) / 1000;
}

/** Nearest-rank percentile of a list of numbers (unsorted is fine). Null for an empty list. */
export function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[i];
}

export function average(values: number[]): number | null {
  if (!values.length) return null;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

/**
 * Expected HTTP status codes: "200-399", "200,204,301-302". Returns ranges, or throws with a readable message.
 */
export function parseStatusRanges(spec: string): [number, number][] {
  const out: [number, number][] = [];
  for (const part of spec.split(',').map((s) => s.trim()).filter(Boolean)) {
    const m = /^(\d{3})(?:\s*-\s*(\d{3}))?$/.exec(part);
    if (!m) throw new Error(`"${part}" is not a status code or range (like 200-399)`);
    const a = Number(m[1]);
    const b = Number(m[2] ?? m[1]);
    if (a < 100 || b > 599 || b < a) throw new Error(`"${part}" is not a valid range of HTTP status codes`);
    out.push([a, b]);
  }
  if (!out.length) throw new Error('give at least one status code or range (like 200-399)');
  return out;
}

export function statusMatches(code: number, ranges: [number, number][]): boolean {
  return ranges.some(([a, b]) => code >= a && code <= b);
}

/** "200–399" for messages. */
export function describeRanges(ranges: [number, number][]): string {
  return ranges.map(([a, b]) => (a === b ? String(a) : `${a}–${b}`)).join(', ');
}

/** A daily bar for the 90-day strip: what share of that day's checks were up. */
export type DayBar = { day: string; up: number; down: number; maint: number; pct: number | null; state: 'none' | 'up' | 'partial' | 'down' | 'maintenance' };

/** Colour class of a day: all up, some down, mostly down, only maintenance, or no data. */
export function dayState(up: number, down: number, maint: number): DayBar['state'] {
  if (up + down === 0) return maint > 0 ? 'maintenance' : 'none';
  if (down === 0) return 'up';
  return up / (up + down) >= 0.5 ? 'partial' : 'down';
}

/** UTC day key (YYYY-MM-DD) of a timestamp. */
export const utcDay = (ts: number) => new Date(ts).toISOString().slice(0, 10);

/**
 * Hourly rows → one bar per UTC day for the last `days` days (oldest first, today last), days without data included.
 */
export function dailyBars(hours: { hour: number; up: number; down: number; maint: number }[], days: number, now = Date.now()): DayBar[] {
  const byDay = new Map<string, { up: number; down: number; maint: number }>();
  for (const h of hours) {
    const k = utcDay(h.hour);
    const d = byDay.get(k) ?? { up: 0, down: 0, maint: 0 };
    d.up += h.up;
    d.down += h.down;
    d.maint += h.maint;
    byDay.set(k, d);
  }
  const out: DayBar[] = [];
  const today = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate());
  for (let i = days - 1; i >= 0; i--) {
    const day = utcDay(today - i * 86_400_000);
    const d = byDay.get(day) ?? { up: 0, down: 0, maint: 0 };
    out.push({ day, ...d, pct: uptimePct(d.up, d.down), state: dayState(d.up, d.down, d.maint) });
  }
  return out;
}

/** "4 min", "2 h 5 min", "3 days" — for incident durations in messages. */
export function humanDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
  return `${Math.round(h / 24)} days`;
}
