/** Shapes of the uptime API (server/src/uptime.ts), for the dashboard. */
export type MonitorStatus = 'pending' | 'up' | 'down' | 'paused' | 'maintenance' | 'off';
export type DayBar = { day: string; up: number; down: number; maint: number; pct: number | null; state: 'none' | 'up' | 'partial' | 'down' | 'maintenance' };

export type MonitorSummary = {
  uptime: { '24h': number | null; '7d': number | null; '30d': number | null; '90d': number | null };
  avgMs: number | null;
  p95Ms: number | null;
  days: DayBar[];
  spark: (number | null)[];
  cert: { expiresAt: number; daysLeft: number; warn: boolean } | null;
};

export type Monitor = {
  id: string;
  kind: 'http' | 'tcp';
  auto: boolean;
  serviceId: string | null;
  serviceName: string | null;
  projectId: string | null;
  domain: string | null;
  name: string;
  url: string | null;
  host: string | null;
  port: number | null;
  expectedStatus: string;
  keyword: string | null;
  timeoutSec: number;
  intervalSec: number;
  followRedirects: boolean;
  failuresBeforeDown: number;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  state: {
    status: MonitorStatus;
    since: number;
    failures: number;
    lastCheckAt: number | null;
    lastMs: number | null;
    lastCode: number | null;
    lastError: string | null;
    certExpiresAt: number | null;
    pausedReason: string | null;
  };
};

export type MonitorWithSummary = Monitor & { summary: MonitorSummary };

export type Incident = { id: string; monitorId: string; monitorName: string; startedAt: number; endedAt: number | null; durationMs: number; error: string | null; code: number | null };

export type MonitorDetail = {
  monitor: Monitor;
  summary: MonitorSummary;
  range: '24h' | '7d' | '30d' | '90d';
  bucketMs: number;
  series: { times: number[]; avgMs: (number | null)[]; down: number[]; maint: number[] };
  recent: { ts: number; status: 'up' | 'down' | 'maintenance'; ms: number | null; code: number | null; error: string | null }[];
  incidents: Incident[];
};

export type StatusPage = {
  id: string;
  enabled: boolean;
  title: string;
  domain: string | null;
  path: string | null;
  showErrors: boolean;
  monitors: { monitorId: string; name: string; publicId: string }[];
};

export const STATUS_LABEL: Record<MonitorStatus, string> = { pending: 'Checking', up: 'Up', down: 'Down', paused: 'Paused', maintenance: 'Maintenance', off: 'Off' };
export const STATUS_TONE: Record<MonitorStatus, 'ok' | 'err' | 'idle' | 'build' | 'warn'> = { pending: 'warn', up: 'ok', down: 'err', paused: 'idle', maintenance: 'build', off: 'idle' };

export const fmtPct = (v: number | null | undefined) => (v == null ? '—' : v >= 99.995 ? '100%' : `${v.toFixed(2)}%`);
export const fmtMs = (v: number | null | undefined) => (v == null ? '—' : v < 10 ? `${v.toFixed(1)} ms` : v < 1000 ? `${Math.round(v)} ms` : `${(v / 1000).toFixed(2)} s`);
export function fmtDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
  return `${Math.round(h / 24)} days`;
}
export const everyLabel = (sec: number) => (sec < 60 ? `every ${sec} s` : sec === 60 ? 'every minute' : `every ${Math.round(sec / 60)} min`);
