/**
 * Container hardening: Linux capabilities, no-new-privileges, a read-only root filesystem and tmpfs mounts.
 *
 * One place for the rules, used by the API (strict: a bad value is a 400), imports, Compose and "Bring in"
 * (lenient: a bad value is left out with a note), and by every place that creates a service's containers
 * (replicas, pre-deploy, cron job runs) through `hardeningHostConfig`. The values live on the service and in each
 * deployment's config snapshot, so a rollback runs with the deployment's own settings.
 *
 * Config files (files.ts) are placed with Docker's archive API before the start, and Docker refuses that on a
 * read-only root filesystem ("container rootfs is marked read-only"), even for paths a tmpfs will cover later. So a
 * read-only root filesystem and config files don't go together: the API refuses the combination either way.
 */
import { posix } from 'node:path';
import { HttpError } from './util.ts';
import type { TmpfsMount } from './types.ts';

/** Every Linux capability Docker knows (without the CAP_ prefix). */
export const LINUX_CAPS = [
  'AUDIT_CONTROL', 'AUDIT_READ', 'AUDIT_WRITE', 'BLOCK_SUSPEND', 'BPF', 'CHECKPOINT_RESTORE', 'CHOWN', 'DAC_OVERRIDE',
  'DAC_READ_SEARCH', 'FOWNER', 'FSETID', 'IPC_LOCK', 'IPC_OWNER', 'KILL', 'LEASE', 'LINUX_IMMUTABLE', 'MAC_ADMIN',
  'MAC_OVERRIDE', 'MKNOD', 'NET_ADMIN', 'NET_BIND_SERVICE', 'NET_BROADCAST', 'NET_RAW', 'PERFMON', 'SETFCAP', 'SETGID',
  'SETPCAP', 'SETUID', 'SYS_ADMIN', 'SYS_BOOT', 'SYS_CHROOT', 'SYS_MODULE', 'SYS_NICE', 'SYS_PACCT', 'SYS_PTRACE',
  'SYS_RAWIO', 'SYS_RESOURCE', 'SYS_TIME', 'SYS_TTY_CONFIG', 'SYSLOG', 'WAKE_ALARM',
] as const;

/** What Docker gives every container. Adding these back (after dropping ALL) changes nothing beyond Docker's default. */
export const DEFAULT_CAPS = ['AUDIT_WRITE', 'CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'FSETID', 'KILL', 'MKNOD', 'NET_BIND_SERVICE', 'NET_RAW', 'SETFCAP', 'SETGID', 'SETPCAP', 'SETUID', 'SYS_CHROOT'];

export const TMPFS_MAX = 16;
export const TMPFS_MAX_MB = 16384;

export type { TmpfsMount };
export type Hardening = {
  capAdd?: string[] | null;
  capDrop?: string[] | null;
  noNewPrivileges?: boolean | null;
  readOnlyRootfs?: boolean | null;
  tmpfs?: TmpfsMount[] | null;
};
export const HARDENING_KEYS = ['capAdd', 'capDrop', 'noNewPrivileges', 'readOnlyRootfs', 'tmpfs'] as const;

const KNOWN = new Set<string>(LINUX_CAPS);

/** "cap_net_admin", "CAP_NET_ADMIN", "net_admin" → "NET_ADMIN"; null when unknown. */
export function capName(raw: unknown, allowAll: boolean): string | null {
  if (typeof raw !== 'string') return null;
  const c = raw.trim().toUpperCase().replace(/^CAP_/, '');
  if (c === 'ALL') return allowAll ? 'ALL' : null;
  return KNOWN.has(c) ? c : null;
}

/** Capabilities beyond Docker's default set: they widen what the container may do on the machine (owner only). */
export const extraCaps = (capAdd: string[] | null | undefined) => (capAdd ?? []).filter((c) => !DEFAULT_CAPS.includes(c));

const under = (p: string, dir: string) => p === dir || p.startsWith(dir === '/' ? '/' : `${dir}/`);

/** A tmpfs path: absolute, normalized, not / and not where the kernel or Docker put their own files. */
function checkTmpfsPath(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('a tmpfs needs a path inside the container, e.g. /tmp');
  const p = raw.trim().replace(/(.)\/+$/, '$1');
  if (!p.startsWith('/')) throw new Error(`${p}: a tmpfs path must be absolute (start with /), e.g. /tmp`);
  if (p.length > 500 || /[\0\r\n,:]/.test(p)) throw new Error(`${p}: too long, or has a comma, colon or control character`);
  if (posix.normalize(p) !== p || p.split('/').some((s) => s === '..' || s === '.')) throw new Error(`${p}: write the path plainly, without "." , ".." or //`);
  if (p === '/') throw new Error('a tmpfs can\'t replace the whole root filesystem — use "read-only root filesystem" plus a tmpfs for the folders the app writes to');
  for (const k of ['/proc', '/sys']) if (under(p, k)) throw new Error(`${p} is under ${k}, which the kernel provides`);
  if (under(p, '/dev') && p !== '/dev/shm' && !p.startsWith('/dev/shm/')) throw new Error(`${p} is under /dev, which Docker provides (only /dev/shm can be a tmpfs)`);
  if (['/etc/hosts', '/etc/hostname', '/etc/resolv.conf'].includes(p)) throw new Error(`Docker writes ${p} itself — it can't be a tmpfs`);
  return p;
}

/** "1777", "0755", 1777 (YAML reads 01777 as the number 1777) → "1777"; null when not permission bits. */
export function tmpfsMode(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const s = typeof raw === 'number' && Number.isInteger(raw) ? String(raw) : typeof raw === 'string' ? raw.trim().replace(/^0o/i, '') : '';
  if (!/^[0-7]{3,5}$/.test(s)) throw new Error(`tmpfs mode must be permission bits in octal, like "1777" or "0755" (got ${JSON.stringify(raw)})`);
  const n = parseInt(s, 8);
  if (n > 0o7777) throw new Error(`tmpfs mode ${s} is out of range`);
  return n.toString(8).padStart(4, '0');
}

/** "64m", "1g", "65536k", a byte count → MB (rounded up). */
export function sizeToMb(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'number') return raw > 0 ? Math.max(1, Math.ceil(raw / 1048576)) : null;
  const m = String(raw).trim().match(/^(\d+(?:\.\d+)?)\s*([kmgt]?)i?b?$/i);
  if (!m) throw new Error(`tmpfs size ${JSON.stringify(raw)}: use a size like 64m or 1g`);
  const mult = { '': 1 / 1048576, k: 1 / 1024, m: 1, g: 1024, t: 1048576 }[m[2].toLowerCase() as '' | 'k' | 'm' | 'g' | 't'];
  const mb = Math.ceil(Number(m[1]) * mult);
  return mb > 0 ? mb : null;
}

function checkTmpfs(raw: unknown): TmpfsMount {
  const t: any = typeof raw === 'string' ? { path: raw } : raw;
  if (!t || typeof t !== 'object') throw new Error('a tmpfs is {"path": "/tmp", "sizeMb": 64, "mode": "1777"}');
  const path = checkTmpfsPath(t.path);
  let sizeMb: number | null = null;
  if (t.sizeMb !== undefined && t.sizeMb !== null && t.sizeMb !== '') {
    const n = Number(t.sizeMb);
    if (!Number.isInteger(n) || n < 1 || n > TMPFS_MAX_MB) throw new Error(`${path}: tmpfs size must be a whole number of MB from 1 to ${TMPFS_MAX_MB}`);
    sizeMb = n;
  }
  const mode = tmpfsMode(t.mode);
  return { path, ...(sizeMb ? { sizeMb } : {}), ...(mode ? { mode } : {}) };
}

/**
 * Normalize hardening input. `strict`: the first problem throws a 400 (PATCH). Otherwise problems are collected and the
 * bad entries left out (imports, Compose, Bring in). Only fields present in the input are returned; empty / false
 * values come back as undefined (= the default, so they aren't stored).
 */
export function normalizeHardening(input: Record<string, unknown>, opts: { strict: boolean }): { value: Partial<Record<keyof Hardening, any>>; problems: string[] } {
  const problems: string[] = [];
  const fail = (msg: string) => {
    if (opts.strict) throw new HttpError(400, msg);
    problems.push(msg);
  };
  const out: Partial<Record<keyof Hardening, any>> = {};
  for (const k of ['capAdd', 'capDrop'] as const) {
    if (!(k in input) || input[k] === undefined) continue;
    const v = input[k];
    if (v === null) {
      out[k] = undefined;
      continue;
    }
    if (!Array.isArray(v)) {
      fail(`${k} must be a list of Linux capability names, like ["NET_BIND_SERVICE"]`);
      continue;
    }
    const caps: string[] = [];
    for (const c of v) {
      const n = capName(c, k === 'capDrop');
      if (!n) fail(k === 'capAdd' && String(c).trim().toUpperCase().replace(/^CAP_/, '') === 'ALL' ? 'capAdd can\'t be ALL — that is close to privileged mode; list the capabilities the app needs' : `unknown Linux capability ${JSON.stringify(c)} in ${k} (names like NET_BIND_SERVICE, CHOWN, SYS_TIME)`);
      else if (!caps.includes(n)) caps.push(n);
    }
    // Dropping ALL already covers every single one.
    const list = k === 'capDrop' && caps.includes('ALL') ? ['ALL'] : caps.sort();
    out[k] = list.length ? list : undefined;
  }
  for (const k of ['noNewPrivileges', 'readOnlyRootfs'] as const) {
    if (!(k in input) || input[k] === undefined) continue;
    const v = input[k];
    if (v !== null && typeof v !== 'boolean') fail(`${k} must be true or false`);
    else out[k] = v === true ? true : undefined;
  }
  if ('tmpfs' in input && input.tmpfs !== undefined) {
    const v = input.tmpfs;
    if (v === null) out.tmpfs = undefined;
    else if (!Array.isArray(v)) fail('tmpfs must be a list like [{"path": "/tmp", "sizeMb": 64}]');
    else {
      const list: TmpfsMount[] = [];
      for (const raw of v) {
        try {
          const t = checkTmpfs(raw);
          const clash = list.find((x) => under(t.path, x.path) || under(x.path, t.path));
          if (clash) fail(clash.path === t.path ? `tmpfs ${t.path} is listed twice` : `tmpfs ${t.path} and ${clash.path} are inside each other — keep one`);
          else list.push(t);
        } catch (e) {
          fail((e as Error).message);
        }
      }
      if (list.length > TMPFS_MAX) fail(`at most ${TMPFS_MAX} tmpfs mounts`);
      const kept = list.slice(0, TMPFS_MAX).sort((a, b) => a.path.localeCompare(b.path));
      out.tmpfs = kept.length ? kept : undefined;
    }
  }
  return { value: out, problems };
}

/** The set fields only (what a deployment snapshot carries). */
export function hardeningOf(h: Hardening): Hardening {
  const out: Hardening = {};
  if (h.capAdd?.length) out.capAdd = [...h.capAdd];
  if (h.capDrop?.length) out.capDrop = [...h.capDrop];
  if (h.noNewPrivileges) out.noNewPrivileges = true;
  if (h.readOnlyRootfs) out.readOnlyRootfs = true;
  if (h.tmpfs?.length) out.tmpfs = structuredClone(h.tmpfs);
  return out;
}

/** Compare service vs deployment: unset, null, false and [] are all "default". */
export const hardeningKey = (h: Hardening) => JSON.stringify(hardeningOf(h));

export const hasHardening = (h: Hardening) => hardeningKey(h) !== '{}';

/**
 * Why a tmpfs can't sit next to these mounts (null: fine). Docker refuses two mounts at one path, and a tmpfs around or
 * inside a volume or host folder hides part of it.
 */
export function tmpfsClash(tmpfs: TmpfsMount[] | null | undefined, mounts: { mountPath: string; hostPath?: string | null }[]): string | null {
  for (const t of tmpfs ?? []) {
    for (const m of mounts) {
      const mp = posix.normalize(m.mountPath).replace(/(.)\/+$/, '$1');
      const what = m.hostPath ? 'host folder' : 'volume';
      if (mp === t.path) return `tmpfs ${t.path} is where a ${what} is mounted — one path can hold only one of them`;
      if (under(mp, t.path)) return `the ${what} at ${mp} is inside tmpfs ${t.path} — move the tmpfs to a folder next to it`;
      if (under(t.path, mp)) return `tmpfs ${t.path} is inside the ${what} at ${mp} and would hide that part of its data`;
    }
  }
  return null;
}

/** The tmpfs mounts as pseudo-mounts for files.ts's clash check. */
export const tmpfsAsMounts = (tmpfs: TmpfsMount[] | null | undefined) => (tmpfs ?? []).map((t) => ({ mountPath: t.path, tmpfs: true as const }));

/**
 * HostConfig fields for a container of this deployment. Tmpfs paths where a volume is mounted now are left out
 * (a rollback brings back an old snapshot while today's volumes are mounted; Docker would refuse the duplicate).
 */
export function hardeningHostConfig(h: Hardening, mounts: { mountPath: string }[] = []): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (h.capAdd?.length) out.CapAdd = [...h.capAdd];
  if (h.capDrop?.length) out.CapDrop = [...h.capDrop];
  if (h.noNewPrivileges) out.SecurityOpt = ['no-new-privileges:true'];
  if (h.readOnlyRootfs) out.ReadonlyRootfs = true;
  const taken = new Set(mounts.map((m) => posix.normalize(m.mountPath).replace(/(.)\/+$/, '$1')));
  const tmpfs = (h.tmpfs ?? []).filter((t) => !taken.has(t.path));
  if (tmpfs.length) out.Tmpfs = Object.fromEntries(tmpfs.map((t) => [t.path, [t.sizeMb ? `size=${t.sizeMb}m` : '', t.mode ? `mode=${t.mode}` : ''].filter(Boolean).join(',')]));
  return out;
}

/** "size=65536k,mode=1777,noexec" (Docker's Tmpfs option string) → size and mode; other options are Docker's defaults. */
export function parseTmpfsOptions(path: string, opts: string | null | undefined): TmpfsMount {
  const t: TmpfsMount = { path };
  for (const o of String(opts ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const [k, v] = o.split('=');
    try {
      if (k === 'size' && v) {
        const mb = sizeToMb(v);
        if (mb) t.sizeMb = Math.min(mb, TMPFS_MAX_MB);
      } else if (k === 'mode' && v) {
        const mode = tmpfsMode(v);
        if (mode) t.mode = mode;
      }
    } catch {
      /* an option Servify can't read: Docker's default */
    }
  }
  return t;
}

/** security_opt / HostConfig.SecurityOpt: no-new-privileges is carried; anything else is reported as not kept. */
export function parseSecurityOpts(list: unknown): { noNewPrivileges: boolean; other: string[] } {
  let noNewPrivileges = false;
  const other: string[] = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const s = String(raw).trim();
    const m = s.match(/^no-new-privileges(?:[:=](true|false))?$/i);
    if (m) noNewPrivileges = (m[1] ?? 'true').toLowerCase() === 'true';
    else if (s && s !== 'label=disable' && s !== 'label:disable') other.push(s);
  }
  return { noNewPrivileges, other };
}

/** One line for logs and activity: "drops ALL, adds NET_BIND_SERVICE, no-new-privileges, read-only root (tmpfs /tmp)". */
export function describeHardening(h: Hardening): string {
  const parts: string[] = [];
  if (h.capDrop?.length) parts.push(`drops ${h.capDrop.join(', ')}`);
  if (h.capAdd?.length) parts.push(`adds ${h.capAdd.join(', ')}`);
  if (h.noNewPrivileges) parts.push('no-new-privileges');
  if (h.readOnlyRootfs) parts.push('read-only root filesystem');
  if (h.tmpfs?.length) parts.push(`tmpfs ${h.tmpfs.map((t) => t.path).join(', ')}`);
  return parts.join(', ');
}
