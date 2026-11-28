/**
 * Search across all logs: one query over the stored runtime logs of every service (logstore.ts), newest first.
 *
 * How it stays bounded on a home server with millions of lines: ids are walked from newest to oldest in windows, the
 * event loop gets a turn between windows, and the walk stops at the limit or after a time budget. The answer then
 * carries `next` (where to carry on) and `done: false`, so a slow search pages instead of hanging. Inside a window the
 * trigram index (when on, and outside its not-yet-indexed gaps) finds candidates for words of 3+ characters; otherwise
 * SQL LIKE narrows. Either way one JS predicate decides what is a hit, the same one live mode uses.
 *
 * Query language: words must all appear (any order, case-insensitive); "quoted text" must appear as written. Regex
 * mode takes a JavaScript regular expression (case-insensitive) and runs it in a vm context with a timeout, so one
 * catastrophic pattern cannot freeze the server.
 */
import vm from 'node:vm';
import { setImmediate as tick } from 'node:timers/promises';
import { db } from './db.ts';
import { flushLogs, idSpan, levelOf, searchIndexState, subscribeAllLogs } from './logstore.ts';
import { HttpError } from './util.ts';
import type { Principal } from './auth.ts';
import { inReach, reachIds } from './scopes.ts';
import { getProjectOrThrow, getServiceOrThrow } from './ops.ts';

export type Level = 'error' | 'warn';
export type SearchQuery = {
  q?: string;
  regex?: boolean;
  /** Service ids to search (already resolved and in reach), or null for every service the caller reaches. */
  services: Set<string> | null;
  stream?: 'stdout' | 'stderr';
  levels?: Level[];
  since?: number;
  until?: number;
};
export type Hit = {
  id: number | null;
  ts: number;
  serviceId: string;
  serviceName: string;
  serviceSlug: string;
  projectId: string;
  projectName: string;
  deploymentId: string;
  replica: number;
  stream: 'stdout' | 'stderr';
  level: Level | null;
  text: string;
};
export type SearchResult = {
  hits: Hit[];
  /** Pass as `before` to get older hits; null when the search reached the oldest stored line. */
  next: number | null;
  /** false: stopped at the limit or the time budget; there may be more older matches. */
  done: boolean;
  /** Time of the oldest line looked at (to say "searched back to …" when a search stops on its budget). */
  searchedTo: number | null;
  tookMs: number;
  /** How the stored lines were searched: the index, a scan (no index / short words / regex) or both. */
  method: 'index' | 'scan' | 'mixed';
};

const LEVEL_NUM: Record<Level, number> = { warn: 1, error: 2 };
const levelName = (n: number): Level | null => (n === 2 ? 'error' : n === 1 ? 'warn' : null);

// ───────────────────────────── the query ─────────────────────────────

/** Words and "quoted phrases", lower-cased. */
export function parseTerms(q: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(q))) {
    const t = (m[1] ?? m[2]).toLowerCase();
    if (t) out.push(t);
  }
  return out;
}

/**
 * A regex that cannot take exponential time in the usual ways: no backreferences, and no quantified group that
 * itself contains a quantifier or an alternation ("(a+)+", "(a|aa)*"). The vm timeout backs this up.
 */
export function compileRegex(src: string): RegExp {
  if (!src) throw new HttpError(400, 'regex is empty');
  if (src.length > 300) throw new HttpError(400, 'regex is too long (at most 300 characters)');
  if (/\\[1-9]|\\k</.test(src)) throw new HttpError(400, 'backreferences are not allowed in log search');
  // Group nesting: does a group contain a quantifier/alternation, and is the group itself quantified?
  const stack: { risky: boolean }[] = [];
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '\\') {
      i++;
      continue;
    }
    if (c === '[') {
      // skip a character class
      for (i++; i < src.length && src[i] !== ']'; i++) if (src[i] === '\\') i++;
      continue;
    }
    if (c === '(') stack.push({ risky: false });
    else if (c === ')') {
      const g = stack.pop();
      const next = src[i + 1];
      const quantified = next === '*' || next === '+' || (next === '{' && /^\{\d*,\d*\}/.test(src.slice(i + 1)) && !/^\{\d+\}/.test(src.slice(i + 1)));
      if (g?.risky && quantified) throw new HttpError(400, 'this regex could take very long (a repeated group with repetition inside); simplify it');
      if (g?.risky || quantified) if (stack.length) stack[stack.length - 1].risky = true;
    } else if ((c === '*' || c === '+' || c === '{' || c === '|') && stack.length) stack[stack.length - 1].risky = true;
  }
  try {
    return new RegExp(src, 'i');
  } catch (e) {
    throw new HttpError(400, `invalid regex: ${(e as Error).message.replace(/^Invalid regular expression: /, '')}`);
  }
}

/**
 * Plain text every match of a regex must contain (runs outside groups and classes, not made optional by a
 * quantifier), lower-cased: the search index narrows by these and the regex decides. None if there is an alternation.
 */
export function regexLiterals(src: string): string[] {
  if (/(^|[^\\])\|/.test(src.replace(/\[(?:\\.|[^\]])*\]/g, ''))) return [];
  const runs: string[] = [];
  let run = '';
  let depth = 0;
  const end = () => {
    if (run) runs.push(run);
    run = '';
  };
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    let lit: string | null = null;
    if (c === '\\') {
      const n = src[++i] ?? '';
      if (/[^A-Za-z0-9]/.test(n)) lit = n; // \. \- \/ …: the character itself
      else {
        if (depth === 0) end(); // \d \w \b …
        continue;
      }
    } else if (c === '[') {
      for (i++; i < src.length && src[i] !== ']'; i++) if (src[i] === '\\') i++;
      if (depth === 0) end();
      continue;
    } else if (c === '(') {
      if (depth === 0) end();
      depth++;
      continue;
    } else if (c === ')') {
      depth = Math.max(0, depth - 1);
      continue;
    } else if (c === '{') {
      // a {n,m} quantifier: the digits inside are not text
      while (i < src.length && src[i] !== '}') i++;
      if (depth === 0) end();
      continue;
    } else if ('.^$*+?}|'.includes(c)) {
      if (depth === 0) end();
      continue;
    } else lit = c;
    if (depth > 0) continue;
    const q = src[i + 1];
    if (q === '*' || q === '?' || (q === '{' && /^\{0[,}]/.test(src.slice(i + 1)))) end(); // optional: not required
    else if (q === '+' || q === '{') {
      run += lit;
      end();
    } else run += lit;
  }
  end();
  return runs.map((r) => r.toLowerCase()).filter((r) => r.length >= 3);
}

// Regexes run inside a vm context with a timeout: V8 interrupts even a catastrophic backtrack there.
const vmCtx = vm.createContext({ re: null, texts: null });
const vmScript = new vm.Script('(() => { const out = []; for (let i = 0; i < texts.length; i++) if (re.test(texts[i])) out.push(i); return out; })()');
/** Indexes of the texts the regex matches; throws a 400 when it runs out of time. */
function regexMatches(re: RegExp, texts: string[], ms: number): number[] {
  vmCtx.re = re;
  vmCtx.texts = texts;
  try {
    return vmScript.runInContext(vmCtx, { timeout: Math.max(5, Math.round(ms)) }) as number[];
  } catch (e) {
    if ((e as { code?: string }).code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw new HttpError(400, 'the regex took too long; simplify it or add words to narrow the search');
    throw e;
  } finally {
    vmCtx.texts = null;
  }
}

/** terms: what the predicate checks; narrow: substrings SQL (index or LIKE) may narrow by. */
type Compiled = { terms: string[]; narrow: string[]; re: RegExp | null; q: SearchQuery };

export function compileQuery(q: SearchQuery): Compiled {
  const text = (q.q ?? '').trim();
  if (text.length > 500) throw new HttpError(400, 'search text is too long (at most 500 characters)');
  if (q.regex && text) return { terms: [], narrow: regexLiterals(text), re: compileRegex(text), q };
  const terms = parseTerms(text);
  return { terms, narrow: terms, re: null, q };
}

/** Everything but the regex (that runs in batches, in the vm). */
function plainMatch(c: Compiled, serviceId: string, stream: string, text: string, level: number | null): boolean {
  const q = c.q;
  if (q.services && !q.services.has(serviceId)) return false;
  if (q.stream && stream !== q.stream) return false;
  if (q.levels?.length) {
    const lv = level ?? levelOf(text);
    if (!q.levels.some((l) => LEVEL_NUM[l] === lv)) return false;
  }
  if (c.terms.length) {
    const low = text.toLowerCase();
    for (const t of c.terms) if (!low.includes(t)) return false;
  }
  return true;
}

// ───────────────────────────── reach ─────────────────────────────

/** Project of a service from its indexed column (null once deleted). */
export function projectOfService(serviceId: string): string | null {
  const r = db.prepare('SELECT project_id AS p FROM services WHERE id = ?').get(serviceId) as { p: string } | undefined;
  return r?.p ?? null;
}

/**
 * Which services a search covers: the named services and every service of the named projects (together), always
 * within the caller's reach; nothing named = everything in reach (null = every service, for callers that reach all).
 * Something named but out of reach reads exactly like missing.
 */
export function searchScope(p: Principal, named: { projects?: string[]; services?: string[] }): Set<string> | null {
  const projects = (named.projects ?? []).filter(Boolean);
  const services = (named.services ?? []).filter(Boolean);
  if (!projects.length && !services.length) {
    const ids = reachIds(p);
    if (!ids) return null;
    return new Set((db.prepare('SELECT id, project_id AS p FROM services').all() as { id: string; p: string }[]).filter((s) => ids.has(s.p)).map((s) => s.id));
  }
  const out = new Set<string>();
  for (const ref of services) {
    let svc;
    try {
      svc = getServiceOrThrow(ref);
    } catch (e) {
      if (e instanceof HttpError && e.status === 409 && reachIds(p)) throw new HttpError(404, `service not found: ${ref}`);
      throw e;
    }
    if (!inReach(p, svc.projectId)) throw new HttpError(404, `service not found: ${ref}`);
    out.add(svc.id);
  }
  for (const ref of projects) {
    const proj = getProjectOrThrow(ref);
    if (!inReach(p, proj.id)) throw new HttpError(404, `project not found: ${ref}`);
    for (const r of db.prepare('SELECT id FROM services WHERE project_id = ?').all(proj.id) as { id: string }[]) out.add(r.id);
  }
  return out;
}

// ───────────────────────────── names ─────────────────────────────

type SvcInfo = { name: string; slug: string; projectId: string; projectName: string };
/** Service and project names straight from their unsealed columns (no decryption per search). */
function serviceNames(): Map<string, SvcInfo> {
  const projects = new Map(
    (db.prepare(`SELECT id, json_extract(data, '$.name') AS name FROM projects`).all() as { id: string; name: string }[]).map((p) => [p.id, p.name]),
  );
  const out = new Map<string, SvcInfo>();
  for (const s of db.prepare(`SELECT id, project_id AS p, json_extract(data, '$.name') AS name, json_extract(data, '$.slug') AS slug FROM services`).all() as { id: string; p: string; name: string; slug: string }[]) {
    out.set(s.id, { name: s.name ?? s.slug, slug: s.slug, projectId: s.p, projectName: projects.get(s.p) ?? '' });
  }
  return out;
}

type Row = { id: number; service_id: string; deployment_id: string; replica: number; ts: number; stream: 'stdout' | 'stderr'; text: string; level: number | null };

function toHit(r: Row, names: Map<string, SvcInfo>): Hit {
  const s = names.get(r.service_id);
  return {
    id: r.id,
    ts: r.ts,
    serviceId: r.service_id,
    serviceName: s?.name ?? r.service_id,
    serviceSlug: s?.slug ?? '',
    projectId: s?.projectId ?? '',
    projectName: s?.projectName ?? '',
    deploymentId: r.deployment_id,
    replica: r.replica,
    stream: r.stream,
    level: levelName(r.level ?? levelOf(r.text)),
    text: r.text,
  };
}

// ───────────────────────────── search ─────────────────────────────

const COLS = 'l.id, l.service_id, l.deployment_id, l.replica, l.ts, l.stream, l.text, l.level';
const INDEX_WINDOW = 1_000_000;
const SCAN_WINDOW = 100_000;
const REGEX_WINDOW = 20_000;

/** Exact id bounds for a time range, from the per-service (service_id, ts) index. */
function idBounds(services: string[], since?: number, until?: number): { lo: number; hi: number } | null {
  const span = idSpan();
  if (span.hi == null) return null;
  let lo = span.lo!;
  let hi = span.hi;
  if (since != null) {
    const st = db.prepare('SELECT MIN(id) AS m FROM logs WHERE service_id = ? AND ts >= ?');
    let m = Infinity;
    for (const s of services) {
      const v = (st.get(s, since) as { m: number | null }).m;
      if (v != null && v < m) m = v;
    }
    if (m === Infinity) return null;
    lo = Math.max(lo, m);
  }
  if (until != null) {
    const st = db.prepare('SELECT MAX(id) AS m FROM logs WHERE service_id = ? AND ts <= ?');
    let m = -Infinity;
    for (const s of services) {
      const v = (st.get(s, until) as { m: number | null }).m;
      if (v != null && v > m) m = v;
    }
    if (m === -Infinity) return null;
    hi = Math.min(hi, m);
  }
  return lo <= hi ? { lo, hi } : null;
}

/** Split [lo, hi] into pieces the index covers and pieces it does not (gaps), newest first. */
function segments(lo: number, hi: number, gaps: [number, number][] | null): { lo: number; hi: number; indexed: boolean }[] {
  if (!gaps) return [{ lo, hi, indexed: false }];
  const out: { lo: number; hi: number; indexed: boolean }[] = [];
  let cur = hi;
  for (const [a, b] of [...gaps].sort((x, y) => y[1] - x[1])) {
    if (b < lo || a > cur) continue;
    if (b < cur) out.push({ lo: b + 1, hi: cur, indexed: true });
    out.push({ lo: Math.max(a, lo), hi: Math.min(b, cur), indexed: false });
    cur = a - 1;
    if (cur < lo) break;
  }
  if (cur >= lo) out.push({ lo, hi: cur, indexed: true });
  return out;
}

const ftsPhrase = (t: string) => `"${t.replace(/"/g, '""')}"`;
const likeArg = (t: string) => `%${t.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;

export async function searchLogs(query: SearchQuery, opts: { before?: number; limit?: number; budgetMs?: number } = {}): Promise<SearchResult> {
  const t0 = performance.now();
  const c = compileQuery(query);
  const limit = Math.max(1, Math.min(opts.limit ?? 100, 500));
  const budget = Math.max(50, Math.min(opts.budgetMs ?? 1000, 10_000));
  flushLogs();
  const names = serviceNames();
  const empty = (done = true): SearchResult => ({ hits: [], next: null, done, searchedTo: null, tookMs: Math.round(performance.now() - t0), method: 'scan' });
  if (query.services && !query.services.size) return empty();
  const svcList = query.services ? [...query.services] : [...names.keys()];
  const bounds = idBounds(svcList, query.since, query.until);
  if (!bounds) return empty();
  if (opts.before != null) bounds.hi = Math.min(bounds.hi, opts.before - 1);
  if (bounds.hi < bounds.lo) return empty();

  // SQL that narrows (the predicate decides).
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (query.services) {
    where.push(`l.service_id IN (${svcList.map(() => '?').join(',')})`);
    params.push(...svcList);
  }
  if (query.stream) {
    where.push('l.stream = ?');
    params.push(query.stream);
  }
  if (query.levels?.length) {
    where.push(`(l.level IN (${query.levels.map((l) => LEVEL_NUM[l]).join(',')}) OR l.level IS NULL)`);
  }
  if (query.since != null) {
    where.push('l.ts >= ?');
    params.push(query.since);
  }
  if (query.until != null) {
    where.push('l.ts <= ?');
    params.push(query.until);
  }
  const long = c.narrow.filter((t) => t.length >= 3);
  const idx = searchIndexState();
  const useIndex = idx.on && long.length > 0;
  const match = long.map(ftsPhrase).join(' AND ');
  const likeWhere = c.narrow.map(() => "l.text LIKE ? ESCAPE '\\'");
  const likeParams = c.narrow.map(likeArg);
  const extra = where.length ? ` AND ${where.join(' AND ')}` : '';

  const hits: Hit[] = [];
  let usedIndex = false;
  let usedScan = false;
  let searchedTo: number | null = null;
  let stoppedAt: number | null = null; // continue below this id
  const deadline = t0 + budget;

  outer: for (const seg of segments(bounds.lo, bounds.hi, useIndex ? idx.gaps : null)) {
    const win = seg.indexed ? INDEX_WINDOW : c.re ? REGEX_WINDOW : SCAN_WINDOW;
    let hi = seg.hi;
    while (hi >= seg.lo) {
      const lo = Math.max(seg.lo, hi - win + 1);
      const need = limit - hits.length;
      // A regex decides after SQL: fetch a good batch per round so a common literal that rarely matches doesn't crawl.
      const take = c.re ? Math.max(need, 2000) : need;
      let rows: Row[];
      let capped = false; // SQL stopped at its LIMIT: the rest of this window is still to do
      if (seg.indexed) {
        usedIndex = true;
        // Short words (under 3 characters) cannot use the trigram index: LIKE narrows them.
        const short = c.narrow.filter((t) => t.length < 3);
        rows = db
          .prepare(
            `SELECT ${COLS} FROM logs_fts f JOIN logs l ON l.id = f.rowid WHERE logs_fts MATCH ? AND f.rowid >= ? AND f.rowid <= ?${extra}${short.map(() => " AND l.text LIKE ? ESCAPE '\\'").join('')} ORDER BY f.rowid DESC LIMIT ?`,
          )
          .all(match, lo, hi, ...params, ...short.map(likeArg), take) as Row[];
        capped = rows.length === take;
      } else {
        usedScan = true;
        rows = db
          .prepare(`SELECT ${COLS} FROM logs l WHERE l.id >= ? AND l.id <= ?${extra}${likeWhere.map((w) => ` AND ${w}`).join('')} ORDER BY l.id DESC${c.re ? '' : ' LIMIT ?'}`)
          .all(lo, hi, ...params, ...likeParams, ...(c.re ? [] : [need])) as Row[];
        capped = !c.re && rows.length === need;
      }
      // Lines of services deleted since (until retention removes them) are left out.
      let kept = rows.filter((r) => (query.services || names.has(r.service_id)) && plainMatch(c, r.service_id, r.stream, r.text, r.level));
      if (c.re && kept.length) {
        // A fixed, short allowance per batch: a runaway pattern costs at most this, not the whole budget.
        const ix = regexMatches(c.re, kept.map((r) => r.text), 250);
        kept = ix.map((i) => kept[i]);
      }
      for (const r of kept) {
        hits.push(toHit(r, names));
        if (hits.length >= limit) {
          stoppedAt = r.id;
          searchedTo = r.ts;
          break outer;
        }
      }
      const nextHi = capped ? rows[rows.length - 1].id - 1 : lo - 1;
      const edge = db.prepare('SELECT ts FROM logs WHERE id > ? ORDER BY id LIMIT 1').get(nextHi) as { ts: number } | undefined;
      if (edge) searchedTo = edge.ts;
      hi = nextHi;
      if (performance.now() > deadline && nextHi >= bounds.lo) {
        stoppedAt = nextHi + 1;
        break outer;
      }
      await tick();
    }
  }
  return {
    hits,
    next: stoppedAt,
    done: stoppedAt == null,
    searchedTo,
    tookMs: Math.round(performance.now() - t0),
    method: usedIndex && usedScan ? 'mixed' : usedIndex ? 'index' : 'scan',
  };
}

// ───────────────────────────── context ─────────────────────────────

export type ContextLine = { id: number; ts: number; replica: number; stream: 'stdout' | 'stderr'; text: string; level: Level | null };

/** Lines of the same service just before and after one (by time, then id). `reach` null = everything. */
export function logContext(at: { id?: number; serviceId?: string; ts?: number; stream?: string; replica?: number; text?: string }, n: { before?: number; after?: number }, reach: (serviceId: string) => boolean) {
  flushLogs();
  let anchor: { id: number; service_id: string; ts: number } | undefined;
  if (at.id != null) anchor = db.prepare('SELECT id, service_id, ts FROM logs WHERE id = ?').get(at.id) as typeof anchor;
  else if (at.serviceId && at.ts != null) {
    // A live hit (not stored yet when it was sent): that exact line if it can be told apart (several lines can share a
    // millisecond), else the stored line closest to its time.
    const near = db.prepare('SELECT id, service_id, ts, stream, replica, text FROM logs WHERE service_id = ? AND ts <= ? ORDER BY ts DESC, id DESC LIMIT 50').all(at.serviceId, at.ts) as (Row & { replica: number })[];
    anchor =
      near.find((r) => r.ts === at.ts && (at.text == null || r.text === at.text) && (at.stream == null || r.stream === at.stream) && (at.replica == null || r.replica === at.replica)) ?? near[0];
  }
  // Out of reach reads exactly like missing.
  if (!anchor || !reach(anchor.service_id)) throw new HttpError(404, 'log line not found (it may have been removed by log retention)');
  const before = Math.max(0, Math.min(n.before ?? 10, 200));
  const after = Math.max(0, Math.min(n.after ?? 10, 200));
  const cols = 'id, ts, replica, stream, text, level';
  const map = (r: Row) => ({ id: r.id, ts: r.ts, replica: r.replica, stream: r.stream, text: r.text, level: levelName(r.level ?? levelOf(r.text)) });
  const prev = (db.prepare(`SELECT ${cols} FROM logs WHERE service_id = ? AND (ts < ? OR (ts = ? AND id < ?)) ORDER BY ts DESC, id DESC LIMIT ?`).all(anchor.service_id, anchor.ts, anchor.ts, anchor.id, before) as Row[]).reverse();
  const line = db.prepare(`SELECT ${cols} FROM logs WHERE id = ?`).get(anchor.id) as Row;
  const nextRows = db.prepare(`SELECT ${cols} FROM logs WHERE service_id = ? AND (ts > ? OR (ts = ? AND id > ?)) ORDER BY ts, id LIMIT ?`).all(anchor.service_id, anchor.ts, anchor.ts, anchor.id, after) as Row[];
  const names = serviceNames();
  const s = names.get(anchor.service_id);
  return {
    serviceId: anchor.service_id,
    serviceName: s?.name ?? anchor.service_id,
    projectId: s?.projectId ?? '',
    line: map(line),
    before: prev.map(map),
    after: nextRows.map(map),
  };
}

// ───────────────────────────── live ─────────────────────────────

/**
 * New lines matching the query, from every service, as they arrive. `allowed` is asked per service (and cached for
 * a while), so a service created in reach later shows up and reach is re-checked. Returns a stop function.
 */
export function followSearch(query: SearchQuery, allowed: (serviceId: string) => boolean, onHit: (h: Hit) => void): () => void {
  const c = compileQuery(query);
  let names = serviceNames();
  let namesAt = Date.now();
  const ok = new Map<string, boolean>();
  let slow = 0;
  return subscribeAllLogs((l) => {
    if (Date.now() - namesAt > 30_000 || !names.has(l.serviceId)) {
      names = serviceNames();
      namesAt = Date.now();
      ok.clear();
    }
    let a = ok.get(l.serviceId);
    if (a === undefined) ok.set(l.serviceId, (a = allowed(l.serviceId)));
    if (!a || !plainMatch(c, l.serviceId, l.stream, l.text, null)) return;
    if (c.re) {
      if (slow > 5) return; // this regex keeps timing out: stop trying it on every line
      try {
        if (!regexMatches(c.re, [l.text], 20).length) return;
      } catch {
        slow++;
        return;
      }
    }
    onHit(toHit({ id: null as unknown as number, service_id: l.serviceId, deployment_id: l.deploymentId, replica: l.replica, ts: l.ts, stream: l.stream, text: l.text, level: null }, names));
  });
}
