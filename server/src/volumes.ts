/**
 * First-class volumes. A volume belongs to a project and is attached to at most one service at a time; it can
 * be detached (data kept), attached to another service, renamed and deleted. Its Docker volume name is fixed
 * at creation, so moving it never copies data.
 *
 * Attach and detach take effect immediately (the service is redeployed) so a volume is never mounted by two
 * services at once, and replicas only ever mount volumes currently attached to their own service.
 */
import { noteVolumeSize, pruneVolumeUsage } from './volumeusage.ts';
import { volumesTable, services as servicesTable, projects as projectsTable, kv } from './db.ts';
import type { Service, Volume, VolumeRecord } from './types.ts';
import type { SafetyOutcome } from './backups.ts';
import { dockerFor, nodeOf, nodeName, onlineNodes, allowedFoldersOf, LOCAL } from './nodes.ts';
import { bus, recordActivity, type Actor } from './events.ts';
import { HttpError, id, slugify } from './util.ts';
import { config } from './config.ts';
import { posix } from 'node:path';
import { existsSync, realpathSync, statSync } from 'node:fs';
import type { DockerClient } from './docker.ts';
import { INSTANCE_ID, LABEL, busy, drainAndRemove, replicasOf, requestReconcile, refreshServiceStatus } from './engine.ts';

const NAME_RE = /^[a-zA-Z0-9_.-]{1,48}$/;

// ───────────────────────────── kinds of mounts ─────────────────────────────

export const isHostMount = (m: Volume) => !!m.hostPath;
export const isBorrowed = (m: Volume) => !!m.borrowed;
/** Mounts whose volume this service owns (backed up, wiped on restore, deleted with it). */
export const ownedMounts = (mounts: Volume[] | undefined) => (mounts ?? []).filter((m) => !m.hostPath && !m.borrowed);
/** A share of another service's volume mounted read and write. */
export const isWritableShare = (m: Volume) => !!m.borrowed && !!m.writable;
/** "read-only" / "read and write" for a share. */
export const shareMode = (m: Volume) => (isWritableShare(m) ? 'read and write' : 'read-only');

const DENY = ['/etc', '/proc', '/sys', '/dev', '/boot', '/root', '/run', '/var/run', '/var/lib/docker', '/usr', '/bin', '/sbin', '/lib', '/lib64'];
const under = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith('/') ? dir : `${dir}/`);

/** Why a path is a system path that is never mounted or copied (the root, system folders, the Docker socket), or null. */
export function systemPathReason(raw: string): string | null {
  const p = posix.normalize(String(raw ?? '').trim()).replace(/(.)\/+$/, '$1');
  if (p === '/') return 'the whole root filesystem';
  if (/docker\.sock/.test(p)) return 'the Docker socket';
  const d = DENY.find((x) => under(p, x));
  return d ? `a system path (${d})` : null;
}

/**
 * Validate a host folder (or a single regular file): absolute, under the server's allowed folders (SERVIFY_HOST_MOUNTS on
 * this machine, the list set under Servers for an added server), never system folders, the Docker socket or Servify's own
 * data. On this machine it must exist and its real path (symlinks resolved) must still be allowed; on an added server that
 * is checked there by checkRemoteHostPath. `node`: the server (true = this machine, as before).
 */
export function checkHostPath(raw: string, node: string | boolean = LOCAL): string {
  const nodeId = node === true ? LOCAL : node === false ? null : node;
  const local = nodeId === LOCAL;
  const allowed = nodeId ? allowedFoldersOf(nodeId) : config.hostMounts;
  const listName = local || !nodeId ? 'SERVIFY_HOST_MOUNTS' : `the allowed host folders of ${nodeName(nodeId)}`;
  if (!allowed.length) {
    throw new HttpError(403, local || !nodeId ? 'host folders are off — start Servify with SERVIFY_HOST_MOUNTS=/folder/one,/folder/two to allow folders under those paths' : `host folders are off on ${nodeName(nodeId)} — allow the folders its services may use under Servers → ${nodeName(nodeId)} → Host folders`);
  }
  if (!raw?.trim().startsWith('/') || raw.split('/').includes('..')) throw new HttpError(400, 'a host folder must be an absolute path without ".."');
  // On this machine the allowed folders are also known by their real paths (a symlink on the way, e.g. macOS's
  // /var → /private/var): the path as given may sit under either form, its real path must sit under a real one.
  const realOf = (a: string) => {
    try {
      return realpathSync(a);
    } catch {
      return a;
    }
  };
  const allowedReal = local ? allowed.map(realOf) : allowed;
  const check = (p: string, list: string[]) => {
    if (p === '/' || DENY.some((d) => under(p, d)) || /docker\.sock/.test(p) || (local && under(p, config.dataDir))) throw new HttpError(403, `${p} can't be mounted (system folders, the Docker socket and Servify's data are off limits)`);
    if (!list.some((a) => under(p, a))) throw new HttpError(403, `${p} is not under ${listName} (${allowed.join(', ')})`);
  };
  const p = posix.normalize(raw.trim()).replace(/(.)\/+$/, '$1');
  check(p, [...new Set([...allowed, ...allowedReal])]);
  if (local) {
    // Docker would silently create a missing folder (that's how "/path/to/media" mounts happen): refuse instead.
    if (!existsSync(p)) throw new HttpError(400, `${p} doesn't exist on this machine`);
    const real = realpathSync(p);
    check(real, allowedReal);
    // A single file can be mounted too (a config file kept in place); sockets, devices and pipes never are.
    const st = statSync(real);
    if (!st.isDirectory() && !st.isFile()) throw new HttpError(403, `${p} is ${st.isSocket() ? 'a socket' : st.isCharacterDevice() || st.isBlockDevice() ? 'a device file' : 'a pipe'} — only folders and regular files can be mounted`);
  }
  return p;
}

/**
 * The same checks on an added server, where Servify can't look itself: a throwaway container with the allowed folder
 * mounted read-only resolves the path there. It must exist, be a folder or a regular file, and its real path (symlinks
 * followed) must stay inside the allowed folder. Returns what it is.
 */
const remoteChecked = new Map<string, { what: 'dir' | 'file'; at: number }>();
export async function checkRemoteHostPath(d: DockerClient, p: string, nodeId: string): Promise<'dir' | 'file'> {
  // A good answer holds for a few minutes (deploys and restarts create containers in bursts); a bad one is asked again.
  const key = `${nodeId}|${p}|${allowedFoldersOf(nodeId).join(',')}`;
  const hit = remoteChecked.get(key);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.what;
  const what = await checkRemoteHostPathNow(d, p, nodeId);
  remoteChecked.set(key, { what, at: Date.now() });
  return what;
}
async function checkRemoteHostPathNow(d: DockerClient, p: string, nodeId: string): Promise<'dir' | 'file'> {
  const root = allowedFoldersOf(nodeId)
    .filter((a) => under(p, a))
    .sort((x, y) => y.length - x.length)[0];
  if (!root) throw new HttpError(403, `${p} is not under the allowed host folders of ${nodeName(nodeId)}`);
  const rel = posix.relative(root, p);
  const image = 'alpine:3.20';
  if (!(await d.inspectImage(image).catch(() => null))) await d.pullImage(image);
  let cid: string | null = null;
  try {
    try {
      cid = await d.createContainer(`svf-pathcheck-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, { Image: image, Cmd: ['sleep', '60'], Labels: { 'servify.helper': 'pathcheck' }, HostConfig: { Mounts: [{ Type: 'bind', Source: root, Target: '/r', ReadOnly: true }], NetworkMode: 'none' } });
      await d.startContainer(cid);
    } catch (e) {
      throw new HttpError(400, `${root} doesn't exist on ${nodeName(nodeId)} (${(e as Error).message})`);
    }
    const target = rel ? `/r/${rel}` : '/r';
    const script = 'p="$1"; [ -e "$p" ] || { echo missing; exit 0; }; real=$(realpath "$p"); case "$real" in /r|/r/*) ;; *) echo outside; exit 0;; esac; if [ -d "$real" ]; then echo dir; elif [ -f "$real" ]; then echo file; else echo other; fi';
    const r = await d.execCapture(cid, ['sh', '-c', script, 'check', target], { timeoutMs: 15_000 });
    const what = r.stdout.trim();
    if (what === 'dir' || what === 'file') return what;
    if (what === 'missing') throw new HttpError(400, `${p} doesn't exist on ${nodeName(nodeId)}`);
    if (what === 'outside') throw new HttpError(403, `${p} on ${nodeName(nodeId)} is a link that leads outside ${root} — that isn't allowed`);
    throw new HttpError(403, `${p} on ${nodeName(nodeId)} is neither a folder nor a regular file`);
  } finally {
    if (cid) await d.removeContainer(cid, true, true).catch(() => {});
  }
}

/**
 * Host folders of a container, re-validated at create time (rollbacks reuse old settings). Plain ones use Docker's
 * `bind` mounts, which fail on a missing source; SELinux-relabelled ones need the legacy `Binds` syntax.
 */
export async function hostMountsFor(svc: Service, mounts: Volume[], d: DockerClient): Promise<{ mounts: { Type: 'bind'; Source: string; Target: string; ReadOnly: boolean }[]; binds: string[] }> {
  const out = { mounts: [] as { Type: 'bind'; Source: string; Target: string; ReadOnly: boolean }[], binds: [] as string[] };
  const node = nodeOf(svc);
  for (const m of mounts) {
    if (!m.hostPath) continue;
    const src = checkHostPath(m.hostPath, node);
    if (node !== LOCAL) await checkRemoteHostPath(d, src, node);
    if (m.selinux === 'z' || m.selinux === 'Z') out.binds.push(`${src}:${m.mountPath}:${m.readOnly ? 'ro,' : ''}${m.selinux}`);
    else out.mounts.push({ Type: 'bind', Source: src, Target: m.mountPath, ReadOnly: !!m.readOnly });
  }
  return out;
}

/** Docker volume name used before volumes were first-class (kept for migrated volumes). */
export function legacyDockerName(serviceId: string, name: string) {
  return `servify_${serviceId}_${name.replace(/[^a-zA-Z0-9_.-]/g, '_')}`;
}

function publish(v: VolumeRecord) {
  bus.publish({ type: 'volume.updated', volume: v });
}

function save(v: VolumeRecord) {
  v.updatedAt = Date.now();
  if (volumesTable.get(v.id)) volumesTable.put(v);
  else volumesTable.insert(v);
  publish(v);
  return v;
}

export function listVolumes(projectId: string): VolumeRecord[] {
  return volumesTable.all('WHERE project_id = ? ORDER BY created_at ASC', projectId).map(withSize);
}

export function getVolumeOrThrow(ref: string, projectId?: string): VolumeRecord {
  const v = volumesTable.get(ref);
  if (v) return leaderOf(v);
  // "project/volume" or a bare name (unique within the project; sets are addressed by their leader).
  const [p, name] = ref.includes('/') ? ref.split('/') : [projectId ?? null, ref];
  const candidates = volumesTable.all().filter((x) => x.name === name && (!x.setId || x.setId === x.id));
  const filtered = p ? candidates.filter((x) => x.projectId === p || projectsTable.get(x.projectId)?.slug === p) : candidates;
  if (filtered.length === 1) return filtered[0];
  if (filtered.length > 1) throw new HttpError(409, `ambiguous volume "${ref}" — use its id or "project/volume"`);
  throw new HttpError(404, `volume not found: ${ref}`);
}

/** A volume and, for per-replica sets, all its members (leader = replica 0 = the set id). */
export function membersOf(v: VolumeRecord): VolumeRecord[] {
  if (!v.setId) return [v];
  return volumesTable.all('WHERE project_id = ?', v.projectId).filter((x) => x.setId === v.setId).sort((a, b) => (a.replicaIndex ?? 0) - (b.replicaIndex ?? 0));
}
export function leaderOf(v: VolumeRecord): VolumeRecord {
  return v.setId && v.setId !== v.id ? volumesTable.get(v.setId) ?? v : v;
}

/**
 * The Docker volume to mount for a service's mount entry on replica `index` — or null when that volume is no
 * longer attached to this service (never mount someone else's data). Per-replica sets grow on demand.
 */
export function dockerVolumeFor(serviceId: string, mount: Volume, index = 0): string | null {
  if (mount.hostPath) return null;
  if (mount.borrowed) {
    // Read-only share of another service's volume: same project and same server, never a per-replica set.
    const rec = mount.volumeId ? volumesTable.get(mount.volumeId) : null;
    const svc = servicesTable.get(serviceId);
    if (!rec || !svc || rec.projectId !== svc.projectId || nodeOf(rec) !== nodeOf(svc) || rec.setId) return null;
    return rec.dockerName;
  }
  if (mount.volumeId) {
    const rec = volumesTable.get(mount.volumeId);
    if (!rec) return null;
    if (rec.serviceId !== serviceId) return null;
    if (!mount.perReplica || !rec.setId) return rec.dockerName;
    const member = membersOf(rec).find((m) => (m.replicaIndex ?? 0) === index);
    if (member) return member.serviceId === serviceId ? member.dockerName : null;
    const vid = id('vol');
    save({ ...rec, id: vid, dockerName: `svf-vol-${vid.slice(4)}`, replicaIndex: index, sizeBytes: 0, createdAt: Date.now(), updatedAt: Date.now() });
    return `svf-vol-${vid.slice(4)}`;
  }
  // Mount entries written before migration (old deployment snapshots): resolve through the legacy name.
  const legacy = legacyDockerName(serviceId, mount.name);
  const rec = volumesTable.all().find((r) => r.dockerName === legacy);
  if (rec && rec.serviceId !== serviceId) return null;
  return legacy;
}

/**
 * Docker mounts for replica `index`, skipping volumes that moved away. Shares are checked against the service's
 * current settings, not only the deployment's snapshot: a share removed since (a scheduled job's next run, a restart)
 * isn't mounted, and one switched to read-only since is mounted read-only. Read and write needs both to say so.
 */
export function mountsFor(serviceId: string, mounts: Volume[], index = 0) {
  const out: { Type: 'volume'; Source: string; Target: string; ReadOnly?: boolean }[] = [];
  const live = servicesTable.get(serviceId);
  for (const m of mounts) {
    if (m.hostPath) continue; // host folders: hostMountsFor()
    let readOnly = !!m.readOnly || (!!m.borrowed && !m.writable);
    if (m.borrowed) {
      const now = live?.volumes.find((x) => x.borrowed && x.volumeId === m.volumeId);
      if (!now) {
        console.warn(`[volumes] ${serviceId} no longer shares ${m.name} — not mounting it`);
        continue;
      }
      if (!isWritableShare(now)) readOnly = true;
    }
    const src = dockerVolumeFor(serviceId, m, index);
    if (src) out.push({ Type: 'volume', Source: src, Target: m.mountPath, ...(readOnly ? { ReadOnly: true } : {}) });
    else console.warn(`[volumes] ${m.name} is no longer attached to ${serviceId} — not mounting it`);
  }
  return out;
}

/** Shared (single) volumes force one replica; per-replica sets don't. */
export function hasSharedVolume(mounts: Volume[] | undefined) {
  // Writable shared data (own volumes, read-and-write shares) forces one replica; read-only mounts (shares, own volumes
  // mounted read-only) and per-replica sets don't: two containers can read the same data at once.
  return (mounts ?? []).some((m) => (m.hostPath ? !m.readOnly : m.borrowed ? !!m.writable : !m.perReplica && !m.readOnly));
}

/** Services of the project that write to this volume through a read-and-write share. */
export function writersOf(v: VolumeRecord): Service[] {
  return servicesTable.all('WHERE project_id = ?', v.projectId).filter((s) => s.volumes.some((m) => isWritableShare(m) && m.volumeId === v.id));
}

/** The services owning the volumes this service writes to through read-and-write shares (attached volumes only). */
export function sharedWriteOwners(svc: Service): Service[] {
  const out = new Map<string, Service>();
  for (const m of svc.volumes) {
    if (!isWritableShare(m) || !m.volumeId) continue;
    const rec = volumesTable.get(m.volumeId);
    const owner = rec?.serviceId ? servicesTable.get(rec.serviceId) : null;
    if (owner && owner.id !== svc.id) out.set(owner.id, owner);
  }
  return [...out.values()];
}

/**
 * A writer's share went away (unmounted, or the writer deleted): a detached volume's data changed until now, so a
 * backup taken since it was detached no longer counts as holding its current data.
 */
function writerGone(m: Volume) {
  if (!isWritableShare(m) || !m.volumeId) return;
  const rec = volumesTable.get(m.volumeId);
  if (rec && !rec.serviceId && rec.detachedAt) save({ ...rec, detachedAt: Date.now() });
}

export async function ensureDockerVolume(v: VolumeRecord) {
  await dockerFor(v.nodeId).createVolume(v.dockerName, { [LABEL.managed]: 'true', [LABEL.instance]: INSTANCE_ID, 'servify.volume': v.id, [LABEL.project]: v.projectId });
}

/**
 * Give every mount entry of a service a volume record (new entries → new volumes), keep mount paths in sync.
 * Called after a service is created or its volumes change.
 */
export function syncServiceVolumes(svc: Service): Service {
  let changed = false;
  const next = svc.volumes.map((m) => {
    if (m.hostPath || m.borrowed) return m; // not ours to create or claim
    if (m.volumeId && volumesTable.get(m.volumeId)) {
      for (const rec of membersOf(volumesTable.get(m.volumeId)!)) {
        if (rec.mountPath !== m.mountPath || rec.serviceId !== svc.id) {
          rec.mountPath = m.mountPath;
          rec.serviceId = svc.id;
          save(rec);
        }
      }
      return m;
    }
    changed = true;
    const vid = id('vol');
    const taken = new Set(volumesTable.all('WHERE project_id = ?', svc.projectId).map((v) => v.name));
    let name = m.name.match(NAME_RE) ? `${svc.slug}-${m.name}` : `${svc.slug}-data`;
    if (name.length > 48) name = name.slice(0, 48);
    for (let i = 2; taken.has(name); i++) name = `${svc.slug}-${m.name}-${i}`.slice(0, 48);
    save({
      id: vid,
      projectId: svc.projectId,
      name,
      dockerName: `svf-vol-${vid.slice(4)}`,
      serviceId: svc.id,
      nodeId: svc.nodeId ?? null,
      mountPath: m.mountPath,
      x: svc.x,
      y: svc.y + 240,
      sizeBytes: null,
      setId: m.perReplica ? vid : null,
      replicaIndex: m.perReplica ? 0 : null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    return { ...m, volumeId: vid };
  });
  if (changed) {
    svc.volumes = next;
    servicesTable.put(svc);
  }
  return svc;
}

/** Boot: turn every existing service volume into a record that keeps its current Docker volume. */
export function migrateVolumes() {
  let n = 0;
  for (const svc of servicesTable.all()) {
    if (!svc.volumes.some((m) => !m.volumeId && !m.hostPath)) continue;
    const taken = new Set(volumesTable.all('WHERE project_id = ?', svc.projectId).map((v) => v.name));
    svc.volumes = svc.volumes.map((m) => {
      if (m.volumeId || m.hostPath) return m;
      const vid = id('vol');
      let name = `${svc.slug}-${m.name}`.slice(0, 48);
      for (let i = 2; taken.has(name); i++) name = `${svc.slug}-${m.name}-${i}`.slice(0, 48);
      taken.add(name);
      volumesTable.insert({
        id: vid,
        projectId: svc.projectId,
        name,
        dockerName: legacyDockerName(svc.id, m.name),
        serviceId: svc.id,
        mountPath: m.mountPath,
        x: svc.x,
        y: svc.y + 240,
        sizeBytes: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      n++;
      return { ...m, volumeId: vid };
    });
    servicesTable.put(svc);
  }
  if (n) console.log(`  [volumes] ${n} existing volume(s) are now first-class (data untouched)`);
}

/** A free canvas spot for a detached volume near (x, y): clear of service cards and other volumes. */
export function freeSpot(projectId: string, x: number, y: number, exceptId?: string): { x: number; y: number } {
  const boxes = [
    ...servicesTable.all('WHERE project_id = ?', projectId).map((s) => ({ x: s.x - 10, y: s.y - 10, w: 276, h: 230 + s.volumes.length * 26 })),
    ...volumesTable.all('WHERE project_id = ?', projectId).filter((v) => !v.serviceId && v.id !== exceptId).map((v) => ({ x: v.x - 10, y: v.y - 10, w: 200, h: 72 })),
  ];
  const free = (px: number, py: number) => boxes.every((b) => px + 180 < b.x || px > b.x + b.w || py + 52 < b.y || py > b.y + b.h);
  for (let ring = 0; ring < 30; ring++) {
    for (const [dx, dy] of [[0, 0], [0, 1], [1, 0], [0, -1], [-1, 0], [1, 1], [-1, 1], [1, -1], [-1, -1]]) {
      if (ring === 0 && (dx || dy)) continue;
      const px = Math.round(x + dx * ring * 60);
      const py = Math.round(y + dy * ring * 40);
      if (free(px, py)) return { x: px, y: py };
    }
  }
  return { x, y: y + 300 };
}

// ───────────────────────────── operations ─────────────────────────────

function cleanName(raw: string | undefined, projectId: string, exceptId?: string): string {
  const name = slugify(raw?.trim() || 'volume').slice(0, 48);
  if (!NAME_RE.test(name)) throw new HttpError(400, 'volume names use letters, digits, dot, dash and underscore');
  const except = exceptId ? volumesTable.get(exceptId) : null;
  if (volumesTable.all('WHERE project_id = ?', projectId).some((v) => v.name === name && v.id !== exceptId && !(except?.setId && v.setId === except.setId))) throw new HttpError(409, `a volume called ${name} already exists in this project`);
  return name;
}

function checkMountPath(p: string) {
  if (!p?.startsWith('/') || p === '/' || p.includes('..')) throw new HttpError(400, 'mount path must be an absolute path like /data');
}

export async function createVolume(actor: Actor, projectId: string, input: { name?: string; serviceId?: string; mountPath?: string; x?: number; y?: number; perReplica?: boolean }) {
  const project = projectsTable.get(projectId) ?? projectsTable.all().find((p) => p.slug === projectId);
  if (!project) throw new HttpError(404, 'project not found');
  const name = cleanName(input.name, project.id);
  const vid = id('vol');
  const target = input.serviceId ? (servicesTable.get(input.serviceId) ?? servicesTable.all().find((s) => s.projectId === project.id && (s.slug === input.serviceId || s.name === input.serviceId))) : null;
  const v = save({
    id: vid,
    projectId: project.id,
    name,
    dockerName: `svf-vol-${vid.slice(4)}`,
    serviceId: null,
    nodeId: target?.nodeId ?? null,
    mountPath: input.mountPath?.trim() || '/data',
    ...freeSpot(project.id, input.x ?? 0, input.y ?? 0),
    sizeBytes: 0,
    setId: input.perReplica ? vid : null,
    replicaIndex: input.perReplica ? 0 : null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  await ensureDockerVolume(v);
  recordActivity(actor, 'volume.created', `Created ${input.perReplica ? 'per-replica volume set' : 'volume'} ${name}`, project.id);
  if (input.serviceId) return attachVolume(actor, v.id, input.serviceId, input.mountPath ?? '/data');
  return withSize(v);
}

export async function attachVolume(actor: Actor, volumeRef: string, serviceId: string, mountPath: string) {
  const v = getVolumeOrThrow(volumeRef);
  const svc = servicesTable.get(serviceId) ?? servicesTable.all().find((s) => s.projectId === v.projectId && (s.slug === serviceId || s.name === serviceId));
  if (!svc) throw new HttpError(404, `service not found: ${serviceId}`);
  if (svc.projectId !== v.projectId) throw new HttpError(400, 'volumes can only be attached to services in the same project');
  if (v.serviceId === svc.id) throw new HttpError(409, `${v.name} is already attached to ${svc.name}`);
  if (v.serviceId) throw new HttpError(409, `${v.name} is attached to ${servicesTable.get(v.serviceId)?.name ?? 'another service'} — detach it first`);
  const path = mountPath?.trim() || v.mountPath;
  checkMountPath(path);
  if (svc.volumes.some((m) => m.mountPath === path)) throw new HttpError(409, `${svc.name} already has a volume at ${path}`);
  // Data never crosses servers: a volume lives in one server's Docker.
  if (nodeOf(v) !== nodeOf(svc)) throw new HttpError(409, `${v.name} is stored on ${nodeName(nodeOf(v))} and ${svc.name} runs on ${nodeName(nodeOf(svc))} — volumes can't move between servers`);
  // A deploy in flight is fine: it keeps its own snapshot, and the redeploy below queues behind it.
  const members = membersOf(v);
  for (const m of members) {
    if ((await dockerFor(m.nodeId).containersUsingVolume(m.dockerName)).length) throw new HttpError(409, `${v.name} is still mounted by a running container — wait a moment and retry`);
  }
  for (const m of members) {
    await ensureDockerVolume(m);
    m.serviceId = svc.id;
    m.mountPath = path;
    save(m);
  }
  const perReplica = !!v.setId;
  svc.volumes = [...svc.volumes, { name: v.name, mountPath: path, volumeId: v.id, ...(perReplica ? { perReplica: true } : {}) }];
  const scaledDown = !perReplica && svc.replicas > 1;
  if (scaledDown) svc.replicas = 1; // shared data → one replica
  if (svc.autoscale.enabled) svc.autoscale = { ...svc.autoscale, enabled: false };
  svc.updatedAt = Date.now();
  servicesTable.put(svc);
  bus.publish({ type: 'service.updated', service: svc });
  recordActivity(actor, 'volume.attached', `Attached ${v.name} to ${svc.name} at ${path}${scaledDown ? ' (scaled to 1 replica)' : ''}`, svc.projectId, svc.id);
  const deployment = svc.activeDeploymentId && !svc.stopped ? await redeploy(actor, svc.id) : null;
  return { volume: withSize(v), deployment };
}

export async function detachVolume(actor: Actor, volumeRef: string) {
  const v = getVolumeOrThrow(volumeRef);
  if (!v.serviceId) throw new HttpError(409, `${v.name} is not attached`);
  const svc = servicesTable.get(v.serviceId);
  if (svc && busy.has(svc.id)) throw new HttpError(409, `${svc.name} is deploying — try again when it's done`);
  // Mark it detached first: from here on no replica of the old service can mount it (mountsFor checks).
  const spot = svc ? freeSpot(v.projectId, svc.x + 38, svc.y + 250, v.id) : null;
  for (const m of membersOf(v)) {
    m.serviceId = null;
    m.lastServiceId = svc?.id ?? m.lastServiceId ?? null;
    m.detachedAt = Date.now();
    if (spot) Object.assign(m, spot);
    save(m);
  }
  if (svc) {
    // Take the service over, stop what still mounts the volume, then let it come back without it.
    busy.set(svc.id, new Set(['volume']));
    try {
      svc.status = 'deploying';
      svc.volumes = svc.volumes.filter((m) => m.volumeId !== v.id);
      svc.updatedAt = Date.now();
      servicesTable.put(svc);
      bus.publish({ type: 'service.updated', service: svc });
      await drainAndRemove(replicasOf(svc.id).map((r) => r.containerId), 3000);
    } finally {
      busy.delete(svc.id);
    }
    refreshServiceStatus(svc.id);
  }
  recordActivity(actor, 'volume.detached', `Detached ${v.name}${svc ? ` from ${svc.name}` : ''} — its data is kept`, v.projectId, svc?.id ?? null);
  let deployment = null;
  if (svc?.activeDeploymentId && !svc.stopped) deployment = await redeploy(actor, svc.id);
  else requestReconcile();
  return { volume: withSize(v), deployment };
}

async function redeploy(actor: Actor, serviceId: string) {
  const { deployService } = await import('./ops.ts');
  return deployService(actor, serviceId, actor.type === 'agent' ? 'agent' : 'config');
}

export function updateVolume(actor: Actor, volumeRef: string, patch: { name?: string; x?: number; y?: number }) {
  const v = getVolumeOrThrow(volumeRef);
  if (patch.name !== undefined && patch.name !== v.name) {
    const name = cleanName(patch.name, v.projectId, v.id);
    recordActivity(actor, 'volume.renamed', `Renamed volume ${v.name} → ${name}`, v.projectId, v.serviceId);
    v.name = name;
    for (const m of membersOf(v)) if (m.id !== v.id) save({ ...m, name });
    if (v.serviceId) {
      const svc = servicesTable.get(v.serviceId);
      if (svc) {
        svc.volumes = svc.volumes.map((m) => (m.volumeId === v.id ? { ...m, name } : m));
        servicesTable.put(svc);
        bus.publish({ type: 'service.updated', service: svc });
      }
    }
  }
  if (patch.x !== undefined) v.x = Math.round(patch.x);
  if (patch.y !== undefined) v.y = Math.round(patch.y);
  for (const m of membersOf(v)) if (m.id !== v.id && (patch.x !== undefined || patch.y !== undefined)) save({ ...m, x: v.x, y: v.y });
  return withSize(save(v));
}

/** Services that mount this volume as a share (read-only or read and write). */
export function borrowersOf(v: VolumeRecord): Service[] {
  return servicesTable.all('WHERE project_id = ?', v.projectId).filter((s) => s.volumes.some((m) => m.borrowed && m.volumeId === v.id));
}

/** Containers outside this Servify that use a Docker volume (any state): never removed by us, and they block takeovers. */
async function foreignUsers(d: DockerClient, dockerName: string) {
  const all = await d.containersUsingVolume(dockerName, true);
  return all.filter((c) => c.Labels?.[LABEL.instance] !== INSTANCE_ID);
}

/**
 * Delete a volume and its data — or, with `keepData`, only forget it (the Docker volume stays, e.g. an adopted one you
 * want to hand back). Never removes containers that aren't Servify's.
 */
export async function deleteVolume(actor: Actor, volumeRef: string, opts: { keepData?: boolean; skipSafetyBackup?: boolean } = {}) {
  const v = getVolumeOrThrow(volumeRef);
  if (v.serviceId) throw new HttpError(409, `${v.name} is attached to ${servicesTable.get(v.serviceId)?.name ?? 'a service'} — detach it first`);
  const borrowers = borrowersOf(v);
  if (borrowers.length) throw new HttpError(409, `${borrowers.map((b) => `${b.name} (${shareMode(b.volumes.find((m) => m.borrowed && m.volumeId === v.id)!)})`).join(', ')} mount${borrowers.length === 1 ? 's' : ''} ${v.name} as a share — remove that first`);
  if (!opts.keepData) {
    for (const m of membersOf(v)) {
      const foreign = await foreignUsers(dockerFor(m.nodeId), m.dockerName);
      if (foreign.length) throw new HttpError(409, `${v.name} is still used by container${foreign.length === 1 ? '' : 's'} outside Servify: ${foreign.map((c) => c.Names?.[0]?.replace(/^\//, '') ?? c.Id.slice(0, 12)).join(', ')} — remove ${foreign.length === 1 ? 'it' : 'them'} first, or forget the volume and keep its data`);
    }
  }
  // Last before anything is removed: a recent backup of the data, or a new one (refused if it can't be taken).
  let safety: SafetyOutcome | null = null;
  if (!opts.keepData) {
    if (opts.skipSafetyBackup) recordActivity(actor, 'backup.skipped', `Deleting volume ${v.name} without a safety backup (skipped by ${actor.name})`, v.projectId);
    else safety = await (await import('./backups.ts')).ensureVolumeSafetyBackup(v, { actor, what: `deleting volume ${v.name}` });
  }
  if (opts.keepData) noteKeptVolumes(membersOf(v).map((m) => `${nodeOf(m)}:${m.dockerName}`));
  for (const m of membersOf(v)) {
    if (!opts.keepData) {
      const d = dockerFor(m.nodeId);
      const ours = await d.containersUsingVolume(m.dockerName, true);
      for (const c of ours) await d.removeContainer(c.Id, true);
      await d.removeVolume(m.dockerName);
    }
    volumesTable.delete(m.id);
    bus.publish({ type: 'volume.deleted', volumeId: m.id, projectId: m.projectId });
  }
  const kept = safety?.backup ? ` — a safety backup from ${new Date(safety.backup.startedAt).toLocaleString()} is on ${safety.backup.destinationName}` : '';
  recordActivity(actor, 'volume.deleted', opts.keepData ? `Forgot volume ${v.name} (the Docker volume ${v.dockerName} and its data stay)` : `Deleted volume ${v.name} and its data${kept}`, v.projectId);
  const b = safety?.backup;
  return { safetyBackup: b ? { id: b.id, status: safety!.status, destinationName: b.destinationName, key: b.key, sizeBytes: b.sizeBytes, startedAt: b.startedAt } : null };
}

/** Docker volumes ("node:name") whose data the owner chose to keep when forgetting them: never offered as reclaimable. */
const KEPT_KEY = 'reclaim_kept_volumes';
export function keptVolumes(): Set<string> {
  try {
    return new Set(JSON.parse(kv.get(KEPT_KEY) ?? '[]'));
  } catch {
    return new Set();
  }
}
function noteKeptVolumes(names: string[]) {
  const all = keptVolumes();
  for (const n of names) all.add(n);
  kv.set(KEPT_KEY, JSON.stringify([...all].slice(-2000)));
}

/**
 * Can this Docker volume be taken over? (exists, not already a Servify volume, no outside container references it)
 * Looked up by name, else by Compose's labels (project + volume, or a volume name that only one project uses).
 */
export async function adoptable(nodeId: string | null, dockerName: string, compose?: { project: string; volume: string }) {
  const d = dockerFor(nodeId);
  const all = await d.listVolumes();
  if (!all.some((v: any) => v.Name === dockerName) && compose) {
    const label = (v: any, k: string) => v.Labels?.[`com.docker.compose.${k}`];
    const byBoth = all.filter((v: any) => label(v, 'project') === compose.project && label(v, 'volume') === compose.volume);
    const byVolume = all.filter((v: any) => label(v, 'volume') === compose.volume);
    const hit = byBoth.length === 1 ? byBoth[0] : byVolume.length === 1 ? byVolume[0] : null;
    if (hit) dockerName = hit.Name;
  }
  const exists = all.some((v: any) => v.Name === dockerName);
  if (!exists) return { exists: false as const, dockerName, claimed: false, users: [] as string[] };
  const claimed = volumesTable.all().some((v) => v.dockerName === dockerName && nodeOf(v) === (nodeId || 'local'));
  const users = (await foreignUsers(d, dockerName)).map((c) => `${c.Names?.[0]?.replace(/^\//, '') ?? c.Id.slice(0, 12)} (${c.State})`);
  return { exists: true as const, dockerName, claimed, users };
}

/** Docker volumes on a server that no Servify record claims (candidates for adopting). */
export async function unmanagedDockerVolumes(nodeId: string | null) {
  const d = dockerFor(nodeId);
  const claimed = new Set(volumesTable.all().filter((v) => nodeOf(v) === (nodeId || 'local')).map((v) => v.dockerName));
  // Never another Servify's volumes (any instance label): those belong to that Servify.
  const list = (await d.listVolumes().catch(() => [])).filter((v: any) => !claimed.has(v.Name) && !v.Labels?.[LABEL.instance]);
  const usage = await d.volumeUsage().catch(() => new Map<string, number>());
  const out = [];
  for (const v of list as any[]) {
    const users = await d.containersUsingVolume(v.Name, true).catch(() => []);
    out.push({ name: v.Name as string, sizeBytes: usage.get(v.Name) ?? null, compose: v.Labels?.['com.docker.compose.project'] ?? null, usedBy: users.map((c) => ({ name: c.Names?.[0]?.replace(/^\//, '') ?? c.Id.slice(0, 12), state: c.State })) });
  }
  return out;
}

/**
 * Take over an existing Docker volume (e.g. a Compose project's database) without copying: the record points at the
 * same Docker volume. Refused while any container outside Servify — running or stopped — still references it: a
 * stopped `restart: unless-stopped` container could come back and run a second database on the same files.
 */
export async function adoptVolume(actor: Actor, projectId: string, input: { dockerName: string; name?: string; serviceId?: string; mountPath?: string; server?: string | null; x?: number; y?: number }, opts: { ignoreStopped?: string[] } = {}) {
  const project = projectsTable.get(projectId) ?? projectsTable.all().find((p) => p.slug === projectId);
  if (!project) throw new HttpError(404, 'project not found');
  const target = input.serviceId ? (servicesTable.get(input.serviceId) ?? servicesTable.all().find((s) => s.projectId === project.id && (s.slug === input.serviceId || s.name === input.serviceId))) : null;
  const nodeId = target ? (target.nodeId ?? null) : input.server && input.server !== 'local' ? input.server : null;
  const d = dockerFor(nodeId);
  const dockerName = input.dockerName?.trim();
  if (!dockerName) throw new HttpError(400, 'which Docker volume?');
  const existing = (await d.listVolumes()).find((v: any) => v.Name === dockerName);
  if (!existing) throw new HttpError(404, `no Docker volume called ${dockerName} on ${nodeName(nodeId)}`);
  const claimed = volumesTable.all().find((v) => v.dockerName === dockerName && nodeOf(v) === (nodeId || 'local'));
  if (claimed) throw new HttpError(409, `${dockerName} already is the Servify volume ${claimed.name}`);
  // Bringing containers in (migrate.ts) stops them first and keeps them for a way back: those, once stopped, don't count.
  const users = (await foreignUsers(d, dockerName)).filter((c) => !(opts.ignoreStopped?.includes(c.Id) && c.State !== 'running' && c.State !== 'restarting'));
  if (users.length) throw new HttpError(409, `${dockerName} is still referenced by ${users.map((c) => `${c.Names?.[0]?.replace(/^\//, '') ?? c.Id.slice(0, 12)} (${c.State})`).join(', ')} — stop and remove ${users.length === 1 ? 'that container' : 'those containers'} first (e.g. \`docker compose down\` without -v), the data stays`);
  const name = cleanName(input.name || dockerName.replace(/^[^_]+_/, ''), project.id);
  const vid = id('vol');
  const v = save({
    id: vid,
    projectId: project.id,
    name,
    dockerName,
    serviceId: null,
    nodeId,
    adopted: true,
    mountPath: input.mountPath?.trim() || '/data',
    ...freeSpot(project.id, input.x ?? 0, input.y ?? 0),
    sizeBytes: null,
    setId: null,
    replicaIndex: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  recordActivity(actor, 'volume.adopted', `Took over the Docker volume ${dockerName} as ${name} (data untouched)`, project.id);
  if (target) return attachVolume(actor, v.id, target.id, input.mountPath ?? '/data');
  return withSize(v);
}

/**
 * Mount another service's volume into a service (same project and server): read-only (a backup sidecar) or, with
 * `writable`, read and write (a worker or scheduled job of the same app, like Compose's shared volumes). The volume
 * stays its owner's: backed up, restored and deleted only from there. A writer runs as one replica.
 */
export async function shareVolume(actor: Actor, volumeRef: string, serviceId: string, mountPath: string, opts: { writable?: boolean } = {}) {
  const v = getVolumeOrThrow(volumeRef);
  const svc = servicesTable.get(serviceId) ?? servicesTable.all().find((s) => s.projectId === v.projectId && (s.slug === serviceId || s.name === serviceId));
  if (!svc) throw new HttpError(404, `service not found: ${serviceId}`);
  if (svc.projectId !== v.projectId) throw new HttpError(400, 'shares only work within one project');
  if (nodeOf(svc) !== nodeOf(v)) throw new HttpError(409, `${v.name} is on ${nodeName(nodeOf(v))} and ${svc.name} on ${nodeName(nodeOf(svc))} — shares only work on one server`);
  if (v.setId) throw new HttpError(400, 'per-replica volume sets can’t be shared');
  if (v.serviceId === svc.id) throw new HttpError(409, `${svc.name} already owns ${v.name}`);
  const path = mountPath?.trim();
  checkMountPath(path);
  if (svc.volumes.some((m) => m.mountPath === path)) throw new HttpError(409, `${svc.name} already mounts something at ${path}`);
  if (svc.volumes.some((m) => m.borrowed && m.volumeId === v.id)) throw new HttpError(409, `${svc.name} already mounts ${v.name}`);
  const writable = !!opts.writable;
  let scaledDown = false;
  if (writable) {
    // Two database servers on the same files corrupt them: a database's data is never shared for writing.
    const owner = v.serviceId ? servicesTable.get(v.serviceId) : null;
    const { backupMethod } = await import('./backups.ts');
    const method = owner ? backupMethod(owner) : null;
    if (owner && method && method !== 'volume') throw new HttpError(400, `${owner.name} is a database: a second container writing its files would corrupt them — connect to it over the network instead (or share it read-only)`);
    if (svc.cluster) throw new HttpError(400, `${svc.name} is a database cluster — it can't write to another service's volume`);
    scaledDown = svc.replicas > 1;
    if (scaledDown) svc.replicas = 1; // shared data → one replica
    if (svc.autoscale.enabled) svc.autoscale = { ...svc.autoscale, enabled: false };
  }
  svc.volumes = [...svc.volumes, writable ? { name: v.name, mountPath: path, volumeId: v.id, borrowed: true, writable: true } : { name: v.name, mountPath: path, volumeId: v.id, borrowed: true, readOnly: true }];
  svc.updatedAt = Date.now();
  servicesTable.put(svc);
  bus.publish({ type: 'service.updated', service: svc });
  recordActivity(actor, 'volume.shared', `${svc.name} mounts ${v.name} ${writable ? 'read and write' : 'read-only'} at ${path}${scaledDown ? ' (scaled to 1 replica)' : ''}`, svc.projectId, svc.id);
  const deployment = svc.activeDeploymentId && !svc.stopped ? await redeploy(actor, svc.id) : null;
  return { volume: withSize(v), deployment };
}

/** Remove a share or a host folder from a service (nothing is deleted). */
export async function removeMount(actor: Actor, serviceId: string, mountPath: string) {
  const svc = servicesTable.get(serviceId);
  if (!svc) throw new HttpError(404, 'service not found');
  const m = svc.volumes.find((x) => x.mountPath === mountPath);
  if (!m) throw new HttpError(404, `${svc.name} mounts nothing at ${mountPath}`);
  if (!m.borrowed && !m.hostPath) throw new HttpError(400, `${mountPath} is ${svc.name}'s own volume — detach it instead`);
  svc.volumes = svc.volumes.filter((x) => x !== m);
  svc.updatedAt = Date.now();
  servicesTable.put(svc);
  bus.publish({ type: 'service.updated', service: svc });
  writerGone(m);
  recordActivity(actor, 'volume.unmounted', `${svc.name} no longer mounts ${m.hostPath ?? m.name} at ${mountPath}`, svc.projectId, svc.id);
  const deployment = svc.activeDeploymentId && !svc.stopped ? await redeploy(actor, svc.id) : null;
  return { deployment };
}

/** Service deleted: its volumes are deleted too, or kept as detached volumes. */
export async function releaseServiceVolumes(svc: Service, keep: boolean) {
  // Shares belong to their owner: never deleted from here, only noted as no longer written to.
  for (const m of svc.volumes) writerGone(m);
  for (const m of ownedMounts(svc.volumes)) {
    const rec = m.volumeId ? volumesTable.get(m.volumeId) : volumesTable.all().find((r) => r.dockerName === legacyDockerName(svc.id, m.name));
    if (!rec) {
      if (!keep) await dockerFor(svc.nodeId).removeVolume(legacyDockerName(svc.id, m.name));
      continue;
    }
    const spot = keep ? freeSpot(rec.projectId, svc.x + 38, svc.y, rec.id) : null;
    for (const member of membersOf(rec)) {
      if (keep) {
        member.serviceId = null;
        member.lastServiceId = svc.id;
        member.detachedAt = Date.now();
        Object.assign(member, spot);
        save(member);
      } else if (member.adopted || borrowersOf(rec).length) {
        // Adopted data predates Servify, and shared data is still read by others: kept as a detached volume.
        member.serviceId = null;
        Object.assign(member, freeSpot(rec.projectId, svc.x + 38, svc.y, rec.id));
        save(member);
        console.log(`[volumes] kept ${member.name} (${member.adopted ? 'adopted' : 'still shared'}) when ${svc.name} was deleted`);
      } else {
        await dockerFor(member.nodeId).removeVolume(member.dockerName);
        volumesTable.delete(member.id);
        bus.publish({ type: 'volume.deleted', volumeId: member.id, projectId: member.projectId });
      }
    }
  }
}

/** Project deleted: remove its detached volumes too. */
export async function deleteProjectVolumes(projectId: string) {
  for (const v of volumesTable.all('WHERE project_id = ?', projectId)) {
    if (v.adopted) {
      // Its data predates Servify: forget it, never delete it implicitly.
      console.log(`[volumes] forgot adopted volume ${v.name}; the Docker volume ${v.dockerName} and its data stay`);
      noteKeptVolumes([`${nodeOf(v)}:${v.dockerName}`]);
      volumesTable.delete(v.id);
      continue;
    }
    await Promise.resolve()
      .then(() => dockerFor(v.nodeId).removeVolume(v.dockerName))
      .catch(() => console.warn(`[volumes] ${v.name} stays on ${nodeName(nodeOf(v))} (offline) — remove it there by hand: docker volume rm ${v.dockerName}`));
    volumesTable.delete(v.id);
  }
}

/** The mounts a deployment should use: always the service's current attachments. */
export function currentMounts(svc: Service): Volume[] {
  return structuredClone(svc.volumes);
}

// ───────────────────────────── sizes ─────────────────────────────

const sizes = new Map<string, number>();
function withSize(v: VolumeRecord): VolumeRecord {
  const s = sizes.get(v.dockerName);
  return { ...v, sizeBytes: s !== undefined && s >= 0 ? s : v.sizeBytes };
}

/** Bytes in these Docker volumes of a server (the last poll, else asked now), or null when Docker can't tell. */
/** The last measured total size of these Docker volumes, or null while one of them is unmeasured. No Docker call. */
export function knownVolumeSize(dockerNames: string[]): number | null {
  let n = 0;
  for (const v of dockerNames) {
    const s = sizes.get(v);
    if (s === undefined || s < 0) return null;
    n += s;
  }
  return n;
}

export async function measureVolumes(nodeId: string | null, dockerNames: string[]): Promise<number | null> {
  const known = (n: string) => (sizes.get(n) ?? -1) >= 0;
  if (!dockerNames.every(known)) {
    const usage = await dockerFor(nodeId).volumeUsage().catch(() => new Map<string, number>());
    for (const n of dockerNames) {
      const s = usage.get(n);
      if (s !== undefined && s >= 0) sizes.set(n, s);
    }
  }
  if (!dockerNames.every(known)) return null;
  return dockerNames.reduce((sum, n) => sum + sizes.get(n)!, 0);
}

async function pollSizes() {
  if (!volumesTable.all().length) return;
  for (const node of onlineNodes()) await pollNodeSizes(node);
}

async function pollNodeSizes(node: string) {
  if (!volumesTable.all().some((v) => nodeOf(v) === node)) return;
  try {
    const usage = await dockerFor(node).volumeUsage();
    for (const v of volumesTable.all().filter((x) => nodeOf(x) === node)) {
      const s = usage.get(v.dockerName);
      if (s === undefined || s < 0) continue;
      noteVolumeSize(v, s);
      if (sizes.get(v.dockerName) !== s) {
        sizes.set(v.dockerName, s);
        publish(withSize(v));
      }
    }
    if (pollFailing.delete(node)) console.log(`[volumes] size poll works again${node !== 'local' ? ` (${node})` : ''}`);
  } catch (e) {
    // Said once per run of failures: on a busy disk Docker's disk-usage call can time out for a while every minute.
    if (!pollFailing.has(node)) console.error('[volumes] size poll failed (said once until it works again):', (e as Error).message);
    pollFailing.add(node);
  }
}
const pollFailing = new Set<string>();

export function startVolumes() {
  setTimeout(() => void pollSizes(), 5000);
  setInterval(() => void pollSizes(), Number(process.env.SERVIFY_VOLUME_POLL_MS) || 60_000);
  setInterval(() => pruneVolumeUsage(), 86_400_000).unref();
}
