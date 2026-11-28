/**
 * The public status page: an HTML page, a JSON document and an SVG badge per monitor, served without sign-in on the
 * status domain (by the router) and/or at a path of the dashboard. Built from an allow-list only: the display names
 * the owner chose, current state, uptime, 90 daily bars and incidents (with error text only when the owner allows
 * it). Never URLs, hosts, addresses, ports, service or monitor ids. Monitors not on the page answer exactly like
 * unknown ones. The data is a snapshot refreshed at most every 30 s, so visitors never cost more than that.
 */
import { statusPageById, type StatusPageConfig } from './uptimeshared.ts';
import { getMonitor, summarize, listIncidents } from './uptime.ts';
import { humanDuration, type DayBar } from './uptimemath.ts';

type PublicState = 'up' | 'down' | 'maintenance' | 'paused' | 'unknown';
type PublicMonitor = { id: string; name: string; status: PublicState; uptime: { '24h': number | null; '30d': number | null; '90d': number | null }; days: { day: string; state: DayBar['state']; uptime: number | null }[] };
type PublicIncident = { monitor: string; name: string; startedAt: string; endedAt: string | null; durationSeconds: number; error?: string | null };
export type PublicStatus = { title: string; status: 'up' | 'degraded' | 'down' | 'unknown'; updatedAt: string; monitors: PublicMonitor[]; incidents: PublicIncident[] };

/** Per page: a snapshot refreshed at most every 30 s. */
const snaps = new Map<string, { at: number; key: string; data: PublicStatus }>();

function publicState(s: string): PublicState {
  return s === 'up' || s === 'down' || s === 'maintenance' ? s : s === 'paused' || s === 'off' ? 'paused' : 'unknown';
}

export function statusSnapshot(c: StatusPageConfig): PublicStatus {
  const key = JSON.stringify(c);
  const snap = snaps.get(c.id);
  if (snap && snap.key === key && Date.now() - snap.at < 30_000) return snap.data;
  const monitors: PublicMonitor[] = [];
  const incidents: PublicIncident[] = [];
  for (const e of c.monitors) {
    const m = getMonitor(e.monitorId);
    if (!m) continue;
    const s = summarize(m);
    monitors.push({
      id: e.publicId,
      name: e.name,
      status: publicState(m.state.status),
      uptime: { '24h': s.uptime['24h'], '30d': s.uptime['30d'], '90d': s.uptime['90d'] },
      days: s.days.map((d) => ({ day: d.day, state: d.state, uptime: d.pct })),
    });
    for (const i of listIncidents(null, m.id, 20)) {
      if (Date.now() - i.startedAt > 90 * 86_400_000) continue;
      incidents.push({
        monitor: e.publicId,
        name: e.name,
        startedAt: new Date(i.startedAt).toISOString(),
        endedAt: i.endedAt ? new Date(i.endedAt).toISOString() : null,
        durationSeconds: Math.round(i.durationMs / 1000),
        ...(c.showErrors ? { error: i.error } : {}),
      });
    }
  }
  incidents.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  const states = monitors.map((m) => m.status);
  const status = !states.length ? 'unknown' : states.every((s) => s === 'down') ? 'down' : states.includes('down') ? 'degraded' : states.some((s) => s === 'up' || s === 'maintenance') ? 'up' : 'unknown';
  const data: PublicStatus = { title: c.title, status, updatedAt: new Date().toISOString(), monitors, incidents: incidents.slice(0, 30) };
  snaps.set(c.id, { at: Date.now(), key, data });
  if (snaps.size > 50) for (const id of [...snaps.keys()]) if (!statusPageById(id)) snaps.delete(id);
  return data;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
const pct = (v: number | null) => (v == null ? '–' : `${v >= 99.995 ? '100' : v.toFixed(2)}%`);

const STATE_TEXT: Record<PublicState, string> = { up: 'Operational', down: 'Down', maintenance: 'Maintenance', paused: 'Paused', unknown: 'No data yet' };
const OVERALL_TEXT = { up: 'All systems operational', degraded: 'Some systems are down', down: 'All systems are down', unknown: 'Waiting for the first checks' };

function renderHtml(d: PublicStatus): string {
  const rows = d.monitors
    .map((m) => {
      const bars = m.days
        .map((b) => `<i class="b ${b.state}" title="${esc(b.day)}: ${b.uptime == null ? (b.state === 'maintenance' ? 'maintenance' : 'no data') : `${pct(b.uptime)} up`}"></i>`)
        .join('');
      return `<section class="m"><div class="mh"><span class="dot ${m.status}"></span><span class="mn">${esc(m.name)}</span><span class="ms ${m.status}">${STATE_TEXT[m.status]}</span></div>
<div class="bars" role="img" aria-label="Daily uptime, last 90 days">${bars}</div>
<div class="ml"><span>90 days ago</span><span>${pct(m.uptime['90d'])} uptime · 30 days ${pct(m.uptime['30d'])} · 24 h ${pct(m.uptime['24h'])}</span><span>Today</span></div></section>`;
    })
    .join('\n');
  const incidents = d.incidents.length
    ? d.incidents
        .map((i) => {
          const start = new Date(i.startedAt);
          return `<li><div><strong>${esc(i.name)}</strong> ${i.endedAt ? `was down for ${humanDuration(i.durationSeconds * 1000)}` : '<span class="ms down">is down</span>'}</div>
<div class="faint"><time datetime="${esc(i.startedAt)}">${esc(start.toUTCString().replace(' GMT', ' UTC'))}</time>${i.error ? ` · ${esc(i.error)}` : ''}</div></li>`;
        })
        .join('\n')
    : '<li class="faint">No incidents in the last 90 days.</li>';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(d.title)}</title><meta http-equiv="refresh" content="60"><meta name="robots" content="noindex">
<style>
:root{--bg:#f6f6f2;--card:#fff;--text:#1b1c18;--faint:#74736b;--line:#e3e2da;--up:#2fae6b;--down:#e0483a;--maint:#6c86f0;--none:#dddcd3;--partial:#e7a63a}
@media (prefers-color-scheme:dark){:root{--bg:#0c0d0b;--card:#151613;--text:#e9e8e1;--faint:#9a998f;--line:#262722;--none:#2a2b26}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:15px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
.w{max-width:760px;margin:0 auto;padding:40px 16px 60px}h1{font-size:26px;letter-spacing:-.02em;margin:0 0 18px;font-weight:650}
.ov{display:flex;align-items:center;gap:10px;padding:16px 18px;border-radius:12px;background:var(--card);border:1px solid var(--line);font-weight:600;margin-bottom:22px}
.ov.up{border-color:color-mix(in srgb,var(--up) 40%,var(--line))}.ov.down,.ov.degraded{border-color:color-mix(in srgb,var(--down) 45%,var(--line))}
.m{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px 16px;margin-bottom:12px}
.mh{display:flex;align-items:center;gap:9px;margin-bottom:10px}.mn{font-weight:600;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dot{width:9px;height:9px;border-radius:50%;background:var(--none);flex:none}.dot.up{background:var(--up)}.dot.down{background:var(--down)}.dot.maintenance{background:var(--maint)}
.ms{font-size:13px;color:var(--faint)}.ms.up{color:var(--up)}.ms.down{color:var(--down)}.ms.maintenance{color:var(--maint)}
.bars{display:flex;gap:2px;height:30px}.b{flex:1;border-radius:2px;background:var(--none);min-width:2px}.b.up{background:var(--up)}.b.partial{background:var(--partial)}.b.down{background:var(--down)}.b.maintenance{background:var(--maint)}
.ml{display:flex;justify-content:space-between;gap:8px;font-size:12px;color:var(--faint);margin-top:6px}.ml span:nth-child(2){text-align:center}
@media (max-width:520px){.ml span:first-child,.ml span:last-child{display:none}.ml{justify-content:center}}
h2{font-size:17px;margin:30px 0 10px}ul{list-style:none;margin:0;padding:0}li{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:10px 14px;margin-bottom:8px}
.faint{color:var(--faint);font-size:13px}footer{margin-top:30px;font-size:12px;color:var(--faint)}
</style></head><body><main class="w">
<h1>${esc(d.title)}</h1>
<div class="ov ${d.status}"><span class="dot ${d.status === 'degraded' ? 'down' : d.status}"></span>${OVERALL_TEXT[d.status]}</div>
${rows || '<p class="faint">Nothing is shown on this page yet.</p>'}
<h2>Incidents</h2><ul>${incidents}</ul>
<footer>Updated <time datetime="${esc(d.updatedAt)}">${esc(new Date(d.updatedAt).toUTCString().replace(' GMT', ' UTC'))}</time> · checked every minute · powered by Servify</footer>
</main></body></html>`;
}

/** A shields-style badge: the display name on the left, state and 30-day uptime on the right. */
function renderBadge(m: PublicMonitor): string {
  const label = m.name.length > 40 ? `${m.name.slice(0, 39)}…` : m.name;
  const value = m.status === 'up' ? `up · ${pct(m.uptime['30d'])}` : m.status === 'down' ? 'down' : m.status === 'maintenance' ? 'maintenance' : m.status === 'paused' ? 'paused' : 'no data';
  const color = m.status === 'up' ? '#2fae6b' : m.status === 'down' ? '#e0483a' : m.status === 'maintenance' ? '#6c86f0' : '#9f9f9f';
  const w = (s: string) => Math.round(s.length * 6.6 + 12);
  const lw = w(label);
  const vw = w(value);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${lw + vw}" height="20" role="img" aria-label="${esc(label)}: ${esc(value)}"><title>${esc(label)}: ${esc(value)}</title>
<clipPath id="r"><rect width="${lw + vw}" height="20" rx="3"/></clipPath><g clip-path="url(#r)"><rect width="${lw}" height="20" fill="#555"/><rect x="${lw}" width="${vw}" height="20" fill="${color}"/></g>
<g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="11"><text x="${lw / 2}" y="14">${esc(label)}</text><text x="${lw + vw / 2}" y="14">${esc(value)}</text></g></svg>`;
}

export type StatusResponse = { status: number; headers: Record<string, string>; body: string };

const COMMON = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'SAMEORIGIN' };
const notFound = (): StatusResponse => ({ status: 404, headers: { ...COMMON, 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }, body: 'Not found' });

/**
 * Answer a status page request. `via`: 'domain' (the status domain: the page is at /) or 'path' (the dashboard path).
 * Null when the page is off or the path isn't the page's (the caller goes on as it would without a status page).
 */
export function statusResponse(pageId: string, via: 'domain' | 'path', url: string, method = 'GET'): StatusResponse | null {
  const c = statusPageById(pageId);
  if (!c || !c.enabled) return null;
  let path = url.split('?')[0];
  if (via === 'path') {
    if (!c.path || !(path === c.path || path.startsWith(`${c.path}/`))) return null;
    path = path.slice(c.path.length) || '/';
  } else if (!c.domain) return null;
  if (method !== 'GET' && method !== 'HEAD') return { status: 405, headers: { ...COMMON, allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8' }, body: 'Only GET' };
  if (path === '/' || path === '' || path === '/index.html') {
    // A CSP that allows nothing but the inline styles: the page runs no script at all.
    return { status: 200, headers: { ...COMMON, 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=30', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'" }, body: renderHtml(statusSnapshot(c)) };
  }
  if (path === '/status.json') {
    return { status: 200, headers: { ...COMMON, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=30', 'access-control-allow-origin': '*' }, body: JSON.stringify(statusSnapshot(c)) };
  }
  const b = /^\/badge\/([a-z0-9]{1,40})\.svg$/.exec(path);
  if (b) {
    const m = statusSnapshot(c).monitors.find((x) => x.id === b[1]);
    if (!m) return notFound();
    return { status: 200, headers: { ...COMMON, 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'public, max-age=60', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'" }, body: renderBadge(m) };
  }
  return notFound();
}
