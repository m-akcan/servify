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

export type StatusPageEntry = {
  /** The monitor shown. */
  monitorId: string;
  /** What visitors see instead of the monitor's own name (which is often an internal URL). */
  name: string;
  /** Opaque id used in public URLs (badges, JSON): never the monitor id, a host or a service id. */
  publicId: string;
};

export type StatusPageConfig = {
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

const KEY = 'uptime.statusPage';
export const DEFAULT_STATUS_PAGE: StatusPageConfig = { enabled: false, title: 'Status', domain: null, path: null, showErrors: false, monitors: [] };

let cache: StatusPageConfig | null = null;

export function statusPageConfig(): StatusPageConfig {
  if (cache) return cache;
  const raw = kv.get(KEY);
  let v: StatusPageConfig = DEFAULT_STATUS_PAGE;
  if (raw) {
    try {
      v = { ...DEFAULT_STATUS_PAGE, ...JSON.parse(raw) };
    } catch {}
  }
  return (cache = v);
}

export function storeStatusPageConfig(v: StatusPageConfig) {
  kv.set(KEY, JSON.stringify(v));
  cache = v;
}

/** The status page's own domain while the page is on, else null. */
export function statusDomain(): string | null {
  const c = statusPageConfig();
  return c.enabled && c.domain ? c.domain : null;
}

/** Is this request path (with query) the status page's path on the dashboard, or below it? */
export function statusPathMatch(url: string | undefined): boolean {
  const c = statusPageConfig();
  if (!c.enabled || !c.path || !url) return false;
  const path = url.split('?')[0];
  return path === c.path || path.startsWith(`${c.path}/`);
}
