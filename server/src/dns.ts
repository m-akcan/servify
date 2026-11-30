/**
 * Automatic DNS (Cloudflare): keep a record for every host name Servify routes — services' domains, status pages'
 * domains and the dashboard domain — pointing at this Servify.
 *
 * The owner gives an API token (Zone → Read and DNS → Edit) and where the records point: this machine's public IP
 * (detected, and followed when it changes, so a home connection works like dynamic DNS), a fixed IP, or a host name
 * (CNAME). Every run compares what should exist with what the zones hold:
 *   - a name with no A/AAAA/CNAME record gets one, marked as Servify's in the record's comment;
 *   - Servify's own records follow the target (a new IP, a switch to CNAME) and go once no service uses the name;
 *   - a record someone else made is never changed or deleted: if it already points here it counts as fine, otherwise
 *     the name shows a conflict with what it points at;
 *   - a name in no zone the token can see is simply not managed;
 *   - "Take over" makes records someone else made that already point here Servify's own (their comment gets the mark,
 *     the record itself is unchanged), so they follow the target from then on. A taken-over record keeps its own
 *     proxy setting (Servify never flips it), and goes like Servify's other records once nothing routes the name.
 * Runs: when the set of names changes (looked at every 20 s), every 10 minutes (to follow the IP and retry), and on
 * "Sync now".
 */
import { z } from 'zod';
import { kv, services as servicesTable } from './db.ts';
import { sealJson, openJson, isSealed } from './crypto.ts';
import { recordActivity, SYSTEM, bus, type Actor } from './events.ts';
import { notify } from './notify.ts';
import { getSettings } from './settings.ts';
import { statusDomains } from './uptimeshared.ts';
import { isLocalHost } from './certs.ts';
import { INSTANCE_ID } from './engine.ts';
import { HttpError } from './util.ts';
import { refuseInDrill } from './drill.ts';

const API = (process.env.SERVIFY_CLOUDFLARE_API || 'https://api.cloudflare.com/client/v4').replace(/\/$/, '');
const IP_URL = process.env.SERVIFY_PUBLIC_IP_URL || 'https://1.1.1.1/cdn-cgi/trace';
const MASK = '••••••••';
const MARK = `servify:${INSTANCE_ID}`;
/** Servify's own record: the mark alone (made by Servify) or the mark and more (taken over, the old comment kept). */
const isMine = (c: string | null | undefined) => c === MARK || !!c?.startsWith(`${MARK} `);
const takenOver = (c: string | null | undefined) => isMine(c) && c !== MARK;

export const dnsSchema = z.object({
  enabled: z.boolean(),
  token: z.string().max(200).optional(),
  target: z.discriminatedUnion('type', [
    z.object({ type: z.literal('auto') }),
    z.object({ type: z.literal('ip'), value: z.string().trim().min(2).max(64) }),
    z.object({ type: z.literal('cname'), value: z.string().trim().min(3).max(253) }),
  ]),
  /** Through Cloudflare's proxy (orange cloud). Off by default: HTTP certificate checks and plain TCP reach Servify directly. */
  proxied: z.boolean().default(false),
});
export type DnsSettings = z.infer<typeof dnsSchema>;

export type DnsState = 'created' | 'updated' | 'ok' | 'matches' | 'conflict' | 'outside' | 'error' | 'pending';
export type DnsName = { host: string; state: DnsState; zone: string | null; type: string | null; message: string | null; at: number };
type Status = { lastRun: number | null; ok: boolean; error: string | null; ip: string | null; target: string | null; zones: string[]; names: Record<string, DnsName>; removed: string[] };

const DEFAULTS: DnsSettings = { enabled: false, target: { type: 'auto' }, proxied: false };

// Read on every service serialization (domain list): kept in memory, written through.
let settingsCache: DnsSettings | null = null;
let statusCache: Status | null = null;

export function dnsSettings(): DnsSettings {
  if (settingsCache) return settingsCache;
  const raw = kv.get('dns.settings');
  const s: DnsSettings = raw ? { ...DEFAULTS, ...(isSealed(raw) ? openJson<DnsSettings>(raw) : JSON.parse(raw)) } : DEFAULTS;
  settingsCache = s;
  return s;
}
const saveSettings = (s: DnsSettings) => {
  settingsCache = s;
  kv.set('dns.settings', sealJson(s));
};

function status(): Status {
  statusCache ??= { lastRun: null, ok: true, error: null, ip: null, target: null, zones: [], names: {}, removed: [], ...JSON.parse(kv.get('dns.status') ?? '{}') };
  return structuredClone(statusCache!);
}
const saveStatus = (s: Status) => {
  statusCache = structuredClone(s);
  kv.set('dns.status', JSON.stringify(s));
};

/** For the API: the token is write-only. */
export function publicDns() {
  const s = dnsSettings();
  const st = status();
  return { settings: { ...s, token: s.token ? MASK : '' }, status: st, managedHosts: desiredHosts() };
}

/** The DNS state of one host for a service's domain list (null: automatic DNS is off). */
export function dnsOf(host: string): DnsName | null {
  if (!dnsSettings().enabled) return null;
  status();
  return statusCache!.names[host] ?? { host, state: 'pending', zone: null, type: null, message: null, at: 0 };
}

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const IPV6 = /^[0-9a-f:]+$/i;
const HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export async function updateDns(actor: Actor, body: unknown) {
  refuseInDrill('automatic DNS');
  const prev = dnsSettings();
  const raw = (body ?? {}) as Record<string, unknown>;
  const parsed = dnsSchema.safeParse({ ...prev, ...raw, target: raw.target ?? prev.target });
  if (!parsed.success) throw new HttpError(400, parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  const next = parsed.data;
  if (next.token === MASK || next.token === undefined) next.token = prev.token;
  next.token = next.token?.trim() || undefined;
  if (next.target.type === 'ip' && !IPV4.test(next.target.value) && !(next.target.value.includes(':') && IPV6.test(next.target.value))) throw new HttpError(400, `${next.target.value} is not an IP address`);
  if (next.target.type === 'cname') {
    next.target = { type: 'cname', value: next.target.value.toLowerCase().replace(/\.$/, '') };
    if (!HOST.test(next.target.value)) throw new HttpError(400, `${next.target.value} is not a host name`);
  }
  if (next.enabled && !next.token) throw new HttpError(400, 'add a Cloudflare API token (Zone → Read, DNS → Edit) to turn automatic DNS on');
  // A new token is checked before it is kept: it must see at least one zone.
  if (next.enabled && next.token !== prev.token) {
    const zones = await listZones(next.token!);
    if (!zones.length) throw new HttpError(400, 'the token works but sees no zones — give it Zone → Read (and DNS → Edit) for the zones Servify should manage');
  }
  saveSettings(next);
  recordActivity(actor, 'dns.updated', next.enabled ? `Automatic DNS on (Cloudflare, records point at ${next.target.type === 'auto' ? 'the detected public IP' : next.target.value}${next.proxied ? ', proxied' : ''})` : 'Automatic DNS off', null, null);
  bus.publish({ type: 'settings.updated' });
  if (next.enabled) await syncDns().catch(() => {});
  return publicDns();
}

// ───────────────────────────── Cloudflare ─────────────────────────────

type Zone = { id: string; name: string };
type Rec = { id: string; type: string; name: string; content: string; proxied?: boolean; comment?: string | null };

async function cf<T>(token: string, method: string, path: string, body?: unknown): Promise<{ result: T; info?: { page: number; total_pages: number } }> {
  let res: Response;
  try {
    res = await fetch(API + path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
  } catch (e) {
    throw new HttpError(502, `Cloudflare can't be reached (${(e as Error).message})`);
  }
  const j = (await res.json().catch(() => null)) as any;
  if (!res.ok || !j?.success) {
    const why = j?.errors?.map((e: any) => e.message).join('; ') || `HTTP ${res.status}`;
    throw new HttpError(res.status === 401 || res.status === 403 ? 400 : 502, `Cloudflare: ${why}`);
  }
  return { result: j.result as T, info: j.result_info };
}

async function listZones(token: string): Promise<Zone[]> {
  const out: Zone[] = [];
  for (let page = 1; page <= 20; page++) {
    const r = await cf<Zone[]>(token, 'GET', `/zones?per_page=50&page=${page}`);
    out.push(...r.result.map((z) => ({ id: z.id, name: z.name.toLowerCase() })));
    if (!r.info || page >= r.info.total_pages) break;
  }
  return out;
}

async function listRecords(token: string, zone: Zone): Promise<Rec[]> {
  const out: Rec[] = [];
  for (let page = 1; page <= 50; page++) {
    const r = await cf<Rec[]>(token, 'GET', `/zones/${zone.id}/dns_records?per_page=100&page=${page}`);
    out.push(...r.result.filter((x) => ['A', 'AAAA', 'CNAME'].includes(x.type)).map((x) => ({ ...x, name: x.name.toLowerCase() })));
    if (!r.info || page >= r.info.total_pages) break;
  }
  return out;
}

/** This machine's public address, as Cloudflare sees it. */
async function detectIp(): Promise<string> {
  const res = await fetch(IP_URL, { signal: AbortSignal.timeout(10_000) }).catch((e) => {
    throw new HttpError(502, `couldn't detect the public IP (${(e as Error).message})`);
  });
  const text = await res.text();
  const ip = text.match(/^ip=(.+)$/m)?.[1]?.trim() ?? text.trim();
  if (!IPV4.test(ip) && !(ip.includes(':') && IPV6.test(ip))) throw new HttpError(502, 'couldn\'t detect the public IP (unexpected answer)');
  return ip;
}

// ───────────────────────────── what should exist ─────────────────────────────

/** Every host name Servify routes and that could have a public record. */
export function desiredHosts(): string[] {
  const hosts = new Set<string>();
  for (const s of servicesTable.all()) for (const d of s.domains ?? []) hosts.add(d);
  for (const d of statusDomains()) hosts.add(d);
  const dash = getSettings().dashboardDomain;
  if (dash) hosts.add(dash);
  return [...hosts].filter((h) => HOST.test(h) && !isLocalHost(h) && !IPV4.test(h)).sort();
}

const zoneFor = (zones: Zone[], host: string) => zones.filter((z) => host === z.name || host.endsWith(`.${z.name}`)).sort((a, b) => b.name.length - a.name.length)[0] ?? null;

let syncing: Promise<Status> | null = null;
let taking: Promise<unknown> | null = null;

/** Where the records point: type and content (and the IP, when it's one). */
async function targetOf(s: DnsSettings): Promise<{ type: 'A' | 'AAAA' | 'CNAME'; content: string; ip: string | null }> {
  if (s.target.type === 'cname') return { type: 'CNAME', content: s.target.value, ip: null };
  const ip = s.target.type === 'ip' ? s.target.value : await detectIp();
  return { type: ip.includes(':') ? 'AAAA' : 'A', content: ip, ip };
}

/** Bring the zones in step with the routed names. One run at a time; a second call waits for the running one. */
export function syncDns(): Promise<Status> {
  refuseInDrill('automatic DNS');
  if (syncing) return syncing;
  syncing = (async () => {
    while (taking) await taking.catch(() => {});
    return runSync();
  })().finally(() => (syncing = null));
  return syncing;
}

async function runSync(): Promise<Status> {
  const s = dnsSettings();
  const st = status();
  st.lastRun = Date.now();
  if (!s.enabled || !s.token) {
    st.names = {};
    saveStatus(st);
    return st;
  }
  const token = s.token;
  try {
    const { type, content, ip } = await targetOf(s);
    if (s.target.type === 'auto' && st.ip && st.ip !== ip) recordActivity(SYSTEM, 'dns.ip', 'The public IP changed: Servify\'s DNS records follow it', null, null);
    st.ip = s.target.type === 'auto' ? ip : null;
    st.target = content;
    const zones = await listZones(token);
    st.zones = zones.map((z) => z.name);
    const want = desiredHosts();
    const names: Record<string, DnsName> = {};
    const now = Date.now();
    const byZone = new Map<string, { zone: Zone; recs: Rec[] }>();
    const recsOf = async (z: Zone) => {
      if (!byZone.has(z.id)) byZone.set(z.id, { zone: z, recs: await listRecords(token, z) });
      return byZone.get(z.id)!.recs;
    };
    for (const host of want) {
      const zone = zoneFor(zones, host);
      if (!zone) {
        names[host] = { host, state: 'outside', zone: null, type: null, message: 'in no Cloudflare zone this token can see — set its record yourself', at: now };
        continue;
      }
      try {
        const recs = (await recsOf(zone)).filter((r) => r.name === host);
        const mine = recs.filter((r) => isMine(r.comment));
        const others = recs.filter((r) => !isMine(r.comment));
        if (others.length) {
          const fine = others.some((r) => r.type === type && r.content.toLowerCase() === content.toLowerCase());
          // Ours next to someone else's would clash: ours go.
          for (const r of mine) await cf(token, 'DELETE', `/zones/${zone.id}/dns_records/${r.id}`);
          names[host] = fine
            ? { host, state: 'matches', zone: zone.name, type, message: 'a record made outside Servify already points here', at: now }
            : { host, state: 'conflict', zone: zone.name, type: others[0].type, message: `a record made outside Servify points elsewhere (${others.map((r) => `${r.type} ${r.content}`).join(', ')}) — Servify leaves it alone; change or delete it in Cloudflare`, at: now };
          continue;
        }
        const keep = mine.find((r) => r.type === type);
        for (const r of mine) if (r !== keep) await cf(token, 'DELETE', `/zones/${zone.id}/dns_records/${r.id}`);
        if (!keep) {
          await cf(token, 'POST', `/zones/${zone.id}/dns_records`, { type, name: host, content, ttl: 1, proxied: s.proxied, comment: MARK });
          names[host] = { host, state: 'created', zone: zone.name, type, message: null, at: now };
          recordActivity(SYSTEM, 'dns.created', `DNS record for ${host} created (${type})`, null, null);
        } else if (keep.content.toLowerCase() !== content.toLowerCase() || (!takenOver(keep.comment) && !!keep.proxied !== s.proxied)) {
          // A taken-over record keeps the proxy setting it had (or was given in Cloudflare since).
          await cf(token, 'PATCH', `/zones/${zone.id}/dns_records/${keep.id}`, takenOver(keep.comment) ? { content } : { content, proxied: s.proxied });
          names[host] = { host, state: 'updated', zone: zone.name, type, message: null, at: now };
        } else {
          const was = st.names[host];
          names[host] = { host, state: was && (was.state === 'created' || was.state === 'updated') && now - was.at < 10 * 60_000 ? was.state : 'ok', zone: zone.name, type, message: null, at: was?.at ?? now };
        }
      } catch (e) {
        names[host] = { host, state: 'error', zone: zone.name, type, message: (e as Error).message, at: now };
      }
    }
    // Servify's records for names nothing routes any more.
    const removed: string[] = [];
    const wanted = new Set(want);
    for (const zone of zones) {
      const recs = await recsOf(zone);
      for (const r of recs) {
        if (!isMine(r.comment) || wanted.has(r.name)) continue;
        await cf(token, 'DELETE', `/zones/${zone.id}/dns_records/${r.id}`);
        removed.push(r.name);
        recordActivity(SYSTEM, 'dns.deleted', `DNS record for ${r.name} deleted (nothing routes it any more)`, null, null);
      }
    }
    const newConflicts = Object.values(names).filter((n) => (n.state === 'conflict' || n.state === 'error') && st.names[n.host]?.state !== n.state);
    for (const n of newConflicts) notify({ event: 'dns.problem', level: 'error', title: `DNS for ${n.host} needs a look`, message: `${n.host}: ${n.message}`, dedupeKey: `dns.${n.host}.${n.state}`, dedupeMs: 24 * 3600_000 });
    st.names = names;
    st.removed = removed;
    st.ok = true;
    st.error = null;
  } catch (e) {
    const msg = (e as Error).message;
    if (st.error !== msg) notify({ event: 'dns.problem', level: 'error', title: 'Automatic DNS failed', message: `Servify couldn't update its DNS records: ${msg}`, dedupeKey: 'dns.failed', dedupeMs: 12 * 3600_000 });
    st.ok = false;
    st.error = msg;
  }
  saveStatus(st);
  bus.publish({ type: 'settings.updated' });
  return st;
}

export type TakeOverResult = { taken: string[]; skipped: { host: string; why: string }[] };

/**
 * Take over records made outside Servify that already point here ("matches"): their comment gets Servify's mark
 * (the old comment kept after it), nothing else about them changes. Only a name with exactly one A/AAAA/CNAME record,
 * pointing at the current target, is taken over — anything else is skipped with the reason. `hosts` limits it to
 * some names (default: every routed name).
 */
export async function takeOverDns(actor: Actor, hosts?: unknown): Promise<TakeOverResult & ReturnType<typeof publicDns>> {
  refuseInDrill('automatic DNS');
  const s = dnsSettings();
  if (!s.enabled || !s.token) throw new HttpError(400, 'turn automatic DNS on first');
  if (hosts !== undefined && (!Array.isArray(hosts) || hosts.some((h) => typeof h !== 'string'))) throw new HttpError(400, 'hosts must be a list of host names');
  const token = s.token;
  while (syncing || taking) await (syncing ?? taking)!.catch(() => {});
  const work = (async (): Promise<TakeOverResult> => {
    const { type, content } = await targetOf(s);
    const zones = await listZones(token);
    const routed = desiredHosts();
    const pick = hosts ? (hosts as string[]).map((h) => h.trim().toLowerCase()) : routed;
    const out: TakeOverResult = { taken: [], skipped: [] };
    const recsByZone = new Map<string, Rec[]>();
    for (const host of pick) {
      if (!routed.includes(host)) {
        if (hosts) out.skipped.push({ host, why: 'Servify doesn\'t route this name' });
        continue;
      }
      const zone = zoneFor(zones, host);
      if (!zone) {
        if (hosts) out.skipped.push({ host, why: 'in no zone this token can see' });
        continue;
      }
      if (!recsByZone.has(zone.id)) recsByZone.set(zone.id, await listRecords(token, zone));
      const recs = recsByZone.get(zone.id)!.filter((r) => r.name === host);
      if (recs.some((r) => isMine(r.comment))) {
        if (hosts) out.skipped.push({ host, why: 'already Servify\'s' });
        continue;
      }
      if (!recs.length) {
        if (hosts) out.skipped.push({ host, why: 'no record yet (Servify creates it)' });
        continue;
      }
      if (recs.length > 1) {
        out.skipped.push({ host, why: `${recs.length} records (${recs.map((r) => r.type).join(', ')}) — keep one in Cloudflare, then take it over` });
        continue;
      }
      const r = recs[0];
      if (r.type !== type || r.content.toLowerCase() !== content.toLowerCase()) {
        out.skipped.push({ host, why: `points elsewhere (${r.type} ${r.content}) — Servify only takes over records that already point here` });
        continue;
      }
      const old = (r.comment ?? '').trim();
      const comment = (old ? `${MARK} (taken over; was: ${old})` : `${MARK} (taken over)`).slice(0, 100);
      try {
        await cf(token, 'PATCH', `/zones/${zone.id}/dns_records/${r.id}`, { comment });
        out.taken.push(host);
      } catch (e) {
        out.skipped.push({ host, why: (e as Error).message });
      }
    }
    return out;
  })();
  taking = work;
  let result: TakeOverResult;
  try {
    result = await work;
  } finally {
    taking = null;
  }
  if (result.taken.length) recordActivity(actor, 'dns.takeover', `Servify took over the DNS records of ${result.taken.length} name${result.taken.length === 1 ? '' : 's'}: ${result.taken.join(', ')}`, null, null);
  await syncDns().catch(() => {});
  return { ...result, ...publicDns() };
}

let lastKey = '';
let lastFull = 0;
let timer: NodeJS.Timeout | null = null;

/** Every 20 s: run when the routed names changed; every 10 minutes regardless (follow the IP, retry errors). */
export function startDns() {
  if (timer) return;
  const every = Number(process.env.SERVIFY_DNS_CHECK_MS) || 20_000;
  const full = Number(process.env.SERVIFY_DNS_FULL_MS) || 10 * 60_000;
  timer = setInterval(() => {
    if (!dnsSettings().enabled) return;
    const key = desiredHosts().join(',');
    if (key === lastKey && Date.now() - lastFull < full) return;
    lastKey = key;
    lastFull = Date.now();
    void syncDns().catch((e) => console.error('[dns]', (e as Error).message));
  }, every);
  timer.unref();
}
