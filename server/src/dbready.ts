/**
 * Waiting for a database to answer before it is dumped. A container that was just started (a sleeping database woken up
 * for its backup) listens on its port a moment before the server accepts connections: a dump in that moment fails.
 */
import type { BackupMethod } from './types.ts';

export type DumpMethod = Exclude<BackupMethod, 'volume'>;

const MYSQL_ADMIN = '"$(command -v mysqladmin || command -v mariadb-admin)"';

/**
 * Exit 0 once the server answers, without signing in: a password that was changed must not look like "not ready yet"
 * (pg_isready and MongoDB's ping need none; mysqladmin's ping also succeeds when the server refuses the password).
 */
export const ANSWERS: Record<DumpMethod, string> = {
  pg_dumpall: 'pg_isready -q -U "${POSTGRES_USER:-postgres}"',
  mysqldump: `${MYSQL_ADMIN} ping -uroot --silent`,
  mongodump: `"$(command -v mongosh || command -v mongo)" --quiet --eval "db.adminCommand('ping')"`,
};

/** `ready`: it answered. `no-probe`: the image can't tell. `gone`: its container stopped. `timeout`: it never answered. */
export type Readiness = 'ready' | 'no-probe' | 'gone' | 'timeout';

/**
 * Ask until the server answers. Never throws: whatever it returns, the caller goes on with the dump, whose own error
 * (a wrong password, a stopped container) says more than "not ready" would.
 */
export async function waitUntilAnswers(o: {
  /** Runs the probe in the container; its exit code. */
  probe: () => Promise<number>;
  running: () => boolean;
  limitMs?: number;
  everyMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
}): Promise<Readiness> {
  const { limitMs = 120_000, everyMs = 500, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = o;
  const until = now() + limitMs;
  for (;;) {
    const code = await o.probe().catch(() => -1);
    if (code === 0) return 'ready';
    if (code === 126 || code === 127) return 'no-probe'; // the image has no such command
    if (!o.running()) return 'gone';
    if (now() + everyMs > until) return 'timeout';
    await sleep(everyMs);
  }
}
