/**
 * Uptime checks: Servify requests the sites it serves (and any URL or TCP port the owner adds) on a schedule, from
 * this machine, through the real public address — so DNS, the router/NAT and certificates are part of every check.
 *
 *  - Monitors: one automatic monitor per public domain of every HTTP service (HTTPS when Servify holds a trusted
 *    certificate for it, else HTTP; the owner can turn each off), plus custom HTTP(S) and TCP monitors.
 *  - Results: every check for 7 days (uptime_checks), hourly rollups for 90 days (uptime_hourly), down periods
 *    (uptime_incidents). Old rows are pruned every hour (pruneUptime).
 *  - States: a monitor goes down after N failed checks in a row (2 by default) and opens an incident; the next
 *    successful check closes it. One `monitor.down` and one `monitor.up` per incident — never more, and both survive a
 *    restart because the streak and the open incident are stored with the monitor.
 *  - When several sites stop answering together, one notification says this server's connection has a problem instead
 *    of one per site (uptimegroup.ts). A site that is still down once the others are back gets its own.
 *  - A monitor tied to a service is paused while the service is stopped, asleep or never deployed (no checks), and
 *    its failed checks during a deploy of that service (and a minute after) count as maintenance, not downtime.
 */
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import dns from 'node:dns';
import { z } from 'zod';
import { db, kv, services as servicesTable, projects as projectsTable } from './db.ts';
import { bus, recordActivity, type Actor } from './events.ts';
import { notify } from './notify.ts';
import { hostUrl, publicDomain } from './vars.ts';
import { isLocalHost } from './certs.ts';
import { persistPaused } from './diskguard.ts';
import { config } from './config.ts';
import { HttpError, id, shortId } from './util.ts';
import { routedService } from './wakegate.ts';
import { ASLEEP_HEADER, isOwnHost, PROBE_HEADER, PROBE_KEY, statusPages, storeStatusPages, newStatusPageId, isStatusPageDomain, DEFAULT_STATUS_PAGE, type StatusPageConfig } from './uptimeshared.ts';
import { UP, DOWN, MAINT, uptimePct, percentile, average, parseStatusRanges, statusMatches, describeRanges, dailyBars, humanDuration, type DayBar } from './uptimemath.ts';
import { CONNECTION_DOWN_TITLE, CONNECTION_UP_TITLE, connectionDownMessage, connectionUpMessage, failingTogether, isConnectionProblem, type Failing } from './uptimegroup.ts';
import type { Service } from './types.ts';

const MIN_INTERVAL_MS = Number(process.env.SERVIFY_UPTIME_MIN_INTERVAL_MS) || 30_000;
const MAX_INTERVAL_SEC = 600;
/** After Servify starts, services need a moment to come up: no checks before this. */
const BOOT_GRACE_MS = Number(process.env.SERVIFY_UPTIME_GRACE_MS ?? 60_000);
/** After a deploy of the service finishes, failures still count as maintenance for this long (the switch-over). */
const DEPLOY_GRACE_MS = Number(process.env.SERVIFY_UPTIME_DEPLOY_GRACE_MS ?? 60_000);
/** A site that stops answering waits this long before its notification, to see whether others went with it. */
const GROUP_HOLD_MS = Number(process.env.SERVIFY_UPTIME_GROUP_HOLD_MS ?? 15_000);
/** Once the first site of a connection problem is back, the others get this long (a round of checks) to follow. */
const GROUP_SETTLE_MS = Number(process.env.SERVIFY_UPTIME_GROUP_SETTLE_MS ?? 90_000);
const RAW_DAYS = Number(process.env.SERVIFY_UPTIME_RAW_DAYS ?? 7);
const HOURLY_DAYS = Number(process.env.SERVIFY_UPTIME_HOURLY_DAYS ?? 90);
const CERT_WARN_DAYS = 14;
const MAX_PARALLEL = 8;
/** How often hourly p95s are closed and old rows pruned. */
const RETENTION_EVERY_MS = Number(process.env.SERVIFY_UPTIME_PRUNE_MS) || 10 * 60_000;
const HOUR = 3600_000;
const DAY = 86_400_000;

// ───────────────────────────── types ─────────────────────────────

export type MonitorStatus = 'pending' | 'up' | 'down' | 'paused' | 'maintenance' | 'off';

export type MonitorState = {
  status: MonitorStatus;
  /** When the status last changed. */
  since: number;
  /** Failed checks in a row (maintenance and pauses reset it). */
  failures: number;
  firstFailureAt: number | null;
  firstError: string | null;
  lastCheckAt: number | null;
  lastMs: number | null;
  lastCode: number | null;
  lastError: string | null;
  openIncidentId: string | null;
  /** The last check got no answer at all (timeout, DNS, no route), as opposed to a wrong one. */
  noAnswer: boolean;
  /**
   * What was said about the open incident: nothing yet (held, until heldUntil), its own monitor.down (sent), covered by
   * the connection notification (grouped), or that one has ended and the next check decides (leftover).
   */
  notice: 'held' | 'sent' | 'grouped' | 'leftover' | null;
  heldUntil: number | null;
  /** HTTPS: when the certificate the site served last expires. */
  certExpiresAt: number | null;
  /** The certificate expiry a warning was sent for (one warning per certificate). */
  certWarnedFor: number | null;
  pausedReason: string | null;
};

export type Monitor = {
  id: string;
  kind: 'http' | 'tcp';
  /** Made by Servify for a public domain of a service (removed with the domain). */
  auto: boolean;
  serviceId: string | null;
  projectId: string | null;
  /** Automatic monitors: the domain. */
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
  state: MonitorState;
};

const freshState = (): MonitorState => ({
  status: 'pending',
  since: Date.now(),
  failures: 0,
  firstFailureAt: null,
  firstError: null,
  lastCheckAt: null,
  lastMs: null,
  lastCode: null,
  lastError: null,
  openIncidentId: null,
  noAnswer: false,
  notice: null,
  heldUntil: null,
  certExpiresAt: null,
  certWarnedFor: null,
  pausedReason: null,
});

// ───────────────────────────── storage ─────────────────────────────

const monitors = new Map<string, Monitor>();
let loaded = false;

function load() {
  if (loaded) return;
  loaded = true;
  for (const r of db.prepare('SELECT data FROM uptime_monitors').all() as { data: string }[]) {
    try {
      const m = JSON.parse(r.data) as Monitor;
      m.state = { ...freshState(), ...m.state };
      monitors.set(m.id, m);
    } catch {}
  }
}

function save(m: Monitor) {
  monitors.set(m.id, m);
  const data = JSON.stringify(m);
  const r = db.prepare('UPDATE uptime_monitors SET project_id = ?, service_id = ?, data = ? WHERE id = ?').run(m.projectId, m.serviceId, data, m.id);
  if (!Number(r.changes)) db.prepare('INSERT INTO uptime_monitors (id, project_id, service_id, data, created_at) VALUES (?, ?, ?, ?, ?)').run(m.id, m.projectId, m.serviceId, data, m.createdAt);
}

function remove(id: string) {
  monitors.delete(id);
  db.prepare('DELETE FROM uptime_monitors WHERE id = ?').run(id);
  db.prepare('DELETE FROM uptime_checks WHERE monitor_id = ?').run(id);
  db.prepare('DELETE FROM uptime_hourly WHERE monitor_id = ?').run(id);
  db.prepare('DELETE FROM uptime_incidents WHERE monitor_id = ?').run(id);
  // Off every status page too.
  const pages = statusPages();
  if (pages.some((p) => p.monitors.some((e) => e.monitorId === id))) storeStatusPages(pages.map((p) => ({ ...p, monitors: p.monitors.filter((e) => e.monitorId !== id) })));
}

export function allMonitors(): Monitor[] {
  load();
  return [...monitors.values()];
}

export function getMonitor(id: string): Monitor | null {
  load();
  return monitors.get(id) ?? null;
}

function record(m: Monitor, ts: number, status: number, ms: number | null, code: number | null, error: string | null) {
  // On a nearly full data disk the per-check rows wait; the hourly counters (one row an hour) keep the uptime right.
  if (!persistPaused()) {
    db.prepare('INSERT OR REPLACE INTO uptime_checks (monitor_id, ts, status, ms, code, error) VALUES (?, ?, ?, ?, ?, ?)').run(m.id, ts, status, ms, code, error);
  }
  const hour = Math.floor(ts / HOUR) * HOUR;
  db.prepare(
    `INSERT INTO uptime_hourly (monitor_id, hour, up, down, maint, ms_sum, ms_n, last_code, last_error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(monitor_id, hour) DO UPDATE SET up = up + excluded.up, down = down + excluded.down, maint = maint + excluded.maint,
       ms_sum = ms_sum + excluded.ms_sum, ms_n = ms_n + excluded.ms_n, last_code = coalesce(excluded.last_code, last_code), last_error = coalesce(excluded.last_error, last_error)`,
  ).run(m.id, hour, status === UP ? 1 : 0, status === DOWN ? 1 : 0, status === MAINT ? 1 : 0, status === UP && ms != null ? ms : 0, status === UP && ms != null ? 1 : 0, code, error);
}

// ───────────────────────────── services: paused and deploy windows ─────────────────────────────

const deploying = new Set<string>();
const deployEnded = new Map<string, number>();
bus.subscribe((ev) => {
  if (ev.type !== 'deployment.updated') return;
  const sid = ev.deployment.serviceId;
  if (['queued', 'building', 'deploying'].includes(ev.deployment.status)) deploying.add(sid);
  else if (deploying.delete(sid)) deployEnded.set(sid, Date.now());
});

function serviceCondition(m: Monitor): { paused: string | null; maintenance: boolean } {
  if (!m.serviceId) return { paused: null, maintenance: false };
  const svc = servicesTable.get(m.serviceId);
  if (!svc) return { paused: 'its service was deleted', maintenance: false };
  if (svc.stopped || svc.status === 'stopped') return { paused: `${svc.name} is stopped`, maintenance: false };
  if (svc.sleeping || svc.status === 'sleeping') return { paused: `${svc.name} is asleep (app sleeping)`, maintenance: false };
  const behind = routedService(svc);
  if (behind && (behind.sleeping || behind.status === 'sleeping')) return { paused: `${behind.name}, which ${svc.name} leads to, is asleep (app sleeping)`, maintenance: false };
  if (svc.status === 'idle') return { paused: `${svc.name} hasn't been deployed yet`, maintenance: false };
  const maintenance = svc.status === 'building' || svc.status === 'deploying' || deploying.has(svc.id) || Date.now() - (deployEnded.get(svc.id) ?? 0) < DEPLOY_GRACE_MS;
  return { paused: null, maintenance };
}

// ───────────────────────────── probes ─────────────────────────────

/** asleep: the router answered a probe for a sleeping service it serves (through a redirect, too): pause, don't fail. */
type Probe = { ok: boolean; ms: number | null; code: number | null; error: string | null; certExpiresAt?: number | null; asleep?: string; noAnswer?: boolean };

/** *.localhost always means this machine (IPv4: the router may listen on 0.0.0.0 only). */
const lookup: net.LookupFunction = (hostname, options, cb) => {
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    if ((options as dns.LookupOptions).all) return (cb as any)(null, [{ address: '127.0.0.1', family: 4 }]);
    return (cb as any)(null, '127.0.0.1', 4);
  }
  return dns.lookup(hostname, options as dns.LookupOptions, cb as any);
};

const secs = (n: number) => `${Math.round(n * 10) / 10} s`;

/** Errors that mean nothing answered. A refused connection or a bad certificate is an answer. */
const NO_ANSWER = new Set(['UPTIME_TIMEOUT', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EAI_NODATA', 'EAI_NONAME', 'EHOSTUNREACH', 'ENETUNREACH']);

function describeError(e: NodeJS.ErrnoException, target: string, timeoutSec: number): string {
  const code = e.code ?? '';
  if (code === 'UPTIME_TIMEOUT') return `connection timed out after ${secs(timeoutSec)}`;
  if (code === 'UPTIME_BODY_TIMEOUT') return `the answer didn't finish within ${secs(timeoutSec)}`;
  if (code === 'ECONNREFUSED') return `connection refused (nothing answers on ${target})`;
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'EAI_NODATA' || code === 'EAI_NONAME') return `the domain name doesn't resolve (DNS lookup failed${code === 'EAI_AGAIN' ? ', try again later' : ''})`;
  if (code === 'ECONNRESET') return 'the connection was reset before an answer came';
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return `${target} can't be reached from this machine (no route)`;
  if (code === 'ETIMEDOUT') return `connection timed out after ${secs(timeoutSec)}`;
  if (code === 'CERT_HAS_EXPIRED') return 'the HTTPS certificate has expired';
  if (code === 'ERR_TLS_CERT_ALTNAME_INVALID') return "the HTTPS certificate doesn't cover this domain";
  if (code === 'DEPTH_ZERO_SELF_SIGNED_CERT' || code === 'SELF_SIGNED_CERT_IN_CHAIN' || code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' || code === 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY')
    return "the HTTPS certificate isn't trusted (self-signed or from an unknown authority)";
  if (code.startsWith('ERR_SSL') || code.startsWith('ERR_TLS') || /certificate/i.test(e.message)) return `HTTPS failed: ${e.message}`;
  return e.message || code || 'the check failed';
}

function probeHttp(m: Monitor): Promise<Probe> {
  const ranges = parseStatusRanges(m.expectedStatus);
  const deadline = Date.now() + m.timeoutSec * 1000;
  const start = performance.now();
  const firstHost = m.url ? new URL(m.url).host : '';
  let certExpiresAt: number | null = null;

  const one = (url: URL, hops: number): Promise<Probe> =>
    new Promise((resolve) => {
      const isHttps = url.protocol === 'https:';
      const port = url.port ? Number(url.port) : isHttps ? 443 : 80;
      const target = `${url.hostname}:${port}`;
      let done = false;
      const finish = (p: Probe) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ ...p, certExpiresAt });
      };
      const headers: Record<string, string> = { 'user-agent': `Servify-Uptime/${config.version}`, accept: '*/*', 'accept-encoding': 'identity', connection: 'close' };
      // Only to the host the automatic monitor is for, or over HTTPS to another host this router serves (www → the bare
      // domain): a redirect elsewhere never gets the key.
      if (m.auto && (url.host === firstHost || ((isHttps || url.hostname.endsWith('.localhost')) && isOwnHost(url.hostname)))) headers[PROBE_HEADER] = PROBE_KEY;
      const opts: https.RequestOptions = { method: 'GET', hostname: url.hostname, port, path: `${url.pathname}${url.search}`, headers, agent: false, lookup, servername: isHttps && !net.isIP(url.hostname) ? url.hostname : undefined };
      const req = (isHttps ? https : http).request(opts, (res) => {
        const ms = performance.now() - start;
        const code = res.statusCode ?? 0;
        const sock = res.socket as tls.TLSSocket;
        if (isHttps && typeof sock.getPeerCertificate === 'function') {
          const cert = sock.getPeerCertificate();
          const exp = cert?.valid_to ? Date.parse(cert.valid_to) : NaN;
          if (Number.isFinite(exp)) certExpiresAt = exp;
        }
        const location = res.headers.location;
        if (m.followRedirects && code >= 300 && code < 400 && location && hops < 5) {
          res.resume();
          req.destroy();
          let next: URL;
          try {
            next = new URL(location, url);
          } catch {
            return finish({ ok: false, ms, code, error: `HTTP ${code} redirects to an invalid address` });
          }
          if (next.protocol !== 'http:' && next.protocol !== 'https:') return finish({ ok: false, ms, code, error: `HTTP ${code} redirects to a non-web address` });
          done = true;
          clearTimeout(timer);
          return void one(next, hops + 1).then(resolve);
        }
        // Only trusted when this hop carried the probe key, i.e. the answer comes from this router.
        if (code === 503 && headers[PROBE_HEADER] && res.headers[ASLEEP_HEADER] === '1') {
          res.resume();
          req.destroy();
          return finish({ ok: false, ms, code, error: null, asleep: url.host });
        }
        if (!statusMatches(code, ranges)) {
          res.resume();
          req.destroy();
          return finish({ ok: false, ms, code, error: `HTTP ${code}${res.statusMessage ? ` ${res.statusMessage}` : ''} (expected ${describeRanges(ranges)})` });
        }
        if (!m.keyword) {
          req.destroy();
          return finish({ ok: true, ms, code, error: null });
        }
        // Look for the keyword in the first 1 MB of the body.
        let body = '';
        const kw = m.keyword;
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          body += chunk;
          if (body.includes(kw)) {
            req.destroy();
            finish({ ok: true, ms, code, error: null });
          } else if (body.length > 1024 * 1024) {
            req.destroy();
            finish({ ok: false, ms, code, error: `the page doesn't contain "${kw}" (in its first 1 MB)` });
          }
        });
        res.on('end', () => finish(body.includes(kw) ? { ok: true, ms, code, error: null } : { ok: false, ms, code, error: `the page doesn't contain "${kw}"` }));
        res.on('error', (e) => finish({ ok: false, ms, code, error: describeError(e, target, m.timeoutSec) }));
        bodyPhase = true;
      });
      let bodyPhase = false;
      const timer = setTimeout(() => {
        req.destroy(Object.assign(new Error('timeout'), { code: bodyPhase ? 'UPTIME_BODY_TIMEOUT' : 'UPTIME_TIMEOUT' }));
      }, Math.max(1, deadline - Date.now()));
      req.on('error', (e: NodeJS.ErrnoException) => finish({ ok: false, ms: null, code: null, error: describeError(e, target, m.timeoutSec), noAnswer: NO_ANSWER.has(e.code ?? '') }));
      req.end();
    });

  return one(new URL(m.url!), 0);
}

function probeTcp(m: Monitor): Promise<Probe> {
  return new Promise((resolve) => {
    const start = performance.now();
    const target = `${m.host}:${m.port}`;
    let done = false;
    const sock = net.connect({ host: m.host!, port: m.port!, lookup });
    const finish = (p: Probe) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(p);
    };
    const timer = setTimeout(() => finish({ ok: false, ms: null, code: null, error: `connection timed out after ${secs(m.timeoutSec)}`, noAnswer: true }), m.timeoutSec * 1000);
    sock.once('connect', () => finish({ ok: true, ms: performance.now() - start, code: null, error: null }));
    sock.once('error', (e: NodeJS.ErrnoException) => finish({ ok: false, ms: null, code: null, error: describeError(e, target, m.timeoutSec), noAnswer: NO_ANSWER.has(e.code ?? '') }));
  });
}

async function probe(m: Monitor): Promise<Probe> {
  try {
    return m.kind === 'tcp' ? await probeTcp(m) : await probeHttp(m);
  } catch (e) {
    return { ok: false, ms: null, code: null, error: (e as Error).message };
  }
}

// ───────────────────────────── state machine ─────────────────────────────

/** Where to look, for messages: the URL or host:port. */
const targetOf = (m: Monitor) => (m.kind === 'tcp' ? `${m.host}:${m.port}` : m.url ?? '');
const everyText = (m: Monitor) => (m.intervalSec === 60 ? 'every minute' : m.intervalSec % 60 === 0 ? `every ${m.intervalSec / 60} minutes` : `every ${m.intervalSec} s`);

function setStatus(m: Monitor, status: MonitorStatus) {
  if (m.state.status !== status) {
    m.state.status = status;
    m.state.since = Date.now();
  }
}

function closeIncident(m: Monitor, at: number) {
  if (!m.state.openIncidentId) return null;
  db.prepare('UPDATE uptime_incidents SET ended_at = ? WHERE id = ? AND ended_at IS NULL').run(at, m.state.openIncidentId);
  const row = db.prepare('SELECT started_at FROM uptime_incidents WHERE id = ?').get(m.state.openIncidentId) as { started_at: number } | undefined;
  m.state.openIncidentId = null;
  m.state.notice = null;
  m.state.heldUntil = null;
  return row ? at - row.started_at : null;
}

/** Stop checking (service stopped/asleep, or the monitor turned off): an open incident ends quietly. */
function pause(m: Monitor, status: 'paused' | 'off', reason: string | null) {
  const changed = m.state.status !== status || m.state.pausedReason !== reason;
  if (m.state.openIncidentId) closeIncident(m, Date.now());
  m.state.failures = 0;
  m.state.firstFailureAt = null;
  m.state.firstError = null;
  m.state.pausedReason = reason;
  setStatus(m, status);
  if (changed) save(m);
}

// ── one notification when the connection is the problem ──

/** The connection problem that is going on, if any (stored, so a restart neither repeats nor forgets it). */
type ConnectionProblem = { startedAt: number; names: string[]; projectId: string | null; firstBackAt: number | null; lastBackAt: number | null };
const CONNECTION_KEY = 'uptime.connectionProblem';
let connection: ConnectionProblem | null | undefined;

function connectionProblem(): ConnectionProblem | null {
  if (connection === undefined) {
    try {
      connection = JSON.parse(kv.get(CONNECTION_KEY) ?? 'null') as ConnectionProblem | null;
    } catch {
      connection = null;
    }
  }
  return connection;
}

function setConnectionProblem(c: ConnectionProblem | null) {
  connection = c;
  kv.set(CONNECTION_KEY, JSON.stringify(c));
}

const hostOf = (m: Monitor) => (m.kind === 'tcp' ? m.host ?? '' : m.url ? new URL(m.url).hostname : '');

/** Checks failing without an answer, of names out on the internet: a local one says nothing about the connection. */
function failingChecks(among: Iterable<Monitor> = monitors.values()): Failing[] {
  const out: Failing[] = [];
  for (const m of among) if (m.enabled && m.state.noAnswer && m.state.firstFailureAt && !isLocalHost(hostOf(m))) out.push({ host: hostOf(m), name: m.name, since: m.state.firstFailureAt });
  return out;
}

const grouped = () => [...monitors.values()].filter((m) => m.state.notice === 'grouped');

function notifyDown(m: Monitor) {
  const st = m.state;
  st.notice = 'sent';
  st.heldUntil = null;
  notify({
    event: 'monitor.down',
    level: 'error',
    title: `${m.name} is down`,
    message: `${m.name} is down: ${st.firstError ?? st.lastError}. Servify checks ${targetOf(m)} ${everyText(m)} from this machine (${st.failures} failed in a row) and will tell you when it is back.`,
    projectId: m.projectId,
    serviceId: m.serviceId,
  });
}

function joinConnectionProblem(m: Monitor, c: ConnectionProblem) {
  m.state.notice = 'grouped';
  m.state.heldUntil = null;
  setConnectionProblem({ ...c, names: [...new Set([...c.names, m.name])], projectId: c.projectId === m.projectId ? c.projectId : null });
}

/** A held notification is due: is it this site, or the connection? */
function decide(m: Monitor) {
  const open = connectionProblem();
  if (open) {
    joinConnectionProblem(m, open);
    return save(m);
  }
  const together = failingTogether(m.state.firstFailureAt ?? Date.now(), failingChecks());
  if (!isConnectionProblem(together)) {
    notifyDown(m);
    return save(m);
  }
  const held = [...monitors.values()].filter((x) => x.state.notice === 'held');
  const first = held.reduce((a, b) => ((b.state.firstFailureAt ?? Infinity) < (a.state.firstFailureAt ?? Infinity) ? b : a), m);
  let c: ConnectionProblem = { startedAt: first.state.firstFailureAt ?? Date.now(), names: [...new Set(together.map((f) => f.name))], projectId: m.projectId, firstBackAt: null, lastBackAt: null };
  for (const x of held) {
    joinConnectionProblem(x, c);
    c = connectionProblem()!;
    save(x);
  }
  notify({
    event: 'monitor.down',
    level: 'error',
    title: CONNECTION_DOWN_TITLE,
    message: connectionDownMessage(together.map((f) => f.name), first.state.firstError),
    projectId: c.projectId,
  });
}

/** Every second: send what was held long enough, and end the connection problem once its sites are back. */
function settleNotices() {
  const now = Date.now();
  for (const m of monitors.values()) if (m.state.notice === 'held' && (m.state.heldUntil ?? 0) <= now) decide(m);
  const c = connectionProblem();
  if (!c) return;
  const left = grouped();
  if (left.length) {
    if (!c.firstBackAt || now - c.firstBackAt < GROUP_SETTLE_MS) return;
    // Many still get no answer although one came back: the connection is still the problem.
    if (isConnectionProblem(failingChecks(left.filter((m) => (m.state.lastCheckAt ?? 0) > c.firstBackAt!)))) return setConnectionProblem({ ...c, firstBackAt: null });
  }
  setConnectionProblem(null);
  // None came back: they were all paused, turned off or removed, which ends an incident quietly.
  if (c.lastBackAt) {
    const still = left.map((m) => m.name);
    notify({
      event: 'monitor.up',
      level: 'success',
      title: CONNECTION_UP_TITLE,
      message: connectionUpMessage(c.names.filter((n) => !still.includes(n)), humanDuration(c.lastBackAt - c.startedAt), still),
      projectId: c.projectId,
    });
  }
  // What is left is down on its own account. Not checked since the connection came back: its next check tells.
  for (const m of left) {
    if (c.firstBackAt && (m.state.lastCheckAt ?? 0) > c.firstBackAt) notifyDown(m);
    else m.state.notice = 'leftover';
    save(m);
  }
}

function apply(m: Monitor, r: Probe, maintenance: boolean) {
  const now = Date.now();
  const st = m.state;
  const status = r.ok ? UP : maintenance ? MAINT : DOWN;
  record(m, now, status, r.ms != null ? Math.round(r.ms * 10) / 10 : null, r.code, r.error);
  st.lastCheckAt = now;
  st.lastMs = r.ms != null ? Math.round(r.ms * 10) / 10 : null;
  st.lastCode = r.code;
  st.lastError = r.error;
  st.pausedReason = null;
  if (r.ok && st.notice === 'held') decide(m);
  st.noAnswer = !r.ok && !maintenance && !!r.noAnswer;
  if (r.certExpiresAt) {
    st.certExpiresAt = r.certExpiresAt;
    const days = Math.floor((r.certExpiresAt - now) / DAY);
    if (days < CERT_WARN_DAYS && st.certWarnedFor !== r.certExpiresAt) {
      st.certWarnedFor = r.certExpiresAt;
      const host = m.url ? new URL(m.url).hostname : m.name;
      notify({
        event: 'monitor.cert_expiring',
        level: 'error',
        title: days < 0 ? `The certificate of ${host} has expired` : `The certificate of ${host} expires in ${days} day${days === 1 ? '' : 's'}`,
        message: `${m.name} serves an HTTPS certificate that ${days < 0 ? 'expired' : 'expires'} on ${new Date(r.certExpiresAt).toUTCString()}. Servify renews its own Let's Encrypt certificates 30 days ahead: if this one is Servify's, open Settings → HTTPS and retry it. If something else issues it, renew it there.`,
        projectId: m.projectId,
        serviceId: m.serviceId,
      });
    }
  }
  if (r.ok) {
    st.failures = 0;
    st.firstFailureAt = null;
    st.firstError = null;
    if (st.status === 'down' || st.openIncidentId) {
      const incident = st.openIncidentId ? (db.prepare('SELECT error FROM uptime_incidents WHERE id = ?').get(st.openIncidentId) as { error: string | null } | undefined) : undefined;
      const said = st.notice;
      const dur = closeIncident(m, now);
      const c = connectionProblem();
      if (said === 'grouped' && c) setConnectionProblem({ ...c, firstBackAt: c.firstBackAt ?? now, lastBackAt: now });
      else if (said !== 'leftover') notify({
        event: 'monitor.up',
        level: 'success',
        title: `${m.name} is back up`,
        message: `${m.name} is back up${dur != null ? ` after ${humanDuration(dur)} down` : ''}${incident?.error ? `. The first error was: ${incident.error}` : ''}.`,
        projectId: m.projectId,
        serviceId: m.serviceId,
      });
    }
    setStatus(m, 'up');
  } else if (maintenance) {
    // A deploy of its service is running: not downtime, and the streak starts over afterwards.
    st.failures = 0;
    st.firstFailureAt = null;
    st.firstError = null;
    if (st.status !== 'down') setStatus(m, 'maintenance');
  } else {
    st.failures++;
    if (st.failures === 1) {
      st.firstFailureAt = now;
      st.firstError = r.error;
    }
    if (st.failures >= m.failuresBeforeDown && st.status !== 'down' && !st.openIncidentId) {
      const incidentId = id('inc');
      db.prepare('INSERT INTO uptime_incidents (id, monitor_id, started_at, ended_at, error, code) VALUES (?, ?, ?, NULL, ?, ?)').run(incidentId, m.id, st.firstFailureAt ?? now, st.firstError ?? r.error, r.code);
      st.openIncidentId = incidentId;
      setStatus(m, 'down');
      if (r.noAnswer && !isLocalHost(hostOf(m))) {
        st.notice = 'held';
        st.heldUntil = now + GROUP_HOLD_MS;
      } else notifyDown(m);
    } else if (st.notice === 'leftover') {
      notifyDown(m);
    } else if (st.status === 'pending' || st.status === 'paused' || st.status === 'maintenance' || st.status === 'off') {
      // Not confirmed down yet: stays pending until the streak reaches the limit.
      setStatus(m, 'pending');
    }
  }
  save(m);
}

const running = new Set<string>();

async function runCheck(m: Monitor): Promise<void> {
  if (running.has(m.id)) return;
  running.add(m.id);
  try {
    if (!m.enabled) return pause(m, 'off', null);
    const cond = serviceCondition(m);
    if (cond.paused) return pause(m, 'paused', cond.paused);
    const r = await probe(m);
    // The monitor may have been edited or deleted while the probe ran.
    const cur = monitors.get(m.id);
    if (!cur) return;
    // …or turned off, or its service stopped or went to sleep: then the answer doesn't count.
    if (!cur.enabled) return pause(cur, 'off', null);
    const now = serviceCondition(cur);
    if (now.paused) return pause(cur, 'paused', now.paused);
    if (r.asleep) return pause(cur, 'paused', `${r.asleep}, where it leads, is asleep (app sleeping)`);
    apply(cur, r, cond.maintenance || now.maintenance);
  } catch (e) {
    console.error('[uptime]', (e as Error).message);
  } finally {
    running.delete(m.id);
  }
}

// ───────────────────────────── automatic monitors ─────────────────────────────

/** The public domains of a service: its own domains, plus the generated name when the base domain is a real one. */
function publicDomainsOf(svc: Service): string[] {
  if (svc.protocol !== 'http' || svc.schedule) return [];
  const out = svc.domains.map((d) => d.toLowerCase());
  const p = projectsTable.get(svc.projectId);
  if (svc.publicHttp && p && !isLocalHost(config.baseDomain)) out.push(publicDomain(svc, p).toLowerCase());
  return [...new Set(out)];
}

export function syncAutoMonitors() {
  load();
  const wanted = new Map<string, { svc: Service; domain: string }>();
  const svcs = servicesTable.all();
  for (const svc of svcs) for (const d of publicDomainsOf(svc)) wanted.set(`${svc.id}|${d}`, { svc, domain: d });
  const have = new Map<string, Monitor>();
  for (const m of monitors.values()) if (m.auto) have.set(`${m.serviceId}|${m.domain}`, m);
  for (const [key, m] of have) if (!wanted.has(key)) remove(m.id);
  for (const [key, { svc, domain }] of wanted) {
    const url = `${hostUrl(domain)}/`;
    const m = have.get(key);
    if (!m) {
      const now = Date.now();
      save({
        id: id('mon'),
        kind: 'http',
        auto: true,
        serviceId: svc.id,
        projectId: svc.projectId,
        domain,
        name: domain,
        url,
        host: null,
        port: null,
        // Any answer from the app counts (a 404 at / or a login page is still up); the router's own 502/503 don't.
        expectedStatus: '100-499',
        keyword: null,
        timeoutSec: 10,
        intervalSec: 60,
        followRedirects: true,
        failuresBeforeDown: 2,
        enabled: true,
        createdAt: now,
        updatedAt: now,
        state: freshState(),
      });
    } else if (m.url !== url || m.projectId !== svc.projectId) {
      // HTTPS once a certificate arrives (and back), or the service moved to another project.
      m.url = url;
      m.projectId = svc.projectId;
      save(m);
    }
  }
  // Custom monitors of a deleted service stay, without the link.
  const ids = new Set(svcs.map((s) => s.id));
  for (const m of monitors.values()) {
    if (!m.auto && m.serviceId && !ids.has(m.serviceId)) {
      m.serviceId = null;
      m.projectId = null;
      save(m);
    } else if (!m.auto && m.serviceId) {
      const s = svcs.find((x) => x.id === m.serviceId);
      if (s && s.projectId !== m.projectId) {
        m.projectId = s.projectId;
        save(m);
      }
    }
  }
}

// ───────────────────────────── scheduler and retention ─────────────────────────────

const bootAt = Date.now();
/** First checks are spread over the first interval instead of all at once. */
const offsets = new Map<string, number>();
/** Paused monitors: when their service was last looked at. */
const lookedAt = new Map<string, number>();

function tick() {
  if (Date.now() - bootAt < BOOT_GRACE_MS) return;
  load();
  settleNotices();
  const now = Date.now();
  for (const m of monitors.values()) {
    if (running.size >= MAX_PARALLEL) break;
    if (running.has(m.id)) continue;
    if (!m.enabled) {
      if (m.state.status !== 'off') pause(m, 'off', null);
      continue;
    }
    const every = Math.max(MIN_INTERVAL_MS, m.intervalSec * 1000);
    let due: number;
    if (m.state.lastCheckAt) due = m.state.lastCheckAt + every;
    else {
      if (!offsets.has(m.id)) offsets.set(m.id, now + Math.floor(Math.random() * Math.min(every, 10_000)));
      due = offsets.get(m.id)!;
    }
    // Paused monitors look at their service every 10 s, so checks resume soon after it is back.
    if (m.state.status === 'paused') {
      due = (lookedAt.get(m.id) ?? 0) + 10_000;
      if (due <= now) lookedAt.set(m.id, now);
    }
    if (due <= now) void runCheck(m);
  }
}

/** Rows past retention (checks after 7 days, hourly rollups and closed incidents after 90). Returns rows deleted. */
export function pruneUptime(): number {
  const now = Date.now();
  let n = 0;
  n += Number(db.prepare('DELETE FROM uptime_checks WHERE ts < ?').run(now - RAW_DAYS * DAY).changes);
  n += Number(db.prepare('DELETE FROM uptime_hourly WHERE hour < ?').run(now - HOURLY_DAYS * DAY).changes);
  n += Number(db.prepare('DELETE FROM uptime_incidents WHERE ended_at IS NOT NULL AND ended_at < ?').run(now - HOURLY_DAYS * DAY).changes);
  // Rows of monitors that no longer exist.
  n += Number(db.prepare('DELETE FROM uptime_checks WHERE monitor_id NOT IN (SELECT id FROM uptime_monitors)').run().changes);
  n += Number(db.prepare('DELETE FROM uptime_hourly WHERE monitor_id NOT IN (SELECT id FROM uptime_monitors)').run().changes);
  n += Number(db.prepare('DELETE FROM uptime_incidents WHERE monitor_id NOT IN (SELECT id FROM uptime_monitors)').run().changes);
  return n;
}

/** Hourly p95 response times, worked out from the raw checks once an hour is over. */
function closeHours() {
  const current = Math.floor(Date.now() / HOUR) * HOUR;
  const rows = db.prepare('SELECT monitor_id AS m, hour FROM uptime_hourly WHERE ms_p95 IS NULL AND ms_n > 0 AND hour < ? AND hour >= ?').all(current, current - RAW_DAYS * DAY) as { m: string; hour: number }[];
  for (const r of rows) {
    const ms = (db.prepare('SELECT ms FROM uptime_checks WHERE monitor_id = ? AND ts >= ? AND ts < ? AND status = 1 AND ms IS NOT NULL').all(r.m, r.hour, r.hour + HOUR) as { ms: number }[]).map((x) => x.ms);
    db.prepare('UPDATE uptime_hourly SET ms_p95 = ? WHERE monitor_id = ? AND hour = ?').run(percentile(ms, 0.95) ?? 0, r.m, r.hour);
  }
}

export function startUptime() {
  load();
  let timer: NodeJS.Timeout | null = null;
  const soon = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      try {
        syncAutoMonitors();
      } catch (e) {
        console.error('[uptime] sync:', (e as Error).message);
      }
    }, 1500);
  };
  bus.subscribe((ev) => {
    if (ev.type === 'service.updated' || ev.type === 'service.deleted' || ev.type === 'project.updated' || ev.type === 'project.deleted' || ev.type === 'cert.updated' || ev.type === 'settings.updated') soon();
  });
  try {
    syncAutoMonitors();
    pruneUptime();
  } catch (e) {
    console.error('[uptime]', (e as Error).message);
  }
  setInterval(tick, 1000).unref();
  setInterval(soon, 60_000).unref();
  setInterval(() => {
    try {
      closeHours();
      pruneUptime();
    } catch (e) {
      console.error('[uptime] retention:', (e as Error).message);
    }
  }, RETENTION_EVERY_MS).unref();
}

// ───────────────────────────── reading ─────────────────────────────

export type MonitorSummary = {
  uptime: { '24h': number | null; '7d': number | null; '30d': number | null; '90d': number | null };
  avgMs: number | null;
  p95Ms: number | null;
  /** One bar per UTC day, 90 days, oldest first. */
  days: DayBar[];
  /** Average response time per hour over the last 24 hours (null: no successful check that hour). */
  spark: (number | null)[];
  cert: { expiresAt: number; daysLeft: number; warn: boolean } | null;
};

function counts(m: string, since: number, raw: boolean) {
  if (raw) {
    const rows = db.prepare('SELECT status, COUNT(*) AS n FROM uptime_checks WHERE monitor_id = ? AND ts >= ? GROUP BY status').all(m, since) as { status: number; n: number }[];
    const get = (s: number) => rows.find((r) => r.status === s)?.n ?? 0;
    return { up: get(UP), down: get(DOWN) };
  }
  const r = db.prepare('SELECT COALESCE(SUM(up), 0) AS up, COALESCE(SUM(down), 0) AS down FROM uptime_hourly WHERE monitor_id = ? AND hour >= ?').get(m, Math.floor(since / HOUR) * HOUR) as { up: number; down: number };
  return r;
}

export function summarize(m: Monitor): MonitorSummary {
  const now = Date.now();
  // The last 24 hours and 7 days from every check (kept 7 days); 30 and 90 days from the hourly counters. When the
  // per-check rows were paused (low disk) the hourly counters are the better source for the short windows too.
  const short = !persistPaused();
  const c24 = counts(m.id, now - DAY, short);
  const c7 = counts(m.id, now - 7 * DAY, short);
  const c30 = counts(m.id, now - 30 * DAY, false);
  const c90 = counts(m.id, now - 90 * DAY, false);
  const ms = (db.prepare('SELECT ms FROM uptime_checks WHERE monitor_id = ? AND ts >= ? AND status = 1 AND ms IS NOT NULL').all(m.id, now - DAY) as { ms: number }[]).map((r) => r.ms);
  const hours = db.prepare('SELECT hour, up, down, maint, ms_sum, ms_n FROM uptime_hourly WHERE monitor_id = ? AND hour >= ? ORDER BY hour').all(m.id, now - 91 * DAY) as { hour: number; up: number; down: number; maint: number; ms_sum: number; ms_n: number }[];
  const firstHour = Math.floor(now / HOUR) * HOUR - 23 * HOUR;
  const spark: (number | null)[] = [];
  for (let i = 0; i < 24; i++) {
    const h = hours.find((x) => x.hour === firstHour + i * HOUR);
    spark.push(h && h.ms_n ? Math.round(h.ms_sum / h.ms_n) : null);
  }
  const exp = m.state.certExpiresAt;
  const avg = average(ms);
  return {
    uptime: { '24h': uptimePct(c24.up, c24.down), '7d': uptimePct(c7.up, c7.down), '30d': uptimePct(c30.up, c30.down), '90d': uptimePct(c90.up, c90.down) },
    avgMs: avg != null ? Math.round(avg) : null,
    p95Ms: percentile(ms, 0.95),
    days: dailyBars(hours, 90, now),
    spark,
    cert: exp && m.url?.startsWith('https:') ? { expiresAt: exp, daysLeft: Math.floor((exp - now) / DAY), warn: exp - now < CERT_WARN_DAYS * DAY } : null,
  };
}

/** What the API returns for a monitor (it has no secrets; the URL is the owner's or a domain). */
export function publicMonitor(m: Monitor) {
  return { ...m, serviceName: m.serviceId ? servicesTable.get(m.serviceId)?.name ?? null : null };
}

const inReachOf = (reach: Set<string> | null) => (m: Monitor) => !reach || (!!m.projectId && reach.has(m.projectId));

export function listMonitors(reach: Set<string> | null) {
  return allMonitors()
    .filter(inReachOf(reach))
    .sort((a, b) => Number(b.state.status === 'down') - Number(a.state.status === 'down') || a.name.localeCompare(b.name))
    .map((m) => ({ ...publicMonitor(m), summary: summarize(m) }));
}

export type Incident = { id: string; monitorId: string; monitorName: string; startedAt: number; endedAt: number | null; durationMs: number; error: string | null; code: number | null };

function incidentRows(where: string, params: (string | number)[], limit: number): Incident[] {
  const rows = db.prepare(`SELECT id, monitor_id, started_at, ended_at, error, code FROM uptime_incidents ${where} ORDER BY started_at DESC LIMIT ?`).all(...params, limit) as { id: string; monitor_id: string; started_at: number; ended_at: number | null; error: string | null; code: number | null }[];
  return rows.map((r) => ({
    id: r.id,
    monitorId: r.monitor_id,
    monitorName: monitors.get(r.monitor_id)?.name ?? '',
    startedAt: r.started_at,
    endedAt: r.ended_at,
    durationMs: (r.ended_at ?? Date.now()) - r.started_at,
    error: r.error,
    code: r.code,
  }));
}

export function listIncidents(reach: Set<string> | null, monitorId?: string, limit = 50): Incident[] {
  load();
  const lim = Math.min(500, Math.max(1, limit || 50));
  if (monitorId) {
    const m = getMonitor(monitorId);
    if (!m || !inReachOf(reach)(m)) throw new HttpError(404, 'monitor not found');
    return incidentRows('WHERE monitor_id = ?', [m.id], lim);
  }
  const ids = allMonitors().filter(inReachOf(reach)).map((m) => m.id);
  if (!ids.length) return [];
  return incidentRows(`WHERE monitor_id IN (${ids.map(() => '?').join(',')})`, ids, lim);
}

const RANGES = { '24h': DAY, '7d': 7 * DAY, '30d': 30 * DAY, '90d': 90 * DAY } as const;
export type Range = keyof typeof RANGES;

/** Response time and failures over a range, bucketed for a chart (at most ~400 points). */
export function monitorDetail(monitorId: string, reach: Set<string> | null, range: string = '24h') {
  const m = getMonitor(monitorId);
  if (!m || !inReachOf(reach)(m)) throw new HttpError(404, 'monitor not found');
  const r: Range = range in RANGES ? (range as Range) : '24h';
  const now = Date.now();
  const since = now - RANGES[r];
  const bucket = r === '24h' ? 5 * 60_000 : r === '7d' ? HOUR : r === '30d' ? 2 * HOUR : 6 * HOUR;
  const start = Math.floor(since / bucket) * bucket;
  const n = Math.ceil((now - start) / bucket);
  const times: number[] = [];
  const avg: (number | null)[] = [];
  const down: number[] = [];
  const maint: number[] = [];
  const acc = Array.from({ length: n }, () => ({ sum: 0, cnt: 0, down: 0, maint: 0 }));
  const add = (ts: number, up: number, d: number, mt: number, msSum: number, msN: number) => {
    const i = Math.floor((ts - start) / bucket);
    if (i < 0 || i >= n) return;
    acc[i].sum += msSum;
    acc[i].cnt += msN;
    acc[i].down += d;
    acc[i].maint += mt;
  };
  if (r === '24h' || r === '7d') {
    for (const c of db.prepare('SELECT ts, status, ms FROM uptime_checks WHERE monitor_id = ? AND ts >= ? ORDER BY ts').all(m.id, start) as { ts: number; status: number; ms: number | null }[]) {
      add(c.ts, c.status === UP ? 1 : 0, c.status === DOWN ? 1 : 0, c.status === MAINT ? 1 : 0, c.status === UP && c.ms != null ? c.ms : 0, c.status === UP && c.ms != null ? 1 : 0);
    }
  } else {
    for (const h of db.prepare('SELECT hour, up, down, maint, ms_sum, ms_n FROM uptime_hourly WHERE monitor_id = ? AND hour >= ? ORDER BY hour').all(m.id, start) as { hour: number; up: number; down: number; maint: number; ms_sum: number; ms_n: number }[]) {
      add(h.hour, h.up, h.down, h.maint, h.ms_sum, h.ms_n);
    }
  }
  for (let i = 0; i < n; i++) {
    times.push(start + i * bucket);
    avg.push(acc[i].cnt ? Math.round(acc[i].sum / acc[i].cnt) : null);
    down.push(acc[i].down);
    maint.push(acc[i].maint);
  }
  const recent = (db.prepare('SELECT ts, status, ms, code, error FROM uptime_checks WHERE monitor_id = ? ORDER BY ts DESC LIMIT 30').all(m.id) as { ts: number; status: number; ms: number | null; code: number | null; error: string | null }[]).map((c) => ({
    ts: c.ts,
    status: c.status === UP ? 'up' : c.status === MAINT ? 'maintenance' : 'down',
    ms: c.ms,
    code: c.code,
    error: c.error,
  }));
  return { monitor: publicMonitor(m), summary: summarize(m), range: r, bucketMs: bucket, series: { times, avgMs: avg, down, maint }, recent, incidents: listIncidents(reach, m.id, 50) };
}

/** The monitors of one service's domains, for its overview. */
export function serviceUptime(serviceId: string) {
  return allMonitors()
    .filter((m) => m.serviceId === serviceId)
    .sort((a, b) => Number(b.auto) - Number(a.auto) || a.name.localeCompare(b.name))
    .map((m) => ({ ...publicMonitor(m), summary: summarize(m) }));
}

// ───────────────────────────── writing ─────────────────────────────

const intervalOk = (v: number) => v * 1000 >= MIN_INTERVAL_MS && v <= MAX_INTERVAL_SEC;
const intervalMsg = () => `check interval must be between ${MIN_INTERVAL_MS / 1000} s and ${MAX_INTERVAL_SEC / 60} minutes`;

const common = {
  name: z.string().trim().min(1).max(80),
  expectedStatus: z.string().trim().max(100),
  keyword: z.string().max(200).nullable(),
  timeoutSec: z.number().min(1).max(60),
  intervalSec: z.number().refine(intervalOk, { message: 'out of range' }),
  followRedirects: z.boolean(),
  failuresBeforeDown: z.number().int().min(1).max(10),
  enabled: z.boolean(),
};
const createSchema = z.object({
  kind: z.enum(['http', 'tcp']).default('http'),
  name: common.name.optional(),
  url: z.string().trim().max(2000).optional(),
  host: z.string().trim().max(253).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  expectedStatus: common.expectedStatus.default('200-399'),
  keyword: common.keyword.optional(),
  timeoutSec: common.timeoutSec.default(10),
  intervalSec: common.intervalSec.default(60),
  followRedirects: common.followRedirects.default(true),
  failuresBeforeDown: common.failuresBeforeDown.default(2),
  enabled: common.enabled.default(true),
  /** Tie it to a service: paused while that is stopped or asleep, deploys count as maintenance. */
  serviceId: z.string().nullable().optional(),
});
const updateSchema = z.object({
  name: common.name.optional(),
  url: z.string().trim().max(2000).optional(),
  host: z.string().trim().max(253).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  expectedStatus: common.expectedStatus.optional(),
  keyword: common.keyword.optional(),
  timeoutSec: common.timeoutSec.optional(),
  intervalSec: common.intervalSec.optional(),
  followRedirects: common.followRedirects.optional(),
  failuresBeforeDown: common.failuresBeforeDown.optional(),
  enabled: common.enabled.optional(),
  serviceId: z.string().nullable().optional(),
});

function checkUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new HttpError(400, `not a URL: ${raw} (start it with https:// or http://)`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new HttpError(400, 'only http:// and https:// URLs can be checked');
  if (u.username || u.password) throw new HttpError(400, "put no user name or password in the URL (they'd be stored in plain text)");
  return u.toString();
}

function checkExpected(spec: string) {
  try {
    parseStatusRanges(spec);
  } catch (e) {
    throw new HttpError(400, `expected status: ${(e as Error).message}`);
  }
}

function linkService(ref: string | null | undefined): { serviceId: string | null; projectId: string | null } {
  if (!ref) return { serviceId: null, projectId: null };
  const svc = servicesTable.get(ref) ?? servicesTable.all().find((s) => s.slug === ref || s.name === ref);
  if (!svc) throw new HttpError(404, `service not found: ${ref}`);
  return { serviceId: svc.id, projectId: svc.projectId };
}

function zodMessage(e: z.ZodError): string {
  return e.issues.map((i) => (i.path[0] === 'intervalSec' ? intervalMsg() : `${i.path.join('.') || 'input'}: ${i.message}`)).join('; ');
}

export function createMonitor(actor: Actor, raw: unknown): Monitor {
  load();
  const parsed = createSchema.safeParse(raw ?? {});
  if (!parsed.success) throw new HttpError(400, zodMessage(parsed.error));
  const b = parsed.data;
  checkExpected(b.expectedStatus);
  const now = Date.now();
  let url: string | null = null;
  let host: string | null = null;
  let port: number | null = null;
  if (b.kind === 'http') {
    if (!b.url) throw new HttpError(400, 'url is required for an HTTP check');
    url = checkUrl(b.url);
  } else {
    if (!b.host || !b.port) throw new HttpError(400, 'host and port are required for a TCP check');
    host = b.host.toLowerCase();
    port = b.port;
  }
  const link = linkService(b.serviceId);
  const m: Monitor = {
    id: id('mon'),
    kind: b.kind,
    auto: false,
    ...link,
    domain: null,
    name: b.name ?? (url ? new URL(url).host : `${host}:${port}`),
    url,
    host,
    port,
    expectedStatus: b.expectedStatus,
    keyword: b.keyword?.trim() ? b.keyword : null,
    timeoutSec: b.timeoutSec,
    intervalSec: b.intervalSec,
    followRedirects: b.followRedirects,
    failuresBeforeDown: b.failuresBeforeDown,
    enabled: b.enabled,
    createdAt: now,
    updatedAt: now,
    state: freshState(),
  };
  save(m);
  recordActivity(actor, 'uptime.monitor', `Added uptime check ${m.name}`, m.projectId, m.serviceId);
  offsets.set(m.id, Date.now());
  return m;
}

export function updateMonitor(actor: Actor, monitorId: string, raw: unknown): Monitor {
  const m = getMonitor(monitorId);
  if (!m) throw new HttpError(404, 'monitor not found');
  const parsed = updateSchema.safeParse(raw ?? {});
  if (!parsed.success) throw new HttpError(400, zodMessage(parsed.error));
  const b = parsed.data;
  if (m.auto && (b.url !== undefined || b.host !== undefined || b.port !== undefined || b.serviceId !== undefined)) {
    throw new HttpError(400, "an automatic check follows its service's domain: its address and service can't be changed (add a custom check instead)");
  }
  if (b.expectedStatus !== undefined) checkExpected(b.expectedStatus);
  const next: Monitor = { ...m, state: { ...m.state } };
  if (b.url !== undefined) {
    if (m.kind !== 'http') throw new HttpError(400, 'a TCP check has a host and port, not a URL');
    next.url = checkUrl(b.url);
  }
  if (b.host !== undefined || b.port !== undefined) {
    if (m.kind !== 'tcp') throw new HttpError(400, 'an HTTP check has a URL, not a host and port');
    if (b.host !== undefined) next.host = b.host.toLowerCase();
    if (b.port !== undefined) next.port = b.port;
  }
  if (b.serviceId !== undefined) Object.assign(next, linkService(b.serviceId));
  for (const k of ['name', 'expectedStatus', 'timeoutSec', 'intervalSec', 'followRedirects', 'failuresBeforeDown', 'enabled'] as const) {
    if (b[k] !== undefined) (next as any)[k] = b[k];
  }
  if (b.keyword !== undefined) next.keyword = b.keyword?.trim() ? b.keyword : null;
  next.updatedAt = Date.now();
  // A new address starts a new streak.
  if (next.url !== m.url || next.host !== m.host || next.port !== m.port) {
    next.state.failures = 0;
    next.state.firstFailureAt = null;
    next.state.firstError = null;
    next.state.lastCheckAt = null;
  }
  if (!next.enabled && m.enabled) {
    save(next);
    pause(next, 'off', null);
  } else {
    if (next.enabled && !m.enabled) {
      next.state.status = 'pending';
      next.state.since = Date.now();
      next.state.lastCheckAt = null;
    }
    save(next);
  }
  recordActivity(actor, 'uptime.monitor', `${next.enabled ? 'Changed' : 'Turned off'} uptime check ${next.name}`, next.projectId, next.serviceId);
  return next;
}

export function deleteMonitor(actor: Actor, monitorId: string) {
  const m = getMonitor(monitorId);
  if (!m) throw new HttpError(404, 'monitor not found');
  if (m.auto) throw new HttpError(400, `the check for ${m.name} comes with the domain: turn it off instead (it goes when the domain is removed)`);
  remove(m.id);
  recordActivity(actor, 'uptime.monitor', `Removed uptime check ${m.name}`, m.projectId, m.serviceId);
}

/** Check now (waits for the result). */
export async function checkNow(monitorId: string) {
  const m = getMonitor(monitorId);
  if (!m) throw new HttpError(404, 'monitor not found');
  if (!m.enabled) throw new HttpError(409, 'this check is turned off');
  await runCheck(m);
  const cur = getMonitor(monitorId)!;
  return { ...publicMonitor(cur), summary: summarize(cur) };
}

// ───────────────────────────── status page settings ─────────────────────────────

const HOST_NAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
/** Paths the dashboard itself uses. */
const RESERVED_PATHS = new Set(['api', 'mcp', 'assets', 'p', 'agents', 'servers', 'traffic', 'settings', 'uptime', '_servify', '.well-known', 'favicon.ico', 'index.html']);

const statusSchema = z.object({
  enabled: z.boolean().optional(),
  title: z.string().trim().min(1).max(80).optional(),
  domain: z.string().nullable().optional(),
  path: z.string().nullable().optional(),
  showErrors: z.boolean().optional(),
  monitors: z.array(z.object({ monitorId: z.string(), name: z.string().trim().min(1).max(80) })).max(100).optional(),
});

/** What a token sees of a page: tokens limited to some projects see only the checks they reach on it. */
function pageView(p: StatusPageConfig, reach: Set<string> | null): StatusPageConfig {
  return {
    ...p,
    monitors: p.monitors.filter((e) => {
      const m = monitors.get(e.monitorId);
      return !!m && (!reach || (!!m.projectId && reach.has(m.projectId)));
    }),
  };
}

export function listStatusPages(reach: Set<string> | null = null): StatusPageConfig[] {
  load();
  return statusPages().map((p) => pageView(p, reach));
}

export function getStatusPage(pageId: string, reach: Set<string> | null = null): StatusPageConfig {
  load();
  const p = statusPages().find((x) => x.id === pageId);
  if (!p) throw new HttpError(404, 'status page not found');
  return pageView(p, reach);
}

/** Domains a status page may not take: anything already routed, the dashboard's own, another page's. Imported lazily (cycle-free). */
async function checkStatusDomain(raw: string | null | undefined, selfId: string | null): Promise<string | null> {
  const v = (raw ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/:].*$/, '').replace(/\.$/, '');
  if (!v) return null;
  if (!HOST_NAME.test(v) || !v.includes('.')) throw new HttpError(400, `not a host name: ${raw}`);
  const { getSettings } = await import('./settings.ts');
  if (getSettings().dashboardDomain === v) throw new HttpError(409, `${v} is the dashboard's domain: pick another name, or show the status page at a path on the dashboard`);
  const other = statusPages().find((p) => p.id !== selfId && p.domain === v);
  if (other) throw new HttpError(409, `${v} is already the domain of the status page "${other.title}"`);
  const projects = new Map(projectsTable.all().map((p) => [p.id, p]));
  for (const svc of servicesTable.all()) {
    const p = projects.get(svc.projectId);
    if (svc.domains.includes(v) || (p && publicDomain(svc, p) === v)) throw new HttpError(409, `${v} is already routed to the service ${svc.name}`);
  }
  return v;
}

function checkStatusPath(raw: string | null | undefined, selfId: string | null): string | null {
  const v = (raw ?? '').trim().toLowerCase().replace(/\/+$/, '');
  if (!v) return null;
  const p = v.startsWith('/') ? v : `/${v}`;
  if (!/^\/[a-z0-9][a-z0-9-]{0,39}$/.test(p)) throw new HttpError(400, 'the path must be one word of letters, digits and dashes, like /status');
  if (RESERVED_PATHS.has(p.slice(1))) throw new HttpError(409, `${p} is used by the dashboard itself: pick another path`);
  const other = statusPages().find((x) => x.id !== selfId && x.path === p);
  if (other) throw new HttpError(409, `${p} is already the path of the status page "${other.title}"`);
  return p;
}

async function applyStatusPage(cur: StatusPageConfig, raw: unknown, isNew: boolean): Promise<StatusPageConfig> {
  const parsed = statusSchema.safeParse(raw ?? {});
  if (!parsed.success) throw new HttpError(400, parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; '));
  const b = parsed.data;
  const self = isNew ? null : cur.id;
  const next: StatusPageConfig = { ...cur };
  if (b.enabled !== undefined) next.enabled = b.enabled;
  if (b.title !== undefined) next.title = b.title;
  if (b.showErrors !== undefined) next.showErrors = b.showErrors;
  if (b.domain !== undefined) next.domain = await checkStatusDomain(b.domain, self);
  if (b.path !== undefined) next.path = checkStatusPath(b.path, self);
  if (b.monitors !== undefined) {
    const seen = new Set<string>();
    next.monitors = b.monitors.map((e) => {
      if (!monitors.has(e.monitorId)) throw new HttpError(404, `monitor not found: ${e.monitorId}`);
      if (seen.has(e.monitorId)) throw new HttpError(400, 'a check can be on a page once');
      seen.add(e.monitorId);
      // Keep its public id across edits (badges people embedded keep working).
      const publicId = cur.monitors.find((x) => x.monitorId === e.monitorId)?.publicId ?? shortId(10);
      return { monitorId: e.monitorId, name: e.name, publicId };
    });
  }
  if (next.enabled && !next.domain && !next.path) throw new HttpError(400, 'choose a domain or a path for the status page (or both)');
  return next;
}

function storeAndAnnounce(actor: Actor, list: StatusPageConfig[], what: string) {
  storeStatusPages(list);
  // The router and certificates pick up domains (they listen for settings changes).
  bus.publish({ type: 'settings.updated' });
  recordActivity(actor, 'uptime.statuspage', what);
}

const pageWhere = (p: StatusPageConfig) => [p.domain, p.path].filter(Boolean).join(' and ') || 'no address yet';

export async function createStatusPage(actor: Actor, raw: unknown): Promise<StatusPageConfig> {
  load();
  if (statusPages().length >= 20) throw new HttpError(400, 'at most 20 status pages');
  const page = await applyStatusPage({ ...DEFAULT_STATUS_PAGE, id: newStatusPageId() }, raw, true);
  storeAndAnnounce(actor, [...statusPages(), page], `Added status page "${page.title}" (${page.enabled ? pageWhere(page) : 'off'}, ${page.monitors.length} check${page.monitors.length === 1 ? '' : 's'})`);
  return page;
}

export async function updateStatusPageById(actor: Actor, pageId: string, raw: unknown): Promise<StatusPageConfig> {
  load();
  const cur = statusPages().find((p) => p.id === pageId);
  if (!cur) throw new HttpError(404, 'status page not found');
  const next = await applyStatusPage(cur, raw, false);
  storeAndAnnounce(actor, statusPages().map((p) => (p.id === pageId ? next : p)), next.enabled ? `Status page "${next.title}" on (${pageWhere(next)}, ${next.monitors.length} check${next.monitors.length === 1 ? '' : 's'})` : `Status page "${next.title}" off`);
  return next;
}

export function deleteStatusPage(actor: Actor, pageId: string) {
  load();
  const cur = statusPages().find((p) => p.id === pageId);
  if (!cur) throw new HttpError(404, 'status page not found');
  storeAndAnnounce(actor, statusPages().filter((p) => p.id !== pageId), `Removed status page "${cur.title}"`);
}

/** 0.5.0's single-page API (GET/PUT /uptime/status-page): the first page. */
export function statusPageSettings() {
  load();
  const first = statusPages()[0];
  return first ? pageView(first, null) : { ...DEFAULT_STATUS_PAGE, id: null };
}
export async function updateStatusPage(actor: Actor, raw: unknown): Promise<StatusPageConfig> {
  const first = statusPages()[0];
  return first ? updateStatusPageById(actor, first.id, raw) : createStatusPage(actor, raw);
}

/** Is this domain a status page's? (ops.ts refuses it for services.) */
export function isStatusDomain(host: string): boolean {
  return isStatusPageDomain(host);
}
