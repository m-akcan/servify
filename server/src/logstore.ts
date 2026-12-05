/**
 * Persistent runtime logs. Every running replica is followed once; lines are batched into SQLite (one
 * transaction every half second, bounded queue) so logs survive redeploys, scaling and restarts, and live
 * viewers subscribe to the same feed instead of opening their own Docker streams.
 *
 * Retention: SERVIFY_LOG_RETENTION_DAYS (default 7) and at most SERVIFY_LOG_MAX_LINES per service (default 200k).
 *
 * Search index: a contentless FTS5 table with the trigram tokenizer (logs_fts, rowid = logs.id) makes "search across
 * all logs" answer substring queries over millions of lines in milliseconds. It costs disk (about 1.5x the logs table)
 * and roughly doubles the cost of storing a line; SERVIFY_LOG_SEARCH_INDEX=off drops it and search scans instead.
 * New lines are indexed in the same transaction that stores them; lines stored before the index existed (or by an
 * older Servify, which does not know it) are indexed in small background steps, newest first. Until then they sit in
 * "gaps" (kept in kv) that the search scans.
 */
import { EventEmitter } from 'node:events';
import type { StatementSync } from 'node:sqlite';
import { db, kv } from './db.ts';
import { demuxLines } from './docker.ts';
import { dockerForContainer, isOnline } from './nodes.ts';
import { allRuntime } from './engine.ts';
import { bus } from './events.ts';
import { persistPaused, noteSkipped } from './diskguard.ts';
import type { Replica } from './types.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import { inSteps, addRun, emptyRun, serviceIdsIn, hourly, type RunReport } from './retention.ts';

export type LogLine = { ts: number; replica: number; deploymentId: string; stream: 'stdout' | 'stderr'; text: string };

const RETENTION_DAYS = Number(process.env.SERVIFY_LOG_RETENTION_DAYS ?? 7);
const MAX_LINES = Number(process.env.SERVIFY_LOG_MAX_LINES ?? 200_000);
const MAX_QUEUE = 20_000;
const MAX_LINE = 8192;

const feed = new EventEmitter();
feed.setMaxListeners(0);
/** Every service's lines on one channel (search's live mode); service ids never look like this. */
const ALL = Symbol('all');

type Pending = LogLine & { serviceId: string; cid: string };
let queue: Pending[] = [];
/** Services deleted while this process runs: their streams' last lines (drained for a few seconds) are not stored. */
const gone = new Set<string>();
let dropped = 0;

const insert = db.prepare('INSERT INTO logs (service_id, deployment_id, cid, replica, ts, stream, text, level) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');

/** Many apps log everything to stderr, so the level comes from what a line says, not its stream (as the app colours it). */
export function levelOf(text: string): 0 | 1 | 2 {
  return /\b(error|err|fatal|panic|exception|failed|crit(ical)?)\b/i.test(text) ? 2 : /\b(warn(ing)?)\b/i.test(text) ? 1 : 0;
}

// ───────────────────────────── search index ─────────────────────────────

const GAPS_KEY = 'logsearch.gaps';
type Gap = [number, number];
let fts: { insert: StatementSync; del: StatementSync; reset: StatementSync } | null = null;
/** Id ranges (inclusive) of stored lines that are not in the search index yet. */
let gaps: Gap[] = [];

function saveGaps() {
  gaps = gaps.filter(([a, b]) => b >= a).sort((x, y) => y[1] - x[1]);
  kv.set(GAPS_KEY, JSON.stringify(gaps));
}

/** Oldest and newest stored id (two queries: SQLite only uses the rowid shortcut for a lone MIN or MAX). */
export function idSpan(): { lo: number | null; hi: number | null } {
  const lo = (db.prepare('SELECT MIN(id) AS m FROM logs').get() as { m: number | null }).m;
  const hi = (db.prepare('SELECT MAX(id) AS m FROM logs').get() as { m: number | null }).m;
  return { lo, hi };
}

/** Create (or drop) the search index. Only the running server does this (startLogCollector), never a CLI command or selftest. */
export function initSearchIndex() {
  const off = /^(0|off|false|no)$/i.test(process.env.SERVIFY_LOG_SEARCH_INDEX ?? '');
  const exists = !!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'logs_fts'").get();
  if (off) {
    if (exists) {
      db.exec('DROP TABLE logs_fts');
      kv.delete(GAPS_KEY);
      console.log('[logs] search index removed (SERVIFY_LOG_SEARCH_INDEX=off); searches scan the stored lines');
    }
    return;
  }
  try {
    const span = idSpan();
    if (!exists) {
      db.exec('BEGIN');
      db.exec("CREATE VIRTUAL TABLE logs_fts USING fts5(text, content='', contentless_delete=1, tokenize='trigram')");
      gaps = span.hi != null ? [[span.lo!, span.hi]] : [];
      saveGaps();
      db.exec('COMMIT');
    } else {
      gaps = JSON.parse(kv.get(GAPS_KEY) ?? '[]') as Gap[];
      // Lines stored by an older Servify since (it does not index): a new gap above the newest indexed line.
      const top = Math.max((db.prepare('SELECT rowid AS m FROM logs_fts ORDER BY rowid DESC LIMIT 1').get() as { m: number } | undefined)?.m ?? 0, ...gaps.map((g) => g[1]));
      if (span.hi != null && span.hi > top) gaps.push([top + 1, span.hi]);
      // Gone through retention (or older versions deleting lines): no need to index what is not there.
      if (span.lo != null) gaps = gaps.filter((g) => g[1] >= span.lo!).map(([a, b]) => [Math.max(a, span.lo!), b] as Gap);
      saveGaps();
    }
    // Deleting from a contentless FTS5 table leaves the connection's last_insert_rowid at an internal value beyond what
    // a JS number holds, and every later .run() on this connection would then throw: put it back with a tiny insert.
    db.exec('CREATE TEMP TABLE IF NOT EXISTS servify_rowid_reset (x INTEGER PRIMARY KEY)');
    fts = {
      insert: db.prepare('INSERT INTO logs_fts (rowid, text) VALUES (?, ?)'),
      del: db.prepare('DELETE FROM logs_fts WHERE rowid IN (SELECT value FROM json_each(?))'),
      reset: db.prepare('INSERT OR REPLACE INTO temp.servify_rowid_reset (x) VALUES (1)'),
    };
    fts.insert.setReadBigInts(true);
    fts.del.setReadBigInts(true);
  } catch (e) {
    try {
      db.exec('ROLLBACK');
    } catch {}
    fts = null;
    console.warn(`[logs] no search index (${(e as Error).message}); searches scan the stored lines`);
  }
}
/** Is the search index on, and which id ranges does it not cover yet? */
export function searchIndexState(): { on: boolean; gaps: Gap[] } {
  return { on: !!fts, gaps: fts ? gaps.map((g) => [...g] as Gap) : [] };
}

const BACKFILL_CHUNK = 2000;
/** One step of indexing older lines (newest gap first). Returns whether there is more to do. */
export function backfillStep(): boolean {
  if (!fts || !gaps.length || persistPaused()) return false;
  const g = gaps[0];
  const lo = Math.max(g[0], g[1] - BACKFILL_CHUNK + 1);
  const rows = db.prepare('SELECT id, text, level FROM logs WHERE id >= ? AND id <= ?').all(lo, g[1]) as { id: number; text: string; level: number | null }[];
  const setLevel = db.prepare('UPDATE logs SET level = ? WHERE id = ?');
  db.exec('BEGIN');
  try {
    for (const r of rows) {
      fts.insert.run(r.id, r.text);
      if (r.level == null) setLevel.run(levelOf(r.text), r.id);
    }
    fts.reset.run();
    g[1] = lo - 1;
    saveGaps();
    db.exec('COMMIT');
  } catch (e) {
    try {
      db.exec('ROLLBACK');
    } catch {}
    console.error('[logs] search index step failed:', (e as Error).message);
    return false;
  }
  return gaps.length > 0;
}

function backfillLoop() {
  const more = backfillStep();
  setTimeout(backfillLoop, more ? 40 : 60_000).unref?.();
}

/** Delete stored lines by id, from the search index too, in chunks (each its own short transaction). */
function deleteIds(ids: number[]): number {
  let n = 0;
  const del = db.prepare('DELETE FROM logs WHERE id IN (SELECT value FROM json_each(?))');
  for (let i = 0; i < ids.length; i += 5000) {
    const chunk = JSON.stringify(ids.slice(i, i + 5000));
    db.exec('BEGIN');
    try {
      n += Number(del.run(chunk).changes);
      fts?.del.run(chunk);
      db.exec('COMMIT');
    } catch (e) {
      try {
        db.exec('ROLLBACK');
      } catch {}
      throw e;
    } finally {
      fts?.reset.run();
    }
  }
  return n;
}

/**
 * While the data disk is in low-disk protection, lines are not stored: the newest of each service stay here instead,
 * so the dashboard (backlog and history) still shows them, and they are written once there is room again.
 */
const MEM_TAIL = Number(process.env.SERVIFY_LOG_MEMORY_LINES ?? 2000);
const memTail = new Map<string, Pending[]>();

function keepInMemory(batch: Pending[]) {
  for (const l of batch) {
    let t = memTail.get(l.serviceId);
    if (!t) memTail.set(l.serviceId, (t = []));
    t.push(l);
    if (t.length > MEM_TAIL * 1.25) t.splice(0, t.length - MEM_TAIL);
  }
  noteSkipped('logLines', batch.length);
}

export function flushLogs() {
  if (persistPaused()) {
    if (queue.length) keepInMemory(queue.splice(0, queue.length));
    return;
  }
  let batch = queue;
  if (memTail.size) {
    // Back above the line: the lines kept in memory meanwhile go in first (the newest of each service).
    batch = [...[...memTail.values()].flatMap((t) => t.slice(-MEM_TAIL)), ...queue];
    memTail.clear();
  }
  if (!batch.length) return;
  queue = [];
  db.exec('BEGIN');
  try {
    for (const l of batch) {
      const r = insert.run(l.serviceId, l.deploymentId, l.cid, l.replica, l.ts, l.stream, l.text, levelOf(l.text));
      if (fts) {
        try {
          fts.insert.run(r.lastInsertRowid, l.text);
        } catch (e) {
          // The index must never cost a stored line: stop indexing (searches scan instead); the next start
          // finds the unindexed lines and indexes them in the background.
          console.error('[logs] search index write failed, searching without it until the next start:', (e as Error).message);
          try {
            fts.reset.run();
          } catch {}
          fts = null;
        }
      }
    }
    fts?.reset.run();
    db.exec('COMMIT');
  } catch (e) {
    // SQLite has already rolled back on some errors (disk full): a second ROLLBACK throws, and this runs in a timer.
    try {
      db.exec('ROLLBACK');
    } catch {}
    console.error('[logs] write failed:', (e as Error).message);
  }
}

function parseTs(line: string): { ts: number; text: string } {
  const sp = line.indexOf(' ');
  const t = Date.parse(line.slice(0, sp));
  if (sp > 0 && Number.isFinite(t)) return { ts: t, text: line.slice(sp + 1) };
  return { ts: Date.now(), text: line };
}

/** A line from Servify itself in a service's logs (e.g. "restarted replica #0"), next to the container output. */
export function appendServiceLog(serviceId: string, deploymentId: string, replica: number, text: string) {
  // Its own cid: lastTs(cid) decides where a container's stream resumes, so a line under the real cid could hide output.
  if (gone.has(serviceId)) return;
  const line: Pending = { ts: Date.now(), replica, deploymentId, stream: 'stderr', text: `[servify] ${text}`.slice(0, MAX_LINE), serviceId, cid: 'servify' };
  if (queue.length >= MAX_QUEUE) {
    queue.shift();
    dropped++;
  }
  queue.push(line);
  feed.emit(serviceId, line);
  feed.emit(ALL, line);
}

// ───────────────────────────── collector ─────────────────────────────

const following = new Map<string, () => void>();

function lastTs(cid: string): number {
  const r = db.prepare('SELECT MAX(ts) AS ts FROM logs WHERE cid = ?').get(cid) as { ts: number | null };
  return r.ts ?? 0;
}

function attach(r: Replica) {
  if (following.has(r.containerId)) return;
  let res: any = null;
  let dead = false;
  following.set(r.containerId, () => {
    dead = true;
    res?.destroy();
  });
  (async () => {
    try {
      const since = lastTs(r.containerId);
      res = await dockerForContainer(r.containerId).logs(r.containerId, { follow: true, tail: since ? 'all' : 1000, since: since ? since / 1000 : undefined });
      if (dead) return res.destroy();
      for await (const f of demuxLines(res)) {
        const { ts, text } = parseTs(f.text);
        if (ts <= since || gone.has(r.serviceId)) continue; // resumed stream: skip what we already stored
        const line: Pending = { ts, replica: r.index, deploymentId: r.deploymentId, stream: f.stream, text: text.length > MAX_LINE ? `${text.slice(0, MAX_LINE)}…` : text, serviceId: r.serviceId, cid: r.containerId };
        if (queue.length >= MAX_QUEUE) {
          queue.shift();
          dropped++;
        }
        queue.push(line);
        feed.emit(r.serviceId, line);
        feed.emit(ALL, line);
      }
    } catch {}
    following.delete(r.containerId);
  })();
}

function sync() {
  const reps = allRuntime().filter((r) => r.dockerState === 'running');
  const live = new Set(reps.map((r) => r.containerId));
  for (const r of reps) if (isOnline(r.nodeId)) attach(r); // offline servers: resume (with `since`) once back
  for (const [cid, stop] of following) if (!live.has(cid)) {
    // Let the stream drain its last lines (crash output!) before letting go.
    setTimeout(stop, 3000);
    following.delete(cid);
  }
}

/** Lines deleted per step: each one also comes out of the trigram search index, the expensive part on a slow disk. */
const PRUNE_STEP = 300;

/**
 * Lines past the retention (age, and count per service) are deleted, a few hundred per step with pauses in between,
 * so the router keeps serving while it runs (retention.ts).
 */
export async function pruneLogs(): Promise<RunReport> {
  flushLogs();
  const cutoff = Date.now() - RETENTION_DAYS * 86400_000;
  const older = db.prepare(`SELECT id FROM logs WHERE service_id = ? AND ts < ? LIMIT ${PRUNE_STEP}`);
  // The newest MAX_LINES lines of a service end at this timestamp; anything older goes (walks the service_id, ts index).
  const capTs = db.prepare('SELECT ts FROM logs WHERE service_id = ? ORDER BY ts DESC LIMIT 1 OFFSET ?');
  let report = emptyRun();
  for (const s of serviceIdsIn('logs')) {
    const cap = capTs.get(s, MAX_LINES) as { ts: number } | undefined;
    const before = cap ? Math.max(cutoff, cap.ts) : cutoff;
    report = addRun(report, await inSteps(() => deleteIds((older.all(s, before) as { id: number }[]).map((r) => r.id))));
    await sleep(PAUSE_BETWEEN_SERVICES);
  }
  if (fts && gaps.length) {
    const lo = (db.prepare('SELECT MIN(id) AS m FROM logs').get() as { m: number | null }).m;
    gaps = lo == null ? [] : gaps.filter((g) => g[1] >= lo).map(([a, b]) => [Math.max(a, lo), b] as Gap);
    saveGaps();
  }
  return report;
}
const PAUSE_BETWEEN_SERVICES = 30;

export function startLogCollector() {
  initSearchIndex();
  setInterval(flushLogs, 500);
  setInterval(sync, 5000);
  // First a minute after start, then hourly; the access log and metrics clean up 20 and 40 minutes later.
  hourly('logs', 60_000, async () => {
    const r = await pruneLogs();
    if (dropped) {
      console.warn(`[logs] dropped ${dropped} lines under load`);
      dropped = 0;
    }
    return r;
  });
  setTimeout(backfillLoop, 5_000).unref?.();
  bus.subscribe((ev) => {
    if (ev.type === 'replicas') sync();
    if (ev.type === 'service.deleted') {
      gone.add(ev.serviceId);
      queue = queue.filter((l) => l.serviceId !== ev.serviceId);
      memTail.delete(ev.serviceId);
      flushLogs();
      try {
        deleteIds((db.prepare('SELECT id FROM logs WHERE service_id = ?').all(ev.serviceId) as { id: number }[]).map((r) => r.id));
      } catch (e) {
        // Never let log cleanup fail a delete: retention removes what is left.
        console.error('[logs] could not remove the deleted service\'s lines:', (e as Error).message);
      }
    }
  });
  sync();
}

// ───────────────────────────── queries ─────────────────────────────

export function queryLogs(
  serviceId: string,
  opts: { tail?: number; since?: number; until?: number; search?: string; deploymentId?: string; stream?: 'stdout' | 'stderr' } = {},
): LogLine[] {
  flushLogs();
  const where = ['service_id = ?'];
  const params: (string | number)[] = [serviceId];
  if (opts.since) {
    where.push('ts >= ?');
    params.push(opts.since);
  }
  if (opts.until) {
    where.push('ts <= ?');
    params.push(opts.until);
  }
  if (opts.deploymentId) {
    where.push('deployment_id = ?');
    params.push(opts.deploymentId);
  }
  if (opts.stream) {
    where.push('stream = ?');
    params.push(opts.stream);
  }
  if (opts.search) {
    where.push("text LIKE ? ESCAPE '\\'");
    params.push(`%${opts.search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
  }
  const tail = Math.max(1, Math.min(opts.tail ?? 300, 10_000));
  const rows = db
    .prepare(`SELECT ts, replica, deployment_id AS deploymentId, stream, text FROM logs WHERE ${where.join(' AND ')} ORDER BY ts DESC, id DESC LIMIT ?`)
    .all(...params, tail) as LogLine[];
  rows.reverse();
  const mem = memTail.get(serviceId);
  if (!mem?.length) return rows;
  // Lines kept in memory during low-disk protection (not in the database yet), filtered the same way.
  const needle = opts.search?.toLowerCase();
  const extra = mem
    .filter((l) => (!opts.since || l.ts >= opts.since) && (!opts.until || l.ts <= opts.until) && (!opts.deploymentId || l.deploymentId === opts.deploymentId) && (!opts.stream || l.stream === opts.stream) && (!needle || l.text.toLowerCase().includes(needle)))
    .map((l) => ({ ts: l.ts, replica: l.replica, deploymentId: l.deploymentId, stream: l.stream, text: l.text }));
  return [...rows, ...extra].sort((a, b) => a.ts - b.ts).slice(-tail);
}

export function subscribeLogs(serviceId: string, fn: (l: LogLine) => void): () => void {
  const h = (l: Pending) => fn({ ts: l.ts, replica: l.replica, deploymentId: l.deploymentId, stream: l.stream, text: l.text });
  feed.on(serviceId, h);
  return () => feed.off(serviceId, h);
}

/** Every service's new lines (with the service id), for search's live mode. */
export function subscribeAllLogs(fn: (l: LogLine & { serviceId: string }) => void): () => void {
  const h = (l: Pending) => fn({ ts: l.ts, replica: l.replica, deploymentId: l.deploymentId, stream: l.stream, text: l.text, serviceId: l.serviceId });
  feed.on(ALL, h);
  return () => feed.off(ALL, h);
}

export function logStats(serviceId: string) {
  flushLogs();
  return db.prepare('SELECT COUNT(*) AS lines, MIN(ts) AS oldest FROM logs WHERE service_id = ?').get(serviceId) as { lines: number; oldest: number | null };
}
