/**
 * App sleeping: a service with `sleepAfterMinutes` is stopped (its containers kept) after that long without traffic,
 * and started again by the next connection, which waits until a replica is healthy.
 *
 * Traffic that counts and wakes it:
 *  - requests through Servify's router (its URL and domains);
 *  - connections over the private network (`api:3000`, `db:5432`) and through published TCP ports with port
 *    handoff: while sleeping is on, the service's names on the private network belong to its wake gate
 *    (wakegate.ts), which counts connections, holds new ones while the service sleeps and wakes it;
 *  - connections from other servers (mesh.ts).
 *
 * Going to sleep is a handshake with the gate: it first holds new connections and reports what is still open; only
 * when nothing is, the replicas are stopped. A gate that hasn't reported recently counts as busy.
 */
import { deployments as deploymentsTable, services as servicesTable } from './db.ts';
import { dockerForContainer } from './nodes.ts';
import { busy, replicasOf, requestReconcile } from './engine.ts';
import { bus, recordActivity, SYSTEM } from './events.ts';
import type { Service, SleepState } from './types.ts';
import { getTemplate } from './templates.ts';

const UNIT = Number(process.env.SERVIFY_SLEEP_UNIT_MS) || 60_000; // one "minute" (shorter in tests)
const CHECK = Number(process.env.SERVIFY_SLEEP_CHECK_MS) || 30_000;
const WAKE_TIMEOUT = 90_000;

const lastHit = new Map<string, number>();
const startedAt = Date.now();
const waking = new Map<string, Promise<boolean>>();
const wokeAt = new Map<string, number>();
/** Going to sleep right now (the handshake and the stop): a wake-up waits for it to finish first. */
const goingToSleep = new Map<string, Promise<void>>();
/** Kept awake by Servify itself (a backup, the database browser …): count per service. */
const keptAwake = new Map<string, number>();
/** …and for what, most recent first (shown in the dashboard). */
const keptFor = new Map<string, string>();
/** The last wake-up and the last time a service was due to sleep but didn't (shown in the dashboard). */
const lastWake = new Map<string, { at: number; why: string }>();
const lastMiss = new Map<string, { at: number; why: string }>();

/** What the wake gate of a service can tell (wakegate.ts registers these). */
export type GateHooks = {
  /** The gate's last report, when it is connected and reported recently; null otherwise. */
  report(serviceId: string): { open: number; parked: number } | null;
  /** All of the service's replicas answer only to `<name>-<index>`, so every private connection passes the gate. */
  covers(serviceId: string): boolean;
  /** Hold new connections; resolves with what was still open, or null when the gate couldn't be asked. */
  hold(serviceId: string): Promise<{ open: number; parked: number } | null>;
  /** Stop holding (the service stays awake, or woke up): pass the held connections on. */
  release(serviceId: string): void;
  /** The wake-up failed: close the held connections now instead of letting them wait. */
  fail(serviceId: string): void;
  /** The replicas just stopped for sleeping (a good moment to rename them). */
  slept(serviceId: string): void;
  /** Why its gate couldn't be set up, if it couldn't. */
  problem(serviceId: string): string | null;
};
let gate: GateHooks | null = null;
export function setGateHooks(h: GateHooks) {
  gate = h;
}

/** Being woken up right now, or when it last was (null = not since Servify started). */
export const isWaking = (serviceId: string) => waking.has(serviceId);
export const lastWokenAt = (serviceId: string) => wokeAt.get(serviceId) ?? null;

/** The router (or a gate, or the mesh) saw traffic for this service. */
export function touch(serviceId: string, at = Date.now()) {
  if (at > (lastHit.get(serviceId) ?? 0)) lastHit.set(serviceId, at);
}

/** Keep a service awake while Servify itself works with it; call the returned function when done. */
export function keepAwake(serviceId: string, why = 'Servify’s own work'): () => void {
  keptAwake.set(serviceId, (keptAwake.get(serviceId) ?? 0) + 1);
  keptFor.set(serviceId, why);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const n = (keptAwake.get(serviceId) ?? 1) - 1;
    if (n > 0) keptAwake.set(serviceId, n);
    else {
      keptAwake.delete(serviceId);
      keptFor.delete(serviceId);
    }
    touch(serviceId);
  };
}

/**
 * For Servify's own work on a service's containers (backups, the database browser, a command): wake it first when it
 * sleeps. Resolves false when it couldn't be woken.
 */
export async function ensureAwake(serviceId: string, why: string): Promise<boolean> {
  const svc = servicesTable.get(serviceId);
  if (!svc) return false;
  if (!svc.sleeping && !goingToSleep.has(serviceId) && !waking.has(serviceId)) return true;
  return wake(serviceId, why);
}

/** Services with a database, cache or queue: given more time to shut down cleanly. */
function isDataService(svc: Service): boolean {
  const category = svc.templateId ? getTemplate(svc.templateId)?.category : null;
  if (category === 'database' || category === 'cache' || category === 'queue') return true;
  const dep = svc.activeDeploymentId ? deploymentsTable.get(svc.activeDeploymentId) : null;
  return !!dep?.database;
}

/** Why a service can't sleep, or null when it can. */
export function cannotSleep(svc: Service): string | null {
  if (svc.source.type === 'external' || svc.source.type === 'redirect') return 'routes don’t run anything';
  if (svc.cluster) return 'clusters can’t sleep';
  const dep = svc.activeDeploymentId ? deploymentsTable.get(svc.activeDeploymentId) : null;
  if ((dep?.config as any)?.schedule) return 'cron services already run only when scheduled';
  // The port set on the service, or the one its deploy detected (an image's EXPOSE).
  if (svc.protocol === 'none' || !(svc.port ?? dep?.port)) return 'it has no port, so nothing could wake it';
  const ports = svc.ports ?? [];
  if (ports.some((p) => p.protocol === 'udp')) return 'it publishes UDP ports on the server, and UDP traffic can’t wake it';
  if (ports.length && !svc.portHandoff) return 'it publishes ports straight on the server, which bypass Servify — turn on “Deploy without downtime” under Settings → Published ports so they can wake it';
  return null;
}

async function sleepService(svc: Service, idleMs: number) {
  const fresh = servicesTable.get(svc.id);
  if (!fresh || fresh.sleeping || fresh.stopped || fresh.status !== 'running') return;
  if (gate?.report(svc.id)) {
    // Ask the gate to hold new connections and say what's still open: a connection that started a moment ago wins.
    const held = await gate.hold(svc.id);
    if (!held || held.open || held.parked) {
      gate.release(svc.id);
      touch(svc.id);
      const n = held ? held.open + held.parked : 0;
      lastMiss.set(svc.id, { at: Date.now(), why: !held ? 'its wake gate didn’t answer in time' : `${n} connection${n === 1 ? ' was' : 's were'} open at that moment` });
      return;
    }
  } else {
    lastMiss.set(svc.id, { at: Date.now(), why: 'its wake gate wasn’t reporting' });
    return; // without its gate, connections by name or through a published port couldn't wake it
  }
  const now = servicesTable.get(svc.id);
  if (!now || now.sleeping || now.stopped || now.status !== 'running' || busy.has(svc.id) || keptAwake.has(svc.id)) {
    gate?.release(svc.id);
    return;
  }
  now.sleeping = true;
  now.sleepingSince = Date.now();
  now.status = 'sleeping';
  now.updatedAt = Date.now();
  servicesTable.put(now);
  bus.publish({ type: 'service.updated', service: now });
  recordActivity(SYSTEM, 'service.sleeping', `${now.name} went to sleep after ${Math.round(idleMs / UNIT)} min without traffic`, now.projectId, now.id);
  // Like a deploy (10 s); databases get longer to flush. docker stop returns as soon as it has exited.
  const grace = isDataService(now) ? 60 : 10;
  await Promise.all(replicasOf(now.id).map((r) => dockerForContainer(r.containerId).stopContainer(r.containerId, grace).catch(() => {})));
  lastMiss.delete(now.id);
  gate?.slept(now.id);
}

/** Start a sleeping service again; resolves true once a replica is healthy. Concurrent callers share one wake-up. */
export function wake(serviceId: string, why = 'a request'): Promise<boolean> {
  const running = waking.get(serviceId);
  if (running) return running;
  const p = (async () => {
    await goingToSleep.get(serviceId); // finish going to sleep first, then wake up cleanly
    const svc = servicesTable.get(serviceId);
    if (!svc || svc.stopped) return false;
    if (svc.sleeping) {
      svc.sleeping = false;
      svc.sleepingSince = null;
      svc.status = 'deploying';
      svc.updatedAt = Date.now();
      servicesTable.put(svc);
      bus.publish({ type: 'service.updated', service: svc });
      recordActivity(SYSTEM, 'service.waking', `${svc.name} woke up for ${why}`, svc.projectId, svc.id);
      lastHit.set(serviceId, Date.now());
      wokeAt.set(serviceId, Date.now());
      lastWake.set(serviceId, { at: Date.now(), why });
      for (const r of replicasOf(serviceId).filter((x) => x.deploymentId === svc.activeDeploymentId)) {
        await dockerForContainer(r.containerId).startContainer(r.containerId).catch(() => {});
      }
      requestReconcile(); // recreates any replica that was removed while it slept
    }
    const until = Date.now() + WAKE_TIMEOUT;
    while (Date.now() < until) {
      const fresh = servicesTable.get(serviceId);
      if (!fresh || fresh.sleeping || fresh.stopped) return false;
      if (replicasOf(serviceId).some((r) => r.deploymentId === fresh.activeDeploymentId && r.state === 'healthy')) return true;
      await new Promise((r) => setTimeout(r, 250));
    }
    return false;
  })()
    .then((ok) => {
      if (ok) gate?.release(serviceId);
      else gate?.fail(serviceId);
      return ok;
    })
    .finally(() => waking.delete(serviceId));
  waking.set(serviceId, p);
  return p;
}

function check() {
  for (const svc of servicesTable.all()) {
    if (!svc.sleepAfterMinutes || svc.sleeping || svc.stopped || svc.status !== 'running' || busy.has(svc.id)) continue;
    if (cannotSleep(svc) || goingToSleep.has(svc.id) || waking.has(svc.id)) continue;
    if (keptAwake.has(svc.id)) {
      touch(svc.id);
      continue;
    }
    // An open WebSocket, stream, slow download or private connection is activity too: idle time starts when the last one closes.
    const report = gate?.report(svc.id) ?? null;
    if (replicasOf(svc.id).some((r) => r.activeConns > 0) || (report && (report.open > 0 || report.parked > 0))) {
      touch(svc.id);
      continue;
    }
    // Its gate must be connected and reporting (else nothing but the router could wake it: not a private caller, not a
    // published port). Anything but HTTP also needs it in front of every replica (HTTP switches over while asleep).
    if (!report || (svc.protocol !== 'http' && !gate?.covers(svc.id))) continue;
    const dep = svc.activeDeploymentId ? deploymentsTable.get(svc.activeDeploymentId) : null;
    // Idle since the last traffic, the deploy that started it, or Servify's own start — whichever is latest.
    const since = Math.max(lastHit.get(svc.id) ?? 0, dep?.finishedAt ?? 0, startedAt);
    const idle = Date.now() - since;
    if (idle < svc.sleepAfterMinutes * UNIT) continue;
    const p = sleepService(svc, idle)
      .catch((e) => console.error('[sleep]', e))
      .finally(() => goingToSleep.delete(svc.id));
    goingToSleep.set(svc.id, p);
  }
}

/** What the dashboard shows: asleep, counting down, or what keeps it awake. Null when sleeping is off. */
export function sleepState(svc: Service): SleepState | null {
  if (!svc.sleepAfterMinutes) return null;
  const base: SleepState = { state: 'awake', idleSince: null, sleepsAt: null, heldBy: null, asleepSince: null, lastWake: lastWake.get(svc.id) ?? null, lastMiss: lastMiss.get(svc.id) ?? null };
  if (svc.sleeping) return { ...base, state: goingToSleep.has(svc.id) ? 'falling-asleep' : 'asleep', asleepSince: svc.sleepingSince ?? null };
  if (waking.has(svc.id)) return { ...base, state: 'waking' };
  if (goingToSleep.has(svc.id)) return { ...base, state: 'falling-asleep' };
  const why = cannotSleep(svc);
  if (why) return { ...base, heldBy: `it can’t sleep: ${why}` };
  if (svc.stopped) return { ...base, heldBy: 'it is stopped' };
  if (busy.has(svc.id) || svc.status === 'building' || svc.status === 'deploying') return { ...base, heldBy: 'a deploy is running' };
  if (svc.status !== 'running') return { ...base, heldBy: 'it isn’t running healthy' };
  if (keptAwake.has(svc.id)) return { ...base, heldBy: keptFor.get(svc.id) ?? 'Servify’s own work' };
  const report = gate?.report(svc.id) ?? null;
  const routed = replicasOf(svc.id).reduce((n, r) => n + (r.activeConns || 0), 0);
  const open = routed + (report ? report.open + report.parked : 0);
  if (open > 0) return { ...base, heldBy: `${open} open connection${open === 1 ? '' : 's'}` };
  if (!report) {
    const why = gate?.problem(svc.id);
    return { ...base, heldBy: why ? `its wake gate can’t run: ${why}` : 'waiting for its wake gate' };
  }
  if (svc.protocol !== 'http' && !gate?.covers(svc.id)) return { ...base, heldBy: 'switching over to its wake gate' };
  const dep = svc.activeDeploymentId ? deploymentsTable.get(svc.activeDeploymentId) : null;
  const since = Math.max(lastHit.get(svc.id) ?? 0, dep?.finishedAt ?? 0, startedAt);
  return { ...base, idleSince: since, sleepsAt: since + svc.sleepAfterMinutes * UNIT };
}

/** Tell dashboards when a service's sleep state changes (a countdown restart at most every 30 s). */
const published = new Map<string, { sig: string; sleepsAt: number | null; at: number }>();
function publishStates() {
  const now = Date.now();
  const seen = new Set<string>();
  for (const svc of servicesTable.all()) {
    const st = sleepState(svc);
    if (!st && !published.has(svc.id)) continue;
    seen.add(svc.id);
    const sig = st ? [st.state, st.heldBy, st.asleepSince, st.lastWake?.at, st.lastMiss?.at].join('|') : 'off';
    const prev = published.get(svc.id);
    const moved = !!prev && prev.sleepsAt !== (st?.sleepsAt ?? null) && Math.abs((prev.sleepsAt ?? 0) - (st?.sleepsAt ?? 0)) > 1000;
    if (prev && prev.sig === sig && (!moved || now - prev.at < 30_000)) continue;
    published.set(svc.id, { sig, sleepsAt: st?.sleepsAt ?? null, at: now });
    if (!st) published.delete(svc.id);
    bus.publish({ type: 'service.sleep', serviceId: svc.id, projectId: svc.projectId, sleep: st });
  }
  for (const id of published.keys()) if (!seen.has(id)) published.delete(id);
}

export function startSleeper() {
  setInterval(check, CHECK).unref();
  setInterval(publishStates, 2000).unref();
}
