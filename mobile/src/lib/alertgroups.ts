/**
 * Turns the alert inbox (GET /api/alerts, newest first) into what the Alerts screen shows:
 *
 * - an **incident** per problem and its all-clear: "next.example.com is down" and "… is back up" become one row that
 *   says how long it lasted, or that it is still going on. Repeats of the same problem before the all-clear join it.
 * - a **burst** when several of the same kind start within a few minutes ("12 sites went down"), which happens when
 *   a whole server or the connection goes away.
 * - a **single** for everything else (a deploy worked, Servify updated …); repeats of the same notice in a row
 *   (a certificate that fails every day) join into one row too.
 *
 * Pure functions on the alerts alone (event, level, service, title), so it works with every Servify version and for
 * alerts sent before this existed.
 */
import type { AlertView } from './push.ts';

/** Kinds of problems with an all-clear: the incidents. */
type Family = 'monitor' | 'traffic' | 'health' | 'node' | 'job' | 'backup' | 'deploy' | 'usage';

export type Incident = {
  kind: 'incident';
  key: string;
  family: Family;
  /** Oldest first: the problem, its repeats, and the all-clear (last) when there is one. */
  alerts: AlertView[];
  problem: AlertView;
  resolvedBy: AlertView | null;
  start: number;
  /** When it ended (the all-clear), or null while it goes on. */
  end: number | null;
  /** How many problem notices it took (a job failing 3 times before it recovered: 3). */
  repeats: number;
};
export type Single = { kind: 'single'; key: string; alerts: AlertView[]; start: number; last: AlertView };
export type Burst = { kind: 'burst'; key: string; family: Family | null; event: string; members: (Incident | Single)[]; start: number };
export type Item = Incident | Single | Burst;

const FAMILY: Record<string, Family> = {
  'monitor.down': 'monitor',
  'monitor.up': 'monitor',
  'traffic.errors': 'traffic',
  'traffic.slow': 'traffic',
  'traffic.recovered': 'traffic',
  'job.failed': 'job',
  'backup.failed': 'backup',
  'backup.succeeded': 'backup',
  'deploy.failed': 'deploy',
  'deploy.succeeded': 'deploy',
  'server.usage': 'usage',
};

function familyOf(a: AlertView): Family | null {
  if (a.event === 'service.crashed' || a.event === 'service.recovered') return /^Server .+ is (offline|back online)/.test(a.title) ? 'node' : a.serviceId ? 'health' : null;
  return FAMILY[a.event] ?? null;
}

/** Traffic problems come in kinds, and each all-clear names its own (spikerules.ts describe / describeEnd). */
function trafficKind(a: AlertView): string | null {
  if (a.event === 'traffic.slow' || /response times back/.test(a.title)) return 'slow';
  if (/unreachable|reachable again/.test(a.title)) return 'down';
  if (/server errors/.test(a.title)) return 'errors';
  if (/errors for visitors|visitors get errors/.test(a.title)) return 'client';
  return null; // "no more traffic": ends whatever is open on that service
}

/** What a problem and its all-clear have in common. */
function topicOf(a: AlertView, f: Family): string {
  const s = a.serviceId ?? a.projectId ?? '';
  switch (f) {
    case 'monitor':
      // Several monitors can watch one service: their names tell them apart.
      return `monitor:${s}:${a.title.replace(/ is (down|back up)\b.*$/, '')}`;
    case 'traffic':
      return `traffic:${s}:${trafficKind(a) ?? '*'}`;
    case 'node':
      return `node:${a.title.replace(/^Server (.+?) is (offline|back online).*$/, '$1')}`;
    case 'usage':
      return `usage:${a.title.replace(/ (at|back to) \d.*$/, '')}`;
    default:
      return `${f}:${s}`;
  }
}

const isProblem = (a: AlertView) => a.level === 'error';

/** Group an inbox (any order). Returns items newest first, by when they started. */
export function groupAlerts(alerts: AlertView[], burstMs = 5 * 60_000): Item[] {
  const sorted = [...alerts].sort((a, b) => a.id - b.id);
  const open = new Map<string, Incident>();
  const items: (Incident | Single)[] = [];
  let lastSingle: Single | null = null;
  for (const a of sorted) {
    const f = familyOf(a);
    if (f) {
      const topic = topicOf(a, f);
      if (isProblem(a)) {
        const inc = open.get(topic);
        if (inc) {
          inc.alerts.push(a);
          inc.repeats++;
        } else {
          const n: Incident = { kind: 'incident', key: `i${a.id}`, family: f, alerts: [a], problem: a, resolvedBy: null, start: a.ts, end: null, repeats: 1 };
          open.set(topic, n);
          items.push(n);
        }
        lastSingle = null;
        continue;
      }
      // An all-clear: ends the open problem it belongs to (a traffic all-clear without a kind ends all of them).
      const ends = topic.endsWith(':*') ? [...open.keys()].filter((k) => k.startsWith(topic.slice(0, -1))) : open.has(topic) ? [topic] : [];
      if (ends.length) {
        for (const k of ends) {
          const inc = open.get(k)!;
          inc.alerts.push(a);
          inc.resolvedBy = a;
          inc.end = a.ts;
          open.delete(k);
        }
        lastSingle = null;
        continue;
      }
    }
    // Everything else; the same notice again right after joins the previous row.
    const same = lastSingle && lastSingle.last.event === a.event && lastSingle.last.level === a.level && lastSingle.last.serviceId === a.serviceId && lastSingle.last.title.replace(/\d+/g, '#') === a.title.replace(/\d+/g, '#');
    if (same && lastSingle) {
      lastSingle.alerts.push(a);
      lastSingle.last = a;
    } else {
      lastSingle = { kind: 'single', key: `s${a.id}`, alerts: [a], start: a.ts, last: a };
      items.push(lastSingle);
    }
  }
  return bursts(items, burstMs).sort((a, b) => b.start - a.start);
}

/**
 * Problems of the same kind starting within `burstMs` of the first, three or more: one row. Routine notices (a
 * backup or deploy worked, an update is available) group from two, within `quietMs`: the nightly backups are one row.
 */
function bursts(items: (Incident | Single)[], burstMs: number, quietMs = 90 * 60_000): Item[] {
  const kindOf = (it: Incident | Single) => (it.kind === 'incident' ? `i:${it.family}` : `s:${it.last.event}:${it.last.level}`);
  const routine = (it: Incident | Single) => it.kind === 'single' && !isProblem(it.last);
  const out: Item[] = [];
  const byStart = [...items].sort((a, b) => a.start - b.start);
  const used = new Set<Incident | Single>();
  for (let i = 0; i < byStart.length; i++) {
    const first = byStart[i];
    if (used.has(first)) continue;
    const k = kindOf(first);
    const members = [first];
    const within = routine(first) ? quietMs : burstMs;
    for (let j = i + 1; j < byStart.length && byStart[j].start - first.start <= within; j++) if (!used.has(byStart[j]) && kindOf(byStart[j]) === k) members.push(byStart[j]);
    if (members.length >= (routine(first) ? 2 : 3)) {
      for (const m of members) used.add(m);
      out.push({ kind: 'burst', key: `b${members[0].key}`, family: first.kind === 'incident' ? first.family : null, event: first.kind === 'incident' ? first.problem.event : first.last.event, members, start: first.start });
    } else {
      used.add(first);
      out.push(first);
    }
  }
  return out;
}

export const isOpen = (it: Item): boolean => (it.kind === 'incident' ? it.end === null : it.kind === 'burst' ? it.members.some(isOpen) : false);
/** Problems: incidents, bursts of them, and notices at error level. */
export const isProblemItem = (it: Item): boolean => (it.kind === 'single' ? isProblem(it.last) : it.kind === 'burst' ? it.members.some(isProblemItem) : true);
export const alertsOf = (it: Item): AlertView[] => (it.kind === 'burst' ? it.members.flatMap(alertsOf) : it.alerts);
export const newestId = (it: Item): number => Math.max(...alertsOf(it).map((a) => a.id));

/** "45 s", "6 min", "2 h 5 min", "3 days". */
export function span(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
  return `${Math.round(h / 24)} days`;
}

const NOUN: Record<Family, [string, string, string]> = {
  // [plural noun, what happened, still-open word]
  monitor: ['sites', 'went down', 'down'],
  traffic: ['services', 'had traffic problems', 'affected'],
  health: ['services', 'went down', 'down'],
  node: ['servers', 'went offline', 'offline'],
  job: ['jobs', 'failed', 'failing'],
  backup: ['backups', 'failed', 'failing'],
  deploy: ['deploys', 'failed', 'failing'],
  usage: ['limits', 'were crossed', 'over'],
};
const SINGLE_BURST: Record<string, string> = {
  'deploy.succeeded': 'deploys worked',
  'backup.succeeded': 'backups worked',
  'image.update': 'image updates available',
  'servify.update': 'Servify updates',
  'auth.failed': 'failed sign-in alerts',
};

/** A burst's title and its one-line summary. */
export function burstText(b: Burst): { title: string; sub: string } {
  const n = b.members.length;
  if (!b.family) return { title: `${n} ${SINGLE_BURST[b.event] ?? 'alerts'}`, sub: '' };
  const [noun, what, still] = NOUN[b.family];
  const incs = b.members as Incident[];
  const openN = incs.filter((m) => m.end === null).length;
  const lastEnd = Math.max(...incs.map((m) => m.end ?? 0));
  return { title: `${n} ${noun} ${what}`, sub: openN ? `${openN} still ${still}` : `All back within ${span(lastEnd - b.start)}` };
}

/** An incident's one-line state: "Resolved after 2 min", "Going on for 3 h · 4 alerts". */
export function incidentState(i: Incident, now = Date.now()): string {
  const rep = i.repeats > 1 ? ` · ${i.repeats} alerts` : '';
  return i.end === null ? `Going on for ${span(now - i.start)}${rep}` : `Resolved after ${span(i.end - i.start)}${rep}`;
}

/** "Today", "Yesterday", "Monday", "5 Dec" (in English, like the rest of the app). */
export function dayLabel(ts: number, now = Date.now()): string {
  const d = new Date(ts);
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((start(new Date(now)) - start(d)) / 86_400_000);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 7) return d.toLocaleDateString('en-GB', { weekday: 'long' });
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(d.getFullYear() !== new Date(now).getFullYear() ? { year: 'numeric' } : {}) });
}
