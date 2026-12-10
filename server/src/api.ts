import { Hono, type Context } from 'hono';
import * as volumeusage from './volumeusage.ts';
import * as members from './members.ts';
import * as gitstatus from './gitstatus.ts';
import * as dns from './dns.ts';
import { checkEnvFile, linkEnvFile, takeEnvFile, unlinkEnvFile } from './envfile.ts';
import { receiveUpload } from './uploads.ts';
import * as dbb from './dbbrowser.ts';
import { overview } from './overview.ts';
import { diskState } from './diskguard.ts';
import { streamSSE } from 'hono/streaming';
import { cors } from 'hono/cors';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { matchedRoutes } from 'hono/route';
import { ZodError } from 'zod';
import * as ops from './ops.ts';
import * as logsearch from './logsearch.ts';
import { bus, recordActivity } from './events.ts';
import {
  SESSION_COOKIE,
  isSetUp,
  setPassword,
  checkPassword,
  createSession,
  createMemberSession,
  destroySession,
  principalFor,
  createToken,
  normalizeTokenProjects,
  hostAllowed,
  originOk,
  checkPasswordAsync,
  sessionFresh,
  sessionFreshUntil,
  markReauthenticated,
  SESSION_TTL,
  SESSION_IDLE,
  REAUTH_WINDOW,
  APP_ORIGINS,
  type Principal,
} from './auth.ts';
import type { IncomingMessage } from 'node:http';
import { dashboardClient } from './proxy.ts';
import { passwordPolicy, passwordRefusal, setPasswordPolicy, usablePasskeys, relyingParty, rpAllowed, beforeAttempt, attemptFailed, attemptSucceeded, describePolicy, type Refusal, type FailureWhat } from './signin.ts';
import { loginOptions, verifyLogin, registrationOptions, verifyRegistration, listPasskeys, publicPasskey, cleanName, PasskeyError } from './passkeys.ts';
import { startPairing, pollPairing, listPairings, decidePairing, denyAllPairings } from './pairing.ts';
import { ipKey, Limiter } from './access.ts';
import { passkeysTable, sessionsTable, memberSessionsTable } from './db.ts';
import { tokensTable, deployments as deploymentsTable, services as servicesTable } from './db.ts';
import { HttpError } from './util.ts';
import { config } from './config.ts';
import { docker, dockerTarget } from './docker.ts';
import { autostartStatus, enableAutostart, disableAutostart } from './autostart.ts';
import { dockerForContainer, listServers, addServer, renameServer, setAllowedFolders, rotateServerToken, upgradeAgent, removeServer } from './nodes.ts';
import { readDeploymentLog } from './deployer.ts';
import type { BackupRecord, ServerEvent } from './types.ts';
import { Readable } from 'node:stream';
import { X509Certificate } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { replicasOf } from './engine.ts';
import { ensureAwake } from './sleep.ts';
import * as settings from './settings.ts';
import * as updater from './updater.ts';
import * as relocate from './relocate.ts';
import * as migrate from './migrate.ts';
import { testChannel, recentDeliveries } from './notify.ts';
import { channelHealth, isFailing as isChannelFailing } from './notifyhealth.ts';
import { recentHookDeliveries, deployHookToken } from './hooks.ts';
import { listRegistryLogins, upsertRegistryLogin, deleteRegistryLogin, testRegistryLogin } from './registryauth.ts';
import { listCertificates, retryCertificate, localCaPem } from './certs.ts';
import { restoreBackup, deleteBackup, openBackupStream, testRestore, publicBackup } from './backups.ts';
import { backupsTable } from './db.ts';
import { s3Test } from './s3.ts';
import { keySource, keyPath } from './crypto.ts';
import { scanReclaimable, reclaimItems } from './reclaim.ts';
import { listVolumes, createVolume, attachVolume, detachVolume, updateVolume, deleteVolume, unmanagedDockerVolumes, adoptVolume, shareVolume, removeMount } from './volumes.ts';
import { switchover, rebuildMember } from './pgcluster.ts';
import { planMove, moveServiceToProject } from './moveproject.ts';
import { environmentsOf, createEnvironment, setPreviews } from './envs.ts';
import { queryAccessLog, accessSummary, recentAccess, accessTotals } from './accesslog.ts';
import { listSpikes, serviceTrafficAlerts } from './spikes.ts';
import * as uptime from './uptime.ts';
import * as selfbackup from './selfbackup.ts';
import { ROUTE_POLICIES, type Policy, type TargetKind } from './policy.ts';
import { mobileAppInfo, mobileAppFile, openMobileApp, parseRange, refreshMobileApp } from './mobileapp.ts';
import { checkCall, isScoped, inReach, reachIds, eventFor, isUploadService } from './scopes.ts';
import { readFeed, listAlerts, latestAlertId, phoneOf, devicePushState, setDevicePush, forgetPushDevice, testDevice, pushSummary } from './push.ts';
import { listServiceFiles, getServiceFile, serviceFileBytes, setServiceFile, deleteServiceFile, type SetFileInput } from './files.ts';
import { drill, endDrill } from './drill.ts';

type Env = { Variables: { principal: Principal } };

/** Passkey challenges handed out per address (unauthenticated): 30 at once, one more every 2 s. */
const optionsLimiter = new Limiter(20_000);

/** Parse a JSON body; an empty or invalid body becomes a clean 400 (or {} when optional). */
async function jsonBody<T = any>(c: Context): Promise<T> {
  const text = await c.req.text();
  if (!text.trim()) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new HttpError(400, 'request body must be JSON');
  }
}

/**
 * Register the abort listener before any await: Hono never calls onAbort listeners added
 * after the client has already gone, which would leak subscriptions and Docker streams.
 */
/**
 * A team member's open streams end as soon as anything about them changes (role, projects, disabled, password,
 * removed): what a stream sends was decided when it opened. The dashboard reconnects with what they may see now.
 */
function endOnMemberChange(p: { memberId?: string }, stream: { abort: () => void; onAbort: (fn: () => void) => void }) {
  if (!p.memberId) return;
  const off = members.onMemberChange((id) => {
    if (id === p.memberId) stream.abort();
  });
  stream.onAbort(off);
}

function abortSignal(stream: { onAbort: (fn: () => void) => void }) {
  let aborted = false;
  let resolve!: () => void;
  const done = new Promise<void>((r) => (resolve = r));
  stream.onAbort(() => {
    aborted = true;
    resolve();
  });
  return { done, get aborted() { return aborted; } };
}

export const api = new Hono<Env>();

api.onError((err, c) => {
  // Throttled sign-ins and pairing requests: 429 with Retry-After (seconds).
  const retryAfter = (err as { retryAfter?: unknown }).retryAfter;
  if (typeof retryAfter === 'number') return c.json({ error: err.message, code: 'throttled', retryAfter }, 429, { 'retry-after': String(retryAfter), 'cache-control': 'no-store' });
  if (err instanceof HttpError) return c.json({ error: err.message, ...(err.code ? { code: err.code } : {}) }, err.status as any);
  if (err instanceof ZodError) {
    const msg = err.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ');
    return c.json({ error: msg }, 400);
  }
  console.error('[api]', err);
  return c.json({ error: (err as Error).message || 'internal error' }, 500);
});

// The mobile app calls the API from its WebView (http://localhost). It authenticates with a Bearer
// token, never cookies, so CORS is allowed for its origins only and without credentials. This runs
// first so the app can read error responses (like "host not allowed") and preflights skip auth.
api.use(
  '*',
  cors({
    origin: (origin) => (APP_ORIGINS.has(origin) ? origin : null),
    allowMethods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'],
    // X-Servify-App: the app's version (recorded for signed-in phones). Apps only send it to a Servify whose
    // /auth/status lists the 'app-version-header' feature: older ones would refuse the preflight.
    allowHeaders: ['Authorization', 'Content-Type', 'X-Servify-App'],
    maxAge: 600,
  }),
);

// Host / origin validation for everything under /api.
api.use('*', async (c, next) => {
  if (!hostAllowed(c.req.header('host'))) return c.json({ error: 'host not allowed' }, 403);
  const origin = c.req.header('origin');
  // Signing in from the app carries a password, not a cookie, so there is nothing to forge.
  const appSignIn = (c.req.path === '/api/auth/device' || c.req.path === '/api/auth/pair/start') && c.req.method === 'POST' && !!origin && APP_ORIGINS.has(origin);
  if (!appSignIn && !originOk(origin, c.req.header('host'), c.req.method, c.req.header('authorization'))) return c.json({ error: 'origin not allowed' }, 403);
  await next();
});

// ───────────────────────────── auth ─────────────────────────────

/** What the phone app may use on this Servify (it checks before relying on it). */
const APP_FEATURES = ['app-version-header', 'mobile-app', 'pairing', 'password-policy', 'passkeys', 'uptime', 'push-alerts', 'log-search'];

/** The visitor as the dashboard port sees it (through the router or directly; see proxy.ts dashboardClient). */
const clientOf = (c: Context) => dashboardClient((c.env as { incoming?: IncomingMessage } | undefined)?.incoming);
const rpOf = (c: Context) => relyingParty(c.req.header('host'), clientOf(c));

/** The session cookie: HttpOnly, SameSite=Strict, and Secure whenever the visitor came over HTTPS. */
function setSessionCookie(c: Context, s: { id: string; maxAge: number }) {
  setCookie(c, SESSION_COOKIE, s.id, { httpOnly: true, sameSite: 'Strict', path: '/', maxAge: s.maxAge, secure: clientOf(c).proto === 'https' });
}

function refuse(r: Refusal): never {
  throw new HttpError(r.status, r.message, r.code);
}

/**
 * One password attempt (dashboard, phone, confirming in Settings): the policy for this client first, then this
 * address's lock, then the global slow-down, then the hash. Failures and successes feed the per-address throttle.
 */
async function passwordAttempt(c: Context, password: unknown, what: FailureWhat): Promise<void> {
  const client = clientOf(c);
  const refusal = passwordRefusal(client);
  if (refusal) refuse(refusal);
  await beforeAttempt('password', client);
  if (typeof password !== 'string' || !password || !(await checkPasswordAsync(password))) {
    attemptFailed('password', what, client);
    throw new HttpError(401, 'wrong password');
  }
  attemptSucceeded('password', client);
}

/** One passkey assertion (sign-in or confirmation); passkey failures are throttled per address on their own. */
async function passkeyAttempt(c: Context, body: any) {
  const client = clientOf(c);
  const rp = rpOf(c);
  if (!rp.ok) throw new HttpError(400, rp.reason, 'passkeys_unavailable');
  await beforeAttempt('passkey', client);
  try {
    const rec = await verifyLogin(rp, body);
    attemptSucceeded('passkey', client);
    return rec;
  } catch (e) {
    // Unknown passkeys, bad signatures, wrong origins or hosts, replayed or expired challenges, counters going back.
    if (e instanceof PasskeyError) attemptFailed('passkey', 'passkey', client);
    throw e;
  }
}

api.get('/auth/status', (c) => {
  const p = principalFor({ cookie: getCookie(c, SESSION_COOKIE), bearer: bearer(c), app: c.req.header('x-servify-app') });
  const rp = rpOf(c);
  const refusal = config.authMode === 'none' ? null : passwordRefusal(clientOf(c));
  return c.json({
    app: 'servify',
    setUp: isSetUp(),
    authenticated: !!p,
    authMode: config.authMode,
    version: config.version,
    features: APP_FEATURES,
    /** Signed in as a team member (not the owner): who, and what they may do. */
    member: p?.memberId ? (() => {
      const m = members.memberById(p.memberId);
      return m ? { name: m.name, role: m.role, projects: m.projects } : null;
    })() : null,
    /** May this client sign in with the owner password (the password policy, for its address)? */
    passwordSignIn: refusal ? { allowed: false, code: refusal.code, reason: refusal.message } : { allowed: true },
    /** Can passkeys be used on the host this was asked on (HTTPS or localhost, a host name Servify answers on)? */
    passkeySignIn: config.authMode === 'none' ? { available: false, reason: 'sign-in is turned off (SERVIFY_AUTH=none)' } : rp.ok ? { available: true, rpId: rp.rpId } : { available: false, reason: rp.reason },
  });
});

api.post('/auth/setup', async (c) => {
  if (isSetUp()) throw new HttpError(409, 'already set up');
  const { password } = await jsonBody<{ password: string }>(c);
  setPassword(password);
  setSessionCookie(c, createSession());
  return c.json({ ok: true });
});

api.post('/auth/login', async (c) => {
  if (config.authMode === 'none') throw new HttpError(400, 'sign-in is turned off on this Servify (SERVIFY_AUTH=none)');
  const { password, user } = await jsonBody<{ password: string; user?: string }>(c);
  if (typeof user === 'string' && user.trim()) {
    // A team member (members.ts): same password policy and per-address throttle as the owner's password.
    const client = clientOf(c);
    const refusal = passwordRefusal(client);
    if (refusal) refuse(refusal);
    await beforeAttempt('password', client);
    const m = await members.memberSignIn(user, password);
    if (!m) {
      attemptFailed('password', 'password', client);
      throw new HttpError(401, 'wrong name or password');
    }
    attemptSucceeded('password', client);
    setSessionCookie(c, createMemberSession(m.id));
    return c.json({ ok: true, member: { name: m.name, role: m.role } });
  }
  await passwordAttempt(c, password, 'password');
  setSessionCookie(c, createSession());
  return c.json({ ok: true });
});

/** A team member changes their own password; their other sessions end, this one gets a new session. */
api.post('/auth/me/password', async (c) => {
  const sid = getCookie(c, SESSION_COOKIE);
  const p = principalFor({ cookie: sid });
  if (!p?.memberId) throw new HttpError(400, 'only team members change their password here (the owner uses `servify auth reset` or Settings → Security)');
  const { current, next } = await jsonBody<{ current?: string; next?: string }>(c);
  await beforeAttempt('password', clientOf(c));
  try {
    await members.changeOwnPassword(p.memberId, current, next);
  } catch (e) {
    if ((e as HttpError).status === 401) attemptFailed('password', 'confirm', clientOf(c));
    throw e;
  }
  setSessionCookie(c, createMemberSession(p.memberId));
  return c.json({ ok: true });
});

/** Sign in from the mobile app: the owner password buys a device token (shown once, revocable in Settings → Security). */
api.post('/auth/device', async (c) => {
  if (config.authMode === 'none') throw new HttpError(400, 'sign-in is turned off on this Servify (SERVIFY_AUTH=none); the app needs an owner password');
  if (!isSetUp()) throw new HttpError(409, 'this Servify has no owner password yet: open the dashboard once to set it');
  const { password, name } = await jsonBody<{ password: string; name?: string }>(c);
  await passwordAttempt(c, password, 'phone');
  const { token, record } = createToken(cleanName(name) || 'Phone', 'write', 'device');
  recordActivity({ type: 'user', name: 'you' }, 'device.signin', `Signed in on ${record.name}`);
  return c.json({ token, device: record }, 201);
});

/** A challenge for signing in (or confirming in Settings) with a passkey on this host. */
api.post('/auth/passkey/options', async (c) => {
  if (config.authMode === 'none') throw new HttpError(400, 'sign-in is turned off on this Servify (SERVIFY_AUTH=none)');
  const rp = rpOf(c);
  if (!rp.ok) throw new HttpError(400, rp.reason, 'passkeys_unavailable');
  const wait = optionsLimiter.take(ipKey(clientOf(c).ip), 30, 0.5);
  if (wait) return c.json({ error: 'too many passkey requests, slow down', code: 'throttled', retryAfter: wait }, 429, { 'retry-after': String(wait) });
  return c.json(await loginOptions(rp));
});

api.post('/auth/passkey/login', async (c) => {
  if (config.authMode === 'none') throw new HttpError(400, 'sign-in is turned off on this Servify (SERVIFY_AUTH=none)');
  const rec = await passkeyAttempt(c, await jsonBody(c));
  setSessionCookie(c, createSession());
  return c.json({ ok: true, passkey: publicPasskey(rec) });
});

api.post('/auth/logout', (c) => {
  destroySession(getCookie(c, SESSION_COOKIE));
  deleteCookie(c, SESSION_COOKIE, { path: '/', secure: clientOf(c).proto === 'https' });
  return c.json({ ok: true });
});

/**
 * Pairing a phone without the password: the app starts a request and shows the code, the owner approves it in the
 * dashboard (Settings → Security), the app's poll then receives a device token once. See pairing.ts and the README.
 */
api.post('/auth/pair/start', async (c) => {
  if (config.authMode === 'none') throw new HttpError(400, 'sign-in is turned off on this Servify (SERVIFY_AUTH=none)');
  if (!isSetUp()) throw new HttpError(409, 'this Servify has no owner password yet: open the dashboard once to set it');
  const { name } = await jsonBody<{ name?: string }>(c);
  return c.json(startPairing(clientOf(c).ip, name), 201);
});

api.get('/auth/pair/:pairingId', (c) => {
  const r = pollPairing(clientOf(c).ip, c.req.param('pairingId'));
  c.header('cache-control', 'no-store');
  return c.json(r.body, r.status as 200 | 404);
});

/**
 * The phone's 15-minute alert check (push.ts). It runs in the background, where the app lock keeps the device token
 * out of reach, so it signs in with the phone's alerts key instead: that key can read this phone's alerts and
 * nothing else. 401 when the key is unknown or the phone was signed out.
 */
api.get('/push/feed', (c) => {
  const since = c.req.query('since');
  const n = since === undefined || since === '' ? null : Number(since);
  const feed = readFeed(c.req.header('x-servify-alerts-key'), n !== null && Number.isFinite(n) ? Math.floor(n) : null);
  c.header('cache-control', 'no-store');
  if (!feed) return c.json({ error: 'unauthorized' }, 401);
  return c.json(feed);
});

function bearer(c: Context): string | undefined {
  const h = c.req.header('authorization');
  // Only the header: a token in the URL would end up in proxy logs and browser history.
  if (h?.startsWith('Bearer ')) return h.slice(7).trim();
  return undefined;
}

/**
 * The route that will answer this request (`METHOD /path` as registered, e.g. `GET /services/:id`) and its path
 * params, seen from a middleware. Null when nothing matches (a 404 follows).
 */
function handlerRoute(c: Context): { key: string; params: Record<string, string>; undecodable?: true } | null {
  // Routes of this router only: the dashboard's catch-all (main.ts) answers anything else, as it always did.
  const r = matchedRoutes(c).find((m) => m.method !== 'ALL' && /^\/api\//.test(m.path));
  if (!r) return null;
  const pattern = r.path.replace(/^\/api(?=\/)/, '');
  const pat = pattern.split('/');
  const got = c.req.path.replace(/^\/api(?=\/)/, '').split('/');
  const params: Record<string, string> = {};
  let undecodable = false;
  pat.forEach((seg, i) => {
    if (!seg.startsWith(':') || got[i] === undefined) return;
    try {
      params[seg.slice(1)] = decodeURIComponent(got[i]);
    } catch {
      // Malformed escapes: the handler might read this differently, so limited tokens are refused (below).
      params[seg.slice(1)] = got[i];
      undecodable = true;
    }
  });
  return { key: `${r.method} ${pattern}`, params, ...(undecodable ? { undecodable: true as const } : {}) };
}

/**
 * Everything below requires a principal, and every route is checked against its entry in policy.ts — in this one
 * place: the token's level, then (for tokens limited to some projects) that what the route names is in reach. Routes
 * without an entry are the owner's. Tokens for all projects are level-checked only, exactly as before.
 */
api.use('*', async (c, next) => {
  const p = principalFor({ cookie: getCookie(c, SESSION_COOKIE), bearer: bearer(c), app: c.req.header('x-servify-app') });
  if (!p) return c.json({ error: 'unauthorized' }, 401);
  c.set('principal', p);
  // As it always was: a read-only token changes nothing, whatever the path (even one that doesn't exist).
  if (p.scope === 'read' && p.actor.type !== 'user' && c.req.method !== 'GET') return c.json({ error: 'this token is read-only' }, 403);
  const route = handlerRoute(c);
  if (route?.undecodable && isScoped(p)) throw new HttpError(400, 'malformed path');
  if (route) {
    const policy: Policy | undefined = ROUTE_POLICIES[route.key];
    if (policy?.deprecated) {
      c.header('Deprecation', 'true');
      c.header('X-Servify-Deprecated', `since ${policy.deprecated.since}${policy.deprecated.use ? `; use ${policy.deprecated.use}` : ''}`);
    }
    const targets: [TargetKind, unknown][] = [];
    // The body is only read where the policy needs it (never on uploads, which stream it).
    const needBody = !!policy && ((isScoped(p) && !!policy.body) || (p.scope === 'deploy' && !!policy.noSkip && p.actor.type !== 'user'));
    const body: any = needBody ? await c.req.json().catch(() => ({})) : {};
    if (policy) {
      for (const [k, kind] of Object.entries(policy.params ?? {})) targets.push([kind, route.params[k]]);
      for (const [k, kind] of Object.entries(policy.body ?? {})) targets.push([kind, body?.[k]]);
      for (const [k, kind] of Object.entries(policy.query ?? {})) targets.push([kind, c.req.query(k)]);
    }
    checkCall(p, policy, targets, {
      method: c.req.method,
      skipSafetyBackup: body?.skipSafetyBackup,
      uploadTarget: () => !!route.params.id && isUploadService(p, route.params.id),
    });
  }
  await next();
});

/** The app signs itself out: its own device token stops working. */
api.delete('/auth/device', (c) => {
  const { tokenId } = c.get('principal');
  const rec = tokenId ? tokensTable.list().find((t) => t.id === tokenId) : null;
  if (!rec || rec.kind !== 'device') throw new HttpError(400, 'not signed in with a device token');
  tokensTable.delete(rec.id);
  forgetPushDevice(rec.id);
  recordActivity({ type: 'user', name: 'you' }, 'device.signout', `Signed out on ${rec.name}`);
  return c.json({ ok: true });
});

// ───────────────────────────── alerts on phones (push.ts) ─────────────────────────────

/** The alert inbox, newest first: every notice Servify sent (channels or not). Only what the caller reaches. */
api.get('/alerts', (c) => {
  const p = c.get('principal');
  const num = (k: string) => {
    const v = Number(c.req.query(k));
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined;
  };
  const alerts = listAlerts({ before: num('before'), since: num('since'), limit: num('limit'), deviceId: p.tokenId ?? null, visible: (a) => inReach(p, a.projectId) });
  return c.json({ alerts, latestId: latestAlertId() });
});
/** This phone's push alerts: mode (push / every 15 minutes / off), events, mute, last delivery. */
api.get('/push/device', (c) => c.json(devicePushState(phoneOf(c.get('principal')))));
api.put('/push/device', async (c) => {
  const id = phoneOf(c.get('principal'));
  const before = devicePushState(id).mode;
  const out = setDevicePush(id, await jsonBody(c));
  if (before !== out.mode) {
    const name = tokensTable.list().find((t) => t.id === id)?.name ?? 'a phone';
    recordActivity(actor(c), 'device.push', out.mode === 'push' ? `Instant alerts on ${name}` : `Alerts every 15 minutes on ${name}`);
  }
  return c.json(out);
});
api.delete('/push/device', (c) => {
  const id = phoneOf(c.get('principal'));
  forgetPushDevice(id);
  return c.json(devicePushState(id));
});
api.post('/push/device/test', async (c) => c.json(await testDevice(phoneOf(c.get('principal')), 'phone')));

// ───────────────────────────── sign-in methods (Settings → Security) ─────────────────────────────

/** Passkeys and the password policy are managed from a dashboard session — never an API token or the phone app. */
function ownerSession(c: Context<Env>): string {
  if (config.authMode === 'none') throw new HttpError(400, 'sign-in is turned off on this Servify (SERVIFY_AUTH=none)');
  const sid = getCookie(c, SESSION_COOKIE);
  if (bearer(c) || !sid || c.get('principal').actor.type !== 'user') throw new HttpError(403, 'sign-in methods can only be changed from the dashboard (signed in in a browser)');
  return sid;
}
/** …and only within a few minutes of signing in or confirming with the password or a passkey. */
function freshSession(c: Context<Env>): string {
  const sid = ownerSession(c);
  if (!sessionFresh(sid)) throw new HttpError(403, 'confirm it is you first: enter your password or use a passkey', 'reauth_required');
  return sid;
}
const you = { type: 'user', name: 'you' } as const;

api.get('/auth/security', (c) => {
  const sid = getCookie(c, SESSION_COOKIE);
  const rp = rpOf(c);
  const refusal = passwordRefusal(clientOf(c));
  return c.json({
    authMode: config.authMode,
    passwordPolicy: passwordPolicy(),
    passkeys: listPasskeys(),
    usablePasskeys: usablePasskeys().length,
    passkeySignIn: rp.ok ? { available: true, rpId: rp.rpId } : { available: false, reason: rp.reason },
    passwordSignIn: refusal ? { allowed: false, code: refusal.code, reason: refusal.message } : { allowed: true },
    session: { browser: !!sid && !bearer(c), freshUntil: sid && !bearer(c) ? sessionFreshUntil(sid) : null, reauthMinutes: REAUTH_WINDOW / 60_000, idleDays: SESSION_IDLE / 86_400_000, maxDays: SESSION_TTL / 86_400_000 },
    sessions: sessionsTable.count(),
    devices: tokensTable.list().filter((t) => t.kind === 'device').length,
    pendingPairings: listPairings().length,
  });
});

/** Confirm it is you (password or passkey): adding or removing passkeys and changing the policy for the next few minutes. */
api.post('/auth/reauth', async (c) => {
  const sid = ownerSession(c);
  const body = await jsonBody<{ password?: string; challengeId?: string; response?: unknown }>(c);
  if (body.response !== undefined) await passkeyAttempt(c, body);
  else await passwordAttempt(c, body.password, 'confirm');
  markReauthenticated(sid);
  return c.json({ ok: true, freshUntil: sessionFreshUntil(sid) });
});

api.post('/auth/passkeys/options', async (c) => {
  const sid = freshSession(c);
  const rp = rpOf(c);
  if (!rp.ok) throw new HttpError(400, rp.reason, 'passkeys_unavailable');
  return c.json(await registrationOptions(rp, sid));
});

api.post('/auth/passkeys', async (c) => {
  const sid = freshSession(c);
  const rp = rpOf(c);
  if (!rp.ok) throw new HttpError(400, rp.reason, 'passkeys_unavailable');
  const first = passkeysTable.all().length === 0;
  const rec = await verifyRegistration(rp, sid, await jsonBody(c));
  recordActivity(you, 'auth.passkey', `Added passkey ${rec.name} for ${rec.rpId}`);
  // The first passkey: the dashboard offers (pre-selected) to limit password sign-in to private networks. Nothing
  // changes until the owner says so.
  return c.json({ passkey: publicPasskey(rec), suggestPolicy: first && passwordPolicy() === 'everywhere' ? 'private' : null }, 201);
});

api.patch('/auth/passkeys/:id', async (c) => {
  ownerSession(c);
  const rec = passkeysTable.get(c.req.param('id'));
  if (!rec) throw new HttpError(404, 'passkey not found');
  const name = cleanName((await jsonBody<{ name?: string }>(c)).name);
  if (!name) throw new HttpError(400, 'name the passkey');
  passkeysTable.put({ ...rec, name });
  if (name !== rec.name) recordActivity(you, 'auth.passkey', `Renamed passkey ${rec.name} to ${name}`);
  return c.json(publicPasskey({ ...rec, name }));
});

api.delete('/auth/passkeys/:id', (c) => {
  freshSession(c);
  const rec = passkeysTable.get(c.req.param('id'));
  if (!rec) throw new HttpError(404, 'passkey not found');
  if (passwordPolicy() === 'off' && !usablePasskeys().some((p) => p.id !== rec.id)) throw new HttpError(409, 'this is your last passkey and password sign-in is off: turn password sign-in back on first, or add another passkey');
  passkeysTable.delete(rec.id);
  recordActivity(you, 'auth.passkey', `Removed passkey ${rec.name} (${rec.rpId})`);
  return c.json({ ok: true });
});

api.put('/auth/password-policy', async (c) => {
  freshSession(c);
  const { policy } = await jsonBody<{ policy?: string }>(c);
  const p = setPasswordPolicy(you, policy);
  return c.json({ passwordPolicy: p, description: describePolicy(p) });
});

/** End every dashboard session (this one too) and, with devices: true, sign out every phone. */
api.post('/auth/signout-all', async (c) => {
  const { devices } = await jsonBody<{ devices?: boolean }>(c);
  const n = sessionsTable.deleteAll();
  memberSessionsTable.deleteAll(); // team members too: this is the button for "someone may have a session"
  let d = 0;
  if (devices === true) {
    for (const t of tokensTable.list().filter((t) => t.kind === 'device')) {
      tokensTable.delete(t.id);
      d++;
    }
  }
  deleteCookie(c, SESSION_COOKIE, { path: '/', secure: clientOf(c).proto === 'https' });
  recordActivity(you, 'auth.signout', `Signed out everywhere: ${n} dashboard session${n === 1 ? '' : 's'}${devices === true ? ` and ${d} phone${d === 1 ? '' : 's'}` : ''}`);
  return c.json({ ok: true, sessions: n, devices: d });
});

api.get('/auth/pairings', (c) => c.json(listPairings()));
api.post('/auth/pairings/deny-all', (c) => c.json({ denied: denyAllPairings() }));
api.post('/auth/pairings/:id/approve', (c) => c.json(decidePairing(c.req.param('id'), true)));
api.post('/auth/pairings/:id/deny', (c) => c.json(decidePairing(c.req.param('id'), false)));

const actor = (c: Context<Env>) => c.get('principal').actor;
const view = (c: Context<Env>) => ({ revealSecrets: c.get('principal').scope === 'write' });
/** Secrets (resolved variables, data, deploy hook URLs) are for write tokens and the owner. */
function noSecrets(c: Context<Env>, what: string) {
  if (view(c).revealSecrets) return;
  throw new HttpError(403, `${c.get('principal').scope === 'deploy' ? 'deploy' : 'read-only'} tokens cannot ${what}`);
}
/** A deployment as the caller may see it: deploy tokens get its variables masked, like read tokens. */
const dep = (c: Context<Env>, d: Parameters<typeof ops.serializeDeployment>[0]) => ops.serializeDeployment(d, view(c));

// ───────────────────────────── system ─────────────────────────────

// Turn a recovery drill copy into the real Servify (the old machine is gone): backups, DNS and the rest start with the next start.
api.post('/system/drill/end', (c) => {
  ownerOnly(c);
  return c.json(endDrill(actor(c)));
});
api.get('/system', async (c) => {
  let dockerInfo: any = null;
  try {
    const info = await docker.info();
    dockerInfo = {
      ok: true,
      version: info.ServerVersion,
      os: info.OperatingSystem,
      cpus: info.NCPU,
      memGb: Math.round((info.MemTotal / 1024 ** 3) * 10) / 10,
      containers: info.ContainersRunning,
      endpoint: 'socketPath' in dockerTarget ? dockerTarget.socketPath : `${dockerTarget.host}:${dockerTarget.port}`,
    };
  } catch (e) {
    dockerInfo = { ok: false, error: (e as Error).message };
  }
  return c.json({
    version: config.version,
    docker: dockerInfo,
    proxy: { host: config.proxyHost, port: config.proxyPort, httpsPort: config.httpsPort, baseDomain: config.baseDomain },
    api: { host: config.host, port: config.port },
    dataDir: config.dataDir,
    masterKey: { source: keySource, path: keySource === 'env' ? null : keyPath },
    binPath: fileURLToPath(new URL('../bin/servify.mjs', import.meta.url)),
    authMode: config.authMode,
    /** Low disk space protection: the disks Servify writes to, their lines, and what is paused or refused. */
    disk: diskState(),
    /** A recovery drill copy (drill.ts): when it was restored and from where; null on a real Servify. */
    drill: drill(),
    actor: actor(c),
    scope: c.get('principal').scope,
  });
});

// ───────────────────────────── projects ─────────────────────────────

api.get('/projects', (c) => c.json(ops.listProjects().filter((p) => inReach(c.get('principal'), p.id))));
api.post('/projects', async (c) => c.json(ops.createProject(actor(c), await jsonBody(c)), 201));
api.get('/map', (c) => c.json(ops.mapSnapshot((id) => inReach(c.get('principal'), id))));
api.get('/projects/:id', (c) => c.json(ops.projectSnapshot(c.req.param('id'), view(c))));
api.patch('/projects/:id', async (c) => c.json(ops.updateProject(actor(c), c.req.param('id'), await jsonBody(c))));
api.delete('/projects/:id', async (c) => {
  await ops.deleteProject(actor(c), c.req.param('id'));
  return c.json({ ok: true });
});
api.get('/projects/:id/export', (c) => {
  const spec = ops.exportProject(c.req.param('id'), { secrets: c.req.query('secrets') === '1' && view(c).revealSecrets });
  return c.json(spec, 200, { 'content-disposition': `attachment; filename="${spec.name.replace(/[^a-z0-9-_]/gi, '_')}.servify.json"` });
});
api.post('/projects/import', async (c) => {
  const body = await jsonBody<{ spec: ops.ProjectSpec; deploy?: boolean; name?: string }>(c);
  return c.json(await ops.importProject(actor(c), body.spec, { deploy: body.deploy, name: body.name }), 201);
});
api.post('/projects/import-compose', async (c) => {
  const body = await jsonBody<{ yaml: string; env?: string; basePath?: string; name?: string; deploy?: boolean; dryRun?: boolean; adoptVolumes?: boolean }>(c);
  if (!body.yaml?.trim()) throw new HttpError(400, 'paste the contents of your docker-compose.yml');
  if (body.dryRun) {
    const plan = ops.planComposeImport(body);
    if (!body.adoptVolumes) return c.json(plan);
    ops.requireOwner(actor(c), 'Taking over existing Docker volumes');
    return c.json({ ...plan, adopt: await ops.adoptPlan(plan) });
  }
  return c.json(await ops.importCompose(actor(c), body), 201);
});
api.get('/projects/:id/volumes', (c) => c.json(listVolumes(ops.getProjectOrThrow(c.req.param('id')).id)));
api.post('/projects/:id/volumes', async (c) => c.json(await createVolume(actor(c), ops.getProjectOrThrow(c.req.param('id')).id, await jsonBody(c)), 201));
api.patch('/volumes/:id', async (c) => c.json(updateVolume(actor(c), c.req.param('id'), await jsonBody(c))));
api.post('/volumes/:id/attach', async (c) => {
  const { serviceId, mountPath } = await jsonBody<{ serviceId: string; mountPath: string }>(c);
  return c.json(await attachVolume(actor(c), c.req.param('id'), serviceId, mountPath));
});
api.post('/volumes/:id/detach', async (c) => c.json(await detachVolume(actor(c), c.req.param('id'))));
// Deleting the data needs a recent backup of it, or takes one first (409 with code "safety_backup" when it can't);
// ?skipSafetyBackup=1 deletes without one.
api.delete('/volumes/:id', async (c) => {
  const r = await deleteVolume(actor(c), c.req.param('id'), { keepData: c.req.query('keepData') === '1', skipSafetyBackup: c.req.query('skipSafetyBackup') === '1' });
  return c.json({ ok: true, ...r });
});
// Existing Docker volumes Servify doesn't manage yet (owner only: they may hold any app's data).
api.get('/servers/:id/docker-volumes', async (c) => {
  ops.requireOwner(actor(c), 'Listing other Docker volumes');
  const id = c.req.param('id');
  return c.json(await unmanagedDockerVolumes(id === 'local' ? null : id));
});
// Reclaim space: what Servify left behind that nothing uses (owner only; the delete re-checks every item).
api.get('/reclaim', async (c) => {
  ops.requireOwner(actor(c), 'Reclaiming space');
  return c.json(await scanReclaimable());
});
api.post('/reclaim/delete', async (c) => {
  ops.requireOwner(actor(c), 'Reclaiming space');
  const body = await jsonBody<{ keys: string[]; skipSafetyBackup?: boolean }>(c);
  return c.json(await reclaimItems(actor(c), body.keys, { skipSafetyBackup: body.skipSafetyBackup === true }));
});
// Bring existing Docker containers into Servify (migrate.ts): list and plan are read-only; migrating is the owner's.
api.get('/migrate/containers', async (c) => c.json(await migrate.listOutsideContainers({ size: c.req.query('size') === '1', server: c.req.query('server') ?? null })));
api.post('/migrate/plan', async (c) => c.json(await migrate.planMigration(await jsonBody(c), { reveal: actor(c).type === 'user' })));
api.post('/migrate', async (c) => c.json(await migrate.startMigration(actor(c), await jsonBody(c)), 202));
api.get('/migrate/runs', (c) => c.json(migrate.listMigrations()));
api.get('/migrate/runs/:id', (c) => c.json(migrate.getMigration(c.req.param('id'))));
api.post('/migrate/runs/:id/remove-old', async (c) => c.json(await migrate.removeOldContainers(actor(c), c.req.param('id'))));
api.post('/projects/:id/volumes/adopt', async (c) => {
  ops.requireOwner(actor(c), 'Taking over an existing Docker volume');
  return c.json(await adoptVolume(actor(c), ops.getProjectOrThrow(c.req.param('id')).id, await jsonBody(c)), 201);
});
api.post('/volumes/:id/share', async (c) => {
  const { serviceId, mountPath, writable } = await jsonBody<{ serviceId: string; mountPath: string; writable?: boolean }>(c);
  return c.json(await shareVolume(actor(c), c.req.param('id'), serviceId, mountPath, { writable: writable === true }));
});
api.post('/services/:id/unmount', async (c) => {
  const { mountPath } = await jsonBody<{ mountPath: string }>(c);
  return c.json(await removeMount(actor(c), ops.getServiceOrThrow(c.req.param('id')).id, mountPath));
});
api.get('/projects/:id/environments', (c) => c.json(environmentsOf(c.req.param('id'))));
api.post('/projects/:id/environments', async (c) => {
  const body = await jsonBody<{ name: string; branch?: string; deploy?: boolean }>(c);
  return c.json(await createEnvironment(actor(c), c.req.param('id'), body), 201);
});
api.patch('/projects/:id/previews', async (c) => {
  const { enabled } = await jsonBody<{ enabled: boolean }>(c);
  return c.json(setPreviews(actor(c), c.req.param('id'), !!enabled));
});
api.post('/projects/:id/demo', async (c) => c.json(await ops.seedDemo(actor(c), c.req.param('id'))));
api.get('/projects/:id/activity', (c) => {
  const p = ops.getProjectOrThrow(c.req.param('id'));
  return c.json(ops.listActivity({ projectId: p.id, limit: Number(c.req.query('limit') ?? 100) }));
});

// ───────────────────────────── services ─────────────────────────────

api.post('/projects/:id/services', async (c) => c.json(await ops.createService(actor(c), c.req.param('id'), await jsonBody(c)), 201));
api.get('/services/:id', (c) => c.json(ops.serializeService(ops.getServiceOrThrow(c.req.param('id')), view(c))));
api.patch('/services/:id', async (c) => c.json(await ops.updateService(actor(c), c.req.param('id'), await jsonBody(c))));
api.delete('/services/:id', async (c) => {
  // Volumes stay (as detached volumes) unless the caller asks for their data to go: ?deleteVolumes=1.
  // ?keepVolumes=1 from older clients still means keep, and wins if both are sent. Deleting them needs a recent
  // backup (or takes one first); ?skipSafetyBackup=1 goes without — it never deletes volumes by itself.
  await ops.deleteService(actor(c), c.req.param('id'), {
    deleteVolumes: c.req.query('deleteVolumes') === '1' && c.req.query('keepVolumes') !== '1',
    skipSafetyBackup: c.req.query('skipSafetyBackup') === '1',
  });
  return c.json({ ok: true });
});
api.post('/services/:id/duplicate', async (c) => c.json(await ops.duplicateService(actor(c), c.req.param('id')), 201));
// skipSafetyBackup: a new image on a service with data starts without the safety backup it would otherwise need.
api.post('/services/:id/deploy', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  ops.assertCanBuild(c.req.param('id'));
  return c.json(dep(c, ops.deployService(actor(c), c.req.param('id'), undefined, { useCachedImage: body?.useCachedImage === true, skipSafetyBackup: body?.skipSafetyBackup === true })));
});
api.post('/services/:id/restart', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  return c.json(dep(c, ops.restartService(actor(c), c.req.param('id'), { skipSafetyBackup: body?.skipSafetyBackup === true })));
});
api.post('/services/:id/stop', async (c) => c.json(await ops.stopService(actor(c), c.req.param('id'))));
api.post('/services/:id/start', (c) => c.json(ops.startService(actor(c), c.req.param('id'))));
api.post('/services/:id/scale', async (c) => {
  const { replicas } = await jsonBody<{ replicas: number }>(c);
  return c.json(await ops.scaleService(actor(c), c.req.param('id'), Number(replicas)));
});
api.post('/services/:id/rollback', async (c) => {
  const { deploymentId, skipSafetyBackup } = await jsonBody<{ deploymentId: string; skipSafetyBackup?: boolean }>(c);
  return c.json(dep(c, ops.rollbackService(actor(c), c.req.param('id'), deploymentId, { skipSafetyBackup: skipSafetyBackup === true })));
});
api.put('/services/:id/variables', async (c) => {
  const body = await jsonBody<{ variables: Record<string, string>; replace?: boolean; secretKeys?: string[] }>(c);
  return c.json(ops.setVariables(actor(c), c.req.param('id'), body.variables ?? {}, { replace: body.replace, secretKeys: body.secretKeys }));
});
api.put('/services/:id/env-file', async (c) => {
  const body = await jsonBody<{ path?: string; mode?: string; redeploy?: boolean }>(c);
  return c.json(ops.serializeService(await linkEnvFile(actor(c), c.req.param('id'), body ?? {})));
});
api.delete('/services/:id/env-file', (c) => c.json(ops.serializeService(unlinkEnvFile(actor(c), c.req.param('id')))));
api.post('/services/:id/env-file/check', async (c) => {
  const id = c.req.param('id');
  ops.getServiceOrThrow(id);
  await checkEnvFile(id);
  return c.json(ops.serializeService(ops.getServiceOrThrow(id), view(c)));
});
api.post('/services/:id/env-file/apply', async (c) => c.json(ops.serializeService(await takeEnvFile(actor(c), c.req.param('id')), view(c))));
api.delete('/services/:id/variables/:key', (c) => c.json(ops.deleteVariable(actor(c), c.req.param('id'), c.req.param('key'))));
api.get('/services/:id/variables/resolved', (c) => {
  // Resolution can pull secrets from other services (e.g. a Postgres password inside DATABASE_URL),
  // so read-only tokens never see resolved values.
  noSecrets(c, 'view resolved variables');
  return c.json(ops.previewVariables(c.req.param('id')));
});
// Config files (files.ts): placed into every container of the service before it starts. Contents are secrets:
// only write tokens and the owner see them (masked for read and deploy tokens); the path goes in ?path=.
api.get('/services/:id/files', (c) => c.json(listServiceFiles(ops.getServiceOrThrow(c.req.param('id')))));
api.get('/services/:id/files/content', (c) => c.json(getServiceFile(ops.getServiceOrThrow(c.req.param('id')), c.req.query('path'), view(c).revealSecrets)));
api.get('/services/:id/files/download', (c) => {
  noSecrets(c, 'download config files');
  const svc = ops.getServiceOrThrow(c.req.param('id'));
  const { meta, data } = serviceFileBytes(svc, c.req.query('path'));
  const name = (meta.path.split('/').pop() || 'file').replace(/[^\w.-]/g, '_');
  return new Response(new Uint8Array(data), { headers: { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${name}"`, 'cache-control': 'no-store' } });
});
api.put('/services/:id/files', async (c) => c.json(setServiceFile(actor(c), ops.getServiceOrThrow(c.req.param('id')), await jsonBody<SetFileInput>(c))));
api.delete('/services/:id/files', (c) => c.json(deleteServiceFile(actor(c), ops.getServiceOrThrow(c.req.param('id')), c.req.query('path'))));
api.get('/services/:id/deployments', (c) => c.json(ops.listDeployments(c.req.param('id'), Number(c.req.query('limit') ?? 30), view(c))));
api.get('/services/:id/metrics', (c) =>
  c.json(ops.serviceMetrics(c.req.param('id'), Math.max(10, Math.min(7 * 86400, Number(c.req.query('seconds') ?? 300))))),
);
api.get('/services/:id/logs', async (c) => {
  const num = (k: string) => (c.req.query(k) ? Number(c.req.query(k)) : undefined);
  return c.json(
    await ops.serviceLogs(c.req.param('id'), {
      tail: num('tail') ?? 300,
      since: num('since'),
      until: num('until'),
      search: c.req.query('search') || undefined,
      deploymentId: c.req.query('deployment') || undefined,
    }),
  );
});
/** A time filter: epoch milliseconds, or anything Date.parse understands (ISO 8601). */
function timeParam(v: string | undefined, name: string): number | undefined {
  if (!v) return undefined;
  const n = /^\d+$/.test(v) ? Number(v) : Date.parse(v);
  if (!Number.isFinite(n)) throw new HttpError(400, `${name} must be epoch milliseconds or an ISO date`);
  return n;
}
// Router access log (no IPs: a daily-salted visitor key). Read-only tokens may read it.
api.get('/services/:id/access-log', (c) => {
  const q = (k: string) => c.req.query(k) || undefined;
  const bot = q('bot');
  return c.json(
    queryAccessLog(ops.getServiceOrThrow(c.req.param('id')).id, {
      since: timeParam(q('since'), 'since'),
      until: timeParam(q('until'), 'until'),
      path: q('path'),
      status: q('status'),
      q: q('q'),
      bot: bot === undefined ? undefined : bot === 'true' || bot === '1',
      visitor: q('visitor'),
      limit: q('limit') ? Number(q('limit')) : undefined,
      before: q('before'),
    }),
  );
});
api.get('/services/:id/access-log/summary', (c) =>
  c.json(accessSummary(ops.getServiceOrThrow(c.req.param('id')).id, c.req.query('day') || undefined, Number(c.req.query('top') ?? 20) || 20)),
);
// The traffic board: newest requests across all services, and per-service totals. Read-only tokens may read them;
// tokens limited to some projects see their services only.
const reachServices = (c: Context<Env>): Set<string> | null => {
  const ids = reachIds(c.get('principal'));
  if (!ids) return null;
  return new Set(servicesTable.all().filter((s) => ids.has(s.projectId)).map((s) => s.id));
};
api.get('/access-log/recent', (c) => {
  const after = c.req.query('after');
  return c.json(recentAccess(after ? Number(after) : undefined, Number(c.req.query('limit') ?? 50) || 50, reachServices(c)));
});
api.get('/access-log/totals', (c) => {
  const t = accessTotals(Number(c.req.query('hours') ?? 24) || 24);
  const only = reachServices(c);
  return c.json(only ? { ...t, services: Object.fromEntries(Object.entries(t.services).filter(([sid]) => only.has(sid))) } : t);
});
// Error-spike alerts (spikes.ts): spikes across services (the traffic board, the phone app) and per service.
api.get('/traffic/spikes', (c) => {
  const since = timeParam(c.req.query('since') || undefined, 'since');
  return c.json({ spikes: listSpikes({ only: reachServices(c), since, limit: Number(c.req.query('limit') ?? 50) || 50 }) });
});
api.get('/services/:id/traffic-alerts', (c) => c.json(serviceTrafficAlerts(ops.getServiceOrThrow(c.req.param('id')), Number(c.req.query('limit') ?? 30) || 30)));
// Uptime checks (uptime.ts). Reads: tokens see the monitors of projects they reach (custom monitors without a service
// are instance-wide: tokens for all projects only). Changes: the owner and write tokens for all projects.
api.get('/uptime/monitors', (c) => c.json(uptime.listMonitors(reachIds(c.get('principal')))));
api.get('/uptime/monitor', (c) => {
  const id = c.req.query('id');
  if (!id) throw new HttpError(400, 'which monitor? pass ?id=');
  return c.json(uptime.monitorDetail(id, reachIds(c.get('principal')), c.req.query('range') || '24h'));
});
api.get('/uptime/incidents', (c) => c.json(uptime.listIncidents(reachIds(c.get('principal')), c.req.query('monitor') || undefined, Number(c.req.query('limit') ?? 50) || 50)));
api.post('/uptime/monitors', async (c) => c.json(uptime.publicMonitor(uptime.createMonitor(actor(c), await jsonBody(c))), 201));
api.patch('/uptime/monitors/:id', async (c) => c.json(uptime.publicMonitor(uptime.updateMonitor(actor(c), c.req.param('id'), await jsonBody(c)))));
api.delete('/uptime/monitors/:id', (c) => {
  uptime.deleteMonitor(actor(c), c.req.param('id'));
  return c.json({ ok: true });
});
api.post('/uptime/monitors/:id/check', async (c) => c.json(await uptime.checkNow(c.req.param('id'))));
api.get('/uptime/status-page', (c) => c.json(uptime.statusPageSettings()));
api.put('/uptime/status-page', async (c) => c.json(await uptime.updateStatusPage(actor(c), await jsonBody(c))));
// Several status pages (e.g. one per product). The single-page routes above act on the first one.
api.get('/uptime/status-pages', (c) => c.json(uptime.listStatusPages(reachIds(c.get('principal')))));
api.post('/uptime/status-pages', async (c) => c.json(await uptime.createStatusPage(actor(c), await jsonBody(c)), 201));
api.patch('/uptime/status-pages/:id', async (c) => c.json(await uptime.updateStatusPageById(actor(c), c.req.param('id'), await jsonBody(c))));
api.delete('/uptime/status-pages/:id', (c) => {
  uptime.deleteStatusPage(actor(c), c.req.param('id'));
  return c.json({ ok: true });
});
api.get('/services/:id/uptime', (c) => c.json(uptime.serviceUptime(ops.getServiceOrThrow(c.req.param('id')).id)));
api.get('/services/:id/volumes/:name/download', async (c) => {
  noSecrets(c, 'download volume data');
  const svc = ops.getServiceOrThrow(c.req.param('id'));
  const vol = svc.volumes.find((v) => v.name === c.req.param('name'));
  if (!vol) throw new HttpError(404, 'volume not found');
  if (svc.sleeping && !(await ensureAwake(svc.id, 'a data download'))) throw new HttpError(409, 'the service was asleep and couldn’t be woken up');
  const rep = replicasOf(svc.id).find((r) => r.dockerState === 'running');
  if (!rep) throw new HttpError(409, 'start the service to download its data');
  const res = await dockerForContainer(rep.containerId).archive(rep.containerId, vol.mountPath);
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  return new Response(Readable.toWeb(res) as ReadableStream, {
    headers: {
      'content-type': 'application/x-tar',
      'content-disposition': `attachment; filename="${svc.slug}-${vol.name}-${stamp}.tar"`,
    },
  });
});
api.get('/services/:id/backups', (c) => c.json(ops.serviceBackups(c.req.param('id'), Number(c.req.query('limit') ?? 50))));
// Waits for the backup and returns its record (status succeeded or failed). wait: false answers 202 once it has
// started — { started: true, backup } with the running record — or with the error if it can't start at all.
api.post('/services/:id/backups', async (c) => {
  const body = await jsonBody<{ destinationId?: string; wait?: boolean }>(c);
  const svc = ops.getServiceOrThrow(c.req.param('id'));
  const t0 = Date.now();
  const job = ops.backupNow(actor(c), svc.id, body.destinationId);
  if (body.wait !== false) return c.json(await job, 201);
  const settled: { done?: BackupRecord; error?: unknown; failed?: boolean } = {};
  job.then(
    (done) => (settled.done = done),
    (error) => Object.assign(settled, { error, failed: true }),
  );
  for (let i = 0; i < 30; i++) {
    if (settled.failed) throw settled.error;
    if (settled.done) return c.json(settled.done, 201);
    const started = backupsTable.all(`WHERE service_id = ? AND json_extract(data, '$.status') = 'running'`, svc.id).find((b) => b.createdAt >= t0);
    if (started) return c.json({ started: true, backup: started }, 202);
    await new Promise((r) => setTimeout(r, 100));
  }
  return c.json({ started: true, backup: null }, 202); // queued behind another backup or restore of the service
});
api.get('/backups/:id', (c) => {
  const b = backupsTable.get(c.req.param('id'));
  if (!b) throw new HttpError(404, 'backup not found');
  return c.json(publicBackup(b));
});
api.post('/backups/:id/restore', (c) => c.json(restoreBackup(actor(c), c.req.param('id')), 202));
// Test restore: the archive read end to end, then restored into a scratch volume / throwaway database (never the live
// one). In the background (202; the result lands on the backup's `test`), or ?wait=1 for the updated backup record.
api.post('/backups/:id/test', async (c) => {
  if (c.req.query('wait') === '1') return c.json(await testRestore(actor(c), c.req.param('id'), { wait: true }));
  return c.json(testRestore(actor(c), c.req.param('id')), 202);
});
api.delete('/backups/:id', async (c) => {
  await deleteBackup(actor(c), c.req.param('id'));
  return c.json({ ok: true });
});
api.get('/backups/:id/download', async (c) => {
  noSecrets(c, 'download backups');
  const b = backupsTable.get(c.req.param('id'));
  if (!b || b.status !== 'succeeded' || !b.key) throw new HttpError(404, 'backup not found');
  const stream = await openBackupStream(b);
  return new Response(Readable.toWeb(stream) as ReadableStream, {
    headers: { 'content-type': 'application/gzip', 'content-disposition': `attachment; filename="${b.key.split('/').pop()}"` },
  });
});
// ─── servers ───
api.get('/servers', (c) => c.json(listServers()));
api.get('/overview', async (c) => c.json(await overview()));
// Adding, re-keying, upgrading and removing servers hands out (or takes away) control over machines: owner only.
const serverOwner = (c: Context<Env>) => ops.requireOwner(actor(c), 'Managing servers');
api.post('/servers', async (c) => {
  serverOwner(c);
  const { name } = await jsonBody<{ name: string }>(c);
  return c.json(await addServer(actor(c), name ?? ''), 201);
});
api.patch('/servers/:id', async (c) => {
  serverOwner(c);
  const { name } = await jsonBody<{ name: string }>(c);
  return c.json(renameServer(actor(c), c.req.param('id'), name ?? ''));
});
api.put('/servers/:id/folders', async (c) => {
  serverOwner(c);
  const body = await c.req.json().catch(() => ({}));
  return c.json(setAllowedFolders(actor(c), c.req.param('id'), body?.folders));
});
api.post('/servers/:id/token', async (c) => {
  serverOwner(c);
  return c.json(await rotateServerToken(actor(c), c.req.param('id')));
});
api.post('/servers/:id/agent/upgrade', async (c) => {
  serverOwner(c);
  return c.json(await upgradeAgent(actor(c), c.req.param('id')));
});
api.delete('/servers/:id', async (c) => {
  serverOwner(c);
  await removeServer(actor(c), c.req.param('id'));
  return c.json({ ok: true });
});
api.post('/services/:id/upload', async (c) => {
  const svc = ops.getServiceOrThrow(c.req.param('id'));
  if (!c.req.raw.body) throw new HttpError(400, 'send the folder as a gzipped tar');
  const h = (k: string) => {
    const v = c.req.header(k);
    try {
      return v ? decodeURIComponent(v) : null;
    } catch {
      return v ?? null;
    }
  };
  const { Readable } = await import('node:stream');
  const r = await receiveUpload(actor(c), svc, Readable.fromWeb(c.req.raw.body as any), { label: h('x-servify-label'), commitSha: h('x-servify-commit'), commitMessage: h('x-servify-message'), deploy: c.req.query('deploy') !== '0' });
  return c.json({ source: r.source, deployment: r.deployment ? dep(c, r.deployment) : null, skipped: r.skipped }, 201);
});
api.post('/services/:id/image-check', async (c) => c.json(await ops.checkServiceImage(c.req.param('id'))));
api.post('/services/:id/add-connected', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  return c.json(await ops.addAndConnect(actor(c), c.req.param('id'), { templateId: body?.templateId, x: typeof body?.x === 'number' ? body.x : undefined, y: typeof body?.y === 'number' ? body.y : undefined }), 201);
});
api.post('/services/:id/track-image', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  return c.json(await ops.trackServiceImage(actor(c), c.req.param('id'), body?.image, { allowMoved: body?.allowMoved === true }));
});
api.post('/services/:id/update-image', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  return c.json(dep(c, await ops.updateServiceImage(actor(c), c.req.param('id'), typeof body?.tag === 'string' ? body.tag : null, { skipSafetyBackup: body?.skipSafetyBackup === true })), 202);
});
// Move to another project. dryRun: what it would do (blockers, references that break, the restart), `project` optional
// (a project still to be created). Broken references are refused unless force; `name` moves it under another name.
api.post('/services/:id/move-project', async (c) => {
  const { project, dryRun, force, name } = await jsonBody<{ project?: string; dryRun?: boolean; force?: boolean; name?: string }>(c);
  if (name !== undefined && (typeof name !== 'string' || name.trim().length > 64)) throw new HttpError(400, 'name must be a string of at most 64 characters');
  if (dryRun === true) return c.json(planMove(c.req.param('id'), project || null, { name }));
  return c.json(moveServiceToProject(actor(c), c.req.param('id'), project ?? '', { force: force === true, name }).service);
});
api.post('/services/:id/move', async (c) => {
  const { server, withData } = await jsonBody<{ server: string; withData?: boolean }>(c);
  return c.json(await ops.moveService(actor(c), c.req.param('id'), server ?? '', { withData: withData === true }));
});
// Moving with data (relocate.ts): what it would take, forgetting a finished move's outcome, the copy left behind.
api.get('/services/:id/move-plan', async (c) => c.json(await relocate.movePlan(ops.getServiceOrThrow(c.req.param('id')), ops.resolveServer(c.req.query('server') ?? ''))));
api.delete('/services/:id/move', (c) => c.json(ops.serializeService(relocate.dismissMove(ops.getServiceOrThrow(c.req.param('id'))))));
api.post('/volumes/:id/discard-move-copy', async (c) => c.json(await relocate.discardMoveCopy(actor(c), c.req.param('id'))));
api.post('/volumes/:id/keep-move-copy', (c) => c.json(relocate.keepMoveCopy(actor(c), c.req.param('id'))));

api.post('/services/:id/cluster/switchover', async (c) => {
  const { to } = await jsonBody<{ to?: number }>(c);
  return c.json(await switchover(actor(c), ops.getServiceOrThrow(c.req.param('id')).id, to));
});
api.post('/services/:id/cluster/rebuild', async (c) => {
  const { index } = await jsonBody<{ index: number }>(c);
  await rebuildMember(actor(c), ops.getServiceOrThrow(c.req.param('id')).id, Number(index));
  return c.json({ ok: true }, 202);
});
api.post('/services/:id/run', async (c) => {
  const svc = ops.getServiceOrThrow(c.req.param('id'));
  const run = await ops.runServiceJob(actor(c), svc.id);
  return c.json(run, 202);
});
api.get('/services/:id/runs', (c) => c.json(ops.serviceRuns(c.req.param('id'), Number(c.req.query('limit') ?? 30))));
const dbView = (c: Context<Env>) => {
  noSecrets(c, 'read database contents');
};
api.get('/services/:id/db', async (c) => {
  dbView(c);
  return c.json(await dbb.databases(c.req.param('id')));
});
api.get('/services/:id/db/tables', async (c) => {
  dbView(c);
  return c.json(await dbb.tables(c.req.param('id'), c.req.query('db') || null));
});
api.get('/services/:id/db/rows', async (c) => {
  dbView(c);
  const q = c.req.query();
  return c.json(await dbb.rows(c.req.param('id'), { db: q.db || null, schema: q.schema || null, table: q.table ?? '', limit: Number(q.limit ?? 100), offset: Number(q.offset ?? 0), order: q.order || null, dir: q.dir || null }));
});
api.post('/services/:id/db/query', async (c) => {
  const { sql, db, write } = await jsonBody<{ sql: string; db?: string | null; write?: boolean }>(c);
  const svc = ops.getServiceOrThrow(c.req.param('id'));
  recordActivity(actor(c), 'service.exec', `Ran ${write ? 'a' : 'a read-only'} query in ${svc.name}${db ? `/${db}` : ''}: ${String(sql ?? '').replace(/\s+/g, ' ').slice(0, 80)}`, svc.projectId, svc.id);
  return c.json(await dbb.query(svc.id, String(sql ?? ''), { db: db ?? null, write: !!write }));
});
api.post('/services/:id/exec', async (c) => {
  // command: a string (run by /bin/sh -c) or an argv array (passed as is: `servify exec -- sh -c 'echo "a b"'`).
  const { command, replica } = await jsonBody<{ command: string | string[]; replica?: number }>(c);
  return c.json(await ops.execInService(actor(c), c.req.param('id'), command, replica));
});

api.post('/services/:id/loadtest', async (c) => {
  const { rps, seconds } = await jsonBody<{ rps?: number; seconds?: number }>(c);
  return c.json(ops.loadTest(actor(c), c.req.param('id'), rps ?? 30, seconds ?? 30));
});
api.delete('/services/:id/loadtest', (c) => c.json(ops.stopLoadTest(ops.getServiceOrThrow(c.req.param('id')).id)));

api.get('/services/:id/logs/stream', (c) => {
  const svc = ops.getServiceOrThrow(c.req.param('id'));
  return streamSSE(c, async (stream) => {
    endOnMemberChange(c.get('principal'), stream);
    const sig = abortSignal(stream);
    const backlog = await ops.serviceLogs(svc.id, { tail: Number(c.req.query('tail') ?? 300) });
    if (sig.aborted) return;
    await stream.writeSSE({ event: 'backlog', data: JSON.stringify(backlog) });
    const queue: ops.LogLine[] = [];
    let flushTimer: NodeJS.Timeout | null = null;
    const flush = () => {
      flushTimer = null;
      if (!queue.length) return;
      const batch = queue.splice(0, queue.length);
      void stream.writeSSE({ event: 'lines', data: JSON.stringify(batch) });
    };
    const stop = ops.followServiceLogs(svc.id, (l) => {
      queue.push(l);
      if (!flushTimer) flushTimer = setTimeout(flush, 80);
    });
    const ping = setInterval(() => void stream.writeSSE({ event: 'ping', data: '' }), 15000);
    await sig.done;
    clearInterval(ping);
    stop();
  });
});

// ───────────────────────────── search across all logs ─────────────────────────────

/** The filters shared by search, its live stream and the MCP tool, from query params. */
function logSearchQuery(c: Context<Env>): logsearch.SearchQuery {
  const list = (k: string) => (c.req.query(k) ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const stream = c.req.query('stream') || undefined;
  if (stream && stream !== 'stdout' && stream !== 'stderr') throw new HttpError(400, 'stream must be stdout or stderr');
  const levels = list('level');
  if (levels.some((l) => l !== 'error' && l !== 'warn')) throw new HttpError(400, 'level must be error, warn or both (error,warn)');
  return {
    q: c.req.query('q') ?? '',
    regex: /^(1|true|yes)$/i.test(c.req.query('regex') ?? ''),
    services: logsearch.searchScope(c.get('principal'), { projects: list('projects'), services: list('services') }),
    stream: stream as 'stdout' | 'stderr' | undefined,
    levels: levels as logsearch.Level[],
    since: timeParam(c.req.query('since'), 'since'),
    until: timeParam(c.req.query('until'), 'until'),
  };
}
api.get('/logs/search', async (c) => {
  const before = c.req.query('before');
  return c.json(await logsearch.searchLogs(logSearchQuery(c), { before: before ? Number(before) : undefined, limit: Number(c.req.query('limit') ?? 100) || 100 }));
});
api.get('/logs/search/stream', (c) => {
  const query = logSearchQuery(c);
  const p = c.get('principal');
  return streamSSE(c, async (stream) => {
    endOnMemberChange(c.get('principal'), stream);
    const sig = abortSignal(stream);
    const queue: logsearch.Hit[] = [];
    let flushTimer: NodeJS.Timeout | null = null;
    const flush = () => {
      flushTimer = null;
      if (!queue.length) return;
      // A flood (a query that matches everything) is cut to the newest lines rather than buffered without end.
      const batch = queue.splice(0, queue.length).slice(-500);
      void stream.writeSSE({ event: 'hits', data: JSON.stringify(batch) });
    };
    const stop = logsearch.followSearch(query, (sid) => inReach(p, logsearch.projectOfService(sid)), (h) => {
      queue.push(h);
      if (!flushTimer) flushTimer = setTimeout(flush, 150);
    });
    await stream.writeSSE({ event: 'ready', data: '' });
    const ping = setInterval(() => void stream.writeSSE({ event: 'ping', data: '' }), 15000);
    await sig.done;
    clearInterval(ping);
    if (flushTimer) clearTimeout(flushTimer);
    stop();
  });
});
api.get('/logs/context', (c) => {
  const p = c.get('principal');
  const num = (k: string) => (c.req.query(k) ? Number(c.req.query(k)) : undefined);
  const id = num('id');
  const service = c.req.query('service');
  if (id == null && !(service && num('ts') != null)) throw new HttpError(400, 'id, or service and ts, is required');
  return c.json(
    logsearch.logContext(
      { id, serviceId: service ? ops.getServiceOrThrow(service).id : undefined, ts: num('ts'), stream: c.req.query('stream') || undefined, replica: num('replica'), text: c.req.query('text')?.slice(0, 8200) },
      { before: num('before'), after: num('after') },
      (sid) => inReach(p, logsearch.projectOfService(sid)),
    ),
  );
});

// ───────────────────────────── deployments ─────────────────────────────

api.get('/deployments/:id', (c) => {
  const d = deploymentsTable.get(c.req.param('id'));
  if (!d) throw new HttpError(404, 'deployment not found');
  return c.json(ops.serializeDeployment(d, view(c)));
});
api.get('/deployments/:id/logs', (c) => c.json(ops.deploymentLogs(c.req.param('id'))));
api.post('/deployments/:id/cancel', (c) => c.json(dep(c, ops.cancelDeployment(actor(c), c.req.param('id')))));
api.get('/deployments/:id/logs/stream', (c) => {
  const depId = c.req.param('id');
  return streamSSE(c, async (stream) => {
    endOnMemberChange(c.get('principal'), stream);
    const sig = abortSignal(stream);
    const lines = readDeploymentLog(depId).map((l) => {
      const sp = l.indexOf(' ');
      return { ts: Number(l.slice(0, sp)), text: l.slice(sp + 1) };
    });
    await stream.writeSSE({ event: 'backlog', data: JSON.stringify(lines) });
    const unsub = bus.subscribe((ev) => {
      if (ev.type === 'deployment.log' && ev.deploymentId === depId) void stream.writeSSE({ event: 'line', data: JSON.stringify({ ts: ev.ts, text: ev.line }) });
      if (ev.type === 'deployment.updated' && ev.deployment.id === depId) void stream.writeSSE({ event: 'status', data: ev.deployment.status });
    });
    const ping = setInterval(() => void stream.writeSSE({ event: 'ping', data: '' }), 15000);
    await sig.done;
    clearInterval(ping);
    unsub();
  });
});

// ───────────────────────────── realtime events ─────────────────────────────

api.get('/events', (c) => {
  const projectId = c.req.query('project');
  const v = view(c);
  const p = c.get('principal');
  return streamSSE(c, async (stream) => {
    endOnMemberChange(c.get('principal'), stream);
    const sig = abortSignal(stream);
    await stream.writeSSE({ event: 'message', data: JSON.stringify({ type: 'hello', version: config.version } satisfies ServerEvent) });
    const unsub = bus.subscribe((raw) => {
      // Tokens limited to some projects get those projects' events only.
      const ev = eventFor(p, raw);
      if (!ev) return;
      // Phone sign-in requests: the owner's dashboard only (tokens never hear of them).
      if (ev.type === 'auth.pairing' && p.actor.type !== 'user') return;
      if (projectId) {
        if (ev.type === 'service.updated' && ev.service.projectId !== projectId) return;
        if (ev.type === 'deployment.updated' && ev.deployment.projectId !== projectId) return;
        if (ev.type === 'replicas' && ev.projectId !== projectId) return;
        if (ev.type === 'service.sleep' && ev.projectId !== projectId) return;
        if (ev.type === 'deployment.log') return; // per-deployment stream handles these
      }
      let payload: unknown = ev;
      if (ev.type === 'service.updated') payload = { ...ev, service: ops.serializeService(ev.service, v) };
      if (ev.type === 'deployment.updated') payload = { ...ev, deployment: ops.serializeDeployment(ev.deployment, v) };
      if (ev.type === 'project.updated') payload = { ...ev, project: ops.publicProject(ev.project, v) };
      void stream.writeSSE({ event: 'message', data: JSON.stringify(payload) });
    });
    const ping = setInterval(() => void stream.writeSSE({ event: 'ping', data: '' }), 15000);
    await sig.done;
    clearInterval(ping);
    unsub();
  });
});

api.get('/activity', (c) => c.json(ops.listActivity({ limit: Number(c.req.query('limit') ?? 100), projectIds: reachIds(c.get('principal')) })));
api.get('/templates', (c) => c.json(ops.listTemplates()));

// ───────────────────────────── instance settings ─────────────────────────────

const isOwner = (c: Context<Env>) => c.get('principal').actor.type === 'user';
function ownerOnly(c: Context<Env>) {
  if (!isOwner(c)) throw new HttpError(403, 'only the owner can change instance settings');
}

api.get('/settings', (c) => c.json(settings.publicSettings(isOwner(c))));
// Servify's own updates (owner only). Checked in the background every 6 hours unless turned off; installed only on request.
api.get('/system/update', (c) => {
  ownerOnly(c);
  return c.json(updater.updateStatus());
});
api.put('/system/update/settings', async (c) => {
  ownerOnly(c);
  const body = await c.req.json().catch(() => ({}));
  return c.json(updater.setAutoCheck(actor(c), body?.autoCheck !== false));
});
api.post('/system/update/check', async (c) => {
  ownerOnly(c);
  return c.json(await updater.checkForUpdate());
});
api.post('/system/update', async (c) => {
  ownerOnly(c);
  const body = await c.req.json().catch(() => ({}));
  return c.json(await updater.installUpdate(actor(c), typeof body?.version === 'string' ? body.version : null), 202);
});
// ─── start at login ───
api.get('/settings/autostart', (c) => c.json(autostartStatus()));
api.put('/settings/autostart', async (c) => {
  ownerOnly(c);
  const { enabled } = await jsonBody<{ enabled: boolean }>(c);
  try {
    // Takes effect at the next login: this Servify keeps running either way and never stops itself.
    const st = enabled ? enableAutostart() : disableAutostart();
    recordActivity(actor(c), 'settings.autostart', enabled ? 'Servify starts at login' : 'Servify no longer starts at login');
    return c.json(st);
  } catch (e) {
    throw new HttpError(400, (e as Error).message);
  }
});
api.patch('/settings/general', async (c) => {
  ownerOnly(c);
  const body = await jsonBody<{ dashboardDomain?: string | null }>(c);
  // With password sign-in off, passkeys are the only way in: don't move the domain out from under the last of them.
  if (body.dashboardDomain !== undefined && passwordPolicy() === 'off') {
    const next = String(body.dashboardDomain ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/:].*$/, '').replace(/\.$/, '') || null;
    const current = settings.getSettings().dashboardDomain;
    const left = usablePasskeys().filter((p) => p.rpId !== current || p.rpId === next);
    if (next !== current && !left.length) throw new HttpError(409, `password sign-in is off and every passkey belongs to ${current}: add a passkey for another host (e.g. localhost) or turn password sign-in back on first`);
  }
  settings.updateGeneral(actor(c), body);
  return c.json(settings.publicSettings(true));
});
api.patch('/settings/alerts', async (c) => {
  ownerOnly(c);
  settings.updateAlerts(actor(c), await jsonBody(c));
  return c.json(settings.publicSettings(true));
});
api.patch('/settings/traffic-alerts', async (c) => {
  ownerOnly(c);
  settings.updateTrafficAlerts(actor(c), await jsonBody(c));
  return c.json(settings.publicSettings(true));
});
api.patch('/settings/disk', async (c) => {
  ownerOnly(c);
  settings.updateDisk(actor(c), await jsonBody(c));
  return c.json(settings.publicSettings(true));
});
api.patch('/settings/https', async (c) => {
  ownerOnly(c);
  settings.updateHttps(actor(c), await jsonBody(c));
  return c.json(settings.publicSettings(true));
});
api.post('/settings/notifications/channels', async (c) => {
  ownerOnly(c);
  return c.json(await settings.upsertChannel(actor(c), await jsonBody(c)), 201);
});
api.get('/settings/notifications/health', (c) => {
  // Per channel: the last result and failures in a row. The plain-language problem only for the owner.
  // `failing`: enabled and failed several times in a row (a switched-off channel isn't expected to deliver).
  const all = channelHealth();
  const owner = isOwner(c);
  const out: Record<string, unknown> = {};
  for (const ch of settings.getSettings().notifications.channels) {
    const h = all[ch.id];
    if (!h) continue;
    const failing = ch.enabled && isChannelFailing(h);
    out[ch.id] = owner ? { ...h, failing } : { ts: h.ts, ok: h.ok, failures: h.failures, failing };
  }
  return c.json(out);
});
api.delete('/settings/notifications/channels/:id', (c) => {
  ownerOnly(c);
  settings.deleteChannel(actor(c), c.req.param('id'));
  return c.json({ ok: true });
});
api.post('/settings/notifications/channels/:id/test', async (c) => {
  ownerOnly(c);
  return c.json(await testChannel(c.req.param('id')));
});
api.get('/settings/notifications/deliveries', (c) => {
  ownerOnly(c); // answers of the notification services, which can quote what was sent to them
  return c.json(recentDeliveries(c.req.query('channel') || undefined));
});
api.post('/settings/backups/destinations', async (c) => {
  ownerOnly(c);
  return c.json(settings.upsertDestination(actor(c), await jsonBody(c)), 201);
});
api.post('/settings/backups/destinations/:id/test', async (c) => {
  ownerOnly(c);
  const d = settings.destinationById(c.req.param('id'));
  if (!d) throw new HttpError(404, 'destination not found');
  try {
    if (d.type === 's3') await s3Test(d);
    else {
      const { mkdirSync, writeFileSync, unlinkSync } = await import('node:fs');
      mkdirSync(d.path!, { recursive: true });
      const p = `${d.path}/.servify-write-test`;
      writeFileSync(p, 'ok');
      unlinkSync(p);
    }
    return c.json({ ok: true });
  } catch (e) {
    return c.json({ ok: false, error: (e as Error).message });
  }
});
api.delete('/settings/backups/destinations/:id', (c) => {
  ownerOnly(c);
  settings.deleteDestination(actor(c), c.req.param('id'));
  return c.json({ ok: true });
});
// Registry logins (private images, e.g. ghcr.io): the token is write-only, never returned.
api.get('/settings/registries', (c) => {
  ownerOnly(c);
  return c.json(listRegistryLogins());
});
api.post('/settings/registries', async (c) => {
  ownerOnly(c);
  return c.json(upsertRegistryLogin(actor(c), await jsonBody(c)), 201);
});
api.delete('/settings/registries/:id', (c) => {
  ownerOnly(c);
  deleteRegistryLogin(actor(c), c.req.param('id'));
  return c.json({ ok: true });
});
api.post('/settings/registries/:id/test', async (c) => {
  ownerOnly(c);
  return c.json(await testRegistryLogin(c.req.param('id')));
});
// Servify's own backup (selfbackup.ts) and the recovery after a restore: owner only.
api.get('/volumes/:id/usage', (c) => c.json(volumeusage.volumeUsage(c.req.param('id'), Number(c.req.query('days') ?? 7))));
api.get('/settings/volume-growth', (c) => c.json(volumeusage.growthSettings()));
api.put('/settings/volume-growth', async (c) => c.json(volumeusage.updateGrowthSettings(actor(c), (await jsonBody(c)) ?? {})));
api.get('/members', (c) => c.json(members.listMembers()));
api.post('/members', async (c) => c.json(members.createMember(actor(c), (await jsonBody(c)) ?? {}), 201));
api.patch('/members/:id', async (c) => c.json(members.updateMember(actor(c), c.req.param('id'), (await jsonBody(c)) ?? {})));
api.post('/members/:id/password', (c) => c.json(members.resetMemberPassword(actor(c), c.req.param('id'))));
api.delete('/members/:id', (c) => c.json(members.deleteMember(actor(c), c.req.param('id'))));
api.get('/settings/github', (c) => c.json(gitstatus.publicGitHub()));
api.put('/settings/github', async (c) => c.json(gitstatus.updateGitHub(actor(c), (await jsonBody(c)) ?? {})));
api.get('/settings/dns', (c) => c.json(dns.publicDns()));
api.put('/settings/dns', async (c) => c.json(await dns.updateDns(actor(c), await jsonBody(c))));
api.post('/settings/dns/take-over', async (c) => c.json(await dns.takeOverDns(actor(c), ((await jsonBody(c)) as { hosts?: unknown } | null)?.hosts)));
api.post('/settings/dns/sync', async (c) => {
  await dns.syncDns();
  return c.json(dns.publicDns());
});
api.get('/settings/self-backup', (c) => c.json(selfbackup.selfBackupStatus()));
api.put('/settings/self-backup', async (c) => c.json(selfbackup.updateSelfBackup(actor(c), await jsonBody(c))));
api.post('/settings/self-backup/key', (c) => c.json(selfbackup.createRecoveryKey(actor(c))));
api.post('/settings/self-backup/run', (c) => c.json(selfbackup.startSelfBackup(actor(c)), 202));
api.get('/recovery', (c) => c.json(selfbackup.recoveryStatus()));
api.post('/recovery/run', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  return c.json(await selfbackup.runRecovery(actor(c), Array.isArray(body?.services) ? body.services : undefined), 202);
});
api.post('/recovery/dismiss', (c) => c.json(selfbackup.dismissRecovery(actor(c))));
api.get('/settings/webhooks/deliveries', (c) => {
  ownerOnly(c);
  return c.json(recentHookDeliveries());
});
api.get('/services/:id/deploy-hook', (c) => {
  noSecrets(c, 'view deploy hooks');
  const svc = ops.getServiceOrThrow(c.req.param('id'));
  return c.json({ path: `/_servify/hooks/deploy/${svc.id}/${deployHookToken(svc.id)}` });
});
api.get('/certs', (c) => c.json(listCertificates()));
api.post('/certs/:host/retry', async (c) => {
  ownerOnly(c);
  await retryCertificate(c.req.param('host').toLowerCase());
  return c.json({ ok: true }, 202);
});
api.get('/certs/local-ca.pem', async (c) =>
  c.body(await localCaPem(), 200, { 'content-type': 'application/x-pem-file', 'content-disposition': 'attachment; filename="servify-local-ca.pem"' }),
);
// The local CA and its SHA-256 fingerprint (what the phone app pins and shows to compare).
api.get('/certs/local-ca', async (c) => {
  const pem = await localCaPem();
  return c.json({ pem, fingerprint256: new X509Certificate(pem).fingerprint256 });
});
api.post('/settings/webhooks/rotate', (c) => {
  ownerOnly(c);
  return c.json({ secret: settings.rotateWebhookSecret(actor(c)) });
});

// ───────────────────────────── phone app ─────────────────────────────

/** The Android app this Servify mirrored from its signed release (mobileapp.ts), for its phones to update from. */
api.get('/mobile/app', (c) => c.json(mobileAppInfo()));
api.get('/mobile/app.apk', (c) => {
  const f = mobileAppFile();
  if (!f) throw new HttpError(409, mobileAppInfo().reason ?? 'no phone app is available', 'no_app');
  const range = parseRange(c.req.header('range'), f.size);
  const headers: Record<string, string> = {
    'content-type': 'application/vnd.android.package-archive',
    'content-disposition': `attachment; filename="servify-android-${f.versionName.replace(/[^0-9A-Za-z.+-]/g, '')}.apk"`,
    'accept-ranges': 'bytes',
    etag: `"${f.sha256}"`,
    'x-content-type-options': 'nosniff',
    'cache-control': 'private, no-cache',
  };
  if (range === 'invalid') return c.body(null, 416, { ...headers, 'content-range': `bytes */${f.size}` });
  if (range && c.req.header('if-range') && c.req.header('if-range') !== headers.etag) {
    // A resumed download of another file: send all of it.
    return new Response(Readable.toWeb(openMobileApp(f.path)) as ReadableStream, { status: 200, headers: { ...headers, 'content-length': String(f.size) } });
  }
  if (range) {
    return new Response(Readable.toWeb(openMobileApp(f.path, range)) as ReadableStream, {
      status: 206,
      headers: { ...headers, 'content-length': String(range[1] - range[0] + 1), 'content-range': `bytes ${range[0]}-${range[1]}/${f.size}` },
    });
  }
  return new Response(Readable.toWeb(openMobileApp(f.path)) as ReadableStream, { status: 200, headers: { ...headers, 'content-length': String(f.size) } });
});
/** Check the running version's release for a newer app now (it waits for the check). */
api.post('/mobile/app/check', async (c) => {
  ownerOnly(c);
  await refreshMobileApp();
  return c.json(mobileAppInfo());
});

// ───────────────────────────── tokens ─────────────────────────────

api.get('/tokens', (c) => {
  if (c.get('principal').actor.type !== 'user') throw new HttpError(403, 'only the owner can manage tokens');
  return c.json(tokensTable.list().filter((t) => t.kind !== 'device'));
});
/** Phones signed in with the mobile app. */
api.get('/devices', (c) => {
  if (c.get('principal').actor.type !== 'user') throw new HttpError(403, 'only the owner can manage devices');
  const current = c.get('principal').tokenId;
  return c.json(tokensTable.list().filter((t) => t.kind === 'device').map((t) => ({ ...t, current: t.id === current, push: pushSummary(t.id) })));
});
api.delete('/devices/:id', (c) => {
  if (c.get('principal').actor.type !== 'user') throw new HttpError(403, 'only the owner can manage devices');
  const rec = tokensTable.list().find((t) => t.id === c.req.param('id') && t.kind === 'device');
  if (!rec) throw new HttpError(404, 'no such device');
  tokensTable.delete(rec.id);
  forgetPushDevice(rec.id);
  recordActivity(actor(c), 'device.signout', `Signed out ${rec.name}`);
  return c.json({ ok: true });
});
/** Send a test alert to one phone (instant when it has push, else at its next 15-minute check). */
api.post('/devices/:id/push/test', async (c) => {
  if (c.get('principal').actor.type !== 'user') throw new HttpError(403, 'only the owner can manage devices');
  return c.json(await testDevice(c.req.param('id'), 'dashboard'));
});
api.post('/tokens', async (c) => {
  if (c.get('principal').actor.type !== 'user') throw new HttpError(403, 'only the owner can manage tokens');
  // scope: read, deploy or write (the default); projects: ids or slugs of the projects it is limited to (left out: all).
  const { name, scope, projects } = await jsonBody<{ name: string; scope?: string; projects?: string[] | null }>(c);
  if (scope !== undefined && scope !== null && !['read', 'deploy', 'write'].includes(scope)) throw new HttpError(400, 'scope must be read, deploy or write');
  const { token, record } = createToken(typeof name === 'string' ? name : 'agent', (scope as 'read' | 'deploy' | 'write' | undefined) ?? 'write', 'agent', normalizeTokenProjects(projects));
  return c.json({ token, record }, 201);
});
api.delete('/tokens/:id', (c) => {
  if (c.get('principal').actor.type !== 'user') throw new HttpError(403, 'only the owner can manage tokens');
  tokensTable.delete(c.req.param('id'));
  return c.json({ ok: true });
});

/** Routes registered here that policy.ts doesn't classify (they answer the owner only). Logged once at startup. */
export function unclassifiedRoutes(): string[] {
  return [...new Set(api.routes.filter((r) => r.method !== 'ALL').map((r) => `${r.method} ${r.path}`))].filter((k) => !ROUTE_POLICIES[k]);
}
{
  const missing = unclassifiedRoutes();
  if (missing.length) console.warn(`[api] routes without a token policy (owner only until classified in policy.ts): ${missing.join(', ')}`);
}
