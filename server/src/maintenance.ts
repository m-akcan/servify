/**
 * Maintenance page per site: while it's on (now, or in a planned window), the router answers the service's domains
 * with a "we'll be right back" page (503 with Retry-After, so search engines and clients come back) instead of
 * passing requests on. Addresses on the allow list (e.g. your own, or "private") still reach the app, so it can be
 * checked before the page goes away. Optionally the page also shows while a deploy has the service down.
 * Servify's own uptime probes and ACME checks pass through, and so do the git and deploy hooks (/_servify/hooks).
 */
import { compileRules, matches, parseRules, type IpMatcher } from './access.ts';
import { HttpError } from './util.ts';
import type { MaintenanceConfig, Service } from './types.ts';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** Is the page up for this service right now (switched on, and inside the window if one is set)? */
export function maintenanceActive(svc: Service, now = Date.now()): boolean {
  const m = svc.maintenance;
  if (!m?.on) return false;
  if (m.startsAt && now < m.startsAt) return false;
  if (m.until && now >= m.until) return false;
  return true;
}

const allowCache = new Map<string, { key: string; m: IpMatcher | null }>();
/** Does this visitor skip the page (on the allow list)? */
export function maintenanceBypass(svc: Service, ip: string | null): boolean {
  const rules = svc.maintenance?.allow ?? [];
  if (!rules.length) return false;
  const key = rules.join(',');
  let hit = allowCache.get(svc.id);
  if (!hit || hit.key !== key) {
    hit = { key, m: compileRules(rules) };
    allowCache.set(svc.id, hit);
  }
  return !!hit.m && matches(hit.m, ip);
}

/** Validate a maintenance setting from the API (null turns it off and forgets it). */
export function parseMaintenance(raw: unknown): MaintenanceConfig | null {
  if (raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new HttpError(400, 'maintenance must be an object');
  const r = raw as Record<string, unknown>;
  const text = (v: unknown, max: number, what: string) => {
    if (v === undefined || v === null || v === '') return null;
    const s = String(v).trim();
    if (s.length > max) throw new HttpError(400, `${what}: at most ${max} characters`);
    return s || null;
  };
  const time = (v: unknown, what: string) => {
    if (v === undefined || v === null || v === '') return null;
    const n = typeof v === 'number' ? v : Date.parse(String(v));
    if (!Number.isFinite(n) || n < 0) throw new HttpError(400, `${what}: give a time (milliseconds or an ISO date)`);
    return Math.round(n);
  };
  const out: MaintenanceConfig = {
    on: r.on === true,
    title: text(r.title, 120, 'title'),
    message: text(r.message, 2000, 'message'),
    startsAt: time(r.startsAt, 'startsAt'),
    until: time(r.until, 'until'),
    allow: parseRules(r.allow, 'allow'),
    duringDeploys: r.duringDeploys === true,
  };
  if (out.startsAt && out.until && out.until <= out.startsAt) throw new HttpError(400, 'until must be after startsAt');
  return out;
}

/** The page itself: self-contained, no outside requests; the "back around" time is shown in the visitor's own clock. */
export function maintenancePage(svc: Service): { html: string; retryAfter: number } {
  const m = svc.maintenance;
  const now = Date.now();
  const until = m?.until && m.until > now ? m.until : null;
  const retryAfter = until ? Math.max(30, Math.min(86_400, Math.round((until - now) / 1000))) : 300;
  const title = esc(m?.title || 'We’ll be right back');
  const message = esc(m?.message || `${svc.name} is down for maintenance. Please check back soon.`).replace(/\n/g, '<br>');
  const back = until ? `<p class="b">Back around <time datetime="${new Date(until).toISOString()}" data-t="${until}">${new Date(until).toUTCString()}</time></p>` : '';
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title>
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<style>:root{color-scheme:light dark;--bg:#f6f5f0;--fg:#1c1c18;--mut:#66655d;--ac:#7a8f1c}@media(prefers-color-scheme:dark){:root{--bg:#0c0d0b;--fg:#e9e8e1;--mut:#9a998f;--ac:#d4f25a}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:16px/1.55 ui-sans-serif,system-ui,-apple-system,sans-serif}
.c{max-width:520px;padding:32px 24px}.k{width:44px;height:44px;border-radius:12px;display:grid;place-items:center;background:color-mix(in srgb,var(--ac) 16%,transparent);color:var(--ac);margin-bottom:18px}
h1{font-size:30px;letter-spacing:-.02em;margin:0 0 10px;font-weight:650}p{color:var(--mut);margin:0}.b{margin-top:16px;color:var(--fg);font-size:14px}</style></head>
<body><main class="c"><div class="k"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.6 2.6-2.4-.6-.6-2.4z"/></svg></div>
<h1>${title}</h1><p>${message}</p>${back}</main>
<script>document.querySelectorAll('time[data-t]').forEach(function(t){try{t.textContent=new Date(+t.dataset.t).toLocaleString([], {weekday:'short',hour:'2-digit',minute:'2-digit',day:'numeric',month:'short'})}catch(e){}})</script></body></html>`;
  return { html, retryAfter };
}
