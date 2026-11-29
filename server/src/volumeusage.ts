/**
 * Disk use per volume over time: an hourly size sample of every volume (from the size poll volumes.ts already runs),
 * kept 30 days, for a history chart and a growth rate per volume — and an alert (event volume.growth) when one volume
 * grows fast: by at least `minBytes` and `minPct` percent within `windowHours`. The alert says how long the server's
 * Docker disk lasts at that rate.
 */
import { db, kv, volumesTable, services as servicesTable, projects as projectsTable } from './db.ts';
import { recordActivity, SYSTEM, type Actor } from './events.ts';
import { notify } from './notify.ts';
import { dockerDisk } from './diskguard.ts';
import { nodeName } from './nodes.ts';
import { HttpError } from './util.ts';
import type { VolumeRecord } from './types.ts';

db.exec('CREATE TABLE IF NOT EXISTS volume_usage (volume_id TEXT NOT NULL, ts INTEGER NOT NULL, bytes INTEGER NOT NULL)');
db.exec('CREATE INDEX IF NOT EXISTS volume_usage_vol_ts ON volume_usage(volume_id, ts)');

const SAMPLE_MS = Number(process.env.SERVIFY_VOLUME_SAMPLE_MS) || 3600_000;
const KEEP_MS = 30 * 86_400_000;

export type GrowthSettings = { enabled: boolean; windowHours: number; minBytes: number; minPct: number };
const DEFAULTS: GrowthSettings = { enabled: true, windowHours: 24, minBytes: 1024 ** 3, minPct: 25 };

export function growthSettings(): GrowthSettings {
  return { ...DEFAULTS, ...JSON.parse(kv.get('volumegrowth.settings') ?? '{}') };
}

export function updateGrowthSettings(actor: Actor, body: Partial<Record<keyof GrowthSettings, unknown>>): GrowthSettings {
  const s = growthSettings();
  if (body.enabled !== undefined) s.enabled = body.enabled === true;
  const num = (v: unknown, min: number, max: number, what: string) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < min || n > max) throw new HttpError(400, `${what} must be between ${min} and ${max}`);
    return n;
  };
  if (body.windowHours !== undefined) s.windowHours = num(body.windowHours, 1, 24 * 14, 'windowHours');
  if (body.minBytes !== undefined) s.minBytes = Math.round(num(body.minBytes, 1024 * 1024, 1024 ** 5, 'minBytes'));
  if (body.minPct !== undefined) s.minPct = num(body.minPct, 0, 10_000, 'minPct');
  kv.set('volumegrowth.settings', JSON.stringify(s));
  recordActivity(actor, 'settings.volume-growth', s.enabled ? `Volume growth alerts: +${fmt(s.minBytes)} and +${s.minPct}% within ${s.windowHours} h` : 'Volume growth alerts off', null, null);
  return s;
}

const fmt = (n: number) => {
  const a = Math.abs(n);
  const u = a >= 1024 ** 4 ? ['TB', 1024 ** 4] : a >= 1024 ** 3 ? ['GB', 1024 ** 3] : a >= 1024 ** 2 ? ['MB', 1024 ** 2] : ['KB', 1024];
  return `${(n / (u[1] as number)).toFixed(a >= 10 * (u[1] as number) ? 0 : 1)} ${u[0]}`;
};

const lastSample = new Map<string, number>();
function lastSampleAt(volumeId: string): number {
  if (!lastSample.has(volumeId)) {
    const r = db.prepare('SELECT MAX(ts) AS ts FROM volume_usage WHERE volume_id = ?').get(volumeId) as { ts: number | null };
    lastSample.set(volumeId, r.ts ?? 0);
  }
  return lastSample.get(volumeId)!;
}

/** From the size poll (every minute): keep a sample once per SAMPLE_MS, then look at the growth. */
export function noteVolumeSize(v: VolumeRecord, bytes: number) {
  const now = Date.now();
  if (now - lastSampleAt(v.id) < SAMPLE_MS) return;
  db.prepare('INSERT INTO volume_usage (volume_id, ts, bytes) VALUES (?, ?, ?)').run(v.id, now, bytes);
  lastSample.set(v.id, now);
  try {
    checkGrowth(v, bytes, now);
  } catch (e) {
    console.error('[volumes] growth check:', (e as Error).message);
  }
}

function checkGrowth(v: VolumeRecord, bytes: number, now: number) {
  const s = growthSettings();
  if (!s.enabled) return;
  const windowMs = Number(process.env.SERVIFY_VOLUME_GROWTH_WINDOW_MS) || s.windowHours * 3600_000;
  // The sample from about one window ago (the newest one at least that old); a younger history waits.
  const old = db.prepare('SELECT ts, bytes FROM volume_usage WHERE volume_id = ? AND ts <= ? ORDER BY ts DESC LIMIT 1').get(v.id, now - windowMs * 0.9) as { ts: number; bytes: number } | undefined;
  if (!old) return;
  const delta = bytes - old.bytes;
  if (delta < s.minBytes) return;
  if (old.bytes > 0 && (delta / old.bytes) * 100 < s.minPct) return;
  const key = `volumegrowth.alerted.${v.id}`;
  if (now - Number(kv.get(key) ?? 0) < windowMs) return; // once per window per volume
  kv.set(key, String(now));
  const svc = v.serviceId ? servicesTable.get(v.serviceId) : null;
  const project = projectsTable.get(v.projectId);
  const hours = (now - old.ts) / 3600_000;
  const perDay = (delta / (now - old.ts)) * 86_400_000;
  const free = dockerDisk(v.nodeId ?? null)?.freeBytes ?? null;
  const days = free !== null && perDay > 0 ? free / perDay : null;
  const where = `${v.name}${svc ? ` of ${svc.name}` : ''}${project ? ` (${project.name})` : ''}`;
  const fills = days !== null ? ` At this rate the Docker disk of ${nodeName(v.nodeId ?? null)} (${fmt(free!)} free) is full in ${days < 1 ? 'less than a day' : `about ${Math.round(days)} day${Math.round(days) === 1 ? '' : 's'}`}.` : '';
  recordActivity(SYSTEM, 'volume.growth', `Volume ${where} grew by ${fmt(delta)} in ${Math.round(hours)} h`, v.projectId, v.serviceId);
  notify({
    event: 'volume.growth',
    level: days !== null && days < 7 ? 'error' : 'info',
    title: `Volume ${v.name} is growing fast`,
    message: `${where} grew by ${fmt(delta)} in the last ${hours < 1.5 ? `${Math.round(hours * 60)} minutes` : `${Math.round(hours)} hours`} (from ${fmt(old.bytes)} to ${fmt(bytes)}).${fills}`,
    projectId: v.projectId,
    serviceId: v.serviceId,
  });
}

export type UsagePoint = { ts: number; bytes: number };
/** A volume's size history and growth: per day (over the last 7 days, or what there is), and over 24 h. */
export function volumeUsage(volumeId: string, days = 7) {
  const v = volumesTable.get(volumeId);
  if (!v) throw new HttpError(404, 'volume not found');
  const since = Date.now() - Math.min(30, Math.max(1, days)) * 86_400_000;
  const points = db.prepare('SELECT ts, bytes FROM volume_usage WHERE volume_id = ? AND ts >= ? ORDER BY ts').all(volumeId, since) as UsagePoint[];
  const last = points.at(-1) ?? null;
  const at = (ago: number) => [...points].reverse().find((p) => last && p.ts <= last.ts - ago) ?? null;
  const first = points[0] ?? null;
  // The change over the last 24 h (or since the first sample, while the history is shorter).
  const d1 = at(86_400_000) ?? first;
  const perDay = last && first && last.ts - first.ts >= 3600_000 ? ((last.bytes - first.bytes) / (last.ts - first.ts)) * 86_400_000 : null;
  return { volumeId, points, latest: last, change24h: last && d1 ? last.bytes - d1.bytes : null, perDay: perDay === null ? null : Math.round(perDay) };
}

/** Daily: samples older than 30 days, and those of volumes that are gone. */
export function pruneVolumeUsage() {
  db.prepare('DELETE FROM volume_usage WHERE ts < ?').run(Date.now() - KEEP_MS);
  db.prepare('DELETE FROM volume_usage WHERE volume_id NOT IN (SELECT id FROM volumes)').run();
}
