/**
 * Env files: a service's variables linked to a dotenv file on its server (e.g. an app's `api.env` next to its repo).
 *
 * The file is the source and Servify only ever reads it (never writes it). Two modes:
 *   - sync ("keep in step"): the variables the file defines follow it. Keys the file adds, changes or drops are
 *     changed in the service's variables; variables set in Servify (references, extra keys) are left alone. The file is
 *     read every 30 s and again when a deploy starts, so a deploy runs with what the file says right then.
 *     Optionally a change redeploys the service by itself.
 *   - watch ("only warn"): nothing changes; the service shows (and a notification says) which keys differ.
 *
 * A file that can't be read (missing during a git pull, server offline, folder no longer allowed) never counts as
 * "every key removed": the last values stay and the link shows the error. Only key names ever leave this module —
 * activity, notifications and the API never carry values, and Servify keeps a hash of the content, not the content.
 *
 * The path must be under the server's allowed host folders (SERVIFY_HOST_MOUNTS here, Servers → Host folders on an
 * added server; a single file can be allowed on its own). Linking is owner-only: it lets the variables carry that
 * file's content.
 */
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { posix } from 'node:path';
import { services as servicesTable, projects as projectsTable } from './db.ts';
import { recordActivity, SYSTEM, bus, type Actor } from './events.ts';
import { notify, dashboardBase } from './notify.ts';
import { dockerFor, isOnline, nodeOf, nodeName, allowedFoldersOf, LOCAL } from './nodes.ts';
import { checkHostPath } from './volumes.ts';
import { parseDotenv } from './compose.ts';
import { HttpError, assert } from './util.ts';
import type { EnvFileLink, Service } from './types.ts';

export const ENV_FILE_MAX = 256 * 1024;
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SECRETISH = /SECRET|PASSWORD|TOKEN|KEY/i;

type Read = { vars: Record<string, string>; hash: string; skipped: string[] };

/** Read and parse the file on the service's server. Throws an HttpError with a reason a person can act on. */
export async function readEnvFile(svc: Service, path: string): Promise<Read> {
  const node = nodeOf(svc);
  const p = checkHostPath(path, node);
  let text: string;
  if (node === LOCAL) {
    const real = realpathSync(p);
    const st = statSync(real);
    if (!st.isFile()) throw new HttpError(400, `${p} is a folder, not an env file`);
    if (st.size > ENV_FILE_MAX) throw new HttpError(400, `${p} is ${st.size} bytes — env files are limited to ${ENV_FILE_MAX / 1024} KB`);
    text = readFileSync(real, 'utf8');
  } else {
    if (!isOnline(node)) throw new HttpError(409, `${nodeName(node)} is offline`);
    text = await readRemote(node, p);
  }
  const all = parseDotenv(text);
  const vars: Record<string, string> = {};
  const skipped: string[] = [];
  for (const [k, v] of Object.entries(all)) (NAME.test(k) ? (vars[k] = v) : skipped.push(k));
  return { vars, hash: createHash('sha256').update(text).digest('hex'), skipped };
}

/**
 * On an added server Servify can't open files itself: a throwaway container with the allowed folder (or file) mounted
 * read-only checks that the path stays inside it with symlinks followed, is a regular file under the size limit, and
 * prints it.
 */
async function readRemote(node: string, p: string): Promise<string> {
  const d = dockerFor(node);
  const root = allowedFoldersOf(node)
    .filter((a) => p === a || p.startsWith(a.endsWith('/') ? a : `${a}/`))
    .sort((x, y) => y.length - x.length)[0];
  if (!root) throw new HttpError(403, `${p} is not under the allowed host folders of ${nodeName(node)}`);
  const rel = posix.relative(root, p);
  const image = 'alpine:3.20';
  if (!(await d.inspectImage(image).catch(() => null))) await d.pullImage(image);
  let cid: string | null = null;
  try {
    try {
      cid = await d.createContainer(`svf-envfile-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, {
        Image: image,
        Cmd: ['sleep', '60'],
        Labels: { 'servify.helper': 'envfile' },
        HostConfig: { Mounts: [{ Type: 'bind', Source: root, Target: '/r', ReadOnly: true }], NetworkMode: 'none', Memory: 32 * 1024 * 1024 },
      });
      await d.startContainer(cid);
    } catch (e) {
      // Only a missing bind source means the folder is gone; anything else is Docker on that server failing to start
      // the helper (a busy or restarting daemon), not a problem with the file.
      const msg = (e as Error).message;
      if (/bind source path does not exist|no such file or directory/i.test(msg)) throw new HttpError(400, `${root} doesn't exist on ${nodeName(node)} (${msg})`);
      throw new HttpError(503, `couldn't start the helper container that reads ${root} on ${nodeName(node)} (${msg})`);
    }
    const target = rel ? `/r/${rel}` : '/r';
    const script = `p="$1"; [ -e "$p" ] || { echo missing >&2; exit 3; }; real=$(realpath "$p"); case "$real" in /r|/r/*) ;; *) echo outside >&2; exit 3;; esac; [ -f "$real" ] || { echo notfile >&2; exit 3; }; size=$(stat -c %s "$real"); [ "$size" -le ${ENV_FILE_MAX} ] || { echo "big $size" >&2; exit 3; }; cat "$real"`;
    const r = await d.execCapture(cid, ['sh', '-c', script, 'read', target], { timeoutMs: 15_000, maxBytes: ENV_FILE_MAX + 1024 });
    if (r.exitCode === 0) return r.stdout;
    const why = r.stderr.trim();
    if (why === 'missing') throw new HttpError(400, `${p} doesn't exist on ${nodeName(node)}`);
    if (why === 'outside') throw new HttpError(403, `${p} on ${nodeName(node)} is a link that leads outside ${root} — that isn't allowed`);
    if (why === 'notfile') throw new HttpError(400, `${p} on ${nodeName(node)} is not a regular file`);
    if (why.startsWith('big')) throw new HttpError(400, `${p} is ${why.slice(4)} bytes — env files are limited to ${ENV_FILE_MAX / 1024} KB`);
    throw new HttpError(500, `couldn't read ${p} on ${nodeName(node)}: ${why || `exit ${r.exitCode}`}`);
  } finally {
    if (cid) await d.removeContainer(cid, true, true).catch(() => {});
  }
}

/** What differs between the file and the variables, by name. `removed`: keys the file had before and dropped. */
function diffOf(svc: Service, link: EnvFileLink, vars: Record<string, string>) {
  const added = Object.keys(vars).filter((k) => !(k in svc.env));
  const changed = Object.keys(vars).filter((k) => k in svc.env && svc.env[k] !== vars[k]);
  const removed = link.keys.filter((k) => !(k in vars) && k in svc.env);
  return { added, changed, removed };
}

/**
 * Bring a service's variables in step with what was read (sync mode). Only keys the file owns change: its own keys
 * and those it had last time (dropped ones are removed). Returns the names that changed.
 */
function applyVars(svc: Service, link: EnvFileLink, vars: Record<string, string>, opts: { dropMissing: boolean }): string[] {
  const next = { ...svc.env };
  if (opts.dropMissing) for (const k of link.keys) if (!(k in vars)) delete next[k];
  Object.assign(next, vars);
  const names = [...new Set([...Object.keys(next), ...Object.keys(svc.env)])].filter((k) => next[k] !== svc.env[k]);
  if (!names.length) return [];
  const before = new Set(Object.keys(svc.env));
  svc.env = next;
  for (const k of Object.keys(vars)) if (!before.has(k) && SECRETISH.test(k) && !svc.secretKeys.includes(k)) svc.secretKeys.push(k);
  svc.secretKeys = svc.secretKeys.filter((k) => k in svc.env);
  return names;
}

const list = (names: string[], max = 8) => (names.length > max ? `${names.slice(0, max).join(', ')} and ${names.length - max} more` : names.join(', '));

export type CheckResult = { changed: string[]; redeploy: boolean };

/**
 * Read a service's linked file now and act on it (sync: update the variables; watch: record the differences).
 * Never throws for an unreadable file: the error is recorded on the link and the values stay.
 */
export async function checkEnvFile(serviceId: string, opts: { forDeploy?: boolean; log?: (l: string) => void } = {}): Promise<CheckResult> {
  const first = servicesTable.get(serviceId);
  if (!first?.envFile) return { changed: [], redeploy: false };
  const path = first.envFile.path;
  let read: Read | null = null;
  let error: string | null = null;
  try {
    read = await readEnvFile(first, path);
  } catch (e) {
    error = (e as Error).message;
  }
  // Fresh copy: the read took a moment and the service may have changed meanwhile.
  const svc = servicesTable.get(serviceId);
  if (!svc?.envFile || svc.envFile.path !== path) return { changed: [], redeploy: false };
  const link = svc.envFile;
  const project = projectsTable.get(svc.projectId);
  const where = `${svc.name}${project ? ` (${project.name})` : ''}`;
  const url = project ? `${dashboardBase()}/p/${encodeURIComponent(project.slug)}/${svc.id}/variables` : dashboardBase();
  link.checkedAt = Date.now();
  let changed: string[] = [];
  let redeploy = false;
  if (!read) {
    const offline = /is offline$/.test(error ?? '');
    if (link.error !== error) {
      link.error = error;
      if (!offline) {
        recordActivity(SYSTEM, 'envfile.failed', `Env file of ${svc.name} can't be read: ${error}`, svc.projectId, svc.id);
        notify({ event: 'envfile.drift', level: 'error', title: `Env file of ${svc.name} can't be read`, message: `${path} for ${where} can't be read: ${error}. Its variables keep their last values until the file is back.`, projectId: svc.projectId, serviceId: svc.id, links: [{ label: 'Variables', url }], dedupeKey: `envfile.failed.${svc.id}`, dedupeMs: 6 * 3600_000 });
      }
    }
    opts.log?.(`! env file ${path} can't be read (${error}) — deploying with the variables' last values`);
  } else {
    link.error = null;
    link.skipped = read.skipped.length ? read.skipped : undefined;
    if (link.mode === 'sync') {
      changed = applyVars(svc, link, read.vars, { dropMissing: true });
      link.diff = null;
      if (changed.length) {
        link.changedAt = Date.now();
        recordActivity(SYSTEM, 'variables.updated', `Variables of ${svc.name} follow its env file: ${list(changed)}`, svc.projectId, svc.id);
        opts.log?.(`▸ env file ${path}: ${list(changed)} changed`);
        redeploy = !opts.forDeploy && !!link.redeploy && !!svc.activeDeploymentId && !svc.stopped;
      } else if (opts.forDeploy) opts.log?.(`▸ env file ${path}: variables in step`);
    } else {
      const diff = diffOf(svc, link, read.vars);
      const any = diff.added.length + diff.changed.length + diff.removed.length > 0;
      const key = any ? createHash('sha256').update(JSON.stringify([read.hash, diff])).digest('hex').slice(0, 16) : null;
      if (any && key !== link.notified) {
        const parts = [diff.changed.length ? `changed: ${list(diff.changed)}` : '', diff.added.length ? `only in the file: ${list(diff.added)}` : '', diff.removed.length ? `dropped from the file: ${list(diff.removed)}` : ''].filter(Boolean).join('; ');
        recordActivity(SYSTEM, 'envfile.drift', `Env file of ${svc.name} differs from its variables (${parts})`, svc.projectId, svc.id);
        notify({ event: 'envfile.drift', level: 'info', title: `Env file of ${svc.name} differs`, message: `${path} and the variables of ${where} differ — ${parts}. Take the file's values in the Variables tab, or change the file.`, projectId: svc.projectId, serviceId: svc.id, links: [{ label: 'Variables', url }] });
      }
      link.notified = key;
      link.diff = any ? diff : null;
    }
    link.hash = read.hash;
    link.keys = Object.keys(read.vars);
  }
  svc.updatedAt = Date.now();
  servicesTable.put(svc);
  bus.publish({ type: 'service.updated', service: svc });
  return { changed, redeploy };
}

/** Before a deploy snapshots the variables (sync mode only): the deploy runs with what the file says right now. */
export async function syncBeforeDeploy(serviceId: string, log: (l: string) => void): Promise<Record<string, string> | null> {
  const svc = servicesTable.get(serviceId);
  if (!svc?.envFile || svc.envFile.mode !== 'sync') return null;
  await checkEnvFile(serviceId, { forDeploy: true, log });
  return { ...(servicesTable.get(serviceId)?.env ?? svc.env) };
}

/** Link (or relink) a file. It must be readable right away; in sync mode its values are taken at once. */
export async function linkEnvFile(actor: Actor, serviceId: string, input: { path?: unknown; mode?: unknown; redeploy?: unknown }) {
  const svc = servicesTable.get(serviceId);
  assert(svc, 404, 'service not found');
  assert(svc.source.type !== 'external' && svc.source.type !== 'redirect', 400, `${svc.name} runs no containers, so it has no variables to link`);
  const path = String(input.path ?? '').trim();
  assert(path.startsWith('/'), 400, 'give the absolute path of the env file on the server');
  const mode = input.mode === 'watch' ? 'watch' : 'sync';
  const read = await readEnvFile(svc, path);
  const prev = svc.envFile && svc.envFile.path === path ? svc.envFile : null;
  const link: EnvFileLink = { path: checkHostPath(path, nodeOf(svc)), mode, redeploy: mode === 'sync' && input.redeploy === true, keys: prev?.keys ?? [], hash: null, checkedAt: null, changedAt: null, error: null, diff: null, notified: null };
  svc.envFile = link;
  let changed: string[] = [];
  if (mode === 'sync') {
    // Relinking the same file keeps its key list, so keys it dropped meanwhile go; a new link only adds and changes.
    changed = applyVars(svc, link, read.vars, { dropMissing: !!prev });
    if (changed.length) link.changedAt = Date.now();
  } else {
    const diff = diffOf(svc, link, read.vars);
    link.diff = diff.added.length + diff.changed.length + diff.removed.length ? diff : null;
  }
  link.keys = Object.keys(read.vars);
  link.hash = read.hash;
  link.checkedAt = Date.now();
  link.skipped = read.skipped.length ? read.skipped : undefined;
  svc.updatedAt = Date.now();
  servicesTable.put(svc);
  bus.publish({ type: 'service.updated', service: svc });
  recordActivity(actor, 'envfile.linked', `Linked ${svc.name}'s variables to ${link.path} (${mode === 'sync' ? 'kept in step' : 'warn when they differ'})${changed.length ? `: ${list(changed)} taken from the file` : ''}`, svc.projectId, svc.id);
  return svc;
}

export function unlinkEnvFile(actor: Actor, serviceId: string) {
  const svc = servicesTable.get(serviceId);
  assert(svc, 404, 'service not found');
  if (!svc.envFile) return svc;
  const path = svc.envFile.path;
  svc.envFile = null;
  svc.updatedAt = Date.now();
  servicesTable.put(svc);
  bus.publish({ type: 'service.updated', service: svc });
  recordActivity(actor, 'envfile.unlinked', `Unlinked ${svc.name}'s variables from ${path} (the variables stay as they are)`, svc.projectId, svc.id);
  return svc;
}

/** Watch mode: take the file's values once (its keys are set; nothing else changes). */
export async function takeEnvFile(actor: Actor, serviceId: string) {
  const svc = servicesTable.get(serviceId);
  assert(svc?.envFile, 404, 'no env file linked');
  const read = await readEnvFile(svc, svc.envFile.path);
  const fresh = servicesTable.get(serviceId)!;
  const link = fresh.envFile!;
  const changed = applyVars(fresh, link, read.vars, { dropMissing: true });
  link.keys = Object.keys(read.vars);
  link.hash = read.hash;
  link.diff = null;
  link.notified = null;
  link.error = null;
  link.checkedAt = Date.now();
  if (changed.length) link.changedAt = Date.now();
  fresh.updatedAt = Date.now();
  servicesTable.put(fresh);
  bus.publish({ type: 'service.updated', service: fresh });
  recordActivity(actor, 'variables.updated', changed.length ? `Took ${fresh.name}'s variables from its env file: ${list(changed)}` : `${fresh.name}'s variables already match its env file`, fresh.projectId, fresh.id);
  return fresh;
}

/**
 * Sync mode: the file owns its keys. A change to one of them in Servify would be undone at the next check, so it's
 * refused with where to change it instead.
 */
export function assertNotFileOwned(svc: Service, next: Record<string, string>) {
  const link = svc.envFile;
  if (!link || link.mode !== 'sync') return;
  const touched = link.keys.filter((k) => next[k] !== svc.env[k]);
  if (touched.length) throw new HttpError(409, `${list(touched)} come${touched.length === 1 ? 's' : ''} from the env file ${link.path} — change ${touched.length === 1 ? 'it' : 'them'} there, or unlink the file first`);
}

/** The link as the API shows it: no content hash. */
export function publicEnvFile(link: EnvFileLink | null | undefined) {
  if (!link) return null;
  const { hash: _h, notified: _n, ...rest } = link;
  return rest;
}

let timer: NodeJS.Timeout | null = null;
let running = false;
async function tick() {
  if (running) return;
  running = true;
  try {
    for (const svc of servicesTable.all()) {
      if (!svc.envFile) continue;
      const r = await checkEnvFile(svc.id).catch((e) => (console.error(`[envfile] ${svc.name}:`, (e as Error).message), null));
      if (r?.redeploy) {
        const { deployService } = await import('./ops.ts');
        try {
          deployService(SYSTEM, svc.id, 'config');
          recordActivity(SYSTEM, 'envfile.redeploy', `Redeploying ${svc.name}: its env file changed (${list(r.changed)})`, svc.projectId, svc.id);
        } catch (e) {
          console.error(`[envfile] redeploy of ${svc.name} failed:`, (e as Error).message);
        }
      }
    }
  } finally {
    running = false;
  }
}

export function startEnvFiles() {
  if (timer) return;
  const every = Number(process.env.SERVIFY_ENVFILE_CHECK_MS) || 30_000;
  setTimeout(() => void tick(), 8_000).unref();
  timer = setInterval(() => void tick(), every);
  timer.unref();
}
