/**
 * Hourly cleanups of what Servify collects (container logs, the access log, metrics) without stopping the router.
 *
 * SQLite runs on the main thread, so one long DELETE blocks every request until it is done: on a slow disk, with
 * the log search index to update for each line, the old one-shot cleanups held the router for 16–99 s once an
 * hour. Here a cleanup is a series of small steps (a few hundred rows, each its own short transaction) with a
 * pause between them, so requests are served in between, and the three cleanups run 20 minutes apart instead of
 * all in the same minute.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { db } from './db.ts';

/** Pause between two steps: long enough for queued requests to be served, short enough to finish within minutes. */
const PAUSE_MS = Number(process.env.SERVIFY_RETENTION_PAUSE_MS ?? 30);

export type RunReport = { removed: number; steps: number; busyMs: number; totalMs: number; longestMs: number };

/**
 * Call `step` until it returns 0 (nothing left), pausing between calls. Each step should do one small piece of
 * work and return how many rows it removed. Returns totals, including the longest single step (the longest the
 * router could have waited).
 */
export async function inSteps(step: () => number, pauseMs = PAUSE_MS): Promise<RunReport> {
  const t0 = performance.now();
  const r: RunReport = { removed: 0, steps: 0, busyMs: 0, totalMs: 0, longestMs: 0 };
  for (;;) {
    const s0 = performance.now();
    const n = step();
    const ms = performance.now() - s0;
    r.steps++;
    r.busyMs += ms;
    r.longestMs = Math.max(r.longestMs, ms);
    if (!n) break;
    r.removed += n;
    await sleep(pauseMs);
  }
  r.totalMs = performance.now() - t0;
  return r;
}

/** Add one run's numbers to another's (a cleanup made of several passes). */
export function addRun(a: RunReport, b: RunReport): RunReport {
  return { removed: a.removed + b.removed, steps: a.steps + b.steps, busyMs: a.busyMs + b.busyMs, totalMs: a.totalMs + b.totalMs, longestMs: Math.max(a.longestMs, b.longestMs) };
}
export const emptyRun = (): RunReport => ({ removed: 0, steps: 0, busyMs: 0, totalMs: 0, longestMs: 0 });

/**
 * The service ids present in a table with an index starting with service_id, one index lookup each (no scan over
 * the whole table, as SELECT DISTINCT would do).
 */
export function serviceIdsIn(table: 'logs' | 'access_log' | 'metrics'): string[] {
  const next = db.prepare(`SELECT service_id AS s FROM ${table} WHERE service_id > ? ORDER BY service_id LIMIT 1`);
  const out: string[] = [];
  let after = '';
  for (;;) {
    const r = next.get(after) as { s: string } | undefined;
    if (!r) return out;
    out.push(r.s);
    after = r.s;
  }
}

function describe(name: string, r: RunReport): string {
  return `[${name}] cleanup removed ${r.removed} rows in ${r.steps} steps: ${Math.round(r.busyMs)} ms of work over ${(r.totalMs / 1000).toFixed(1)} s, longest step ${Math.round(r.longestMs)} ms`;
}

/**
 * Run `job` every hour, the first time after `firstMs`. A run still going when the next is due is not started
 * twice. Each run is logged when it removed anything or a step took long.
 */
export function hourly(name: string, firstMs: number, job: () => Promise<RunReport>) {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const r = await job();
      if (r.removed || r.longestMs > 500) console.log(describe(name, r));
    } catch (e) {
      console.error(`[${name}] cleanup failed:`, (e as Error).message);
    } finally {
      running = false;
    }
  };
  setTimeout(() => {
    void run();
    setInterval(() => void run(), 3600_000).unref();
  }, firstMs).unref();
}
