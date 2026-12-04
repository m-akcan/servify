/**
 * Push alerts on this phone (PushAlertsPlugin.java + Servify's /api/push/*): instant through a UnifiedPush
 * distributor app such as ntfy (no Google), or a check every 15 minutes when there is none. Per server.
 */
import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import type { Client } from './client.ts';
import type { SavedServer } from './servers.ts';
import { serverHas } from './appversion.ts';

export type Permission = 'granted' | 'denied' | 'prompt';
export type NativeStatus = {
  permission: Permission;
  distributors: { id: string; name: string }[];
  distributor: string | null;
  distributorName: string | null;
  endpoint?: { url: string; pubKey: string | null; auth: string | null; temporary: boolean };
  failed?: string;
  check?: { configured: boolean; hasKey: boolean; lastCheckAt?: number | null; lastError?: string | null; lastId?: number };
};
export type LaunchTarget = { instance: string; id: number; projectId?: string | null; serviceId?: string | null; projectName?: string | null; serviceName?: string | null };

interface PushAlertsPlugin {
  status(o: { instance?: string }): Promise<NativeStatus>;
  requestPermission(): Promise<{ permission: Permission }>;
  register(o: { instance: string; distributor?: string; vapid?: string; label?: string }): Promise<void>;
  unregister(o: { instance: string }): Promise<void>;
  configure(o: { instance: string; url: string; label: string; alertsKey?: string; lastId?: number }): Promise<void>;
  forget(o: { instance: string }): Promise<void>;
  checkNow(): Promise<void>;
  takeLaunchTarget(): Promise<{ target: LaunchTarget | null }>;
  openNotificationSettings(): Promise<void>;
  addListener(event: 'endpoint' | 'alert' | 'opened' | 'registrationFailed' | 'unregistered', fn: (e: { instance?: string; detail?: string }) => void): Promise<PluginListenerHandle>;
}

const native = registerPlugin<PushAlertsPlugin>('PushAlerts');
export const pushAvailable = Capacitor.isNativePlatform();

/** One alert of GET /api/alerts (server/src/push.ts AlertView). */
export type AlertView = {
  id: number;
  ts: number;
  event: string;
  level: 'info' | 'success' | 'error';
  title: string;
  message: string;
  projectId: string | null;
  serviceId: string | null;
  deploymentId: string | null;
  projectName: string | null;
  projectSlug: string | null;
  serviceName: string | null;
};

/** What Servify knows about this phone's alerts (GET /api/push/device). */
export type DevicePush = {
  mode: 'off' | 'push' | 'poll';
  distributor: string | null;
  events: string[];
  muted: boolean;
  dropped: { ts: number; reason: string } | null;
  lastCheckAt: number | null;
  health: { ts: number; ok: boolean; problem: string | null; fix: string | null; failures: number; lastOkTs: number | null } | null;
  eventChoices: string[];
  /** The server's names for its events (newer servers); falls back to EVENT_LABELS. */
  eventLabels?: Record<string, string>;
  defaultEvents: string[];
  vapidPublicKey: string;
  latestId: number;
  alertsKey?: string;
};

export const serverSupportsPush = (base: string) => serverHas(base, 'push-alerts') === true;

export const nativeStatus = (instance: string) => (pushAvailable ? native.status({ instance }) : Promise.resolve<NativeStatus>({ permission: 'denied', distributors: [], distributor: null, distributorName: null }));
export const requestPermission = async (): Promise<Permission> => (pushAvailable ? (await native.requestPermission()).permission : 'denied');
export const openNotificationSettings = () => (pushAvailable ? native.openNotificationSettings() : Promise.resolve());
export const checkNow = () => (pushAvailable ? native.checkNow() : Promise.resolve());

/** Forget this server's alerts on the phone (alerts off, or signed out). */
export const forgetPush = (instance: string) => (pushAvailable ? native.forget({ instance }).catch(() => {}) : Promise.resolve());

export function onPushEvent(event: 'endpoint' | 'alert' | 'opened' | 'registrationFailed' | 'unregistered', fn: (e: { instance?: string; detail?: string }) => void): () => void {
  if (!pushAvailable) return () => {};
  const h = native.addListener(event, fn);
  return () => void h.then((x) => x.remove());
}

const SENT_KEY = (id: string) => `servify.push.sent:${id}`;
const fingerprint = (e: NonNullable<NativeStatus['endpoint']>) => `${e.url}|${e.pubKey}|${e.auth}`;
function sentBefore(id: string): string | null {
  try {
    return localStorage.getItem(SENT_KEY(id));
  } catch {
    return null;
  }
}
function markSent(id: string, fp: string | null) {
  try {
    if (fp) localStorage.setItem(SENT_KEY(id), fp);
    else localStorage.removeItem(SENT_KEY(id));
  } catch {
    /* sent again next time */
  }
}

/** Make sure the 15-minute check runs for this server, with an alerts key. */
async function ensureCheck(server: SavedServer, api: Client, st: NativeStatus, state: DevicePush): Promise<DevicePush> {
  let key: string | undefined;
  if (!st.check?.hasKey) {
    const r = await api.put<DevicePush>('/push/device', { newAlertsKey: true });
    key = r.alertsKey;
    state = r;
  }
  await native.configure({ instance: server.id, url: server.url, label: server.label, alertsKey: key, lastId: state.latestId });
  return state;
}

/** Hand the distributor's endpoint to Servify when it is new (or Servify dropped it). */
async function sendEndpoint(server: SavedServer, api: Client, st: NativeStatus, state: DevicePush): Promise<DevicePush> {
  const e = st.endpoint;
  if (!e?.pubKey || !e.auth) return state;
  const fp = fingerprint(e);
  if (state.mode === 'push' && sentBefore(server.id) === fp) return state;
  const r = await api.put<DevicePush>('/push/device', { endpoint: e.url, p256dh: e.pubKey, auth: e.auth, distributor: st.distributorName ?? st.distributor });
  markSent(server.id, fp);
  return r;
}

const waitForEndpoint = (instance: string, ms: number) =>
  new Promise<NativeStatus>((resolve) => {
    let done = false;
    const finish = async () => {
      if (done) return;
      done = true;
      off();
      off2();
      clearTimeout(t);
      resolve(await native.status({ instance }));
    };
    const off = onPushEvent('endpoint', (ev) => ev.instance === instance && void finish());
    const off2 = onPushEvent('registrationFailed', (ev) => ev.instance === instance && void finish());
    const t = setTimeout(() => void finish(), ms);
  });

/**
 * At every start (signed in): keep things in step. Alerts on → the check is scheduled, the app registers with its
 * distributor again (endpoints can change) and Servify gets a new endpoint; the distributor was uninstalled →
 * Servify switches the phone to the 15-minute check.
 */
export async function syncPush(server: SavedServer, api: Client): Promise<DevicePush | null> {
  if (!pushAvailable || !serverSupportsPush(server.url)) return null;
  let state = await api.get<DevicePush>('/push/device');
  if (state.mode === 'off') {
    await native.forget({ instance: server.id });
    markSent(server.id, null);
    return state;
  }
  let st = await native.status({ instance: server.id });
  state = await ensureCheck(server, api, st, state);
  if (st.distributor && st.distributors.some((d) => d.id === st.distributor)) {
    await native.register({ instance: server.id, vapid: state.vapidPublicKey, label: server.label }).catch(() => {});
    if (!st.endpoint) st = await waitForEndpoint(server.id, 8000);
    state = await sendEndpoint(server, api, st, state);
  } else if (state.mode === 'push') {
    state = await api.put<DevicePush>('/push/device', { mode: 'poll' });
    markSent(server.id, null);
  }
  return state;
}

/** Turn alerts on: permission, an alerts key and the check, then instant push when a distributor is installed. */
export async function enablePush(server: SavedServer, api: Client, distributor?: string): Promise<DevicePush> {
  await requestPermission();
  let state = await api.put<DevicePush>('/push/device', {});
  let st = await native.status({ instance: server.id });
  state = await ensureCheck(server, api, st, state);
  const pick = distributor ?? st.distributor ?? st.distributors[0]?.id;
  if (pick) {
    await native.register({ instance: server.id, distributor: pick, vapid: state.vapidPublicKey, label: server.label });
    st = await waitForEndpoint(server.id, 10_000);
    if (st.endpoint) state = await sendEndpoint(server, api, st, state);
  }
  return state;
}

export async function disablePush(server: SavedServer, api: Client): Promise<DevicePush> {
  const r = await api.del<DevicePush>('/push/device');
  await native.forget({ instance: server.id });
  markSent(server.id, null);
  return r;
}

// ───────────── tapping a notification ─────────────

let pending: LaunchTarget | null = null;
const pendingSubs = new Set<() => void>();

/** Pick up the alert a notification tap opened (cold start or while running). */
export async function collectLaunchTarget(): Promise<LaunchTarget | null> {
  if (!pushAvailable) return null;
  const { target } = await native.takeLaunchTarget().catch(() => ({ target: null }));
  if (target) {
    pending = target;
    pendingSubs.forEach((f) => f());
  }
  return pending;
}
export const peekLaunchTarget = () => pending;
export function takeLaunchTargetFor(instance: string): LaunchTarget | null {
  if (!pending || pending.instance !== instance) return null;
  const t = pending;
  pending = null;
  return t;
}
export function onLaunchTarget(fn: () => void): () => void {
  pendingSubs.add(fn);
  return () => pendingSubs.delete(fn);
}

/** Names for alert types, for servers too old to send their own (eventLabels). */
export const EVENT_LABELS: Record<string, string> = {
  'deploy.succeeded': 'A deploy worked',
  'deploy.failed': 'A deploy failed',
  'service.crashed': 'A service crashed or is unreachable',
  'service.recovered': 'A service is healthy again',
  'job.failed': 'A scheduled job failed',
  'backup.succeeded': 'A backup worked',
  'backup.failed': 'A backup or restore failed',
  'selfbackup.failed': 'Servify’s own backup failed',
  'cert.failed': 'A certificate could not be issued',
  'preview.ready': 'A preview is ready',
  'server.usage': 'Disk, memory or CPU alert',
  'image.update': 'An image update is available',
  'servify.update': 'Servify was updated',
  'auth.failed': 'Failed sign-ins',
  'traffic.errors': 'A service suddenly fails many requests',
  'traffic.slow': 'A service suddenly gets slow',
  'traffic.recovered': 'Traffic is back to normal',
  'monitor.down': 'A site or port is down',
  'monitor.up': 'A site or port is back up',
  'monitor.cert_expiring': 'A certificate expires soon',
  'envfile.drift': 'An env file differs from its variables',
  'dns.problem': 'Automatic DNS has a problem',
  'volume.growth': 'A volume is growing fast',
};
