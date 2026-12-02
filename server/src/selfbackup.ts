/**
 * Servify's own backup: everything needed to bring this Servify back on a new machine, encrypted so that only the
 * owner can open it.
 *
 * What goes in: a consistent snapshot of the database (projects, services, deployments, settings, sealed secrets,
 * certificates and the local CA, tokens, backup records), the master key that opens those secrets, and the sources of
 * upload-type services. Not in it: logs, builds, metrics and the services' own data (volumes have their own backups).
 *
 * Encryption: the owner gets a recovery key once (an X25519 key pair; Servify keeps only the public half). Each backup
 * uses a fresh X25519 key: its shared secret with the owner's public key, through HKDF-SHA256, is the AES-256-GCM key
 * for the gzipped tar. So Servify can make backups every night but can't open them, and neither can whoever reads the
 * bucket. File layout (`*.svfbak`):
 *
 *   "SERVIFY-SELF-BACKUP 1\n" + one JSON line (version, created, kid, epk, salt, iv, what is inside) + ciphertext + tag
 *
 * Restore: `servify restore` (see bin/servify.mjs) on a fresh machine, from a file or from the bucket, with the
 * recovery key. Services that ran on this machine come back stopped and are listed under Settings → Servify backup →
 * Recovery, which redeploys each and restores its volumes from their latest off-site backups. Services on added servers
 * kept running there; their agents reconnect and Servify takes them over again.
 */
import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, type KeyObject } from 'node:crypto';
import { closeSync, createReadStream, createWriteStream, existsSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, relative } from 'node:path';
import { PassThrough, Readable, Transform, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import { z } from 'zod';
import { config } from './config.ts';
import { masterKeyBytes } from './crypto.ts';
import { kv, services as servicesTable, projects as projectsTable } from './db.ts';
import { recordActivity, SYSTEM, bus } from './events.ts';
import { notify } from './notify.ts';
import { s3Delete, s3Upload } from './s3.ts';
import { MAGIC, deriveKey, kidOf, pubKey, recoveryLine, selfKey, type RecoveryKey } from './selfbackupfile.ts';
export { parseRecoveryKey, readHeader, unpackBackup, listBucketBackups, downloadBackup } from './selfbackupfile.ts';
import { destinationById, type Destination } from './settings.ts';
import { tarEnd, tarHeader, tarPad } from './tar.ts';
import { HttpError, id as newId } from './util.ts';
import type { Actor } from './events.ts';
import { drill, inDrill, refuseInDrill } from './drill.ts';
import { slimSnapshot } from './dbsnapshot.ts';

// ───────────────────────────── settings and runs ─────────────────────────────

const settingsSchema = z.object({
  enabled: z.boolean(),
  destinationId: z.string().nullable(),
  /** Hour of the day (server time) for the daily backup. */
  hour: z.number().int().min(0).max(23),
  /** Backups kept per destination (older ones are deleted after a successful backup). */
  keep: z.number().int().min(1).max(365),
  includeUploads: z.boolean(),
  publicKey: z.string().nullable(),
  kid: z.string().nullable(),
  keyCreatedAt: z.number().nullable(),
});
export type SelfBackupSettings = z.infer<typeof settingsSchema>;
const DEFAULTS: SelfBackupSettings = { enabled: false, destinationId: null, hour: 3, keep: 14, includeUploads: true, publicKey: null, kid: null, keyCreatedAt: null };

export type SelfBackupRun = {
  id: string;
  at: number;
  finishedAt: number | null;
  trigger: 'schedule' | 'manual';
  ok: boolean | null;
  destinationId: string | null;
  destinationName: string | null;
  key: string | null;
  size: number | null;
  sha256: string | null;
  kid: string | null;
  error: string | null;
  deleted?: boolean;
};

export function selfBackupSettings(): SelfBackupSettings {
  try {
    return { ...DEFAULTS, ...JSON.parse(kv.get('selfbackup') ?? '{}') };
  } catch {
    return { ...DEFAULTS };
  }
}
function saveSettings(s: SelfBackupSettings) {
  kv.set('selfbackup', JSON.stringify(s));
}
function runs(): SelfBackupRun[] {
  try {
    return JSON.parse(kv.get('selfbackup.runs') ?? '[]');
  } catch {
    return [];
  }
}
function saveRuns(r: SelfBackupRun[]) {
  kv.set('selfbackup.runs', JSON.stringify(r.slice(0, 60)));
}
function putRun(run: SelfBackupRun) {
  saveRuns([run, ...runs().filter((x) => x.id !== run.id)]);
}

/** What the dashboard shows (no secret in here: the public key only). */
export function selfBackupStatus() {
  const s = selfBackupSettings();
  const list = runs();
  const d = s.destinationId ? destinationById(s.destinationId) : null;
  const lastOk = list.find((r) => r.ok);
  const next = s.enabled && s.publicKey && d ? nextRunAt(s) : null;
  return {
    ...s,
    destination: d ? { id: d.id, name: d.name, type: d.type, offsite: d.type === 's3' } : null,
    running: !!running,
    lastSuccessAt: lastOk?.finishedAt ?? null,
    nextRunAt: next,
    runs: list.slice(0, 20),
    recovery: recoveryStatus(),
  };
}

function nextRunAt(s: SelfBackupSettings): number {
  const now = new Date();
  const t = new Date(now);
  t.setHours(s.hour, 0, 0, 0);
  if (t.getTime() <= now.getTime()) t.setDate(t.getDate() + 1);
  return t.getTime();
}

const updateSchema = z.object({
  enabled: z.boolean().optional(),
  destinationId: z.string().nullable().optional(),
  hour: z.number().int().min(0).max(23).optional(),
  keep: z.number().int().min(1).max(365).optional(),
  includeUploads: z.boolean().optional(),
});

export function updateSelfBackup(actor: Actor, raw: unknown) {
  const p = updateSchema.safeParse(raw ?? {});
  if (!p.success) throw new HttpError(400, p.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; '));
  const s = { ...selfBackupSettings(), ...p.data };
  if (s.destinationId && !destinationById(s.destinationId)) throw new HttpError(404, 'backup destination not found');
  if (s.enabled) {
    if (!s.publicKey) throw new HttpError(400, 'create the recovery key first: without it nobody could open the backups');
    if (!s.destinationId) throw new HttpError(400, 'choose where the backups go');
  }
  saveSettings(s);
  recordActivity(actor, 'selfbackup.settings', s.enabled ? `Servify backup on: daily at ${String(s.hour).padStart(2, '0')}:00 to ${destinationById(s.destinationId!)?.name}, keeping ${s.keep}` : 'Servify backup off', null, null);
  return selfBackupStatus();
}

/**
 * A new recovery key. The private half is returned once and never stored; backups made with an older key need that
 * older key (the dashboard says so before replacing one).
 */
export function createRecoveryKey(actor: Actor) {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  const jwk = privateKey.export({ format: 'jwk' }) as { x: string; d: string };
  const k: RecoveryKey = { kid: kidOf(jwk.x), x: jwk.x, d: jwk.d };
  const s = selfBackupSettings();
  const replaced = s.kid;
  saveSettings({ ...s, publicKey: (publicKey.export({ format: 'jwk' }) as { x: string }).x, kid: k.kid, keyCreatedAt: Date.now() });
  recordActivity(actor, 'selfbackup.key', replaced ? `New recovery key for Servify backups (${k.kid}, replaces ${replaced})` : `Recovery key for Servify backups created (${k.kid})`, null, null);
  const created = new Date().toISOString();
  return {
    kid: k.kid,
    line: recoveryLine(k),
    file: {
      type: 'servify-recovery-key',
      v: 1,
      kid: k.kid,
      created,
      host: hostname(),
      note: 'Opens the backups of this Servify (servify restore --key <this file>). Keep it somewhere safe and apart from the backups: without it they cannot be opened, and with it anyone holding a backup can read every secret in it.',
      privateKey: k.d,
      publicKey: k.x,
    },
    replaced,
  };
}

// ───────────────────────────── making a backup ─────────────────────────────

let running: Promise<SelfBackupRun> | null = null;

function walk(dir: string, out: string[] = []): string[] {
  let entries: import('node:fs').Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.isFile()) out.push(p);
  }
  return out;
}

/** The tar stream: manifest, master key, database snapshot, upload sources. Files are streamed, never held in memory. */
async function* archive(snapshot: string, includeUploads: boolean, manifest: object): AsyncGenerator<Buffer> {
  const mtime = Date.now();
  const small = function* (name: string, data: Buffer, mode = 0o600) {
    for (const b of tarHeader(name, data.length, mode, mtime)) yield b;
    yield data;
    yield tarPad(data.length);
  };
  yield* small('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n'), 0o644);
  yield* small('master.key', Buffer.from(masterKeyBytes().toString('base64') + '\n'));
  const big = async function* (name: string, file: string) {
    const size = statSync(file).size;
    for (const b of tarHeader(name, size, 0o600, mtime)) yield b;
    let sent = 0;
    for await (const c of createReadStream(file)) {
      sent += (c as Buffer).length;
      yield c as Buffer;
    }
    if (sent !== size) throw new Error(`${name} changed while it was read (${sent} of ${size} bytes)`);
    yield tarPad(size);
  };
  yield* big('servify.db', snapshot);
  if (includeUploads) {
    const root = join(config.dataDir, 'uploads');
    for (const f of walk(root)) yield* big(`uploads/${relative(root, f).split('\\').join('/')}`, f);
  }
  yield tarEnd();
}

type Sink = { stream: Writable; commit(): Promise<void>; abort(): Promise<void> };

function openSink(d: Destination, key: string): Sink {
  if (d.type === 'local') {
    const dest = join(d.path!, key);
    mkdirSync(join(dest, '..'), { recursive: true });
    const part = `${dest}.part`;
    const stream = createWriteStream(part, { mode: 0o600 });
    return {
      stream,
      async commit() {
        renameSync(part, dest);
      },
      async abort() {
        rmSync(part, { force: true });
      },
    };
  }
  return s3Upload(d, key);
}

async function removeBackup(d: Destination, key: string) {
  if (d.type === 'local') {
    try {
      unlinkSync(join(d.path!, key));
    } catch {}
    return;
  }
  await s3Delete(d, key);
}

/** Back up now (or join the backup already running). */
export function runSelfBackup(trigger: SelfBackupRun['trigger'] = 'manual'): Promise<SelfBackupRun> {
  if (running) return running;
  running = doBackup(trigger).finally(() => {
    running = null;
  });
  return running;
}

/** Start one and return at once (the API): the dashboard follows the run list. */
export function startSelfBackup(actor: Actor) {
  refuseInDrill('Servify’s own backup');
  const s = selfBackupSettings();
  if (!s.publicKey) throw new HttpError(400, 'create the recovery key first');
  if (!s.destinationId || !destinationById(s.destinationId)) throw new HttpError(400, 'choose where the backups go first');
  if (running) throw new HttpError(409, 'a Servify backup is already running');
  recordActivity(actor, 'selfbackup.run', 'Servify backup started', null, null);
  void runSelfBackup('manual').catch(() => {});
  return selfBackupStatus();
}

async function doBackup(trigger: SelfBackupRun['trigger']): Promise<SelfBackupRun> {
  const s = selfBackupSettings();
  const d = s.destinationId ? destinationById(s.destinationId) : null;
  const run: SelfBackupRun = { id: newId('sbk'), at: Date.now(), finishedAt: null, trigger, ok: null, destinationId: d?.id ?? null, destinationName: d?.name ?? null, key: null, size: null, sha256: null, kid: s.kid, error: null };
  putRun(run);
  bus.publish({ type: 'settings.updated' });
  const tmp = join(config.dataDir, 'tmp', `selfbackup-${run.id}`);
  let sink: Sink | null = null;
  try {
    if (!s.publicKey || !s.kid) throw new Error('no recovery key yet');
    if (!d) throw new Error('the backup destination no longer exists');
    mkdirSync(tmp, { recursive: true });
    const snapshot = join(tmp, 'servify.db');
    // A consistent copy while Servify keeps running, without logs, the access log and metrics (see dbsnapshot.ts).
    slimSnapshot(config.dbPath, snapshot);

    const created = new Date(run.at);
    const stamp = created.toISOString().replace(/[:.]/g, '-').replace(/-\d{3}Z$/, 'Z');
    const name = `servify-${stamp}-${s.kid}.svfbak`;
    run.key = selfKey(d, name);

    const eph = generateKeyPairSync('x25519');
    const epk = (eph.publicKey.export({ format: 'jwk' }) as { x: string }).x;
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const key = deriveKey(diffieHellman({ privateKey: eph.privateKey, publicKey: pubKey(s.publicKey) }), salt, epk, s.publicKey);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const counts = { projects: projectsTable.all().length, services: servicesTable.all().length };
    const manifest = { type: 'servify-self-backup', v: 1, created: created.toISOString(), version: config.version, host: hostname(), dataDir: config.dataDir, includesUploads: s.includeUploads, ...counts };
    const head = Buffer.from(MAGIC + JSON.stringify({ v: 1, created: created.toISOString(), version: config.version, host: hostname(), kid: s.kid, epk, salt: salt.toString('base64url'), iv: iv.toString('base64url'), alg: 'X25519-HKDF-SHA256/AES-256-GCM', content: 'tar+gzip', ...counts }) + '\n');

    sink = openSink(d, run.key);
    const hash = createHash('sha256');
    let size = 0;
    const meter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        hash.update(chunk);
        size += chunk.length;
        cb(null, chunk);
      },
    });
    const withTag = new Transform({
      transform(chunk, _enc, cb) {
        cb(null, chunk);
      },
      flush(cb) {
        cb(null, cipher.getAuthTag());
      },
    });
    const body = new PassThrough();
    body.write(head);
    const done = pipeline(body, meter, sink.stream);
    await pipeline(Readable.from(archive(snapshot, s.includeUploads, manifest)), createGzip({ level: 6 }), cipher, withTag, body);
    await done;
    await sink.commit();
    sink = null;
    run.size = size;
    run.sha256 = hash.digest('hex');
    run.ok = true;
    run.finishedAt = Date.now();
    putRun(run);
    recordActivity(SYSTEM, 'selfbackup.done', `Servify backup to ${d.name} (${(size / 1024 / 1024).toFixed(1)} MB)`, null, null);
    await prune(d, s.keep).catch((e) => console.error('[selfbackup] pruning failed:', (e as Error).message));
  } catch (e) {
    if (sink) await sink.abort().catch(() => {});
    run.ok = false;
    run.error = (e as Error).message;
    run.finishedAt = Date.now();
    putRun(run);
    console.error('[selfbackup] failed:', run.error);
    recordActivity(SYSTEM, 'selfbackup.failed', `Servify backup failed: ${run.error}`, null, null);
    notify({
      event: 'selfbackup.failed',
      level: 'error',
      title: 'Servify backup failed',
      message: `The backup of Servify itself (its database, master key and settings) to ${d?.name ?? 'its destination'} failed: ${run.error}. Until one succeeds, a broken disk on this machine would mean setting Servify up again by hand. Settings → Servify backup.`,
      dedupeKey: 'selfbackup.failed',
      dedupeMs: 12 * 3600_000,
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    bus.publish({ type: 'settings.updated' });
  }
  return run;
}

/** Keep the newest `keep` successful backups on this destination; delete older ones made by this Servify. */
async function prune(d: Destination, keep: number) {
  const list = runs();
  const mine = list.filter((r) => r.ok && !r.deleted && r.destinationId === d.id && r.key);
  for (const r of mine.slice(keep)) {
    await removeBackup(d, r.key!);
    r.deleted = true;
  }
  saveRuns(list);
}

// ───────────────────────────── schedule ─────────────────────────────

let timer: NodeJS.Timeout | null = null;

export function startSelfBackupSchedule() {
  if (timer) return;
  timer = setInterval(() => {
    const s = selfBackupSettings();
    if (!s.enabled || !s.publicKey || !s.destinationId || running) return;
    const now = new Date();
    if (now.getHours() !== s.hour) return;
    const last = runs().find((r) => r.trigger === 'schedule');
    if (last && Date.now() - last.at < 20 * 3600_000) return; // once a day, also across restarts within the hour
    void runSelfBackup('schedule').catch(() => {});
  }, 60_000);
  timer.unref();
}

// ───────────────────────────── recovery after a restore ─────────────────────────────

export type RecoveryItem = { serviceId: string; state: 'waiting' | 'deploying' | 'restoring' | 'done' | 'failed' | 'skipped'; note?: string };
type RecoveryState = { restoredAt: number; from: { created: string; host: string; version: string }; items: RecoveryItem[]; running?: boolean; finishedAt?: number | null };

export function recoveryStatus() {
  const raw = kv.get('recovery.pending');
  if (!raw) return null;
  try {
    const st = JSON.parse(raw) as RecoveryState;
    return {
      ...st,
      items: st.items.map((i) => {
        const svc = servicesTable.get(i.serviceId);
        const project = svc ? projectsTable.get(svc.projectId) : null;
        return { ...i, name: svc?.name ?? '(deleted)', project: project?.name ?? null, volumes: svc?.volumes.length ?? 0 };
      }),
    };
  } catch {
    return null;
  }
}

function saveRecovery(st: RecoveryState) {
  kv.set('recovery.pending', JSON.stringify(st));
  bus.publish({ type: 'settings.updated' });
}

export function dismissRecovery(actor: Actor) {
  kv.delete('recovery.pending');
  recordActivity(actor, 'recovery.dismissed', 'Recovery list after the restore dismissed', null, null);
  bus.publish({ type: 'settings.updated' });
  return { ok: true };
}

/**
 * Bring back every service the restore left stopped: redeploy it (a fresh pull or build: the images were on the old
 * machine) and then restore its volumes from their latest off-site backup, one service at a time.
 */
/**
 * A drill's recovery must not run on a Docker that also holds the original Servify: the restored records name the same
 * volumes and networks, so restoring a service there would empty the original's data. Null when this Docker is clear.
 */
async function drillDockerConflict(): Promise<string | null> {
  const { docker } = await import('./docker.ts');
  const { volumesTable } = await import('./db.ts');
  const original = drill()?.from.instance;
  const theirs = original ? await docker.listContainers([`servify.instance=${original}`]).catch(() => []) : [];
  const { INSTANCE_ID, LABEL } = await import('./engine.ts');
  // Volumes this drill copy made itself (an earlier, interrupted try) are its own to restore into.
  const names = new Set((await docker.listVolumes().catch(() => [])).filter((v) => v.Labels?.[LABEL.instance] !== INSTANCE_ID).map((v) => v.Name));
  const clash = volumesTable.all().filter((v) => (!v.nodeId || v.nodeId === 'local') && names.has(v.dockerName));
  if (!theirs.length && !clash.length) return null;
  if (theirs.length) return `this Docker also runs the original Servify (${theirs.length} of its container${theirs.length === 1 ? '' : 's'}): restoring here would overwrite its data. Run the drill on another machine or Docker`;
  return `this Docker already has volume${clash.length === 1 ? '' : 's'} with the same name${clash.length === 1 ? '' : 's'} (${clash.slice(0, 3).map((v) => v.dockerName).join(', ')}${clash.length > 3 ? ', …' : ''}): restoring here would overwrite ${clash.length === 1 ? 'it' : 'them'}. Run the drill on another machine or Docker (DOCKER_HOST)`;
}

export async function runRecovery(actor: Actor, only?: string[]) {
  const raw = kv.get('recovery.pending');
  if (!raw) throw new HttpError(404, 'nothing to recover');
  const st = JSON.parse(raw) as RecoveryState;
  if (st.running) throw new HttpError(409, 'the recovery is already running');
  if (inDrill()) {
    const why = await drillDockerConflict();
    if (why) throw new HttpError(409, why);
  }
  st.running = true;
  saveRecovery(st);
  void (async () => {
    const ops = await import('./ops.ts');
    const backups = await import('./backups.ts');
    const { deployments: deploymentsTable, backupsTable } = await import('./db.ts');
    for (const item of st.items) {
      if (only && !only.includes(item.serviceId)) continue;
      if (item.state === 'done' || item.state === 'skipped') continue;
      const svc = servicesTable.get(item.serviceId);
      if (!svc) {
        item.state = 'skipped';
        item.note = 'the service no longer exists';
        saveRecovery(st);
        continue;
      }
      try {
        item.state = 'deploying';
        item.note = undefined;
        saveRecovery(st);
        svc.stopped = false;
        servicesTable.put(svc);
        // No safety backup: the volumes on this machine are new and empty, and their data comes from the restore below.
        // (One would be the newest off-site backup — an empty one — and, in a drill, can't be uploaded at all.)
        const dep = ops.deployService(actor, svc.id, 'manual', { skipSafetyBackup: true }) as { id: string } | { deployment?: { id: string } };
        const depId = (dep as any).id ?? (dep as any).deployment?.id;
        for (let i = 0; i < 900; i++) {
          const d = depId ? deploymentsTable.get(depId) : null;
          if (d && ['active', 'failed', 'cancelled', 'superseded', 'removed'].includes(d.status)) {
            if (d.status !== 'active') throw new Error(`the deploy ${d.status}${d.error ? `: ${d.error}` : ''}`);
            break;
          }
          await new Promise((r) => setTimeout(r, 2000));
        }
        // Volumes: the newest successful backup of this service on an off-site destination (local ones died with the old
        // disk), made by the old machine — never one made here since the restore.
        const latest = backupsTable
          .all('WHERE service_id = ?', svc.id)
          .filter((b: any) => b.status === 'succeeded' && b.destinationId && b.destinationId !== 'local' && (b.createdAt ?? 0) < st.restoredAt)
          .sort((a: any, b: any) => (b.createdAt ?? 0) - (a.createdAt ?? 0))[0] as any;
        if (latest && svc.volumes.length) {
          item.state = 'restoring';
          saveRecovery(st);
          const t0 = Date.now() - 1000;
          backups.restoreBackup(actor, latest.id);
          for (let i = 0; i < 3600; i++) {
            const b = backupsTable.get(latest.id) as any;
            if (b?.restore && b.restore.startedAt >= t0 && ['succeeded', 'failed'].includes(b.restore.status)) {
              if (b.restore.status !== 'succeeded') throw new Error(`restoring the backup of ${new Date(latest.createdAt).toISOString().slice(0, 16)} failed: ${b.restore.error ?? 'see its backups tab'}`);
              break;
            }
            await new Promise((r) => setTimeout(r, 2000));
          }
          item.note = `data from the backup of ${new Date(latest.createdAt).toISOString().slice(0, 16).replace('T', ' ')}`;
        } else if (svc.volumes.length) item.note = 'no off-site backup: its volumes start empty';
        item.state = 'done';
      } catch (e) {
        item.state = 'failed';
        item.note = (e as Error).message;
      }
      saveRecovery(st);
    }
    st.running = false;
    st.finishedAt = Date.now();
    saveRecovery(st);
    recordActivity(actor, 'recovery.done', `Recovery after the restore: ${st.items.filter((i) => i.state === 'done').length} of ${st.items.length} services back`, null, null);
  })();
  return recoveryStatus();
}
