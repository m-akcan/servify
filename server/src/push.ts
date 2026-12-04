/**
 * Push alerts on phones, without Google: UnifiedPush (https://unifiedpush.org).
 *
 * The Servify app registers with a distributor app on the phone (typically ntfy), gets an endpoint URL plus Web Push
 * keys, and hands them to Servify with its device token (PUT /api/push/device). Every notice that goes through
 * notify() is kept in an inbox (the `alerts` table) and POSTed to each phone that follows its event as an RFC 8291
 * Web Push message (aes128gcm, VAPID-signed per RFC 8292), so the push server only ever sees ciphertext.
 *
 * Phones without a distributor check every 15 minutes instead (Android's minimum for background work), with a
 * narrow per-phone "alerts key" (GET /api/push/feed): it can only read that phone's alerts, never act, so the app can
 * keep it outside the app lock. Phones in push mode run the same check as a catch-up (an endpoint the push server
 * dropped, a phone that was off), de-duplicated by alert id.
 *
 * A phone that is signed out (its device token deleted, from anywhere) goes silent at once: every delivery and every
 * feed read checks that the token still exists, and forgets the registration when it doesn't.
 *
 * Never logged or returned: the endpoint URL (it is the push topic's address), the phone's keys, the alerts key.
 */
import { createECDH, createHash, createPrivateKey, createPublicKey, generateKeyPairSync, hkdfSync, randomBytes, sign, createCipheriv, type KeyObject } from 'node:crypto';
import { db, kv, tokensTable, projects as projectsTable, services as servicesTable } from './db.ts';
import { seal, open as openSealed } from './crypto.ts';
import { config } from './config.ts';
import { getSettings, NOTIFY_EVENTS, NOTIFY_EVENT_LABELS, type NotifyEvent } from './settings.ts';
import { HttpError } from './util.ts';

// ───────────────────────────── inbox ─────────────────────────────

export type AlertLevel = 'info' | 'success' | 'error';

export type Alert = {
  id: number;
  ts: number;
  event: NotifyEvent | 'push.test';
  level: AlertLevel;
  title: string;
  message: string;
  projectId: string | null;
  serviceId: string | null;
  deploymentId: string | null;
  /** A test sent to one phone only (not in anyone else's list). */
  deviceId?: string | null;
};

/** What the app shows: the alert plus the names of what it is about (looked up when read, so renames show). */
export type AlertView = Alert & { projectName: string | null; projectSlug: string | null; serviceName: string | null };

const KEEP_ROWS = 1000;
const KEEP_MS = 30 * 86_400_000;
let inserts = 0;

type AlertInput = { event: Alert['event']; level: AlertLevel; title: string; message: string; projectId?: string | null; serviceId?: string | null; deploymentId?: string | null; deviceId?: string | null };

/** Keep a notice in the inbox (newest 1000, 30 days). Returns it with its id. */
export function recordAlert(n: AlertInput): Alert {
  const a: Omit<Alert, 'id'> = {
    ts: Date.now(),
    event: n.event,
    level: n.level,
    title: String(n.title).slice(0, 300),
    message: String(n.message ?? '').slice(0, 2000),
    projectId: n.projectId ?? null,
    serviceId: n.serviceId ?? null,
    deploymentId: n.deploymentId ?? null,
    deviceId: n.deviceId ?? null,
  };
  const r = db.prepare('INSERT INTO alerts (ts, device_id, data) VALUES (?, ?, ?)').run(a.ts, a.deviceId ?? null, JSON.stringify(a));
  if (++inserts % 50 === 1) {
    db.prepare('DELETE FROM alerts WHERE ts < ?').run(Date.now() - KEEP_MS);
    db.prepare('DELETE FROM alerts WHERE id <= (SELECT id FROM alerts ORDER BY id DESC LIMIT 1 OFFSET ?)').run(KEEP_ROWS);
  }
  return { id: Number(r.lastInsertRowid), ...a };
}

function rowToAlert(r: { id: number; data: string }): Alert {
  return { ...(JSON.parse(r.data) as Omit<Alert, 'id'>), id: Number(r.id) };
}

export function latestAlertId(): number {
  return Number((db.prepare('SELECT MAX(id) AS m FROM alerts').get() as { m: number | null }).m ?? 0);
}

function view(a: Alert): AlertView {
  const p = a.projectId ? projectsTable.get(a.projectId) : null;
  const s = a.serviceId ? servicesTable.get(a.serviceId) : null;
  return { ...a, projectName: p?.name ?? null, projectSlug: p?.slug ?? null, serviceName: s?.name ?? null };
}

/**
 * Newest first. `before`: older than this id (paging); `since`: newer than this id. `visible` decides per alert (the
 * caller's reach). Tests addressed to one phone are only listed for that phone.
 */
export function listAlerts(o: { before?: number; since?: number; limit?: number; deviceId?: string | null; visible: (a: Alert) => boolean }): AlertView[] {
  const limit = Math.min(Math.max(o.limit ?? 50, 1), 200);
  const out: AlertView[] = [];
  let cursor = o.before && o.before > 0 ? o.before : Number.MAX_SAFE_INTEGER;
  // Read in pages so filtering (reach, other phones' tests) still fills the list.
  for (let round = 0; round < 20 && out.length < limit; round++) {
    const rows = db.prepare('SELECT id, data FROM alerts WHERE id < ? AND id > ? ORDER BY id DESC LIMIT 200').all(cursor, o.since ?? 0) as { id: number; data: string }[];
    if (!rows.length) break;
    for (const r of rows) {
      const a = rowToAlert(r);
      cursor = a.id;
      if (a.deviceId && a.deviceId !== o.deviceId) continue;
      if (!o.visible(a)) continue;
      out.push(view(a));
      if (out.length >= limit) break;
    }
  }
  return out;
}

// ───────────────────────────── phones ─────────────────────────────

/** What a phone gets by default: problems, not every successful deploy (the same as a new channel). */
export const DEFAULT_PUSH_EVENTS: NotifyEvent[] = ['deploy.failed', 'service.crashed', 'job.failed', 'backup.failed', 'cert.failed', 'server.usage', 'auth.failed'];

type Sub = { endpoint: string; p256dh: string; auth: string };

type PushDevice = {
  /** The device token's id. */
  id: string;
  /** Sealed {endpoint, p256dh, auth}; missing in check-every-15-minutes mode (or after the push server dropped it). */
  sub?: string;
  /** The distributor app on the phone (its package name, e.g. io.heckel.ntfy), for display. */
  distributor?: string | null;
  events: NotifyEvent[];
  muted: boolean;
  createdAt: number;
  updatedAt: number;
  /** The push server answered 404/410: the endpoint is gone and was removed. */
  dropped?: { ts: number; reason: string } | null;
  /** The phone's last 15-minute check (GET /push/feed). */
  lastCheckAt?: number | null;
};

const hashKey = (k: string) => createHash('sha256').update(k).digest('hex');

function getDevice(id: string): PushDevice | null {
  const r = db.prepare('SELECT data FROM push_devices WHERE id = ?').get(id) as { data: string } | undefined;
  return r ? (JSON.parse(r.data) as PushDevice) : null;
}
function putDevice(d: PushDevice, keyHash?: string) {
  if (keyHash) db.prepare('INSERT INTO push_devices (id, key_hash, data, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET key_hash = excluded.key_hash, data = excluded.data').run(d.id, keyHash, JSON.stringify(d), d.createdAt);
  else db.prepare('UPDATE push_devices SET data = ? WHERE id = ?').run(JSON.stringify(d), d.id);
}
function allDevices(): PushDevice[] {
  return (db.prepare('SELECT data FROM push_devices').all() as { data: string }[]).map((r) => JSON.parse(r.data) as PushDevice);
}

/** A phone was signed out: stop pushing to it and forget its keys. */
export function forgetPushDevice(id: string) {
  db.prepare('DELETE FROM push_devices WHERE id = ?').run(id);
  const h = loadHealth();
  if (id in h) {
    delete h[id];
    saveHealth();
  }
}

/** The device token still exists (not signed out from the dashboard, the phone or "sign out everywhere"). */
function stillSignedIn(id: string): boolean {
  const ok = tokensTable.list().some((t) => t.id === id && t.kind === 'device');
  if (!ok) forgetPushDevice(id);
  return ok;
}

function openSub(d: PushDevice): Sub | null {
  if (!d.sub) return null;
  try {
    return JSON.parse(openSealed(d.sub)) as Sub;
  } catch {
    return null;
  }
}

const b64u = (b: Buffer) => b.toString('base64url');
function fromB64u(s: unknown, what: string): Buffer {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]+={0,2}$/.test(s)) throw new HttpError(400, `${what} must be base64url`);
  return Buffer.from(s.replace(/=+$/, ''), 'base64url');
}

function validSub(body: { endpoint?: unknown; p256dh?: unknown; auth?: unknown }): Sub {
  const endpoint = body.endpoint;
  if (typeof endpoint !== 'string' || endpoint.length > 2048) throw new HttpError(400, 'endpoint must be a URL');
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    throw new HttpError(400, 'endpoint must be a URL');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new HttpError(400, 'endpoint must be an http(s) URL');
  const key = fromB64u(body.p256dh, 'p256dh');
  if (key.length !== 65 || key[0] !== 4) throw new HttpError(400, 'p256dh must be an uncompressed P-256 public key');
  try {
    // A throwaway key: computeSecret throws for a point that is not on the curve.
    const t = createECDH('prime256v1');
    t.generateKeys();
    t.computeSecret(key);
  } catch {
    throw new HttpError(400, 'p256dh is not a valid P-256 public key');
  }
  const auth = fromB64u(body.auth, 'auth');
  if (auth.length !== 16) throw new HttpError(400, 'auth must be 16 bytes');
  return { endpoint, p256dh: b64u(key), auth: b64u(auth) };
}

function cleanEvents(v: unknown): NotifyEvent[] | null {
  if (v === undefined) return null;
  if (!Array.isArray(v)) throw new HttpError(400, 'events must be a list');
  const known = new Set<string>(NOTIFY_EVENTS);
  for (const e of v) if (typeof e !== 'string' || !known.has(e)) throw new HttpError(400, `unknown event: ${String(e)}`);
  return [...new Set(v as NotifyEvent[])];
}

/** The calling phone's device token id, or a clear refusal for anything else (dashboard, agent tokens). */
export function phoneOf(p: { actor: { type: string }; tokenId?: string }): string {
  const rec = p.tokenId ? tokensTable.list().find((t) => t.id === p.tokenId) : null;
  if (!rec || rec.kind !== 'device') throw new HttpError(400, 'push alerts are set up from the Servify app on a phone');
  return rec.id;
}

export type PushMode = 'off' | 'push' | 'poll';

/** What the app shows in its alert settings (never the endpoint or keys). */
export function devicePushState(id: string) {
  const d = getDevice(id);
  const mode: PushMode = !d ? 'off' : d.sub ? 'push' : 'poll';
  return {
    mode,
    distributor: d?.sub ? (d.distributor ?? null) : null,
    events: d?.events ?? DEFAULT_PUSH_EVENTS,
    muted: d?.muted ?? false,
    dropped: d?.dropped ?? null,
    lastCheckAt: d?.lastCheckAt ?? null,
    health: loadHealth()[id] ?? null,
    eventChoices: [...NOTIFY_EVENTS],
    eventLabels: NOTIFY_EVENT_LABELS,
    defaultEvents: DEFAULT_PUSH_EVENTS,
    vapidPublicKey: vapid().publicKey,
    latestId: latestAlertId(),
  };
}

/** The summary for Settings → Security → Signed-in devices. */
export function pushSummary(id: string) {
  const d = getDevice(id);
  if (!d) return { mode: 'off' as PushMode };
  const h = loadHealth()[id];
  return {
    mode: (d.sub ? 'push' : 'poll') as PushMode,
    distributor: d.sub ? (d.distributor ?? null) : null,
    events: d.events.length,
    muted: d.muted,
    dropped: d.dropped ?? null,
    lastCheckAt: d.lastCheckAt ?? null,
    health: h ? { ts: h.ts, ok: h.ok, problem: h.problem, fix: h.fix, failures: h.failures, lastOkTs: h.lastOkTs } : null,
  };
}

/**
 * Turn alerts on, update them, or hand over a new endpoint. With endpoint + p256dh + auth: instant push. With
 * `mode: 'poll'`: the endpoint is removed (no distributor any more), the phone checks every 15 minutes. `newAlertsKey`:
 * the phone has no alerts key (first time, or it lost it): a new one is made and returned once.
 */
export function setDevicePush(id: string, body: { endpoint?: unknown; p256dh?: unknown; auth?: unknown; distributor?: unknown; events?: unknown; muted?: unknown; mode?: unknown; newAlertsKey?: unknown }) {
  const prev = getDevice(id);
  const now = Date.now();
  const d: PushDevice = prev ?? { id, events: DEFAULT_PUSH_EVENTS, muted: false, createdAt: now, updatedAt: now };
  const events = cleanEvents(body.events);
  if (events) d.events = events;
  if (body.muted !== undefined) {
    if (typeof body.muted !== 'boolean') throw new HttpError(400, 'muted must be true or false');
    d.muted = body.muted;
  }
  if (body.endpoint !== undefined) {
    const sub = validSub(body);
    const before = openSub(d);
    if (!before || before.endpoint !== sub.endpoint || before.p256dh !== sub.p256dh || before.auth !== sub.auth) clearHealth(id);
    d.sub = seal(JSON.stringify(sub));
    d.dropped = null;
    d.distributor = typeof body.distributor === 'string' ? body.distributor.slice(0, 120) : null;
  } else if (body.mode === 'poll') {
    if (d.sub) clearHealth(id);
    delete d.sub;
    d.distributor = null;
  } else if (body.mode !== undefined && body.mode !== 'push') throw new HttpError(400, "mode must be 'poll' (or send an endpoint)");
  d.updatedAt = now;
  let alertsKey: string | undefined;
  if (!prev || body.newAlertsKey === true) {
    alertsKey = `sva_${randomBytes(32).toString('base64url')}`;
    putDevice(d, hashKey(alertsKey));
  } else putDevice(d);
  return { ...devicePushState(id), ...(alertsKey ? { alertsKey } : {}) };
}

// ───────────────────────────── the 15-minute check ─────────────────────────────

/**
 * GET /push/feed with the phone's alerts key: the alerts after `since` that this phone follows (none while muted),
 * oldest first, plus the newest id. Without `since`: just the newest id (where to start). Null: no such key, or the
 * phone was signed out.
 */
export function readFeed(alertsKey: string | undefined, since: number | null): { latestId: number; alerts: AlertView[] } | null {
  if (!alertsKey || alertsKey.length > 200) return null;
  const r = db.prepare('SELECT data FROM push_devices WHERE key_hash = ?').get(hashKey(alertsKey)) as { data: string } | undefined;
  if (!r) return null;
  const d = JSON.parse(r.data) as PushDevice;
  if (!stillSignedIn(d.id)) return null;
  d.lastCheckAt = Date.now();
  putDevice(d);
  const latestId = latestAlertId();
  if (since === null || since < 0) return { latestId, alerts: [] };
  // A phone that was off for days gets the newest 20, not hundreds of notifications.
  const alerts = listAlerts({ since, limit: 20, deviceId: d.id, visible: (a) => wants(d, a) }).reverse();
  return { latestId, alerts };
}

function wants(d: PushDevice, a: Alert): boolean {
  if (a.deviceId) return a.deviceId === d.id; // a test for this phone: always, even muted
  return !d.muted && d.events.includes(a.event as NotifyEvent);
}

// ───────────────────────────── delivery ─────────────────────────────

export type PushHealth = {
  ts: number;
  ok: boolean;
  problem: string | null;
  fix: string | null;
  /** HTTP status or error code, never the endpoint. */
  detail: string | null;
  failures: number;
  lastOkTs: number | null;
};

const HEALTH_KEY = 'push.health';
let health: Record<string, PushHealth> | null = null;
function loadHealth(): Record<string, PushHealth> {
  if (health) return health;
  try {
    health = JSON.parse(kv.get(HEALTH_KEY) ?? '{}') as Record<string, PushHealth>;
  } catch {
    health = {};
  }
  return health;
}
function saveHealth() {
  kv.set(HEALTH_KEY, JSON.stringify(health ?? {}));
}
function clearHealth(id: string) {
  const h = loadHealth();
  if (id in h) {
    delete h[id];
    saveHealth();
  }
}

class PushError extends Error {
  status?: number;
  code?: string;
  constructor(message: string, o: { status?: number; code?: string } = {}) {
    super(message);
    Object.assign(this, o);
  }
}

function explain(err: PushError, host: string): { problem: string; fix: string } {
  const s = err.status;
  if (s === 404 || s === 410)
    return {
      problem: 'The push server says this phone’s subscription is gone (it was removed in the distributor app, or the app was reinstalled).',
      fix: 'Servify stopped pushing to it; the phone checks for alerts every 15 minutes meanwhile. Open the Servify app on the phone to set up instant alerts again.',
    };
  if (s === 401 || s === 403) return { problem: `The push server ${host} refused Servify’s message (HTTP ${s}).`, fix: 'If your ntfy server requires sign-in for publishing, allow anonymous writes to UnifiedPush topics (up*), or use another distributor.' };
  if (s === 413) return { problem: 'The push server refused the message size.', fix: 'Raise the message size limit on your push server (alerts are at most 4 KB).' };
  if (s === 429) return { problem: `The push server ${host} is rate limiting Servify.`, fix: 'It recovers by itself. Pick fewer events for this phone if it keeps happening.' };
  if (s && s >= 500) return { problem: `The push server ${host} had a problem (HTTP ${s}).`, fix: 'It usually recovers by itself; the phone’s 15-minute check catches up meanwhile.' };
  if (s) return { problem: `The push server ${host} answered HTTP ${s}.`, fix: 'Open the Servify app on the phone and send a test alert.' };
  const m = `${err.code ?? ''} ${err.message}`;
  if (/ENOTFOUND|EAI_AGAIN/.test(m)) return { problem: `${host} could not be found (DNS).`, fix: 'Check that this machine can resolve names and reach the internet (or your own push server).' };
  if (/ECONNREFUSED/.test(m)) return { problem: `Nothing accepted the connection at ${host}.`, fix: 'Check that the push server is running and reachable from this machine.' };
  if (/timeout|timed out|ETIMEDOUT|TimeoutError/i.test(m)) return { problem: `${host} did not answer in time.`, fix: 'Check that this machine can reach it (firewall, proxy, network).' };
  return { problem: `${host} could not be reached.`, fix: 'Check that this machine has network access to the push server.' };
}

function record(id: string, err: PushError | null, host: string): PushHealth {
  const all = loadHealth();
  const prev = all[id];
  const now = Date.now();
  let next: PushHealth;
  if (!err) next = { ts: now, ok: true, problem: null, fix: null, detail: null, failures: 0, lastOkTs: now };
  else {
    const ex = explain(err, host);
    const detail = err.status ? `HTTP ${err.status}` : (err.code ?? err.name ?? 'error');
    next = { ts: now, ok: false, problem: ex.problem, fix: ex.fix, detail: String(detail).slice(0, 60), failures: (prev?.ok === false ? prev.failures : 0) + 1, lastOkTs: prev?.lastOkTs ?? null };
  }
  all[id] = next;
  saveHealth();
  return next;
}

/** Web Push message size limit (RFC 8030 push services must accept 4096 bytes of body). */
const MAX_BODY = 4096;
/** salt 16 + rs 4 + idlen 1 + key 65, the padding delimiter 1, the GCM tag 16. */
const OVERHEAD = 86 + 1 + 16;

/** The JSON the phone shows. The message is cut (at a character boundary) so the encrypted body fits in 4096 bytes. */
export function payloadFor(a: Alert): Buffer {
  const v = view(a);
  const base = { v: 1, id: a.id, ts: a.ts, event: a.event, level: a.level, title: a.title, message: '', projectId: a.projectId, serviceId: a.serviceId, deploymentId: a.deploymentId, projectName: v.projectName, serviceName: v.serviceName };
  const encode = (message: string, title = a.title) => Buffer.from(JSON.stringify({ ...base, title, message }), 'utf8');
  const fits = (b: Buffer) => b.length + OVERHEAD <= MAX_BODY;
  const whole = encode(a.message);
  if (fits(whole)) return whole;
  // The longest prefix (whole code points, so no broken surrogate pairs) that fits with an ellipsis.
  const chars = [...a.message];
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(encode(chars.slice(0, mid).join('') + '…'))) lo = mid;
    else hi = mid - 1;
  }
  const cut = encode(lo ? chars.slice(0, lo).join('') + '…' : '');
  return fits(cut) ? cut : encode('', [...a.title].slice(0, 100).join(''));
}

/** POST one encrypted message. Throws PushError with the status on failure. */
async function send(sub: Sub, payload: Buffer, urgency: 'high' | 'normal' | 'low') {
  const body = encrypt(payload, Buffer.from(sub.p256dh, 'base64url'), Buffer.from(sub.auth, 'base64url'));
  const headers: Record<string, string> = {
    'content-type': 'application/octet-stream',
    'content-encoding': 'aes128gcm',
    ttl: String(24 * 3600),
    urgency,
    'user-agent': `servify/${config.version}`,
  };
  try {
    const v = vapid();
    headers.authorization = `vapid t=${vapidJwt(new URL(sub.endpoint).origin)}, k=${v.publicKey}`;
  } catch {
    // Without VAPID: ntfy and most self-hosted push servers accept it.
  }
  let res: Response;
  try {
    res = await fetch(sub.endpoint, { method: 'POST', headers, body: new Uint8Array(body), signal: AbortSignal.timeout(10_000), redirect: 'error' });
  } catch (e) {
    const cause = (e as { cause?: { code?: string } }).cause;
    throw new PushError((e as Error).name === 'TimeoutError' ? 'timed out' : 'unreachable', { code: cause?.code ?? (e as Error).name });
  }
  await res.arrayBuffer().catch(() => null);
  if (!res.ok) throw new PushError(`HTTP ${res.status}`, { status: res.status });
}

const hostOf = (endpoint: string) => {
  try {
    return new URL(endpoint).host;
  } catch {
    return 'the push server';
  }
};

async function deliverTo(d: PushDevice, a: Alert): Promise<PushHealth | null> {
  const sub = openSub(d);
  if (!sub) return null;
  const host = hostOf(sub.endpoint);
  let err: PushError | null = null;
  try {
    await send(sub, payloadFor(a), a.level === 'error' ? 'high' : a.level === 'success' ? 'normal' : 'low');
  } catch (e) {
    err = e instanceof PushError ? e : new PushError(String((e as Error).message));
  }
  const h = record(d.id, err, host);
  if (err?.status === 404 || err?.status === 410) {
    // Gone for good: drop the endpoint (the phone falls back to its 15-minute check until the app registers again).
    const cur = getDevice(d.id);
    if (cur) {
      delete cur.sub;
      cur.distributor = null;
      cur.dropped = { ts: Date.now(), reason: `the push server answered HTTP ${err.status}` };
      putDevice(cur);
    }
    console.error(`[push] ${phoneName(d.id)}: the push server answered ${err.status}; endpoint removed`);
  } else if (err) console.error(`[push] ${phoneName(d.id)}: ${h.problem} (${h.detail})`);
  return h;
}

const phoneName = (id: string) => tokensTable.list().find((t) => t.id === id)?.name ?? id;

/** Push a fresh inbox alert to every phone that follows it. Fire-and-forget; never throws. */
export function pushAlert(a: Alert) {
  for (const d of allDevices()) {
    if (!d.sub || !wants(d, a)) continue;
    if (!stillSignedIn(d.id)) continue;
    void deliverTo(d, a).catch((e) => console.error('[push]', (e as Error).message));
  }
}

/**
 * A test alert for one phone: in its list (only its own) and pushed when it has an endpoint, whatever its events and
 * mute. Returns the phone's mode and, for push, the delivery result.
 */
export async function testDevice(id: string, from: 'phone' | 'dashboard') {
  if (!stillSignedIn(id)) throw new HttpError(404, 'no such device');
  const d = getDevice(id);
  if (!d) throw new HttpError(409, 'push alerts are off on that phone: turn them on in the Servify app (Settings → Alerts)');
  const a = recordAlert({
    event: 'push.test',
    level: 'info',
    title: 'Servify test alert',
    message: from === 'dashboard' ? 'Sent from the dashboard. Alerts reach this phone.' : 'If you can read this, alerts reach this phone.',
    deviceId: id,
  });
  const h = d.sub ? await deliverTo(d, a) : null;
  return { mode: (getDevice(id)?.sub ? 'push' : 'poll') as PushMode, sent: !!d.sub, health: h, alertId: a.id };
}

// ───────────────────────────── RFC 8291 (Web Push message encryption) ─────────────────────────────

/**
 * Encrypt `payload` for a phone's P-256 key and auth secret: aes128gcm (RFC 8188) in one record, rs 4096, with the
 * keying of RFC 8291 §3. `asPrivate`/`salt` only for the RFC's test vector; normally fresh for every message.
 */
export function encrypt(payload: Buffer, uaPublic: Buffer, authSecret: Buffer, test?: { asPrivate: Buffer; salt: Buffer }): Buffer {
  const ecdh = createECDH('prime256v1');
  if (test) ecdh.setPrivateKey(test.asPrivate);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(uaPublic);
  const salt = test?.salt ?? randomBytes(16);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'latin1'), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync('sha256', shared, authSecret, keyInfo, 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'latin1'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'latin1'), 12));
  const c = createCipheriv('aes-128-gcm', cek, nonce);
  const ct = Buffer.concat([c.update(Buffer.concat([payload, Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header.writeUInt8(asPublic.length, 20);
  return Buffer.concat([header, asPublic, ct]);
}

// ───────────────────────────── RFC 8292 (VAPID) ─────────────────────────────

const VAPID_KEY = 'push.vapid';
let vapidCache: { key: KeyObject; publicKey: string } | null = null;

/** This Servify's VAPID key pair (made once, the private key sealed in the database). */
export function vapid(): { key: KeyObject; publicKey: string } {
  if (vapidCache) return vapidCache;
  let pem: string | null = null;
  const stored = kv.get(VAPID_KEY);
  if (stored) {
    try {
      pem = openSealed(stored);
    } catch {
      pem = null;
    }
  }
  if (!pem) {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    kv.set(VAPID_KEY, seal(pem));
  }
  const key = createPrivateKey(pem);
  const jwk = createPublicKey(key).export({ format: 'jwk' }) as { x: string; y: string };
  const raw = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]);
  vapidCache = { key, publicKey: b64u(raw) };
  return vapidCache;
}

const jwtCache = new Map<string, { jwt: string; until: number }>();
function vapidJwt(audience: string): string {
  const hit = jwtCache.get(audience);
  if (hit && hit.until > Date.now()) return hit.jwt;
  const exp = Math.floor(Date.now() / 1000) + 12 * 3600;
  const dash = getSettings().dashboardUrl;
  const sub = dash && /^https:\/\//.test(dash) ? dash : 'mailto:servify@localhost';
  const enc = (o: unknown) => b64u(Buffer.from(JSON.stringify(o)));
  const unsigned = `${enc({ typ: 'JWT', alg: 'ES256' })}.${enc({ aud: audience, exp, sub })}`;
  const sig = sign('sha256', Buffer.from(unsigned), { key: vapid().key, dsaEncoding: 'ieee-p1363' });
  const jwt = `${unsigned}.${b64u(sig)}`;
  jwtCache.set(audience, { jwt, until: Date.now() + 6 * 3600_000 });
  return jwt;
}
