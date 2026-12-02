import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { splitRepoCredentials } from './util.ts';
import { config } from './config.ts';
import { sealJson, openJson, isSealed, open as openSealed } from './crypto.ts';

export const db = new DatabaseSync(config.dbPath);
// synchronous = NORMAL: in WAL mode a commit no longer waits for the disk (only checkpoints do). A power cut can lose
// the last moments of writes but can't corrupt the file; with FULL (the default) every log flush waited for the disk,
// and behind a slow disk's backlog the API hung for minutes. journal_size_limit: shrink the WAL back after a
// checkpoint instead of keeping it at the biggest size it ever reached.
db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA journal_size_limit = 67108864; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;');

// ───────────────────────────── schema record ─────────────────────────────
/**
 * Which Servify may open this data. The database remembers the newest schema that wrote it (`version`) and the oldest
 * schema that can still read it safely (`compat`). A Servify whose SCHEMA is below `compat` refuses to start — before
 * it writes anything — and says how to get back, instead of misreading data a newer version changed.
 *
 * For whoever changes what Servify stores (see "Rolling back" in docs/updating.md):
 *   - a change an older version simply doesn't see (a new table, a new JSON field it ignores, a new kv key): raise
 *     SCHEMA, leave COMPAT — older versions keep working on the data;
 *   - a change an older version would misread or break (data moved, a field's meaning changed, a new encryption
 *     format, rows an older version would act on wrongly): raise SCHEMA and set COMPAT to it. The first start of
 *     that version saves a copy of the database before writing (`schema-backups/` in the data folder).
 * Releases up to 0.8.3 don't check (they open anything): this applies from the first release that has it.
 */
export const SCHEMA = 1;
const COMPAT = 1;
export type SchemaRecord = { version: number; compat: number; by: string; at: number };

/** a < b for release versions (1.10.0 > 1.9.3; anything unparsable counts as older). */
function olderVersion(a: string, b: string): boolean {
  const p = (v: string) => v.split(/[.-]/).slice(0, 3).map((x) => Number(x) || 0);
  const [x, y] = [p(a), p(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i];
  return false;
}

function checkSchema() {
  db.exec('CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)'); // a no-op on any existing database
  const raw = (db.prepare('SELECT value FROM kv WHERE key = ?').get('schema') as { value: string } | undefined)?.value;
  let rec: SchemaRecord | null = null;
  try {
    rec = raw ? (JSON.parse(raw) as SchemaRecord) : null;
  } catch {}
  const have = { version: Number(rec?.version) || 0, compat: Number(rec?.compat) || 0, by: rec?.by ?? null };
  if (have.compat > SCHEMA) {
    const copies = [join(config.dataDir, 'schema-backups'), join(config.dataDir, 'updates')]
      .flatMap((d) => {
        try {
          return readdirSync(d)
            .filter((f) => /^servify-.*\.db$/.test(f))
            .map((f) => join(d, f));
        } catch {
          return [];
        }
      })
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    console.error(
      [
        '',
        `  ✗ The data in ${config.dataDir} was changed by Servify ${have.by ?? 'a newer version'} in a way Servify ${config.version} can't read safely`,
        `    (it needs schema ${have.compat} or newer; this version reads up to ${SCHEMA}). Nothing was changed.`,
        '',
        `    Start Servify ${have.by ?? 'that version'} or newer again${copies.length ? ', or go back to the data from before that change:' : '.'}`,
        ...(copies.length ? [`      stop Servify, replace ${config.dbPath} with ${copies[0]}, delete servify.db-wal and servify.db-shm next to it, start Servify ${config.version}`, ...(copies.length > 1 ? [`    (other copies: ${copies.slice(1, 4).join(', ')})`] : [])] : []),
        '',
      ].join('\n'),
    );
    process.exit(78);
  }
  const next: SchemaRecord = {
    version: Math.max(have.version, SCHEMA),
    compat: Math.max(have.compat, COMPAT),
    // The newest version that wrote the data (by version number): an older one opening it doesn't take that over.
    by: !have.by || !olderVersion(config.version, have.by) ? config.version : have.by,
    at: Date.now(),
  };
  // Raising the bar for older versions: keep a copy of the data they can still read first (only when there is data).
  if (next.compat > have.compat && have.compat > 0) {
    const dir = join(config.dataDir, 'schema-backups');
    mkdirSync(dir, { recursive: true });
    db.exec(`VACUUM INTO '${join(dir, `servify-${have.by ?? 'before'}-schema-${have.compat}.db`).replaceAll("'", "''")}'`);
  }
  if (next.version !== have.version || next.compat !== have.compat || next.by !== have.by) db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('schema', JSON.stringify(next));
}
checkSchema();
/** The stored record (for the API and the upgrade test). */
export function schemaRecord(): SchemaRecord | null {
  const raw = (db.prepare('SELECT value FROM kv WHERE key = ?').get('schema') as { value: string } | undefined)?.value;
  return raw ? (JSON.parse(raw) as SchemaRecord) : null;
}

db.exec(`
CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS services (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS services_project ON services(project_id);
CREATE TABLE IF NOT EXISTS deployments (id TEXT PRIMARY KEY, service_id TEXT NOT NULL, project_id TEXT NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS deployments_service ON deployments(service_id, created_at);
CREATE TABLE IF NOT EXISTS activity (id TEXT PRIMARY KEY, project_id TEXT, service_id TEXT, data TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS activity_ts ON activity(created_at);
CREATE TABLE IF NOT EXISTS tokens (id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, data TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, service_id TEXT NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS runs_service ON runs(service_id, created_at);
CREATE TABLE IF NOT EXISTS certs (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS backups (id TEXT PRIMARY KEY, service_id TEXT NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS backups_service ON backups(service_id, created_at);
CREATE TABLE IF NOT EXISTS logs (id INTEGER PRIMARY KEY AUTOINCREMENT, service_id TEXT NOT NULL, deployment_id TEXT NOT NULL, cid TEXT NOT NULL, replica INTEGER NOT NULL, ts INTEGER NOT NULL, stream TEXT NOT NULL, text TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS logs_service_ts ON logs(service_id, ts);
CREATE INDEX IF NOT EXISTS logs_cid_ts ON logs(cid, ts);
CREATE TABLE IF NOT EXISTS volumes (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS volumes_project ON volumes(project_id);
CREATE TABLE IF NOT EXISTS nodes (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS access_log (id INTEGER PRIMARY KEY AUTOINCREMENT, service_id TEXT NOT NULL, ts INTEGER NOT NULL, host TEXT NOT NULL, method TEXT NOT NULL, path TEXT NOT NULL, status INTEGER NOT NULL, bytes INTEGER NOT NULL, ms REAL NOT NULL, referrer TEXT NOT NULL, ref_host TEXT NOT NULL, ua TEXT NOT NULL, visitor TEXT NOT NULL, bot INTEGER NOT NULL, replica INTEGER);
CREATE INDEX IF NOT EXISTS access_log_service_ts ON access_log(service_id, ts);
CREATE TABLE IF NOT EXISTS metrics (service_id TEXT NOT NULL, t INTEGER NOT NULL, rps REAL, p50 REAL, p95 REAL, errors REAL, cpu REAL, mem REAL, replicas INTEGER, PRIMARY KEY (service_id, t));
`);

// Sessions: when each started, was last used and last confirmed with the password or a passkey (idle timeout and
// re-authentication). Added later: rows from before have NULLs, read as "now" (see sessionsTable).
for (const col of ['created_at', 'seen_at', 'reauth_at']) {
  try {
    db.exec(`ALTER TABLE sessions ADD COLUMN ${col} INTEGER`);
  } catch {
    // already there
  }
}
// Team members' sessions (members.ts) live in a table of their own: an older Servify (after a rollback or a recovery
// onto an older build) reads every row of `sessions` as the owner, and never reads this one.
db.exec('CREATE TABLE IF NOT EXISTS member_sessions (id TEXT PRIMARY KEY, member_id TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, seen_at INTEGER NOT NULL)');
// Log lines: the level read from the text when stored (0 none, 1 warn, 2 error) for "search across all logs". Rows
// written before (or by an older version) have NULL: the search reads their level from the text instead.
try {
  db.exec('ALTER TABLE logs ADD COLUMN level INTEGER');
} catch {
  // already there
}
db.exec(`CREATE TABLE IF NOT EXISTS passkeys (id TEXT PRIMARY KEY, credential_id TEXT NOT NULL UNIQUE, data TEXT NOT NULL, created_at INTEGER NOT NULL);`);
// Error-spike alerts (spikes.ts): hourly per-service request figures (the "usual" rates) and the spikes themselves.
// Added in 0.5; older versions never read them.
db.exec(`
CREATE TABLE IF NOT EXISTS traffic_hourly (service_id TEXT NOT NULL, hour INTEGER NOT NULL, requests INTEGER NOT NULL, s5 INTEGER NOT NULL, humans INTEGER NOT NULL, h4 INTEGER NOT NULL, p95_sum REAL NOT NULL, p95_n INTEGER NOT NULL, PRIMARY KEY (service_id, hour));
CREATE TABLE IF NOT EXISTS traffic_spikes (id TEXT PRIMARY KEY, service_id TEXT NOT NULL, project_id TEXT NOT NULL, kind TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS traffic_spikes_service ON traffic_spikes(service_id, started_at);
CREATE INDEX IF NOT EXISTS traffic_spikes_started ON traffic_spikes(started_at);
`);
// Uptime checks (uptime.ts): monitors, every check for ~7 days, hourly rollups for ~90 days, down periods. Added in 0.5;
// older versions never read these tables.
db.exec(`
CREATE TABLE IF NOT EXISTS uptime_monitors (id TEXT PRIMARY KEY, project_id TEXT, service_id TEXT, data TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS uptime_checks (monitor_id TEXT NOT NULL, ts INTEGER NOT NULL, status INTEGER NOT NULL, ms REAL, code INTEGER, error TEXT, PRIMARY KEY (monitor_id, ts));
CREATE INDEX IF NOT EXISTS uptime_checks_ts ON uptime_checks(ts);
CREATE TABLE IF NOT EXISTS uptime_hourly (monitor_id TEXT NOT NULL, hour INTEGER NOT NULL, up INTEGER NOT NULL DEFAULT 0, down INTEGER NOT NULL DEFAULT 0, maint INTEGER NOT NULL DEFAULT 0, ms_sum REAL NOT NULL DEFAULT 0, ms_n INTEGER NOT NULL DEFAULT 0, ms_p95 REAL, last_code INTEGER, last_error TEXT, PRIMARY KEY (monitor_id, hour));
CREATE TABLE IF NOT EXISTS uptime_incidents (id TEXT PRIMARY KEY, monitor_id TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER, error TEXT, code INTEGER);
CREATE INDEX IF NOT EXISTS uptime_incidents_monitor ON uptime_incidents(monitor_id, started_at);
`);
// Push alerts on phones (push.ts): every notice in an inbox the app reads, and each signed-in phone's push setup (id =
// its device token's id; the endpoint and keys sealed). Added in 0.5: older versions ignore both tables.
db.exec(`
CREATE TABLE IF NOT EXISTS alerts (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, device_id TEXT, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS alerts_ts ON alerts(ts);
CREATE TABLE IF NOT EXISTS push_devices (id TEXT PRIMARY KEY, key_hash TEXT NOT NULL UNIQUE, data TEXT NOT NULL, created_at INTEGER NOT NULL);
`);

// Config files of services (files.ts): metadata in data, the content sealed apart (listing never opens it). Added in
// 0.6.3; older versions ignore the table.
db.exec(`
CREATE TABLE IF NOT EXISTS service_files (id TEXT PRIMARY KEY, service_id TEXT NOT NULL, path TEXT NOT NULL, data TEXT NOT NULL, content TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE (service_id, path));
`);

type Row = { data: string };

type Codec<T> = { encode: (v: T) => unknown; decode: (stored: any) => T };

/** Tiny JSON-document table helper: indexed columns for lookups, the rest lives in `data`. */
function table<T extends { id: string; createdAt?: number }>(name: string, cols: Record<string, (v: T) => unknown> = {}, codec?: Codec<T>) {
  const enc = (v: T) => JSON.stringify(codec ? codec.encode(v) : v);
  const dec = (data: string) => (codec ? codec.decode(JSON.parse(data)) : (JSON.parse(data) as T));
  const colNames = Object.keys(cols);
  const insertSql = `INSERT INTO ${name} (id, ${colNames.map((c) => c + ', ').join('')}data, created_at) VALUES (?, ${colNames
    .map(() => '?, ')
    .join('')}?, ?)`;
  const updateSql = `UPDATE ${name} SET ${colNames.map((c) => c + ' = ?, ').join('')}data = ? WHERE id = ?`;
  return {
    get(id: string): T | null {
      const r = db.prepare(`SELECT data FROM ${name} WHERE id = ?`).get(id) as Row | undefined;
      return r ? dec(r.data) : null;
    },
    all(where = '', ...params: (string | number | null)[]): T[] {
      const rows = db.prepare(`SELECT data FROM ${name} ${where}`).all(...params) as Row[];
      return rows.map((r) => dec(r.data));
    },
    insert(v: T): T {
      db.prepare(insertSql).run(
        v.id,
        ...colNames.map((c) => cols[c](v) as any),
        enc(v),
        v.createdAt ?? Date.now(),
      );
      return v;
    },
    put(v: T): T {
      db.prepare(updateSql).run(...colNames.map((c) => cols[c](v) as any), enc(v), v.id);
      return v;
    },
    delete(id: string) {
      db.prepare(`DELETE FROM ${name} WHERE id = ?`).run(id);
    },
    /** Raw rows still written in the legacy (unsealed) format. */
    unsealedIds(): string[] {
      if (!codec) return [];
      return (db.prepare(`SELECT id FROM ${name} WHERE json_extract(data, '$.sealed') IS NULL`).all() as { id: string }[]).map((r) => r.id);
    },
  };
}

// ───────────────────────────── sealing (secrets at rest) ─────────────────────────────

/** Services: variables and the git token live in one sealed blob. */
const serviceCodec: Codec<any> = {
  encode(s) {
    const { env, ...rest } = s;
    const source = { ...s.source };
    const token = source.token;
    delete source.token;
    return { ...rest, source, sealed: sealJson({ env, token }) };
  },
  decode(stored) {
    if (!stored.sealed) return stored; // legacy row, sealed on next write / boot migration
    const { sealed, ...rest } = stored;
    const { env, token } = openJson<{ env: Record<string, string>; token?: string }>(sealed);
    return { ...rest, env: env ?? {}, source: token ? { ...rest.source, token } : rest.source };
  },
};

/** Deployments: the config snapshot's variables + token and the fully resolved env (which embeds other services' secrets). */
const deploymentCodec: Codec<any> = {
  encode(d) {
    const { resolvedEnv, config: cfg, ...rest } = d;
    const source = { ...cfg.source };
    const token = source.token;
    delete source.token;
    return { ...rest, config: { ...cfg, env: undefined, source }, sealed: sealJson({ env: cfg.env, token, resolvedEnv }) };
  },
  decode(stored) {
    if (!stored.sealed) return stored;
    const { sealed, ...rest } = stored;
    const { env, token, resolvedEnv } = openJson<{ env: Record<string, string>; token?: string; resolvedEnv?: Record<string, string> }>(sealed);
    const out: any = { ...rest, config: { ...rest.config, env: env ?? {}, source: token ? { ...rest.config.source, token } : rest.config.source } };
    if (resolvedEnv) out.resolvedEnv = resolvedEnv;
    return out;
  },
};

import type { Project, Service, Deployment, ActivityEntry, JobRun, CertRecord, BackupRecord, VolumeRecord, ServerNode } from './types.ts';

export type TokenRecord = {
  id: string;
  name: string;
  prefix: string;
  /** read < deploy < write. Tokens from before 0.3.0 are read or write. */
  scope: 'read' | 'deploy' | 'write';
  /**
   * Agent tokens limited to some projects: their ids (base projects; environments and previews come with them).
   * Missing — every token from before 0.3.0, and new ones for all projects — means all projects. A list whose projects
   * were all deleted reaches nothing.
   */
  projects?: string[];
  /** 'device': a phone signed in with the owner password (acts as the owner). Missing on older tokens = 'agent'. */
  kind?: 'agent' | 'device';
  /** Device tokens: the app version the phone last reported (X-Servify-App), e.g. "0.2.0" and 200. */
  lastAppVersion?: string;
  lastAppVersionCode?: number;
  createdAt: number;
  lastUsedAt: number | null;
};

export const projects = table<Project>('projects');
export const services = table<Service>('services', { project_id: (s) => s.projectId }, serviceCodec);
export const deployments = table<Deployment>('deployments', { service_id: (d) => d.serviceId, project_id: (d) => d.projectId }, deploymentCodec);
export const activityTable = table<ActivityEntry & { createdAt: number }>('activity', {
  project_id: (a) => a.projectId,
  service_id: (a) => a.serviceId,
});

export const runsTable = table<JobRun>('runs', { service_id: (r) => r.serviceId });
export const certsTable = table<CertRecord>('certs');
export const backupsTable = table<BackupRecord>('backups', { service_id: (b) => b.serviceId });
export const volumesTable = table<VolumeRecord>('volumes', { project_id: (v) => v.projectId });
export const nodesTable = table<ServerNode>('nodes');

/** A passkey (WebAuthn credential) of the owner. Public keys only: nothing here signs anyone in on its own. */
export type PasskeyRecord = {
  id: string;
  /** The credential id the authenticator reports (base64url). */
  credentialId: string;
  /** COSE public key (base64url). */
  publicKey: string;
  /** Signature counter (synced passkeys always report 0). */
  counter: number;
  transports: string[];
  /** The host name it is bound to (WebAuthn relying-party id): it only works on that host. */
  rpId: string;
  name: string;
  aaguid: string;
  /** 'multiDevice': synced (a password manager, iCloud, Google); 'singleDevice': a security key or one device. */
  deviceType: string;
  backedUp: boolean;
  createdAt: number;
  lastUsedAt: number | null;
};
export const passkeysTable = table<PasskeyRecord>('passkeys', { credential_id: (p) => p.credentialId });

/**
 * Boot migration: seal rows written before encryption existed, then compact the file so the old
 * plaintext pages (and the WAL) don't keep the secrets around.
 */
export function migrateSealing(): number {
  let n = 0;
  for (const t of [services, deployments] as const) {
    for (const id of t.unsealedIds()) {
      const v = t.get(id);
      if (v) {
        t.put(v as any);
        n++;
      }
    }
  }
  // Touch every sealed row once so a wrong master key fails loudly at boot, not mid-request.
  for (const r of db.prepare(`SELECT data FROM services WHERE json_extract(data, '$.sealed') IS NOT NULL LIMIT 1`).all() as Row[]) {
    openSealed(JSON.parse(r.data).sealed);
  }
  const s = kv.get('settings');
  if (s && !isSealed(s)) {
    kv.set('settings', sealJson(JSON.parse(s)));
    n++;
  }
  if (n) {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.exec('VACUUM');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  }
  return n;
}

/**
 * Boot migration: services created before the access log existed get the switch written out (on), so every
 * stored service says whether its requests are recorded.
 */
export function migrateAccessLog(): number {
  let n = 0;
  for (const { id } of db.prepare(`SELECT id FROM services WHERE json_extract(data, '$.accessLog') IS NULL`).all() as { id: string }[]) {
    const s = services.get(id);
    if (s) {
      services.put({ ...s, accessLog: true });
      n++;
    }
  }
  return n;
}

/**
 * Boot migration: credentials written into a git URL (https://user:token@host/repo) move into the sealed token,
 * for services and for the deployment snapshots that rollbacks rebuild from. Builds keep signing in exactly as
 * before (same user name, same secret). Labels and activity lines that quoted such a URL are cleaned too.
 */
export function migrateRepoCredentials(): number {
  let n = 0;
  const fix = (source: any): boolean => {
    if (source?.type !== 'git' || typeof source.repo !== 'string') return false;
    const c = splitRepoCredentials(source.repo);
    if (c.repo === source.repo) return false;
    source.repo = c.repo;
    // A separate token already replaced the URL's credentials for https (git got x-access-token:<token>), so it
    // stays as it is. Plain http URLs were passed to git untouched: there the URL's own credentials were in use.
    if (c.token && (!source.token || /^http:/i.test(c.repo))) {
      source.token = c.token;
      source.user = c.user;
    }
    return true;
  };
  const scrub = (v: string) => v.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@"\\]+@/gi, '$1');
  const like = 'http%://%@%';
  for (const { id } of db.prepare(`SELECT id FROM services WHERE json_extract(data, '$.source.repo') LIKE ?`).all(like) as { id: string }[]) {
    const s = services.get(id);
    if (s && fix(s.source)) {
      services.put(s);
      n++;
    }
  }
  for (const { id } of db.prepare(`SELECT id FROM deployments WHERE json_extract(data, '$.config.source.repo') LIKE ? OR json_extract(data, '$.sourceLabel') LIKE ?`).all(like, '%://%@%') as { id: string }[]) {
    const d = deployments.get(id) as any;
    if (!d) continue;
    const moved = fix(d.config?.source);
    const label = typeof d.sourceLabel === 'string' ? scrub(d.sourceLabel) : d.sourceLabel;
    if (!moved && label === d.sourceLabel) continue;
    d.sourceLabel = label;
    deployments.put(d);
    n++;
  }
  for (const r of db.prepare(`SELECT id, data FROM activity WHERE data LIKE '%://%:%@%'`).all() as { id: string; data: string }[]) {
    const clean = scrub(r.data);
    if (clean === r.data) continue;
    db.prepare('UPDATE activity SET data = ? WHERE id = ?').run(clean, r.id);
    n++;
  }
  if (n) {
    // Don't leave the old plaintext pages (and the WAL) around. Rewriting the file is only done while that is quick:
    // this runs before the dashboard answers, and a freshly updated Servify has two minutes to come up.
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const size = (db.prepare('SELECT page_count * page_size AS b FROM pragma_page_count(), pragma_page_size()').get() as { b: number }).b;
    if (size < 256 * 1024 * 1024) {
      db.exec('VACUUM');
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } else console.log('  [secrets] the database is large, so its file was not rewritten: unused pages may still hold the old URLs until they are reused. Change those git tokens if that matters.');
  }
  return n;
}

export const tokensTable = {
  insert(rec: TokenRecord, hash: string) {
    db.prepare('INSERT INTO tokens (id, hash, data, created_at) VALUES (?, ?, ?, ?)').run(rec.id, hash, JSON.stringify(rec), rec.createdAt);
  },
  byHash(hash: string): TokenRecord | null {
    const r = db.prepare('SELECT data FROM tokens WHERE hash = ?').get(hash) as Row | undefined;
    return r ? JSON.parse(r.data) : null;
  },
  list(): TokenRecord[] {
    return (db.prepare('SELECT data FROM tokens ORDER BY created_at DESC').all() as Row[]).map((r) => JSON.parse(r.data));
  },
  touch(rec: TokenRecord) {
    db.prepare('UPDATE tokens SET data = ? WHERE id = ?').run(JSON.stringify(rec), rec.id);
  },
  delete(id: string) {
    db.prepare('DELETE FROM tokens WHERE id = ?').run(id);
  },
};

export const kv = {
  get(key: string): string | null {
    const r = db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined;
    return r?.value ?? null;
  },
  set(key: string, value: string) {
    db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  },
  delete(key: string) {
    db.prepare('DELETE FROM kv WHERE key = ?').run(key);
  },
};

/** Session ids are stored hashed ("h:<sha256>"): reading the database must not be enough to sign in. */
const sessionKey = (id: string) => `h:${createHash('sha256').update(id).digest('hex')}`;

export type SessionRow = { expiresAt: number; createdAt: number | null; seenAt: number | null; reauthAt: number | null };

export const sessionsTable = {
  create(id: string, expiresAt: number) {
    const now = Date.now();
    db.prepare('INSERT INTO sessions (id, expires_at, created_at, seen_at, reauth_at) VALUES (?, ?, ?, ?, ?)').run(sessionKey(id), expiresAt, now, now, now);
  },
  get(id: string): SessionRow | null {
    const r = db.prepare('SELECT expires_at, created_at, seen_at, reauth_at FROM sessions WHERE id = ?').get(sessionKey(id)) as
      | { expires_at: number; created_at: number | null; seen_at: number | null; reauth_at: number | null }
      | undefined;
    return r ? { expiresAt: r.expires_at, createdAt: r.created_at, seenAt: r.seen_at, reauthAt: r.reauth_at } : null;
  },
  valid(id: string): boolean {
    const r = sessionsTable.get(id);
    return !!r && r.expiresAt > Date.now();
  },
  touch(id: string, at = Date.now()) {
    db.prepare('UPDATE sessions SET seen_at = ? WHERE id = ?').run(at, sessionKey(id));
  },
  reauthed(id: string, at = Date.now()) {
    db.prepare('UPDATE sessions SET reauth_at = ?, seen_at = ? WHERE id = ?').run(at, at, sessionKey(id));
  },
  delete(id: string) {
    db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionKey(id));
  },
  /** Every dashboard session (sign out everywhere). Returns how many there were. */
  deleteAll(): number {
    return Number(db.prepare('DELETE FROM sessions').run().changes);
  },
  count(): number {
    return (db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE expires_at > ?').get(Date.now()) as { n: number }).n;
  },
  /** Expired, and (idleMs) unused for longer than that. */
  prune(idleMs?: number) {
    db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
    if (idleMs) db.prepare('DELETE FROM sessions WHERE seen_at IS NOT NULL AND seen_at < ?').run(Date.now() - idleMs);
  },
};

/** Team members' sessions (members.ts): ids hashed like the owner's, never in the owner's table. */
export const memberSessionsTable = {
  create(id: string, memberId: string, expiresAt: number) {
    const now = Date.now();
    db.prepare('INSERT INTO member_sessions (id, member_id, expires_at, created_at, seen_at) VALUES (?, ?, ?, ?, ?)').run(sessionKey(id), memberId, expiresAt, now, now);
  },
  get(id: string): { memberId: string; expiresAt: number; seenAt: number } | null {
    const r = db.prepare('SELECT member_id, expires_at, seen_at FROM member_sessions WHERE id = ?').get(sessionKey(id)) as { member_id: string; expires_at: number; seen_at: number } | undefined;
    return r ? { memberId: r.member_id, expiresAt: r.expires_at, seenAt: r.seen_at } : null;
  },
  touch(id: string, at = Date.now()) {
    db.prepare('UPDATE member_sessions SET seen_at = ? WHERE id = ?').run(at, sessionKey(id));
  },
  delete(id: string) {
    db.prepare('DELETE FROM member_sessions WHERE id = ?').run(sessionKey(id));
  },
  deleteForMember(memberId: string): number {
    return Number(db.prepare('DELETE FROM member_sessions WHERE member_id = ?').run(memberId).changes);
  },
  deleteAll(): number {
    return Number(db.prepare('DELETE FROM member_sessions').run().changes);
  },
  prune(idleMs: number) {
    db.prepare('DELETE FROM member_sessions WHERE expires_at < ? OR seen_at < ?').run(Date.now(), Date.now() - idleMs);
  },
};

/** Boot migration: sessions stored before ids were hashed keep working (the browser's cookie doesn't change). */
export function migrateSessions(): number {
  const rows = db.prepare(`SELECT id FROM sessions WHERE id NOT LIKE 'h:%'`).all() as { id: string }[];
  for (const r of rows) db.prepare('UPDATE OR REPLACE sessions SET id = ? WHERE id = ?').run(sessionKey(r.id), r.id);
  return rows.length;
}
