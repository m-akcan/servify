/**
 * Error-spike alerts: notifies when a service suddenly fails a lot of requests, gets slow, or can't be reached by the
 * router — and once when it's back to normal. The rules live in spikerules.ts; this file feeds them and acts on them.
 *
 * Feed: the router reports every finished HTTP request here (noteRequest, called from proxy.ts — also for services with
 * the access log off, then without paths). Counting is a few integer bumps in memory per request; once a minute
 * ("unit", SERVIFY_SPIKE_UNIT_MS in tests) the counts become one closed minute in a 30-minute ring per service, and one
 * pass evaluates the rules over that ring. Nothing scans the access log.
 *
 * Usual figures: each calm closed minute (no spike open or building up) is added to an hourly row per service (traffic_hourly, 8 days kept). The baseline
 * is the higher of the trailing 24 h and the same hour on the last 7 days, cached for 15 minutes and frozen while a
 * spike is open, so an outage never becomes "usual". Until a service has some history the configured lines apply alone
 * (and the slow rule waits: many services are slow by design).
 *
 * Spikes are kept in traffic_spikes (30 days) and in the activity feed; open ones survive a restart.
 */
import { db, services as servicesTable, projects as projectsTable } from './db.ts';
import { getSettings } from './settings.ts';
import { notify, dashboardBase } from './notify.ts';
import { bus, recordActivity, SYSTEM } from './events.ts';
import { isBot } from './accesslog.ts';
import { persistPaused } from './diskguard.ts';
import type { Service } from './types.ts';
import { evaluate, newState, emptyMinute, thresholds, isProbePath, dropScanners, type ClientTally, countsTowardUsual, type Baseline, type Minute, type ServiceState, type Spike, type SpikeConfig, type SpikeEvent } from './spikerules.ts';

export const SPIKE_UNIT_MS = Number(process.env.SERVIFY_SPIKE_UNIT_MS) || 60_000;
const RING = 30;
const LAT_CAP = 600;
const PATH_CAP = 100;
const KEEP_HOURLY_DAYS = 8;
const KEEP_SPIKES_DAYS = 30;
const BASELINE_TTL_MS = 15 * 60_000;
const HOUR = 3600_000;

/** Servify's own answers: `expected` (stopped, asleep, starting — not the service's fault), `down` (couldn't reach a
 * replica), `gate` (access rules: 401/403/429). */
export type RouterTag = 'expected' | 'down' | 'gate';

let current = new Map<string, Minute>();
/** This minute's 4xx answers to people without a Referer, per service and client address (dropScanners). */
let clients = new Map<string, Map<string, ClientTally>>();
const CLIENT_CAP = 2000;
/** This minute's clients (by address) that got a normal answer, per service: a client in here isn't scanning. */
let okClients = new Map<string, Set<string>>();
const rings = new Map<string, Minute[]>();
const states = new Map<string, ServiceState>();
const baselines = new Map<string, { at: number; b: Baseline }>();

// ───────────────────────────── feed ─────────────────────────────

function addPath(m: Record<string, number>, raw: string) {
  const q = raw.indexOf('?');
  let p = q >= 0 ? raw.slice(0, q) : raw;
  if (p.length > 80) p = `${p.slice(0, 79)}…`;
  if (p in m || Object.keys(m).length < PATH_CAP) m[p] = (m[p] ?? 0) + 1;
  else m['(other)'] = (m['(other)'] ?? 0) + 1;
}

/**
 * One finished request through the router. Cheap and never throws (it runs in a socket 'close' listener). `path` is
 * null when the service's access log is off (its paths aren't kept); `client` still tells scans apart: the request's
 * URL, the client's address and whether it came from a page (a Referer).
 */
export function noteRequest(serviceId: string, status: number, ms: number, path: string | null, ua: string, tag?: RouterTag, client?: { url: string; ip: string; referer: boolean }) {
  try {
    if (tag === 'expected' || tag === 'gate') return;
    let m = current.get(serviceId);
    if (!m) current.set(serviceId, (m = emptyMinute(0)));
    if (tag === 'down') {
      m.down++;
      return;
    }
    m.upstream++;
    const is4xx = status >= 400 && status < 500 && status !== 499;
    // A 4xx on /.env, /phpinfo.php … is a vulnerability scan, whatever browser it claims to be.
    const bot = isBot(ua) || (is4xx && isProbePath(client?.url ?? path ?? ''));
    if (!bot) m.humans++;
    if (!bot && status < 400 && client?.ip) {
      let ok = okClients.get(serviceId);
      if (!ok) okClients.set(serviceId, (ok = new Set()));
      if (ok.size < CLIENT_CAP) ok.add(client.ip);
    }
    if (status >= 500) {
      m.s5++;
      if (bot) m.bots5++;
      if (path != null) addPath(m.paths5, path);
    } else if (!bot && is4xx) {
      m.h4++;
      if (path != null) addPath(m.pathsH4, path);
      if (client?.ip && !client.referer) {
        let per = clients.get(serviceId);
        if (!per) clients.set(serviceId, (per = new Map()));
        let c = per.get(client.ip);
        if (!c && per.size < CLIENT_CAP) per.set(client.ip, (c = { n: 0, paths: {} }));
        if (c) {
          c.n++;
          addPath(c.paths, client.url); // also with the access log off: dropScanners compares addresses
          if (/^\/?(?:[?#]|$)/.test(client.url)) c.root = (c.root ?? 0) + 1;
        }
      }
    }
    if (status === 499) return; // the visitor left: not a latency of the service
    if (m.lat.length < LAT_CAP) m.lat.push(ms);
    else {
      const i = Math.floor(Math.random() * m.upstream);
      if (i < LAT_CAP) m.lat[i] = ms;
    }
  } catch {}
}

// ───────────────────────────── usual figures ─────────────────────────────

const upsertHour = db.prepare(
  `INSERT INTO traffic_hourly (service_id, hour, requests, s5, humans, h4, p95_sum, p95_n) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
   ON CONFLICT(service_id, hour) DO UPDATE SET requests = requests + excluded.requests, s5 = s5 + excluded.s5, humans = humans + excluded.humans,
   h4 = h4 + excluded.h4, p95_sum = p95_sum + excluded.p95_sum, p95_n = p95_n + excluded.p95_n`,
);

function p95(lat: number[]): number | null {
  if (lat.length < 5) return null;
  const s = [...lat].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(0.95 * s.length))];
}

function rollup(closed: Map<string, Minute>, now: number) {
  if (!closed.size || persistPaused()) return; // low disk: the live rules keep working from memory
  const hour = Math.floor(now / HOUR) * HOUR;
  db.exec('BEGIN');
  try {
    for (const [sid, m] of closed) {
      if (!m.upstream) continue;
      const p = p95(m.lat);
      upsertHour.run(sid, hour, m.upstream, m.s5, m.humans, m.h4, p ?? 0, p == null ? 0 : 1);
    }
    db.exec('COMMIT');
  } catch (e) {
    try {
      db.exec('ROLLBACK');
    } catch {}
    console.error('[spikes] write failed:', (e as Error).message);
  }
}

const sumSql = 'SELECT COALESCE(SUM(requests), 0) AS requests, COALESCE(SUM(s5), 0) AS s5, COALESCE(SUM(humans), 0) AS humans, COALESCE(SUM(h4), 0) AS h4, COALESCE(SUM(p95_sum), 0) AS p95Sum, COALESCE(SUM(p95_n), 0) AS p95N FROM traffic_hourly WHERE service_id = ?';
const trailingQ = db.prepare(`${sumSql} AND hour >= ? AND hour < ?`);
const sameHourQ = db.prepare(`${sumSql} AND hour IN (?, ?, ?, ?, ?, ?, ?)`);
type Sums = { requests: number; s5: number; humans: number; h4: number; p95Sum: number; p95N: number };

function fromSums(s: Sums): Baseline {
  return {
    rate5: s.requests >= 200 ? s.s5 / s.requests : null,
    rateH4: s.humans >= 200 ? s.h4 / s.humans : null,
    p95: s.p95N >= 30 ? s.p95Sum / s.p95N : null,
  };
}
const higher = (a: number | null, b: number | null) => (a == null ? b : b == null ? a : Math.max(a, b));

/** The service's usual figures: the higher of the last 24 h and the same hour on the last 7 days (current hour left out). */
export function baselineOf(serviceId: string, now = Date.now()): Baseline {
  const hour = Math.floor(now / HOUR) * HOUR;
  const a = fromSums(trailingQ.get(serviceId, hour - 24 * HOUR, hour) as Sums);
  const same = Array.from({ length: 7 }, (_, i) => hour - (i + 1) * 24 * HOUR);
  const b = fromSums(sameHourQ.get(serviceId, ...same) as Sums);
  return { rate5: higher(a.rate5, b.rate5), rateH4: higher(a.rateH4, b.rateH4), p95: higher(a.p95, b.p95) };
}

function cachedBaseline(sid: string, now: number, frozen: boolean): Baseline {
  const c = baselines.get(sid);
  if (c && (frozen || now - c.at < BASELINE_TTL_MS)) return c.b;
  const b = baselineOf(sid, now);
  baselines.set(sid, { at: now, b });
  return b;
}

// ───────────────────────────── settings ─────────────────────────────

/** The instance settings with the service's own lines on top. */
export function effectiveConfig(svc: Service): SpikeConfig & { muted: boolean } {
  const g = getSettings().trafficAlerts;
  const o = svc.trafficAlerts ?? {};
  return {
    enabled: g.enabled,
    errorPct: o.errorPct ?? g.errorPct,
    minRequests: o.minRequests ?? g.minRequests,
    clientErrors: o.clientErrors ?? g.clientErrors,
    slowMs: o.slowMs ?? g.slowMs,
    recoverMinutes: g.recoverMinutes,
    maxPerHour: g.maxPerHour,
    muted: !!o.muted,
  };
}

// ───────────────────────────── spikes table ─────────────────────────────

const insertSpike = db.prepare('INSERT INTO traffic_spikes (id, service_id, project_id, kind, started_at, ended_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)');
const updateSpike = db.prepare('UPDATE traffic_spikes SET ended_at = ?, data = ? WHERE id = ?');

function persist(svc: Service, s: Spike, insert = false) {
  try {
    if (insert) insertSpike.run(s.id, svc.id, svc.projectId, s.kind, s.startedAt, s.endedAt, JSON.stringify(s));
    else updateSpike.run(s.endedAt, JSON.stringify(s), s.id);
  } catch (e) {
    console.error('[spikes] could not record a spike:', (e as Error).message);
  }
}

const trafficUrl = (svc: Service) => {
  const p = projectsTable.get(svc.projectId);
  return p ? `${dashboardBase()}/p/${encodeURIComponent(p.slug)}/${svc.id}/metrics` : dashboardBase();
};

function apply(svc: Service, events: SpikeEvent[]) {
  for (const ev of events) {
    const s = ev.spike;
    if (ev.type === 'update') {
      persist(svc, s);
      continue;
    }
    persist(svc, s, ev.type === 'open');
    if (ev.type === 'open') recordActivity(SYSTEM, s.kind === 'slow' ? 'traffic.slow' : 'traffic.errors', s.quiet ? `${s.message} (Not sent: ${s.quiet}.)` : s.message, svc.projectId, svc.id);
    if (ev.type === 'close' && (s.closeReason === 'recovered' || s.closeReason === 'idle') && s.endMessage) recordActivity(SYSTEM, 'traffic.recovered', s.endMessage, svc.projectId, svc.id);
    const n = ev.notice;
    if (n)
      notify({
        ...n,
        projectId: svc.projectId,
        serviceId: svc.id,
        links: [{ label: 'Traffic', url: trafficUrl(svc) }],
        dedupeKey: `traffic:${s.id}:${ev.type}`,
        dedupeMs: 60_000,
      });
  }
}

// ───────────────────────────── the minute pass ─────────────────────────────

export function spikeTick(now = Date.now()) {
  const closed = current;
  current = new Map();
  const tallies = clients;
  clients = new Map();
  const oks = okClients;
  okClients = new Map();
  for (const [sid, m] of closed) {
    m.t = now;
    const per = tallies.get(sid);
    if (per) {
      // A client that also got a normal page this minute is browsing; one that got only errors may be scanning.
      // Past the cap the set is incomplete, so nobody is judged by it then.
      const ok = oks.get(sid);
      const full = !!ok && ok.size >= CLIENT_CAP;
      for (const [ip, c] of per) c.ok = full ? undefined : !!ok?.has(ip);
      dropScanners(m, per.values());
    }
    let r = rings.get(sid);
    if (!r) rings.set(sid, (r = []));
    r.push(m);
  }
  const svcs = new Map(servicesTable.all().map((s) => [s.id, s]));
  for (const sid of new Set([...rings.keys(), ...states.keys()])) {
    const svc = svcs.get(sid);
    const ring = (rings.get(sid) ?? []).filter((m) => m.t > now - RING * SPIKE_UNIT_MS);
    if (!svc) {
      rings.delete(sid);
      states.delete(sid);
      baselines.delete(sid);
      continue;
    }
    if (ring.length) rings.set(sid, ring);
    else rings.delete(sid);
    // Mid-deploy: the router answers "starting" itself; judge again once it's done.
    if (!svc.stopped && (svc.status === 'building' || svc.status === 'deploying')) continue;
    const st = states.get(sid) ?? newState();
    const cfg = effectiveConfig(svc);
    const open = Object.keys(st.open).length > 0;
    if (!ring.length && !open) {
      if (!st.sent.some((t) => now - t < HOUR)) states.delete(sid);
      continue;
    }
    const off = cfg.muted || svc.stopped || svc.status === 'stopped' || svc.status === 'idle' || svc.sleeping || svc.protocol !== 'http';
    try {
      const events = evaluate(st, {
        now,
        unitMs: SPIKE_UNIT_MS,
        name: svc.name,
        minutes: ring,
        baseline: off ? { rate5: null, rateH4: null, p95: null } : cachedBaseline(sid, now, open),
        cfg,
        crashed: svc.status === 'crashed' || svc.status === 'failed',
        off,
      });
      states.set(sid, st);
      apply(svc, events);
    } catch (e) {
      console.error('[spikes]', svc.name, (e as Error).message);
    }
  }
  // Only calm minutes count toward the usual figures (after the pass, so a minute that tipped a rule over is left out).
  for (const sid of closed.keys()) {
    const st = states.get(sid);
    if (st && !countsTowardUsual(st)) closed.delete(sid);
  }
  rollup(closed, now);
}

export function pruneSpikes(): number {
  let n = Number(db.prepare('DELETE FROM traffic_hourly WHERE hour < ?').run(Date.now() - KEEP_HOURLY_DAYS * 86400_000).changes);
  n += Number(db.prepare('DELETE FROM traffic_spikes WHERE ended_at IS NOT NULL AND started_at < ?').run(Date.now() - KEEP_SPIKES_DAYS * 86400_000).changes);
  return n;
}

export function startSpikeAlerts() {
  // Spikes that were open when Servify stopped: still open, so the all-clear still comes (and no second alert).
  try {
    for (const r of db.prepare('SELECT service_id, data FROM traffic_spikes WHERE ended_at IS NULL').all() as { service_id: string; data: string }[]) {
      const s = JSON.parse(r.data) as Spike;
      const st = states.get(r.service_id) ?? newState();
      st.open[s.kind] = s;
      states.set(r.service_id, st);
    }
  } catch (e) {
    console.error('[spikes] could not reload open spikes:', (e as Error).message);
  }
  setInterval(() => {
    try {
      spikeTick();
    } catch (e) {
      console.error('[spikes]', e);
    }
  }, SPIKE_UNIT_MS).unref();
  setInterval(pruneSpikes, HOUR).unref();
  bus.subscribe((ev) => {
    if (ev.type === 'service.deleted') {
      current.delete(ev.serviceId);
      clients.delete(ev.serviceId);
      okClients.delete(ev.serviceId);
      rings.delete(ev.serviceId);
      states.delete(ev.serviceId);
      baselines.delete(ev.serviceId);
      db.prepare('DELETE FROM traffic_hourly WHERE service_id = ?').run(ev.serviceId);
      db.prepare('DELETE FROM traffic_spikes WHERE service_id = ?').run(ev.serviceId);
    }
  });
}

// ───────────────────────────── reading ─────────────────────────────

export type SpikeView = Omit<Spike, 'id'> & { id: string; serviceId: string; projectId: string; service: string; active: boolean; path: string };

function view(r: { service_id: string; project_id: string; data: string }, svcs: Map<string, Service>): SpikeView | null {
  const svc = svcs.get(r.service_id);
  if (!svc) return null;
  const s = JSON.parse(r.data) as Spike;
  const p = projectsTable.get(svc.projectId);
  return { ...s, serviceId: svc.id, projectId: svc.projectId, service: svc.name, active: s.endedAt == null, path: p ? `/p/${encodeURIComponent(p.slug)}/${svc.id}/metrics` : '/' };
}

/**
 * Spikes newest first, active ones included. `only`: just these services (a project-limited token's); null = all.
 * `since`: started at or after (epoch ms).
 */
export function listSpikes(o: { only?: Set<string> | null; serviceId?: string; since?: number; limit?: number } = {}): SpikeView[] {
  const limit = Math.max(1, Math.min(Number.isFinite(o.limit) ? Math.floor(o.limit!) : 50, 500));
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (o.serviceId) {
    where.push('service_id = ?');
    params.push(o.serviceId);
  }
  if (o.since) {
    where.push('(started_at >= ? OR ended_at IS NULL OR ended_at >= ?)');
    params.push(o.since, o.since);
  }
  if (o.only) {
    const ids = [...o.only];
    if (!ids.length) return [];
    where.push(`service_id IN (${ids.map(() => '?').join(', ')})`);
    params.push(...ids);
  }
  const rows = db.prepare(`SELECT service_id, project_id, data FROM traffic_spikes ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY (ended_at IS NULL) DESC, started_at DESC LIMIT ?`).all(...params, limit) as any[];
  const svcs = new Map(servicesTable.all().map((s) => [s.id, s]));
  return rows.map((r) => view(r, svcs)).filter((v): v is SpikeView => !!v);
}

/** One service: its effective settings, the lines they come to with its usual figures, and its spikes. */
export function serviceTrafficAlerts(svc: Service, limit = 30) {
  const cfg = effectiveConfig(svc);
  const b = baselines.get(svc.id)?.b ?? baselineOf(svc.id);
  const th = thresholds(cfg, b);
  const spikes = listSpikes({ serviceId: svc.id, limit });
  return {
    settings: cfg,
    override: svc.trafficAlerts ?? null,
    usual: b,
    lines: { errors: th.errors, client: cfg.clientErrors ? th.client : null, slowMs: th.slow },
    active: spikes.filter((s) => s.active),
    spikes,
    accessLog: svc.accessLog !== false,
  };
}
