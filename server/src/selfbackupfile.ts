/**
 * The file format of Servify's own backups (see selfbackup.ts): recovery keys, the header, decryption and unpacking,
 * and finding backups in a bucket. No database, no master key and no settings are touched here, so `servify restore`
 * can use it on an empty machine.
 */
import { createHash, createDecipheriv, createPrivateKey, createPublicKey, diffieHellman, hkdfSync, type KeyObject } from 'node:crypto';
import { closeSync, createReadStream, createWriteStream, existsSync, mkdirSync, openSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { s3Get, s3List } from './s3.ts';
import type { Destination } from './settings.ts';
import { extractTar } from './tar.ts';

export const MAGIC = 'SERVIFY-SELF-BACKUP 1\n';
export const INFO = 'servify-self-backup-v1';
export const SELF_FOLDER = 'servify-self';

// ───────────────────────────── keys ─────────────────────────────

export type RecoveryKey = { kid: string; x: string; d: string };

export const kidOf = (x: string) => createHash('sha256').update(Buffer.from(x, 'base64url')).digest('base64url').slice(0, 10);
export const pubKey = (x: string): KeyObject => createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x }, format: 'jwk' });
export const privKey = (k: RecoveryKey): KeyObject => createPrivateKey({ key: { kty: 'OKP', crv: 'X25519', x: k.x, d: k.d }, format: 'jwk' });

/** The recovery key as one line the owner can keep: svfrk1.<d>.<x> (base64url). */
export const recoveryLine = (k: RecoveryKey) => `svfrk1.${k.d}.${k.x}`;

/** A recovery key from its line or from the downloaded file's JSON. */
export function parseRecoveryKey(text: string): RecoveryKey {
  const t = text.trim();
  let d = '';
  let x = '';
  const m = /svfrk1\.([A-Za-z0-9_-]{40,})\.([A-Za-z0-9_-]{40,})/.exec(t);
  if (m) [d, x] = [m[1], m[2]];
  else {
    try {
      const j = JSON.parse(t);
      d = j.privateKey ?? '';
      x = j.publicKey ?? '';
    } catch {}
  }
  if (Buffer.from(d, 'base64url').length !== 32 || Buffer.from(x, 'base64url').length !== 32) throw new Error('that is not a Servify recovery key (expected the line starting with svfrk1. or the downloaded recovery key file)');
  const k = { kid: kidOf(x), x, d };
  try {
    // Both halves must belong together: the public one is derived from the private one and compared.
    const derived = (createPublicKey(privKey(k)).export({ format: 'jwk' }) as { x?: string }).x;
    if (derived !== x) throw new Error('mismatch');
  } catch {
    throw new Error('that recovery key is damaged: its two halves do not belong together (copy the whole line, or use the downloaded file)');
  }
  return k;
}

export function deriveKey(shared: Buffer, salt: Buffer, epk: string, recipient: string): Buffer {
  return Buffer.from(hkdfSync('sha256', shared, salt, Buffer.concat([Buffer.from(INFO), Buffer.from(epk, 'base64url'), Buffer.from(recipient, 'base64url')]), 32));
}

/** Where a backup lives at a destination: <prefix>/servify-self/<name>. */
export function selfKey(d: Destination, name: string) {
  const prefix = d.type === 's3' ? (d.prefix ?? '').replace(/^\/+|\/+$/g, '') : '';
  return `${prefix ? `${prefix}/` : ''}${SELF_FOLDER}/${name}`;
}

// ───────────────────────────── reading a backup (restore) ─────────────────────────────

export type BackupHeader = { v: number; created: string; version: string; host: string; kid: string; epk: string; salt: string; iv: string; projects?: number; services?: number };

/** The clear-text header of a backup file (what it is, when, which recovery key opens it). */
export function readHeader(file: string): { header: BackupHeader; offset: number } {
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(4096);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const text = buf.subarray(0, n).toString('latin1');
    if (!text.startsWith(MAGIC)) throw new Error(`${file} is not a Servify backup`);
    const end = text.indexOf('\n', MAGIC.length);
    if (end < 0) throw new Error(`${file} has a damaged header`);
    return { header: JSON.parse(text.slice(MAGIC.length, end)), offset: end + 1 };
  } finally {
    closeSync(fd);
  }
}

/**
 * Decrypt and unpack a backup file into `outDir` (servify.db, master.key, manifest.json, uploads/). Throws if the key is
 * the wrong one or a single byte was changed (GCM tag); nothing is moved into place by this function.
 */
export async function unpackBackup(file: string, recovery: RecoveryKey, outDir: string) {
  const { header, offset } = readHeader(file);
  if (header.kid !== recovery.kid) throw new Error(`this backup was made for recovery key ${header.kid}, not ${recovery.kid}`);
  const size = statSync(file).size;
  if (size < offset + 16) throw new Error('the backup file is cut short');
  const fd = openSync(file, 'r');
  const tag = Buffer.alloc(16);
  readSync(fd, tag, 0, 16, size - 16);
  closeSync(fd);
  const key = deriveKey(diffieHellman({ privateKey: privKey(recovery), publicKey: pubKey(header.epk) }), Buffer.from(header.salt, 'base64url'), header.epk, recovery.x);
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(header.iv, 'base64url'));
  decipher.setAuthTag(tag);
  mkdirSync(outDir, { recursive: true });
  const gunzip = createGunzip();
  const extracting = extractTar(gunzip, outDir, { bytes: 1024 ** 4, files: 5_000_000 });
  try {
    await pipeline(createReadStream(file, { start: offset, end: size - 17 }), decipher, gunzip);
  } catch (e) {
    const msg = (e as Error).message;
    throw new Error(/auth|unsupported state/i.test(msg) ? 'the backup does not open with this recovery key, or it was changed after it was made' : msg);
  }
  const stats = await extracting;
  if (!existsSync(join(outDir, 'servify.db')) || !existsSync(join(outDir, 'master.key'))) throw new Error('the backup is missing the database or the master key');
  return { header, stats };
}

/** Download a backup from a destination to a local file (restore from the bucket). */
export async function downloadBackup(d: Destination, key: string, file: string) {
  await pipeline(s3Get(d, key), createWriteStream(file, { mode: 0o600 }));
}

/** Backups in a bucket (newest first), for `servify restore --list`. */
export async function listBucketBackups(d: Destination) {
  const prefix = selfKey(d, '');
  return (await s3List(d, prefix)).filter((o) => o.key.endsWith('.svfbak')).sort((a, b) => b.modified - a.modified);
}

