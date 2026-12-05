/**
 * WAL checkpoints in a background thread.
 *
 * In WAL mode SQLite appends every write to the -wal file and, every 1000 pages, copies them back into the database
 * file ("checkpoint") and waits for the disk to confirm. By default that happens inside whichever write crossed the
 * line, on Servify's main thread, so the router waited for it: on a busy hard drive a checkpoint took from a fraction
 * of a second to several seconds, roughly every 30 s, and longer still during the hourly cleanups.
 *
 * Here the main connection never checkpoints (wal_autocheckpoint = 0). A worker thread with its own connection runs a
 * PASSIVE checkpoint every couple of seconds instead; WAL mode lets that run alongside the main thread's reads and
 * writes, and PASSIVE never waits for them. If the worker fails, the main connection goes back to checkpointing
 * itself, so the WAL can't grow without bound.
 */
import { Worker } from 'node:worker_threads';
import { db } from './db.ts';
import { config } from './config.ts';

const EVERY_MS = Number(process.env.SERVIFY_CHECKPOINT_EVERY_MS ?? 2000);

// Plain CommonJS so it runs as an eval'd worker without the TypeScript loader.
const WORKER = `
const { DatabaseSync } = require('node:sqlite');
const { workerData, parentPort } = require('node:worker_threads');
const { performance } = require('node:perf_hooks');
const db = new DatabaseSync(workerData.path);
db.exec('PRAGMA busy_timeout = 0');
const cp = db.prepare('PRAGMA wal_checkpoint(PASSIVE)');
setInterval(() => {
  const t0 = performance.now();
  try {
    const r = cp.get();
    parentPort.postMessage({ ok: true, ms: performance.now() - t0, pages: r.checkpointed });
  } catch (e) {
    parentPort.postMessage({ ok: false, error: String(e && e.message || e) });
  }
}, workerData.everyMs);
`;

let worker: Worker | null = null;

export function startCheckpointer() {
  if (worker || config.dbPath === ':memory:' || EVERY_MS <= 0) return;
  let w: Worker;
  try {
    w = new Worker(WORKER, { eval: true, workerData: { path: config.dbPath, everyMs: EVERY_MS } });
  } catch (e) {
    console.warn(`[db] background checkpoints unavailable (${(e as Error).message}); SQLite checkpoints in line`);
    return;
  }
  worker = w;
  db.exec('PRAGMA wal_autocheckpoint = 0');
  let failures = 0;
  const inLine = (why: string) => {
    if (worker !== w) return;
    worker = null;
    db.exec('PRAGMA wal_autocheckpoint = 1000');
    console.warn(`[db] background checkpoints stopped (${why}); SQLite checkpoints in line again`);
    void w.terminate();
  };
  w.on('message', (m: { ok: boolean; ms?: number; pages?: number; error?: string }) => {
    if (m.ok) {
      failures = 0;
      if ((m.ms ?? 0) > 5000) console.log(`[db] a checkpoint took ${((m.ms ?? 0) / 1000).toFixed(1)} s (${m.pages} pages, in the background: requests were not held up)`);
    } else if (++failures >= 30) inLine(m.error ?? 'checkpoints keep failing');
  });
  w.on('error', (e: Error) => inLine(e.message));
  w.on('exit', (code) => inLine(`the worker exited with code ${code}`));
  w.unref();
}
