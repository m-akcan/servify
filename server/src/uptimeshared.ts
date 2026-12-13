/**
 * The small parts of uptime checks that the router (proxy.ts) and certificates (certs.ts) need, kept apart from
 * uptime.ts so neither imports the checker: the status page settings and the key that marks Servify's own probes.
 */
import { randomBytes } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { kv } from './db.ts';

/**
 * Probes of the automatic monitors carry this header with a per-process key. The router then doesn't count them as a
 * visit: they don't keep a service with app sleeping awake, never wake one, and stay out of the access log. Nothing
 * else (access rules, routing) changes for them.
 */
export const PROBE_HEADER = 'x-servify-uptime';
export const PROBE_KEY = randomBytes(18).toString('base64url');
export const isProbe = (headers: IncomingHttpHeaders) => headers[PROBE_HEADER] === PROBE_KEY;
/** The router's 503 for a probe (or ignored visitor) that reached a sleeping service: "asleep", not an outage. */
export const ASLEEP_HEADER = 'x-servify-asleep';

/** Whether this router serves a host itself (set by proxy.ts): a probe redirected there keeps its key. */
let ownHost: (host: string) => boolean = () => false;
export const setOwnHostCheck = (fn: (host: string) => boolean) => void (ownHost = fn);
export const isOwnHost = (host: string) => ownHost(host);

export type StatusPageEntry = {
  /** The monitor shown. */
  monitorId: string;
  /** What visitors see instead of the monitor's own name (which is often an internal URL). */
  name: string;
  /** Opaque id used in public URLs (badges, JSON): never the monitor id, a host or a service id. */
  publicId: string;
};

export type StatusPageConfig = {
  /** sp_…: stable, used in the API. */
  id: string;
  enabled: boolean;
  title: string;
  /** Served on its own domain through the router (Let's Encrypt or the local CA, like service domains). */
  domain: string | null;
  /** …and/or at this path on the dashboard (port and dashboard domain), e.g. /status. */
  path: string | null;
  /** Show the first error of each incident (off: only that it was down, and for how long). */
  showErrors: boolean;
  monitors: StatusPageEntry[];
};

/** Several status pages (e.g. one per product). 0.5.0 kept a single page under KEY_OLD: it becomes the first one. */
const KEY = 'uptime.statusPages';
const KEY_OLD = 'uptime.statusPage';
export const DEFAULT_STATUS_PAGE: Omit<StatusPageConfig, 'id'> = { enabled: false, title: 'Status', domain: null, path: null, showErrors: false, monitors: [] };

let cache: StatusPageConfig[] | null = null;

export const newStatusPageId = () => `sp_${randomBytes(6).toString('hex')}`;

export function statusPages(): StatusPageConfig[] {
  if (cache) return cache;
  let list: StatusPageConfig[] = [];
  const raw = kv.get(KEY);
  if (raw) {
    try {
      const v = JSON.parse(raw);
      if (Array.isArray(v)) list = v.map((p) => ({ ...DEFAULT_STATUS_PAGE, ...p }));
    } catch {}
  } else {
    const old = kv.get(KEY_OLD);
    if (old) {
      try {
        const v = { ...DEFAULT_STATUS_PAGE, ...JSON.parse(old) };
        if (v.enabled || v.domain || v.path || v.monitors?.length) list = [{ ...v, id: newStatusPageId() }];
      } catch {}
    }
    kv.set(KEY, JSON.stringify(list));
  }
  return (cache = list);
}

export function storeStatusPages(list: StatusPageConfig[]) {
  kv.set(KEY, JSON.stringify(list));
  cache = list;
}

export const statusPageById = (id: string) => statusPages().find((p) => p.id === id) ?? null;

/** Domains of the status pages that are on (the router serves them, certificates cover them). */
export function statusDomains(): string[] {
  return statusPages()
    .filter((p) => p.enabled && p.domain)
    .map((p) => p.domain!);
}

/** The status page that is on and owns this host, if any. */
export function statusPageForDomain(host: string): StatusPageConfig | null {
  const h = host.toLowerCase();
  return statusPages().find((p) => p.enabled && p.domain === h) ?? null;
}

/** The status page that is on and whose dashboard path this request path (with query) is, or is below. */
export function statusPageForPath(url: string | undefined): StatusPageConfig | null {
  if (!url) return null;
  const path = url.split('?')[0];
  return statusPages().find((p) => p.enabled && p.path && (path === p.path || path.startsWith(`${p.path}/`))) ?? null;
}

/** Does any status page (on or off) claim this domain? Services and the dashboard may not take it. */
export function isStatusPageDomain(host: string): boolean {
  const h = host.toLowerCase();
  return statusPages().some((p) => p.domain === h);
}
