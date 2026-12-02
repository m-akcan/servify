/**
 * A copy of Servify's database without what it collects about running services: container logs (and their search
 * index), the access log and metrics. On a busy install those are nearly all of the file (1.2 GB of 1.2 GB on one
 * real server), while everything Servify needs to come back (projects, services, deployments, secrets, certificates,
 * backup records, settings) is a few MB. The updater's rollback copy and Servify's own backup use this, so neither
 * writes the whole database on every update or every night, which on a slow disk stalls the machine for minutes.
 *
 * The copy has the same schema (the skipped tables exist, empty) and keeps the id counters, so new lines continue
 * above the old ids. Self-contained on purpose: the updater runs it in a child process, without the rest of Servify.
 */
import { DatabaseSync } from 'node:sqlite';
import { rmSync } from 'node:fs';

/** Tables that are left empty in the copy. logs_fts is the search index over logs. */
export const SNAPSHOT_SKIP = ['logs', 'logs_fts', 'access_log', 'metrics'];

type Obj = { type: string; name: string; sql: string };
const q = (name: string) => `"${name.replaceAll('"', '""')}"`;

export function slimSnapshot(srcPath: string, to: string, skip: string[] = SNAPSHOT_SKIP): void {
  for (const f of [to, `${to}-wal`, `${to}-shm`, `${to}-journal`]) rmSync(f, { force: true });
  const src = new DatabaseSync(srcPath);
  let attached = false;
  try {
    src.exec('PRAGMA busy_timeout = 10000');
    const objs = src.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY rowid").all() as Obj[];
    const virtual = objs.filter((o) => o.type === 'table' && /^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(o.sql)).map((o) => o.name);
    // A virtual table makes its own shadow tables (logs_fts_data, …) when it is created.
    const shadow = (n: string) => virtual.some((v) => n.startsWith(`${v}_`));
    const tables = objs.filter((o) => o.type === 'table' && o.name !== 'sqlite_sequence' && !shadow(o.name));
    const userVersion = (src.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;

    // 1. The tables, empty (indexes come after the data: faster to build once than to keep up row by row).
    const out = new DatabaseSync(to);
    try {
      out.exec('BEGIN');
      for (const t of tables) out.exec(t.sql);
      out.exec(`PRAGMA user_version = ${Number(userVersion) | 0}`);
      out.exec('COMMIT');
    } finally {
      out.close();
    }

    // 2. The rows, all read in one transaction, so the copy is consistent while Servify keeps writing.
    src.exec(`ATTACH DATABASE '${to.replaceAll("'", "''")}' AS snap`);
    attached = true;
    src.exec('BEGIN');
    try {
      for (const t of tables) if (!skip.includes(t.name)) src.exec(`INSERT INTO snap.${q(t.name)} SELECT * FROM main.${q(t.name)}`);
      if (objs.some((o) => o.name === 'sqlite_sequence')) {
        // Inserting into AUTOINCREMENT tables added counters of their own: take the source's (skipped tables included).
        src.exec('DELETE FROM snap.sqlite_sequence; INSERT INTO snap.sqlite_sequence SELECT * FROM main.sqlite_sequence');
      }
      src.exec('COMMIT');
    } catch (e) {
      src.exec('ROLLBACK');
      throw e;
    }
    src.exec('DETACH DATABASE snap');
    attached = false;

    // 3. Indexes, triggers and views; and the log search's to-do list, which pointed at lines the copy doesn't have.
    const out2 = new DatabaseSync(to);
    try {
      out2.exec('BEGIN');
      for (const o of objs) if ((o.type === 'index' || o.type === 'trigger' || o.type === 'view') && !shadow(o.name)) out2.exec(o.sql);
      if (tables.some((t) => t.name === 'kv')) out2.prepare("UPDATE kv SET value = '[]' WHERE key = 'logsearch.gaps'").run();
      out2.exec('COMMIT');
    } finally {
      out2.close();
    }
  } catch (e) {
    if (attached) {
      try {
        src.exec('DETACH DATABASE snap');
      } catch {}
    }
    for (const f of [to, `${to}-wal`, `${to}-shm`, `${to}-journal`]) rmSync(f, { force: true });
    throw e;
  } finally {
    src.close();
  }
}
