/**
 * Config files of a service: files Servify keeps and places into every container of the service at an absolute path,
 * before it starts — replicas, cron job runs and pre-deploy containers alike (e.g. an nginx.conf, a TLS bundle, an
 * app's settings file). Text or binary, up to FILE_MAX_BYTES each and FILES_TOTAL_MAX per service.
 *
 * Contents are sealed at rest like variables (crypto.ts) in their own column, so listing never opens them. They are
 * never written to logs or activity: only path, size and mode are.
 *
 * Placement: one tar with every file (its mode and owner in the headers, no folder entries so existing folders keep
 * their owner and mode) unpacked at "/" with Docker's PUT /containers/{id}/archive between create and start. That is
 * an ordinary Docker API call, so it works on added servers through the agent too, and needs nothing from the image
 * (no shell, no tar). Missing parent folders are made (root, 0755); a file over an image file replaces it; an image
 * folder at that path is never replaced (Docker refuses). Docker mounts a container's volumes for that call, so a file
 * at, under or above a mount target is refused: it would land in the volume or host folder.
 *
 * Docker refuses that call on a read-only root filesystem, so a service with one has no config files (refused both ways),
 * and a file under one of the service's tmpfs mounts is refused too (the tmpfs would hide it).
 *
 * Changes take effect when containers are next created (a deploy or restart; the next run for a cron job). "Read-only"
 * places the file without write permission; a program running as root inside the container could still change its
 * copy, until the next deploy puts the stored one back.
 */
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { db, kv, deployments as deploymentsTable } from './db.ts';
import { seal, open } from './crypto.ts';
import { tarEntry, tarEnd } from './tar.ts';
import type { DockerClient } from './docker.ts';
import type { Service } from './types.ts';
import { bus, recordActivity, type Actor } from './events.ts';
import { HttpError, id } from './util.ts';
import { tmpfsAsMounts, type Hardening } from './hardening.ts';

/** Docker's archive API refuses to write into a read-only root filesystem (see hardening.ts). */
export const READ_ONLY_FILES = (name: string) => `${name} has a read-only root filesystem, and Docker can't place config files into one — turn "Read-only root filesystem" off (Security) and deploy to use config files, or put the file in a volume`;

export const FILE_MAX_BYTES = 1024 * 1024;
export const FILES_TOTAL_MAX = 8 * 1024 * 1024;
export const FILES_MAX_COUNT = 64;
const MAX_OWNER = 0o7777777; // what a ustar header holds

export type ServiceFileMeta = {
  id: string;
  serviceId: string;
  path: string;
  size: number;
  /** A fresh random id on every save (what "changed since placed" compares); never a content hash, which sits unsealed. */
  rev: string;
  /** Permission bits (0o644 by default). */
  mode: number;
  /** Owner inside the container; null = root (0). */
  uid: number | null;
  gid: number | null;
  readOnly: boolean;
  /** UTF-8 text without NUL bytes (shown and edited as text; binary files as base64). */
  text: boolean;
  createdAt: number;
  updatedAt: number;
};

export type PublicServiceFile = { path: string; size: number; mode: string; uid: number | null; gid: number | null; readOnly: boolean; text: boolean; updatedAt: number };

export const fmtSize = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
export const octalMode = (m: number) => m.toString(8).padStart(4, '0');
const under = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith('/') ? dir : `${dir}/`);

// ───────────────────────────── rules ─────────────────────────────

const KERNEL = ['/proc', '/sys', '/dev'];
const DOCKER_MANAGED = ['/etc/hosts', '/etc/hostname', '/etc/resolv.conf'];

/** A file path inside the container: absolute, normalized, never kernel or Docker-managed files. Returns it trimmed. */
export function checkFilePath(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) throw new HttpError(400, 'path is required: where the file goes inside the container, e.g. /etc/nginx/nginx.conf');
  const p = raw.trim();
  if (!p.startsWith('/')) throw new HttpError(400, `${p}: the path must be absolute (start with /), e.g. /etc/app/config.yml`);
  if (p.length > 1024 || /[\0\r\n]/.test(p)) throw new HttpError(400, 'that path is too long or has control characters');
  if (p.split('/').some((s) => s === '..' || s === '.')) throw new HttpError(400, `${p}: no "." or ".." in the path`);
  if (p === '/' || p.endsWith('/') || posix.normalize(p) !== p) throw new HttpError(400, `${p}: give the path of a file, like /etc/app/config.yml (no trailing slash, no //)`);
  if (p.split('/').some((s) => Buffer.byteLength(s) > 255)) throw new HttpError(400, `${p}: a part of the path is longer than 255 bytes`);
  const k = KERNEL.find((d) => under(p, d));
  if (k) throw new HttpError(400, `${p} is under ${k}: the kernel provides those files inside a container, they can't be replaced`);
  if (DOCKER_MANAGED.includes(p)) throw new HttpError(400, `Docker writes ${p} for every container itself — it can't be a config file`);
  return p;
}

/** Why a file at `path` can't go into containers with these mounts (null: it can). */
export function mountClash(path: string, mounts: { mountPath: string; hostPath?: string | null; tmpfs?: boolean }[]): string | null {
  for (const m of mounts) {
    const t = posix.normalize(m.mountPath).replace(/(.)\/+$/, '$1');
    if (m.tmpfs) {
      // A tmpfs is mounted over the container's files at the start: a file placed under it before would be hidden.
      if (under(path, t)) return `it would be inside the tmpfs at ${t}, which starts empty and hides whatever was placed there — put the file elsewhere, or remove that tmpfs`;
      if (under(t, path)) return `the tmpfs at ${t} is inside ${path}, which would have to be a folder`;
      continue;
    }
    const what = m.hostPath ? 'host folder' : 'volume';
    if (under(path, t)) return `it would be inside the ${what} mounted at ${t} — Servify would write it into that ${what}, not just the container. Put the file elsewhere, or keep it in the ${what}`;
    if (under(t, path)) return `the ${what} mounted at ${t} is inside ${path}, which would have to be a folder`;
  }
  return null;
}

function parseMode(raw: unknown, fallback: number): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const s = typeof raw === 'number' && Number.isInteger(raw) ? String(raw) : typeof raw === 'string' ? raw.trim().replace(/^0o/i, '') : '';
  if (!/^0?[0-7]{3}$/.test(s)) throw new HttpError(400, `mode must be permission bits in octal, like "0644" or "0600" (got ${JSON.stringify(raw)})`);
  return parseInt(s, 8);
}

function parseOwner(raw: unknown, fallback: number | null, what: string): number | null {
  if (raw === undefined) return fallback;
  if (raw === null || raw === '') return null;
  const n = typeof raw === 'string' ? Number(raw.trim()) : raw;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > MAX_OWNER) throw new HttpError(400, `${what} must be a number from 0 to ${MAX_OWNER}`);
  return n;
}

const isText = (b: Buffer) => !b.includes(0) && Buffer.from(b.toString('utf8'), 'utf8').equals(b);
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

// ───────────────────────────── storage ─────────────────────────────

type Row = { data: string; content?: string };

export function listFileMeta(serviceId: string): ServiceFileMeta[] {
  return (db.prepare('SELECT data FROM service_files WHERE service_id = ? ORDER BY path').all(serviceId) as Row[]).map((r) => JSON.parse(r.data));
}
export const hasServiceFiles = (serviceId: string) => !!db.prepare('SELECT 1 FROM service_files WHERE service_id = ? LIMIT 1').get(serviceId);

function getMeta(serviceId: string, path: string): ServiceFileMeta | null {
  const r = db.prepare('SELECT data FROM service_files WHERE service_id = ? AND path = ?').get(serviceId, path) as Row | undefined;
  return r ? JSON.parse(r.data) : null;
}

function readContent(fileId: string): Buffer {
  const r = db.prepare('SELECT content FROM service_files WHERE id = ?').get(fileId) as { content: string } | undefined;
  if (!r) throw new HttpError(404, 'file not found');
  return Buffer.from(open(r.content), 'base64');
}

// No content hash: an unsalted hash of a short secret file would let a read token confirm guesses.
export const publicFile = (m: ServiceFileMeta): PublicServiceFile => ({ path: m.path, size: m.size, mode: octalMode(m.mode), uid: m.uid, gid: m.gid, readOnly: m.readOnly, text: m.text, updatedAt: m.updatedAt });

/** The service's files without contents. */
export function listServiceFiles(svc: Service): PublicServiceFile[] {
  return listFileMeta(svc.id).map(publicFile);
}

function findOrThrow(svc: Service, path: unknown): ServiceFileMeta {
  const p = typeof path === 'string' ? path.trim() : '';
  if (!p) throw new HttpError(400, 'which file? Give its path, e.g. ?path=/etc/app/app.conf');
  const m = getMeta(svc.id, p);
  if (!m) throw new HttpError(404, `${svc.name} has no config file ${p}`);
  return m;
}

/** One file; its content only with `reveal` (write tokens and the owner), else masked. */
export function getServiceFile(svc: Service, path: unknown, reveal: boolean) {
  const m = findOrThrow(svc, path);
  if (!reveal) return { ...publicFile(m), encoding: null, content: null, masked: true };
  const data = readContent(m.id);
  return { ...publicFile(m), encoding: m.text ? 'utf8' : 'base64', content: m.text ? data.toString('utf8') : data.toString('base64') };
}

/** The raw bytes (downloads). */
export function serviceFileBytes(svc: Service, path: unknown): { meta: ServiceFileMeta; data: Buffer } {
  const m = findOrThrow(svc, path);
  return { meta: m, data: readContent(m.id) };
}

export type SetFileInput = { path: string; content?: string; encoding?: 'utf8' | 'base64'; mode?: string | number; uid?: number | string | null; gid?: number | string | null; readOnly?: boolean; renameFrom?: string };

function changed(svc: Service) {
  bus.publish({ type: 'service.updated', service: svc });
}

/** Add or replace a file (content optional when only mode, owner or read-only change, or when renaming). */
export function setServiceFile(actor: Actor, svc: Service, input: SetFileInput, opts: { quiet?: boolean } = {}): PublicServiceFile {
  if (!input || typeof input !== 'object') throw new HttpError(400, 'expected {"path": "/etc/app/config.yml", "content": "…"}');
  if (svc.source.type === 'external' || svc.source.type === 'redirect') throw new HttpError(400, `${svc.name} runs nothing here (it is a ${svc.source.type === 'external' ? 'route to another machine' : 'redirect'}), so it can't have config files`);
  const path = checkFilePath(input.path);
  const from = input.renameFrom !== undefined && input.renameFrom !== path ? checkFilePath(input.renameFrom) : null;
  const existing = getMeta(svc.id, from ?? path);
  if (from && !existing) throw new HttpError(404, `${svc.name} has no config file ${from}`);
  if (from && getMeta(svc.id, path)) throw new HttpError(409, `${svc.name} already has a config file at ${path}`);
  let data: Buffer;
  if (input.content !== undefined && input.content !== null) {
    if (typeof input.content !== 'string') throw new HttpError(400, 'content must be a string (text, or base64 with encoding: "base64")');
    const enc = input.encoding ?? 'utf8';
    if (enc !== 'utf8' && enc !== 'base64') throw new HttpError(400, 'encoding must be "utf8" or "base64"');
    if (enc === 'base64' && !/^[A-Za-z0-9+/=\s]*$/.test(input.content)) throw new HttpError(400, 'content is not valid base64');
    data = Buffer.from(input.content, enc);
  } else if (existing) data = readContent(existing.id);
  else throw new HttpError(400, `content is required for a new file (${path})`);
  if (data.length > FILE_MAX_BYTES) throw new HttpError(413, `${path} is ${fmtSize(data.length)} — a config file can be at most ${fmtSize(FILE_MAX_BYTES)}. Put bigger files in a volume.`);
  const mode = parseMode(input.mode, existing?.mode ?? 0o644);
  const uid = parseOwner(input.uid, existing?.uid ?? null, 'uid');
  const gid = parseOwner(input.gid, existing?.gid ?? null, 'gid');
  const readOnly = input.readOnly === undefined ? (existing?.readOnly ?? false) : input.readOnly === true;

  const others = listFileMeta(svc.id).filter((m) => m.id !== existing?.id);
  const nested = others.find((m) => under(m.path, path) || under(path, m.path));
  if (nested) throw new HttpError(400, `${path} and the config file ${nested.path} can't both exist: one would have to be a folder`);
  if (others.length + 1 > FILES_MAX_COUNT) throw new HttpError(400, `${svc.name} already has ${others.length} config files (at most ${FILES_MAX_COUNT})`);
  const total = others.reduce((n, m) => n + m.size, 0) + data.length;
  if (total > FILES_TOTAL_MAX) throw new HttpError(413, `${svc.name}'s config files would add up to ${fmtSize(total)} — at most ${fmtSize(FILES_TOTAL_MAX)} per service. Put bigger files in a volume.`);
  if (svc.readOnlyRootfs) throw new HttpError(400, READ_ONLY_FILES(svc.name));
  const clash = mountClash(path, [...(svc.volumes ?? []), ...tmpfsAsMounts(svc.tmpfs)]);
  if (clash) throw new HttpError(400, `${path} can't be a config file of ${svc.name}: ${clash}`);
  // New containers (a replaced replica, a restart, the next cron run) come from the running deployment: until the
  // Security change is deployed, its read-only root or tmpfs would make every one of them fail.
  const live = svc.activeDeploymentId ? deploymentsTable.get(svc.activeDeploymentId)?.config : null;
  if (live?.readOnlyRootfs) throw new HttpError(409, `${svc.name} still runs with a read-only root filesystem — deploy the Security change first, then add config files`);
  const liveClash = live ? mountClash(path, tmpfsAsMounts(live.tmpfs)) : null;
  if (liveClash) throw new HttpError(409, `${path} can't be a config file of ${svc.name} yet: in the running deployment ${liveClash.replace(/ — .*$/, '')} — deploy the Security change first`);

  const now = Date.now();
  const meta: ServiceFileMeta = { id: existing?.id ?? id('file'), serviceId: svc.id, path, size: data.length, rev: id('rev'), mode, uid, gid, readOnly, text: isText(data), createdAt: existing?.createdAt ?? now, updatedAt: now };
  db.prepare('INSERT INTO service_files (id, service_id, path, data, content, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET path = excluded.path, data = excluded.data, content = excluded.content').run(
    meta.id,
    svc.id,
    path,
    JSON.stringify(meta),
    seal(data.toString('base64')),
    meta.createdAt,
  );
  if (!opts.quiet) {
    const what = existing ? (from ? `Moved the config file ${from} to ${path}` : `Updated the config file ${path}`) : `Added the config file ${path}`;
    recordActivity(actor, existing ? 'files.updated' : 'files.added', `${what} on ${svc.name} (${fmtSize(meta.size)}, mode ${octalMode(mode)}${readOnly ? ', read-only' : ''})`, svc.projectId, svc.id);
  }
  changed(svc);
  return publicFile(meta);
}

export function deleteServiceFile(actor: Actor, svc: Service, path: unknown) {
  const m = findOrThrow(svc, path);
  db.prepare('DELETE FROM service_files WHERE id = ?').run(m.id);
  recordActivity(actor, 'files.deleted', `Removed the config file ${m.path} from ${svc.name}`, svc.projectId, svc.id);
  changed(svc);
  return { deleted: m.path, files: listServiceFiles(svc) };
}

/** With the service (deleted, or rolled back). */
export function deleteAllServiceFiles(serviceId: string) {
  db.prepare('DELETE FROM service_files WHERE service_id = ?').run(serviceId);
  kv.delete(placedKey(serviceId));
}

/** A duplicate gets the same files. */
export function copyServiceFiles(fromId: string, toId: string) {
  const rows = db.prepare('SELECT data, content FROM service_files WHERE service_id = ?').all(fromId) as Required<Row>[];
  for (const r of rows) {
    const m: ServiceFileMeta = { ...JSON.parse(r.data), id: id('file'), serviceId: toId, createdAt: Date.now() };
    db.prepare('INSERT OR REPLACE INTO service_files (id, service_id, path, data, content, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(m.id, toId, m.path, JSON.stringify(m), r.content, m.createdAt);
  }
  return rows.length;
}

// ───────────────────────────── export / import ─────────────────────────────

/** For servify.json: contents only with secrets (like secret variables); without, just what files there are. */
export function exportFiles(serviceId: string, withContent: boolean) {
  return listFileMeta(serviceId).map((m) => {
    const out: Record<string, unknown> = { path: m.path, mode: octalMode(m.mode), uid: m.uid, gid: m.gid, readOnly: m.readOnly, size: m.size };
    if (withContent) {
      const data = readContent(m.id);
      out.encoding = m.text ? 'utf8' : 'base64';
      out.content = m.text ? data.toString('utf8') : data.toString('base64');
    }
    return out;
  });
}

/** Files of an imported spec. Ones without content (an export without secrets) or that don't fit go to `dropped`. */
export function importFiles(actor: Actor, svc: Service, files: unknown, dropped: string[]) {
  if (!Array.isArray(files)) return 0;
  let n = 0;
  for (const f of files as any[]) {
    const path = typeof f?.path === 'string' ? f.path : '(no path)';
    if (typeof f?.content !== 'string') {
      dropped.push(`${svc.name}: config file ${path} (its content isn't in the export — export with secrets to include it, then add it again)`);
      continue;
    }
    try {
      setServiceFile(actor, svc, { path: f.path, content: f.content, encoding: f.encoding, mode: f.mode, uid: f.uid, gid: f.gid, readOnly: f.readOnly === true }, { quiet: true });
      n++;
    } catch (e) {
      dropped.push(`${svc.name}: config file ${path} (${(e as Error).message})`);
    }
  }
  return n;
}

// ───────────────────────────── placement ─────────────────────────────

const placedKey = (serviceId: string) => `svcfiles:placed:${serviceId}`;

function digestOf(metas: ServiceFileMeta[]): string {
  if (!metas.length) return '';
  return sha(Buffer.from(JSON.stringify(metas.map((m) => [m.path, m.rev, m.mode, m.uid, m.gid, m.readOnly]))));
}

/** The files changed since containers last got them (→ "Deploy changes"). */
export function filesPending(serviceId: string): boolean {
  return digestOf(listFileMeta(serviceId)) !== (kv.get(placedKey(serviceId)) ?? '');
}

/**
 * Put the service's files into a created (not yet started) container. `mounts`: the container's mounts (volumes, host
 * folders) — a file in or over one is refused. Throws with a message for the deploy log; returns how many were placed.
 */
export async function placeServiceFiles(d: DockerClient, cid: string, serviceId: string, mounts: { mountPath: string; hostPath?: string | null }[], hardening: Hardening = {}): Promise<number> {
  const rows = db.prepare('SELECT data, content FROM service_files WHERE service_id = ? ORDER BY path').all(serviceId) as Required<Row>[];
  const metas = rows.map((r) => JSON.parse(r.data) as ServiceFileMeta);
  if (!rows.length) {
    if (kv.get(placedKey(serviceId))) kv.delete(placedKey(serviceId));
    return 0;
  }
  // A rollback can bring back a read-only snapshot while the service has config files today: Docker refuses to write
  // into a read-only root filesystem, so say why instead of Docker's "rootfs is marked read-only".
  if (hardening.readOnlyRootfs) throw new Error(`this deployment has a read-only root filesystem, and config files can't be placed into one (${metas.map((m) => m.path).join(', ')}). Remove the config files or deploy with the read-only root filesystem off.`);
  const all = [...mounts, ...tmpfsAsMounts(hardening.tmpfs)];
  for (const m of metas) {
    const clash = mountClash(m.path, all);
    if (clash) throw new Error(`the config file ${m.path} can't be placed: ${clash}`);
  }
  const parts: Buffer[] = [];
  for (const [i, r] of rows.entries()) {
    const m = metas[i];
    const data = Buffer.from(open(r.content), 'base64');
    parts.push(...tarEntry(m.path.slice(1), data, m.readOnly ? m.mode & ~0o222 : m.mode, m.updatedAt, { uid: m.uid ?? 0, gid: m.gid ?? 0 }));
  }
  parts.push(tarEnd());
  try {
    await d.putArchive(cid, '/', Buffer.concat(parts));
  } catch (e) {
    throw new Error(`could not place the config files (${metas.map((m) => m.path).join(', ')}) into the container: ${(e as Error).message}`);
  }
  kv.set(placedKey(serviceId), digestOf(metas));
  return rows.length;
}
