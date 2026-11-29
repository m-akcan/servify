/**
 * Bring existing Docker containers into Servify: containers that Servify doesn't manage (started with `docker compose`
 * or `docker run`), on this machine or on an added server (every Docker call goes to that server, through its agent).
 *
 *  • Discovery: every outside container, grouped by Compose project (or standalone), from `docker inspect`.
 *  • Plan (dry run): the service Servify would create for each container, with what differs and what blocks it.
 *    Only what a container changed from its image is carried (variables, command, user, folder), so a later image
 *    update doesn't inherit a stale PATH or PG_VERSION.
 *  • Migrate (owner only, in the background): pin the exact running image under a local tag (never pulled), stop the
 *    old containers (restart policy → no, remembered), create the services, take the volumes over in place, back the
 *    data up (after the stop: a stopped database's files are consistent), start in dependency order and wait until
 *    healthy. Any failure rolls back: the new services go (data untouched), the volumes are released, the old
 *    containers get their restart policy back and start again. A Servify restart in the middle rolls back too, or —
 *    past the commit point — finishes the check.
 *  • The old containers stay stopped until "Remove the old containers" deletes them (never their volumes).
 *
 * The operation record holds no variable values (the kv table isn't sealed): resuming re-inspects the containers.
 *
 * On an added server, a lost connection never destroys anything: Docker calls wait for the server to come back
 * (SERVIFY_MIGRATE_OFFLINE_WAIT_SECONDS), a rollback waits too, and if the server stays away the run ends with a list
 * of what is left — and finishes rolling back by itself once the server reconnects. Host folders there can't stay in
 * place: SERVIFY_HOST_MOUNTS lists this machine's folders, and Servify can't check a folder (or its symlinks) on another.
 *
 * Bind-mounted host folders: per folder, "keep" (a host folder in Servify: this machine, under SERVIFY_HOST_MOUNTS) or
 * "copy" (any server): after the backup, a new Servify volume is made on that server and filled from the folder by a
 * helper container there (`cp -a`, the folder mounted read-only), the copy is checked (entries and bytes), and the
 * volume is mounted at the same path. The untouched folder is the way back, so copies aren't backed up; a rollback
 * deletes them (Servify made them) and removes the copy helpers, also after a restart in the middle of a copy.
 *
 * Bind-mounted single files (./nginx.conf:/etc/nginx/nginx.conf:ro) get the same two choices: "keep" (a host-file mount,
 * this machine only, under SERVIFY_HOST_MOUNTS) or "copy": read on that server by a helper with the file mounted
 * read-only, after the stop, and stored as a config file of the new service (files.ts) at the same path with its mode,
 * owner and read-only flag. Only path, size and mode are recorded: the content never enters the operation record or
 * its log. A rollback deletes the new services and their config files; the original file is never touched. The Docker
 * socket, devices, /proc, /sys and files Docker or the system manage (/etc/localtime, /etc/hosts…) are refused.
 *
 * Hardening comes along (hardening.ts): CapAdd / CapDrop, no-new-privileges from SecurityOpt, ReadonlyRootfs and tmpfs
 * mounts (HostConfig.Tmpfs and tmpfs Mounts with their size and mode). A read-only container whose host files are copied
 * into config files becomes writable (Docker can't place files into a read-only root), with a warning. Other security
 * options (seccomp, AppArmor, SELinux labels), privileged mode and devices are still only warned about.
 */
import { kv, projects as projectsTable, services as servicesTable, volumesTable, deployments as deploymentsTable } from './db.ts';
import { dockerFor, isOnline, LOCAL, nodeName, nodeOf, onNodeChange } from './nodes.ts';
import type { DockerClient } from './docker.ts';
import { INSTANCE_ID, LABEL, replicasOf } from './engine.ts';
import { bus, recordActivity, type Actor } from './events.ts';
import { HttpError, id, sleep, slugify } from './util.ts';
import { config } from './config.ts';
import { TCP_PORTS } from './compose.ts';
import { checkHostPath, checkRemoteHostPath, adoptVolume, shareVolume, deleteVolume, createVolume, systemPathReason } from './volumes.ts';
import { iconForImage } from './icons.ts';
import { ensureSafetyBackup, HELPER_IMAGE } from './backups.ts';
import { destinationById } from './settings.ts';
import type { PublishedPort, TmpfsMount, Volume } from './types.ts';
import { hardeningOf, normalizeHardening, parseSecurityOpts, parseTmpfsOptions, tmpfsClash, type Hardening } from './hardening.ts';
import { hostname } from 'node:os';
import { join, posix } from 'node:path';
import { statSync } from 'node:fs';
import { checkFilePath, mountClash, setServiceFile, FILE_MAX_BYTES, FILES_TOTAL_MAX } from './files.ts';
import { readTarFile } from './tar.ts';

const SECRET_RE = /SECRET|PASSWORD|PASSWD|TOKEN|KEY|PASS$|CREDENTIAL|PRIVATE|AUTH/i;
const ALIAS_RE = /^[a-z0-9]([a-z0-9_.-]*[a-z0-9])?$/;
/** How long a migrated service may take to answer its first health check (databases replay their logs). */
const GRACE_SEC = Number(process.env.SERVIFY_MIGRATE_GRACE_SECONDS ?? 180);
const KV_KEY = 'container_migrations';
/** How long a run waits for an added server that went offline before it gives up (and rolls back what it can). */
const OFFLINE_WAIT_SEC = Number(process.env.SERVIFY_MIGRATE_OFFLINE_WAIT_SECONDS ?? 300);

/** `server` as given (id, name, "local", "this machine") → node id. */
async function serverOf(ref: string | null | undefined): Promise<string> {
  return (await import('./ops.ts')).resolveServer(ref ?? null);
}
const serverLabel = (nodeId: string) => (nodeId === LOCAL ? 'this machine' : `the server ${nodeName(nodeId)}`);
/** An error that means "the server can't be reached right now" (not "Docker said no"). */
const unreachable = (e: unknown) => (e as any)?.status === 503 || /offline|did not open a stream|stopped answering|disconnected|ECONNRESET|ECONNREFUSED|EPIPE|socket hang up|ENOENT .*\.sock/i.test(String((e as Error)?.message ?? ''));
async function waitOnline(nodeId: string, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (!isOnline(nodeId)) {
    if (Date.now() >= end) return false;
    await sleep(2000);
  }
  return true;
}

// ───────────────────────────── discovery ─────────────────────────────

export type FoundMount = { type: string; name: string | null; source: string | null; destination: string; readOnly: boolean; driver: string | null; anonymous: boolean };
export type FoundContainer = {
  id: string;
  name: string;
  image: { ref: string; id: string; tagCurrent: boolean | null };
  state: string;
  status: string;
  createdAt: number;
  startedAt: number | null;
  ports: { container: number; host: number | null; protocol: string; hostIp: string | null }[];
  mounts: FoundMount[];
  networks: { name: string; aliases: string[] }[];
  restartPolicy: string;
  healthcheck: { test: string; status: string | null } | null;
  sizeBytes: number | null;
  compose: { project: string; service: string; workingDir: string | null; configFiles: string[] } | null;
  /** Part of an earlier or running "bring in" (its old container, kept stopped). */
  migration: { id: string; status: string; projectName: string } | null;
};
export type ContainerGroup = { id: string; kind: 'compose' | 'standalone'; name: string; workingDir: string | null; configFiles: string[]; containers: FoundContainer[] };

const nameOf = (info: any) => String(info?.Name ?? '').replace(/^\//, '');
const parseEnv = (list: string[] | null | undefined) => {
  const out: Record<string, string> = {};
  for (const s of list ?? []) {
    const i = s.indexOf('=');
    if (i > 0) out[s.slice(0, i)] = s.slice(i + 1);
  }
  return out;
};
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const healthText = (h: any) => (Array.isArray(h?.Test) ? h.Test.filter((x: string) => x !== 'CMD' && x !== 'CMD-SHELL').join(' ') : '');

type Who = { Id: string; Names?: string[]; Labels?: Record<string, string> | null; Image?: string; Command?: string; Mounts?: { Source?: string }[] | null };
/**
 * Servify's own containers (this instance, other instances, helpers), Servify itself and the Servify agent of an added
 * server are never offered — on any server.
 */
function isServifys(c: Who, nodeId: string = LOCAL) {
  if (Object.keys(c.Labels ?? {}).some((k) => k.startsWith('servify.'))) return true;
  const names = (c.Names ?? []).map((n) => n.replace(/^\//, ''));
  if (names.some((n) => n.startsWith('svf-') || n === 'servify-agent')) return true;
  const cmd = String(c.Command ?? '');
  // The agent (the join command's `docker run`, or a hand-made one): the same test "Update agent" uses.
  if (cmd.includes('agent.mjs') && cmd.includes('--join')) return true;
  // Another Servify running in a container: its image or command says so, and it holds the Docker socket.
  const sock = (c.Mounts ?? []).some((m) => /docker\.sock/.test(String(m?.Source ?? '')));
  if (sock && (/servify/i.test(String(c.Image ?? '')) || /servify\.mjs|servify start/.test(cmd))) return true;
  if (config.inContainer && nodeId === LOCAL) {
    const self = process.env.HOSTNAME || hostname();
    if (self && c.Id.startsWith(self)) return true;
  }
  return false;
}
/** The same test on a `docker inspect` result. */
const inspectedIsServifys = (i: any, nodeId: string) =>
  isServifys({ Id: i.Id, Names: [i.Name], Labels: i.Config?.Labels, Image: i.Config?.Image, Command: [...(i.Config?.Entrypoint ?? []), ...(i.Config?.Cmd ?? [])].join(' '), Mounts: i.Mounts }, nodeId);

async function inspectAll(nodeId: string, ids: string[]) {
  const d = dockerFor(nodeId);
  const infos = await Promise.all(ids.map((cid) => d.inspectContainer(cid).catch(() => null)));
  const imgIds = [...new Set(infos.filter(Boolean).map((i: any) => i.Image as string))];
  const images = new Map<string, any>();
  await Promise.all(imgIds.map(async (iid) => images.set(iid, await d.inspectImage(iid).catch(() => null))));
  return { infos: infos.filter(Boolean) as any[], images };
}

function migrationOf(cid: string, except?: string) {
  const m = loadAll().find((r) => r.id !== except && r.containers.some((c) => c.id === cid && !c.removed) && (r.status === 'running' || r.status === 'rolling-back' || r.status === 'done' || !!r.resumeWhenOnline));
  return m ? { id: m.id, status: m.status, projectName: m.projectName } : null;
}

async function describe(d: DockerClient, info: any, image: any, size: { SizeRw?: number; SizeRootFs?: number } | null): Promise<FoundContainer> {
  const labels = info.Config?.Labels ?? {};
  const ref = String(info.Config?.Image ?? '');
  let tagCurrent: boolean | null = null;
  if (ref && !ref.startsWith('sha256:')) tagCurrent = ((await d.inspectImage(ref).catch(() => null))?.Id ?? null) === info.Image;
  const bindings = (info.HostConfig?.PortBindings ?? {}) as Record<string, { HostIp?: string; HostPort?: string }[] | null>;
  const ports: FoundContainer['ports'] = [];
  for (const [key, list] of Object.entries(bindings)) {
    const [p, proto = 'tcp'] = key.split('/');
    for (const b of list ?? []) ports.push({ container: Number(p), host: b.HostPort ? Number(b.HostPort) : null, protocol: proto, hostIp: b.HostIp || null });
  }
  const tmpfs = Object.keys(info.HostConfig?.Tmpfs ?? {}).map((dest) => ({ type: 'tmpfs', name: null, source: null, destination: dest, readOnly: false, driver: null, anonymous: false }));
  const mounts: FoundMount[] = [
    ...((info.Mounts ?? []) as any[]).map((m) => ({
      type: String(m.Type),
      name: m.Name ?? null,
      source: m.Type === 'bind' ? (m.Source ?? null) : null,
      destination: String(m.Destination),
      readOnly: m.RW === false,
      driver: m.Driver ?? null,
      anonymous: m.Type === 'volume' && /^[0-9a-f]{64}$/.test(m.Name ?? ''),
    })),
    ...tmpfs.filter((t) => !(info.Mounts ?? []).some((m: any) => m.Destination === t.destination)),
  ];
  const networks = Object.entries((info.NetworkSettings?.Networks ?? {}) as Record<string, any>).map(([name, n]) => ({ name, aliases: ((n?.Aliases ?? []) as string[]).filter((a) => !info.Id.startsWith(a)) }));
  const hc = info.Config?.Healthcheck;
  const project = labels['com.docker.compose.project'];
  return {
    id: info.Id,
    name: nameOf(info),
    image: { ref: ref || info.Image, id: info.Image, tagCurrent },
    state: info.State?.Status ?? 'unknown',
    status: info.State?.Running ? `running since ${info.State.StartedAt}` : `${info.State?.Status ?? 'unknown'}${info.State?.ExitCode ? ` (exit ${info.State.ExitCode})` : ''}`,
    createdAt: Date.parse(info.Created) || 0,
    startedAt: info.State?.Running ? Date.parse(info.State.StartedAt) || null : null,
    ports,
    mounts,
    networks,
    restartPolicy: info.HostConfig?.RestartPolicy?.Name || 'no',
    healthcheck: hc?.Test?.length && hc.Test[0] !== 'NONE' ? { test: healthText(hc), status: info.State?.Health?.Status ?? null } : null,
    sizeBytes: size ? (size.SizeRootFs ?? size.SizeRw ?? null) : (image?.Size ?? null),
    compose: project
      ? { project, service: labels['com.docker.compose.service'] ?? nameOf(info), workingDir: labels['com.docker.compose.project.working_dir'] ?? null, configFiles: String(labels['com.docker.compose.project.config_files'] ?? '').split(',').filter(Boolean) }
      : null,
    migration: migrationOf(info.Id),
  };
}

export type ServerRef = { id: string; name: string; online: boolean };
const serverRef = (nodeId: string): ServerRef => ({ id: nodeId, name: nodeId === LOCAL ? 'This machine' : nodeName(nodeId), online: isOnline(nodeId) });

/**
 * Containers that Servify doesn't manage on a server (default: this machine), grouped by Compose project. `size` asks
 * Docker for disk sizes (slow). An offline server answers with `offline: true` and a message instead of failing.
 */
export async function listOutsideContainers(opts: { size?: boolean; server?: string | null } = {}): Promise<{ server: ServerRef; groups: ContainerGroup[]; count: number; offline?: true; message?: string }> {
  const nodeId = await serverOf(opts.server);
  const server = serverRef(nodeId);
  if (!server.online) return { server, groups: [], count: 0, offline: true, message: `${server.name} is offline — its containers can't be listed until it reconnects (check the servify-agent container there).` };
  const d = dockerFor(nodeId);
  const list = (opts.size ? await d.listContainersWithSize() : await d.listContainers([], true)).filter((c) => !isServifys(c as Who, nodeId));
  const { infos, images } = await inspectAll(nodeId, list.map((c) => c.Id));
  const found = await Promise.all(infos.filter((i) => !inspectedIsServifys(i, nodeId)).map((i) => describe(d, i, images.get(i.Image), opts.size ? ((list.find((c) => c.Id === i.Id) as any) ?? null) : null)));
  const groups = new Map<string, ContainerGroup>();
  for (const c of found.sort((a, b) => a.name.localeCompare(b.name))) {
    const key = c.compose ? `compose:${c.compose.project}` : 'standalone';
    let g = groups.get(key);
    if (!g) {
      g = c.compose ? { id: key, kind: 'compose', name: c.compose.project, workingDir: c.compose.workingDir, configFiles: c.compose.configFiles, containers: [] } : { id: key, kind: 'standalone', name: 'Standalone containers', workingDir: null, configFiles: [], containers: [] };
      groups.set(key, g);
    }
    g.containers.push(c);
  }
  const out = [...groups.values()].sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'compose' ? -1 : 1));
  return { server, groups: out, count: found.length };
}

// ───────────────────────────── plan ─────────────────────────────

export type PlanWarning = { container: string; service: string; level: 'warn' | 'block'; setting: string; message: string };
export type PlannedMount =
  | { kind: 'volume'; dockerName: string; name: string; mountPath: string; readOnly: boolean; anonymous: boolean; sizeBytes: number | null; sharedFrom: string | null }
  | { kind: 'host'; hostPath: string; mountPath: string; readOnly: boolean }
  /** A host folder copied into a new Servify volume `name` (`sharedFrom`: the service whose copy of the same folder this one shares). */
  | { kind: 'copy'; hostPath: string; mountPath: string; readOnly: boolean; name: string; sizeBytes: number | null; files: number | null; sharedFrom: string | null }
  /** A host file written into a volume the container already uses (it sat inside that volume's mount): no mount of its own. */
  | { kind: 'intoVolume'; hostPath: string; mountPath: string; dockerName: string; relPath: string; volumePath: string; sizeBytes: number | null; mode: string | null; uid: number | null; gid: number | null }
  /** A host file copied into the service's config files (files.ts). */
  | { kind: 'file'; hostPath: string; mountPath: string; readOnly: boolean; sizeBytes: number | null; mode: string | null; uid: number | null; gid: number | null }
  | { kind: 'dropped'; what: string; mountPath: string };
export type PlannedService = {
  containerId: string;
  container: string;
  name: string;
  slug: string;
  running: boolean;
  image: { ref: string; id: string; tagCurrent: boolean | null; pin: string };
  icon: string;
  entrypoint: string[] | null;
  cmd: string[] | null;
  user: string | null;
  workdir: string | null;
  env: { key: string; secret: boolean }[];
  protocol: 'http' | 'tcp' | 'none';
  port: number | null;
  ports: PublishedPort[];
  health: string;
  dockerHealth: string | null;
  mounts: PlannedMount[];
  aliases: string[];
  dependsOn: string[];
  resources: { cpus: number | null; memoryMb: number | null };
  /** Capabilities, no-new-privileges, read-only root filesystem and tmpfs mounts, as the container had them. */
  hardening: Hardening;
  restartPolicy: { Name: string; MaximumRetryCount?: number };
  stopTimeout: number;
  order: number;
  backup: boolean;
};
/** What happens to a bind-mounted host folder: it stays where it is (a host folder in Servify) or is copied into a new volume. */
export type FolderChoice = 'keep' | 'copy' | 'volume';
/** A host file written into a Docker volume of the same container (it sits inside that volume's mount). */
const VOLUME_FILE_MAX = 64 * 1024 * 1024;
export type PlannedFolder = {
  /** "<container>:<path in the container>": the key of `folders` in the plan and migrate bodies (files too). */
  key: string;
  /** A host folder, or a single file (copied into the service's config files instead of a volume). */
  kind: 'folder' | 'file';
  /** Files: permission bits ("0644") and owner, read while planning. */
  mode?: string | null;
  uid?: number | null;
  gid?: number | null;
  container: string;
  service: string;
  hostPath: string;
  mountPath: string;
  readOnly: boolean;
  /** null: neither works (the plan is blocked, `keep.reason` and `copy.reason` say why). */
  choice: FolderChoice | null;
  keep: { allowed: boolean; reason: string | null };
  copy: { allowed: boolean; reason: string | null };
  /** Files inside a volume of the same container: write them into that volume instead. */
  volume?: { allowed: boolean; reason: string | null; dockerName: string | null; relPath: string | null; volumePath: string | null };
  /** For a copy: the new volume's name, or the service whose copy of the same folder it shares. */
  volumeName: string | null;
  sharedFrom: string | null;
  /** Measured on that server while planning (copies only): bytes in regular files, and entries (files, folders, links). */
  sizeBytes: number | null;
  files: number | null;
  /** Free space on that server's Docker disk, where the volumes live. */
  freeBytes: number | null;
};
export type MigrationPlan = {
  /** Where the containers run — and where the services, images and volumes stay. */
  server: ServerRef;
  project: { id: string | null; name: string; slug: string; isNew: boolean };
  group: { kind: 'compose' | 'standalone'; name: string; workingDir: string | null; configFiles: string[] } | null;
  services: PlannedService[];
  warnings: PlanWarning[];
  blocked: boolean;
  /** `from`: the added server the volumes are streamed from (null = this machine). */
  backups: { destination: string; where: string | null; from: string | null };
  /** Every bind-mounted host folder, with its two choices. */
  folders: PlannedFolder[];
  /** The folders to copy, all together, against that server's Docker disk (null when nothing is copied). */
  copy: { folders: number; bytes: number | null; freeBytes: number | null; totalBytes: number | null; reserveBytes: number | null } | null;
  /** The single files to copy into config files (null when none). */
  copyFiles: { files: number; bytes: number } | null;
  steps: string[];
};
/** In memory only: variable values for creating the services (never stored in the operation record). */
type PlanSecrets = Map<string, Record<string, string>>;

export type PlanInput = { group?: string; containers?: string[]; project?: string; name?: string; skipBackup?: string[] | boolean; server?: string | null; folders?: Record<string, FolderChoice> | null };

/** Hide values after secret-looking flags in a command shown to tokens: `--password=x`, `--requirepass x`, `KEY=x`. */
export function redactArgv(argv: string[] | null): string[] | null {
  if (!argv) return argv;
  const out: string[] = [];
  let hideNext = false;
  for (const a of argv) {
    if (hideNext) {
      out.push('••••');
      hideNext = false;
      continue;
    }
    const m = a.match(/^(-{1,2}[A-Za-z0-9_.-]+|[A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (m && SECRET_RE.test(m[1])) out.push(`${m[1]}=••••`);
    else {
      out.push(a);
      if (/^-{1,2}[A-Za-z0-9_.-]+$/.test(a) && SECRET_RE.test(a)) hideNext = true;
    }
  }
  return out;
}

function parseDependsOn(labels: Record<string, string>): string[] {
  const raw = labels['com.docker.compose.depends_on'] ?? '';
  return raw.split(',').map((s) => s.split(':')[0].trim()).filter(Boolean);
}

function resolveTarget(input: PlanInput, fallback: string): MigrationPlan['project'] {
  if (input.project) {
    const p = projectsTable.get(input.project) ?? projectsTable.all().find((x) => x.slug === input.project || x.name === input.project);
    if (!p) throw new HttpError(404, `project not found: ${input.project}`);
    return { id: p.id, name: p.name, slug: p.slug, isNew: false };
  }
  const name = (input.name?.trim() || fallback).slice(0, 48);
  let slug = slugify(name);
  for (let i = 2; projectsTable.all().some((p) => p.slug === slug); i++) slug = `${slugify(name)}-${i}`;
  return { id: null, name, slug, isNew: true };
}

// ───────────────────────────── host folders copied into volumes ─────────────────────────────

const GB = 1024 ** 3;
/** How long measuring one folder may take while planning (a huge folder is measured again after the stop). */
const MEASURE_SEC = Number(process.env.SERVIFY_MIGRATE_MEASURE_SECONDS ?? 120);
/** Helper containers of a run carry this label (value: the run's id), so a rollback finds them after a restart. */
const COPY_LABEL = 'servify.migrate-copy';
/** Room Servify keeps free on the Docker disk after a copy (like a test restore). */
const reserveFor = (totalBytes: number | null) => Math.min(20 * GB, Math.max(2 * GB, (totalBytes ?? 0) * 0.05));
const fmtBytes = (n: number | null | undefined) => {
  if (n == null || !Number.isFinite(n)) return 'an unknown size';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let x = n;
  while (x >= 1024 && i < u.length - 1) {
    x /= 1024;
    i++;
  }
  return `${x < 10 && i ? x.toFixed(1) : Math.round(x)} ${u[i]}`;
};
const underDir = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith('/') ? dir : `${dir}/`);
const normPath = (p: string) => posix.normalize(p).replace(/(.)\/+$/, '$1');

/**
 * Prints, for a path in the helper: "dir" (or "notdir" and stops), the entries (files, folders, links; not sockets,
 * which a copy can't carry), the bytes in regular files, and "uid:gid mode" of the folder itself.
 */
const inspectSh = (path: string) =>
  `if [ ! -d ${path} ]; then echo notdir; exit 0; fi; echo dir; find ${path} ! -type s | wc -l; find ${path} -type f -exec stat -c %s {} + | awk '{s+=$1} END {printf "%.0f\\n", s}'; stat -c '%u:%g %a' ${path}`;
type FolderFacts = { dir: boolean; entries: number; bytes: number; meta: string };
function parseFacts(out: string): FolderFacts | null {
  const lines = out.trim().split('\n').map((l) => l.trim());
  if (lines[0] === 'notdir') return { dir: false, entries: 0, bytes: 0, meta: '' };
  if (lines[0] !== 'dir') return null;
  const entries = Number(lines[1]);
  const bytes = Number(lines[2]);
  if (!lines[1] || !lines[2] || !Number.isFinite(entries) || !Number.isFinite(bytes)) return null;
  return { dir: true, entries, bytes, meta: lines[3] ?? '' };
}
const parseDf = (out: string) => {
  const cols = String(out.trim().split('\n').pop() ?? '').trim().split(/\s+/);
  const total = Number(cols[1]) * 1024;
  const free = Number(cols[3]) * 1024;
  return Number.isFinite(total) && Number.isFinite(free) && total > 0 ? { totalBytes: total, freeBytes: free } : { totalBytes: null, freeBytes: null };
};

async function ensureHelperImage(d: DockerClient) {
  if (!(await d.inspectImage(HELPER_IMAGE))) await d.pullImage(HELPER_IMAGE);
}

/**
 * A short-lived helper container (no network) with these mounts, kept alive while `fn` runs commands in it, and always
 * removed afterwards (with its anonymous volumes).
 */
async function withHelper<T>(d: DockerClient, name: string, mounts: unknown[], labels: Record<string, string>, fn: (cid: string) => Promise<T>): Promise<T> {
  await ensureHelperImage(d);
  await d.removeContainer(name, true, true).catch(() => {});
  const cid = await d.createContainer(name, { Image: HELPER_IMAGE, Cmd: ['sleep', '86400'], Labels: { 'servify.helper': 'migrate', ...labels }, HostConfig: { Mounts: mounts, NetworkMode: 'none' } });
  try {
    await d.startContainer(cid);
    return await fn(cid);
  } finally {
    await d.removeContainer(cid, true, true).catch(() => {});
  }
}

const bindRo = (src: string, target = '/from') => ({ Type: 'bind', Source: src, Target: target, ReadOnly: true });

/** Why something can't stay in place, with what to change so it can (the server's allowed folders). */
function keepFix(why: string, nodeId: string, folder: string): string {
  if (!/SERVIFY_HOST_MOUNTS|host folders are off|allowed host folders/.test(why)) return why;
  if (nodeId === LOCAL) return `${why} (to keep it in place, add ${folder} or a folder above it to SERVIFY_HOST_MOUNTS, e.g. SERVIFY_HOST_MOUNTS=${[...config.hostMounts, folder].join(',')}, and restart Servify)`;
  return `${why} (to keep it in place, allow ${folder} or a folder above it under Servers → ${nodeName(nodeId)} → Host folders)`;
}

// ───────────────────────────── host files copied into config files ─────────────────────────────

/** Bind sources (or targets) that are never brought in, with what to do instead. */
function systemFileReason(src: string, dest: string): string | null {
  const s = normPath(src);
  const d = normPath(dest);
  const any = (...ps: string[]) => ps.includes(s) || ps.includes(d);
  if (any('/etc/localtime', '/etc/timezone')) return "the server's time zone file isn't carried into Servify — remove this mount and set the TZ variable instead (e.g. TZ=Europe/Berlin), which most images understand";
  if (any('/etc/hosts', '/etc/resolv.conf', '/etc/hostname')) return 'Docker writes that file for every container itself (Servify\'s containers get their own) — remove this mount; services reach each other by their names in the project';
  const k = ['/proc', '/sys'].find((x) => underDir(s, x) || underDir(d, x));
  if (k) return `it is the kernel's (${k}) — Servify doesn't pass that into services; keep this container outside Servify`;
  if (underDir(s, '/dev')) return `${s} is a device — devices aren't passed through; keep this container outside Servify`;
  return null;
}

type BindKind = { type: 'dir' | 'file' | 'device' | 'socket' | 'other' | 'missing' | null; size: number | null; mode: number | null; uid: number | null; gid: number | null };
/**
 * What a bind source is on its server: a folder, a regular file, a device… This machine (outside a container) answers
 * with stat; elsewhere a helper with the path mounted read-only does. `type: null`: couldn't tell.
 */
async function probeBind(d: DockerClient, nodeId: string, src: string): Promise<BindKind> {
  const none: BindKind = { type: null, size: null, mode: null, uid: null, gid: null };
  if (nodeId === LOCAL && !config.inContainer) {
    try {
      const st = statSync(src);
      const type = st.isDirectory() ? 'dir' : st.isFile() ? 'file' : st.isCharacterDevice() || st.isBlockDevice() ? 'device' : st.isSocket() ? 'socket' : 'other';
      return { type, size: st.size, mode: st.mode & 0o7777, uid: st.uid, gid: st.gid };
    } catch {
      // Not here: Docker's own filesystem may not be this machine's (a Docker VM) — the helper below can tell.
    }
  }
  try {
    return await withHelper(d, `svf-migprobe-${id().slice(-8)}`, [bindRo(src)], { [COPY_LABEL]: 'plan' }, async (cid) => {
      const r = await d.execCapture(cid, ['stat', '-L', '-c', '%F|%s|%u|%g|%a', '/from'], { timeoutMs: 15_000 });
      const [f, size, uid, gid, mode] = r.stdout.trim().split('|');
      if (r.exitCode !== 0 || !f) return none;
      const type = /directory/.test(f) ? 'dir' : /regular/.test(f) ? 'file' : /special/.test(f) ? 'device' : /socket/.test(f) ? 'socket' : 'other';
      return { type, size: Number(size), mode: parseInt(mode, 8) & 0o7777, uid: Number(uid), gid: Number(gid) };
    });
  } catch (e) {
    if (unreachable(e)) throw e;
    return { ...none, type: /does not exist|no such file|not a directory|invalid mount/i.test((e as Error).message) ? 'missing' : null };
  }
}

/** Read one host file on a server (helper, file mounted read-only), through Docker's archive API: bytes, mode, owner. */
async function readHostFile(d: DockerClient, src: string, labels: Record<string, string>, name: string) {
  return withHelper(d, name, [bindRo(src)], labels, async (cid) => {
    const res = await d.archive(cid, '/from');
    const chunks: Buffer[] = [];
    let n = 0;
    for await (const ch of res) {
      n += (ch as Buffer).length;
      if (n > FILE_MAX_BYTES + 64 * 1024) {
        res.destroy();
        throw new Error(`${src} is over ${fmtBytes(FILE_MAX_BYTES)} — config files can be at most ${fmtBytes(FILE_MAX_BYTES)}`);
      }
      chunks.push(ch as Buffer);
    }
    const f = readTarFile(Buffer.concat(chunks));
    if (!f) throw new Error(`${src} is not a regular file`);
    return f;
  });
}

type Measured = { facts: FolderFacts | null; freeBytes: number | null; totalBytes: number | null; error: string | null; missing?: boolean; timedOut?: boolean };
/**
 * Measure a host folder on a server, mounted read-only into a helper, and the free space of that server's Docker disk
 * (`disk`: a volume where the new volumes live — an anonymous one while planning). `missing`: Docker refused the folder.
 */
async function measureFolder(d: DockerClient, src: string, opts: { timeoutMs?: number; disk?: string; labels?: Record<string, string> } = {}): Promise<Measured> {
  const timeoutMs = opts.timeoutMs ?? MEASURE_SEC * 1000;
  try {
    const mounts = [bindRo(src), opts.disk ? { Type: 'volume', Source: opts.disk, Target: '/disk', ReadOnly: true } : { Type: 'volume', Target: '/disk' }];
    return await withHelper(d, `svf-migmeasure-${id().slice(-8)}`, mounts, opts.labels ?? { [COPY_LABEL]: 'plan' }, async (cid) => {
      const df = await d.execCapture(cid, ['df', '-Pk', '/disk'], { timeoutMs: 15_000 });
      const disk = parseDf(df.stdout);
      try {
        const r = await d.execCapture(cid, ['sh', '-c', inspectSh('/from')], { timeoutMs });
        const facts = r.exitCode === 0 ? parseFacts(r.stdout) : null;
        return { facts, ...disk, error: facts ? null : `could not look inside it: ${r.stderr.trim().slice(-200) || `exit ${r.exitCode}`}` };
      } catch (e) {
        return { facts: null, ...disk, error: (e as Error).message, timedOut: /timed out/.test((e as Error).message) };
      }
    });
  } catch (e) {
    if (unreachable(e)) throw e;
    const msg = (e as Error).message;
    return { facts: null, freeBytes: null, totalBytes: null, error: msg, missing: /does not exist|no such file|not a directory|invalid mount/i.test(msg) };
  }
}

/** The choice asked for a folder: by "<container>:<path>" or "<service>:<path>". */
function askedChoice(folders: PlanInput['folders'], keys: string[]): FolderChoice | null {
  if (!folders) return null;
  if (typeof folders !== 'object') throw new HttpError(400, 'folders must be an object: {"<container>:<path in the container>": "keep" | "copy"}');
  for (const k of keys) {
    const v = folders[k];
    if (v === undefined || v === null) continue;
    if (v !== 'keep' && v !== 'copy' && v !== 'volume') throw new HttpError(400, `folders["${k}"] must be "keep", "copy" or "volume" (a file inside a volume of its container)`);
    return v;
  }
  return null;
}

type CopyMount = { folder: PlannedFolder; mount: Extract<PlannedMount, { kind: 'copy' }>; slug: string };
/**
 * The folders chosen for copying: one copy per folder (other containers mounting the same folder share it, like a
 * Compose volume), a volume name each, measured on that server, and checked against its Docker disk.
 */
async function planCopies(d: DockerClient, nodeId: string, project: MigrationPlan['project'], services: PlannedService[], folders: PlannedFolder[], copyMounts: CopyMount[], warnings: PlanWarning[]): Promise<MigrationPlan['copy']> {
  const where = serverLabel(nodeId);
  const w = (f: PlannedFolder, level: PlanWarning['level'], message: string) => warnings.push({ container: f.container, service: f.service, level, setting: 'folders', message });
  // The same folder kept in place by one container and copied by another would split into two places.
  for (const c of copyMounts) {
    const kept = folders.filter((o) => o.choice === 'keep' && normPath(o.hostPath) === c.mount.hostPath);
    if (kept.length) w(c.folder, 'block', `host folder ${c.mount.hostPath} stays in place for ${kept.map((o) => o.container).join(', ')} but is copied for ${c.folder.container} — they would stop seeing each other's changes. Pick the same choice for both.`);
  }
  const owners = new Map<string, CopyMount>();
  for (const c of copyMounts) {
    const o = owners.get(c.mount.hostPath);
    if (o) c.mount.sharedFrom = c.folder.sharedFrom = o.slug;
    else owners.set(c.mount.hostPath, c);
  }
  for (const [p, c] of owners) {
    const outer = [...owners.keys()].find((q) => q !== p && underDir(p, q));
    if (outer) w(c.folder, 'block', `host folder ${p} is inside ${outer}, which is copied too — two separate copies would no longer share their files. Keep them in place, or copy only ${outer}.`);
  }
  const taken = new Set([...(project.id ? volumesTable.all('WHERE project_id = ?', project.id).map((v) => v.name) : []), ...services.flatMap((s) => s.mounts.flatMap((m) => (m.kind === 'volume' ? [m.name] : [])))]);
  for (const c of owners.values()) {
    const base = `${c.slug}-${c.mount.mountPath.split('/').filter(Boolean).pop() ?? 'data'}`.replace(/[^a-zA-Z0-9_.-]/g, '-').slice(0, 44);
    let name = base;
    for (let n = 2; taken.has(name); n++) name = `${base}-${n}`;
    taken.add(name);
    c.mount.name = c.folder.volumeName = name;
  }
  for (const c of copyMounts) if (c.mount.sharedFrom) c.mount.name = c.folder.volumeName = owners.get(c.mount.hostPath)!.mount.name;
  if (!owners.size) return null;

  let freeBytes: number | null = null;
  let totalBytes: number | null = null;
  let need = 0;
  let unknown = false;
  for (const c of owners.values()) {
    const r = await measureFolder(d, c.mount.hostPath);
    if (r.freeBytes !== null) ({ freeBytes, totalBytes } = r);
    if (r.missing) {
      c.folder.copy = { allowed: false, reason: `${c.mount.hostPath} doesn't exist on ${where}` };
      w(c.folder, 'block', `host folder ${c.mount.hostPath} → ${c.mount.mountPath}: it doesn't exist on ${where} (${r.error?.slice(0, 160)}).`);
    } else if (r.facts && !r.facts.dir) {
      c.folder.copy = { allowed: false, reason: `${c.mount.hostPath} is a single file, not a folder — only folders can be copied into a volume` };
      w(c.folder, 'block', `host folder ${c.mount.hostPath} → ${c.mount.mountPath}: it is a single file, not a folder — only folders can be copied into a volume.${c.folder.keep.allowed ? ' Keep it in place instead.' : ''}`);
    } else if (r.facts) {
      c.mount.sizeBytes = c.folder.sizeBytes = r.facts.bytes;
      c.mount.files = c.folder.files = r.facts.entries;
      need += r.facts.bytes;
      if (r.facts.entries <= 1) w(c.folder, 'warn', `host folder ${c.mount.hostPath} is empty — when a new, empty volume is first mounted, Docker fills it with whatever the image has at ${c.mount.mountPath} (a bind mount never did that).`);
    } else {
      unknown = true;
      w(c.folder, 'warn', `host folder ${c.mount.hostPath} couldn't be measured (${r.error?.slice(0, 160)}) — it is measured again after the containers stop, and the move rolls back then if it doesn't fit.`);
    }
  }
  for (const c of copyMounts) {
    const o = owners.get(c.mount.hostPath)!;
    if (o !== c) {
      Object.assign(c.mount, { sizeBytes: o.mount.sizeBytes, files: o.mount.files });
      Object.assign(c.folder, { sizeBytes: o.folder.sizeBytes, files: o.folder.files });
    }
    c.folder.freeBytes = freeBytes;
  }
  const reserveBytes = totalBytes !== null ? reserveFor(totalBytes) : null;
  const first = [...owners.values()][0].folder;
  if (freeBytes !== null && need + (reserveBytes ?? 0) > freeBytes) {
    w(first, 'block', `copying ${owners.size === 1 ? 'the folder' : `${owners.size} folders`} needs ${fmtBytes(need)}, and the Docker disk on ${where} has ${fmtBytes(freeBytes)} free (Servify keeps ${fmtBytes(reserveBytes)} of it free) — free up space there, or keep the folders in place.`);
  } else if (freeBytes === null) w(first, 'warn', `the free space of the Docker disk on ${where} couldn't be read — it is checked again before each copy.`);
  for (const c of owners.values()) {
    if (!c.folder.copy.allowed) continue;
    w(c.folder, 'warn', `host folder ${c.mount.hostPath} is copied into the new volume ${c.mount.name} (${fmtBytes(c.mount.sizeBytes)}) while the container is stopped, and ${c.mount.mountPath} uses that volume from then on${c.mount.readOnly ? ' (read-only, as before)' : ''}. Programs on ${where} that use ${c.mount.hostPath} won't see the service's changes any more; the folder itself is left untouched — delete it yourself once you no longer need it. The copy isn't backed up separately: the untouched folder is the way back.`);
  }
  return { folders: owners.size, bytes: unknown ? null : need, freeBytes, totalBytes, reserveBytes };
}

async function buildPlan(input: PlanInput, opts: { exceptMigration?: string } = {}): Promise<{ plan: MigrationPlan; env: PlanSecrets }> {
  const nodeId = await serverOf(input.server);
  const where = serverLabel(nodeId);
  if (!isOnline(nodeId)) throw new HttpError(503, `${nodeName(nodeId)} is offline — wait until it reconnects, then plan again`);
  const d = dockerFor(nodeId);
  const all = (await d.listContainers([], true)).filter((c) => !isServifys(c as Who, nodeId));
  let ids: string[];
  if (input.group) {
    if (input.group === 'standalone') throw new HttpError(400, 'pick the standalone containers one by one (containers: [names or ids])');
    const project = input.group.replace(/^compose:/, '');
    ids = all.filter((c) => c.Labels?.['com.docker.compose.project'] === project).map((c) => c.Id);
    if (!ids.length) throw new HttpError(404, `no containers of the Compose project ${project} outside Servify on ${where}`);
  } else {
    if (!input.containers?.length) throw new HttpError(400, 'which containers? Give a group ("compose:<project>") or containers (names or ids)');
    ids = input.containers.map((ref) => {
      const r = String(ref).replace(/^\//, '');
      const hit = all.find((c) => c.Id === r || (r.length >= 12 && c.Id.startsWith(r)) || (c.Names ?? []).some((n) => n.replace(/^\//, '') === r));
      if (!hit) throw new HttpError(404, `no container outside Servify called ${r} on ${where}`);
      return hit.Id;
    });
    ids = [...new Set(ids)];
  }
  const { infos, images } = await inspectAll(nodeId, ids);
  if (infos.length !== ids.length) throw new HttpError(409, 'a container disappeared while it was being read — try again');
  const composeProject = infos[0].Config?.Labels?.['com.docker.compose.project'];
  const oneGroup = composeProject && infos.every((i) => i.Config?.Labels?.['com.docker.compose.project'] === composeProject);
  const labels0 = infos[0].Config?.Labels ?? {};
  const group: MigrationPlan['group'] = oneGroup
    ? { kind: 'compose', name: composeProject, workingDir: labels0['com.docker.compose.project.working_dir'] ?? null, configFiles: String(labels0['com.docker.compose.project.config_files'] ?? '').split(',').filter(Boolean) }
    : infos.some((i) => i.Config?.Labels?.['com.docker.compose.project'])
      ? null
      : { kind: 'standalone', name: 'standalone', workingDir: null, configFiles: [] };
  const project = resolveTarget(input, oneGroup ? composeProject : nameOf(infos[0]));
  const existing = project.id ? servicesTable.all('WHERE project_id = ?', project.id) : [];
  const warnings: PlanWarning[] = [];
  const envs: PlanSecrets = new Map();
  const volumeSizes = await d.volumeUsage().catch(() => new Map<string, number>());
  const selected = new Set(ids);
  const usedSlugs = new Set(existing.map((s) => s.slug));
  const volumeOwner = new Map<string, string>(); // docker volume → slug of the service that owns it here
  const networkCache = new Map<string, any>();
  // Published ports clash only with services on the same server; Servify's own ports only exist on this machine.
  const otherPorts = servicesTable.all().filter((s) => nodeOf(s) === nodeId).flatMap((s) => (s.ports ?? []).map((p) => ({ ...p, svc: s.name })));
  const own = nodeId === LOCAL ? [config.port, config.proxyPort, config.httpsPort, config.agentPort] : [];
  const services: PlannedService[] = [];
  const folders: PlannedFolder[] = [];
  const copyMounts: { folder: PlannedFolder; mount: Extract<PlannedMount, { kind: 'copy' }>; slug: string }[] = [];

  for (const info of infos) {
    const labels: Record<string, string> = info.Config?.Labels ?? {};
    const img = images.get(info.Image)?.Config ?? {};
    const cname = nameOf(info);
    const svcName = labels['com.docker.compose.service'] ?? cname;
    let slug = slugify(svcName);
    const clash = existing.find((s) => s.slug === slug);
    const w = (level: PlanWarning['level'], setting: string, message: string) => warnings.push({ container: cname, service: slug, level, setting, message });
    if (clash) w('block', 'name', `the project already has a service called ${slug} — other containers reach this one by that name, so it can't be renamed here. Bring it into a new project instead.`);
    for (let i = 2; usedSlugs.has(slug) && !clash; i++) slug = `${slugify(svcName)}-${i}`;
    usedSlugs.add(slug);

    const hc = info.HostConfig ?? {};
    const state = info.State?.Status ?? 'unknown';
    const running = !!info.State?.Running;
    // ── refusals: settings that would pass the health check while broken, or leave no way back
    if (hc.AutoRemove) w('block', 'auto-remove', 'started with --rm: stopping it deletes it, so there would be no way back if something fails. Recreate it without --rm first.');
    if (state === 'paused') w('block', 'state', 'it is paused — unpause it (docker unpause) or stop it first.');
    const migratedBy = migrationOf(info.Id, opts.exceptMigration);
    if (migratedBy) w('block', 'already', `already brought into Servify (project ${migratedBy.projectName}) — this is the old container, kept stopped. Remove it from that operation instead.`);
    const netMode = String(hc.NetworkMode ?? 'default');
    if (netMode === 'host') w('block', 'network_mode', 'uses the host network (network_mode: host): in Servify it would run on a private network and nothing it listens on would be reachable. Publish its ports explicitly (ports: in compose) first, or keep it outside Servify.');
    else if (netMode.startsWith('container:') || netMode.startsWith('service:')) w('block', 'network_mode', `shares another container's network (${netMode}, e.g. a VPN sidecar) — Servify can't do that; keep it outside Servify.`);
    else if (netMode === 'none') w('warn', 'network_mode', 'had no network at all (network_mode: none); in Servify it joins the project network.');
    if (state === 'restarting') w('warn', 'state', 'it keeps restarting right now — it will most likely fail the health check in Servify too, and everything rolls back.');
    if (state === 'dead') w('block', 'state', 'Docker marks it dead — remove it instead.');

    // ── image pin
    const ref = String(info.Config?.Image ?? info.Image);
    let tagCurrent: boolean | null = null;
    if (!ref.startsWith('sha256:')) tagCurrent = ((await d.inspectImage(ref).catch(() => null))?.Id ?? null) === info.Image;
    const pin = `servify-migrate/${`${project.slug}-${slug}`.replace(/[^a-z0-9._-]/g, '-').slice(0, 100)}:pre-migration`;
    if (tagCurrent === false) w('warn', 'image', `${ref} now points to a newer image than the one it runs — Servify pins the exact image it runs (no upgrade).`);

    // ── what differs from the image
    const cEnv = parseEnv(info.Config?.Env);
    const iEnv = parseEnv(img.Env);
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(cEnv)) if (iEnv[k] !== v) env[k] = v;
    for (const k of Object.keys(iEnv)) if (!(k in cEnv)) w('warn', 'environment', `${k} from the image was removed in the container — Servify can't remove an image variable; it will be set again.`);
    if (!('PORT' in cEnv)) {
      /* noted below once the port is known */
    }
    envs.set(info.Id, env);
    let entrypoint: string[] | null = null;
    let cmd: string[] | null = null;
    if (!same(info.Config?.Entrypoint, img.Entrypoint)) {
      if (info.Config?.Entrypoint?.length) {
        entrypoint = info.Config.Entrypoint;
        cmd = info.Config?.Cmd?.length ? info.Config.Cmd : null;
      } else w('warn', 'entrypoint', `the image's entrypoint (${(img.Entrypoint ?? []).join(' ')}) was cleared — Servify can't clear it; the container would start with it again.`);
    } else if (!same(info.Config?.Cmd, img.Cmd)) {
      if (info.Config?.Cmd?.length) cmd = info.Config.Cmd;
      else w('warn', 'command', "the image's command was cleared — Servify can't clear it.");
    }
    let user: string | null = null;
    if ((info.Config?.User ?? '') !== (img.User ?? '')) {
      if (info.Config?.User) user = info.Config.User;
      else w('warn', 'user', `the image's user (${img.User}) was overridden with root — Servify runs it as the image's user.`);
    }
    let workdir: string | null = null;
    if ((info.Config?.WorkingDir ?? '') !== (img.WorkingDir ?? '') && info.Config?.WorkingDir) workdir = info.Config.WorkingDir;

    // ── ports
    const ports: PublishedPort[] = [];
    for (const [key, list] of Object.entries((hc.PortBindings ?? {}) as Record<string, { HostIp?: string; HostPort?: string }[] | null>)) {
      const [p, proto = 'tcp'] = key.split('/');
      for (const b of list ?? []) {
        const container = Number(p);
        const host = Number(b.HostPort);
        if (!host) {
          w('warn', 'ports', `${key} was published on a random host port — that isn't kept (it is still reachable inside the project network).`);
          continue;
        }
        if (proto !== 'tcp' && proto !== 'udp') {
          w('warn', 'ports', `${key} (${proto}) can't be published by Servify.`);
          continue;
        }
        const ip = b.HostIp && b.HostIp !== '0.0.0.0' && b.HostIp !== '::' ? b.HostIp : null;
        const dup = ports.find((x) => x.host === host && x.protocol === proto);
        if (dup) {
          if ((dup.hostIp ?? null) !== ip && ip) w('warn', 'ports', `${host}/${proto} was published on several addresses — Servify keeps ${dup.hostIp ?? 'every address'}.`);
          continue;
        }
        ports.push({ container, host, protocol: proto as 'tcp' | 'udp', ...(ip ? { hostIp: ip } : {}) });
        if (own.includes(host) && proto === 'tcp') w('block', 'ports', `host port ${host} is Servify's own (dashboard, router or agent port) — move Servify to other ports first (SERVIFY_PORT / SERVIFY_PROXY_PORT…).`);
        const other = otherPorts.find((o) => o.host === host && o.protocol === proto);
        if (other) w('block', 'ports', `host port ${host}/${proto} is already published on ${where} by the Servify service ${other.svc}.`);
      }
    }
    if (ports.length && !project.isNew) {
      /* a Servify TCP proxy on the same port is caught by the update's own checks */
    }
    const exposed = Object.keys(info.Config?.ExposedPorts ?? {}).filter((k) => k.endsWith('/tcp')).map((k) => Number(k.split('/')[0]));
    const port = ports.find((p) => p.protocol === 'tcp')?.container ?? (exposed.length ? exposed[0] : null);
    const protocol: PlannedService['protocol'] = port === null ? 'none' : TCP_PORTS.has(port) ? 'tcp' : 'http';
    const health =
      port === null
        ? 'running: no TCP port, so Servify waits until it has kept running for a few seconds'
        : `accepts connections on port ${port}${ports.some((p) => p.container === port) ? '' : ' (exposed by the image, not published — if it doesn\'t listen there, the move rolls back)'}`;
    if (protocol === 'http' && !('PORT' in cEnv) && !('PORT' in iEnv)) w('warn', 'environment', `Servify sets PORT=${port} in the container (apps that read PORT will listen there).`);
    const dockerHealth = info.Config?.Healthcheck?.Test?.length && info.Config.Healthcheck.Test[0] !== 'NONE' ? healthText(info.Config.Healthcheck) : null;
    if (dockerHealth && !same(info.Config?.Healthcheck, img.Healthcheck)) w('warn', 'healthcheck', `its own health check (${dockerHealth.slice(0, 80)}) isn't carried over — Servify checks that it ${port === null ? 'keeps running' : `accepts connections on ${port}`} instead.`);

    // ── mounts
    const mounts: PlannedMount[] = [];
    const tmpfsFound: TmpfsMount[] = [];
    for (const m of (info.Mounts ?? []) as any[]) {
      const dest = String(m.Destination);
      if (m.Type === 'volume') {
        const dockerName = String(m.Name);
        if (m.Driver && m.Driver !== 'local') {
          w('block', 'volumes', `volume ${dockerName} uses the "${m.Driver}" driver — Servify only takes over local volumes.`);
          continue;
        }
        const users = await d.containersUsingVolume(dockerName, true).catch(() => []);
        const outside = users.filter((u) => !selected.has(u.Id));
        if (outside.length) {
          w('block', 'volumes', `volume ${dockerName} is also used by ${outside.map((u) => u.Names?.[0]?.replace(/^\//, '') ?? u.Id.slice(0, 12)).join(', ')}, which isn't part of this move — include ${outside.length === 1 ? 'it' : 'them'} too, or remove ${outside.length === 1 ? 'that container' : 'those containers'}.`);
          continue;
        }
        if (volumesTable.all().some((v) => v.dockerName === dockerName && nodeOf(v) === nodeId)) {
          w('block', 'volumes', `volume ${dockerName} already is a Servify volume.`);
          continue;
        }
        const anonymous = /^[0-9a-f]{64}$/.test(dockerName);
        const vName = anonymous ? `${slug}-${dest.split('/').filter(Boolean).pop() ?? 'data'}` : `${slug}-${(m.Name as string).replace(/^[^_]+_/, '')}`;
        const sharedFrom = volumeOwner.get(dockerName) ?? null;
        if (!sharedFrom) volumeOwner.set(dockerName, slug);
        if (!sharedFrom && m.RW === false) w('warn', 'volumes', `volume ${dockerName} was mounted read-only at ${dest}; in Servify its owner mounts it read and write.`);
        const size = volumeSizes.get(dockerName);
        mounts.push({ kind: 'volume', dockerName, name: vName.replace(/[^a-zA-Z0-9_.-]/g, '-').slice(0, 48), mountPath: dest, readOnly: m.RW === false, anonymous, sizeBytes: size !== undefined && size >= 0 ? size : null, sharedFrom });
      } else if (m.Type === 'bind') {
        const src = String(m.Source);
        if (/docker\.sock/.test(src)) {
          w('block', 'volumes', `it mounts the Docker socket (${src}) — Servify never gives a service control over Docker. Keep it outside Servify.`);
          continue;
        }
        const readOnly = m.RW === false;
        const sysFile = systemFileReason(src, dest);
        if (sysFile) {
          w('block', 'volumes', `${src} → ${dest}: ${sysFile}.`);
          continue;
        }
        const kind = await probeBind(d, nodeId, src);
        if (kind.type === 'device' || kind.type === 'socket' || kind.type === 'other') {
          w('block', 'volumes', `${src} → ${dest}: it is ${kind.type === 'device' ? 'a device file — devices aren\'t passed through' : kind.type === 'socket' ? 'a socket — Servify doesn\'t pass sockets into services' : 'neither a folder nor a regular file'}. Keep this container outside Servify, or remove the mount.`);
          continue;
        }
        if (kind.type === 'file') {
          // ── a single file: keep it in place (this machine, under SERVIFY_HOST_MOUNTS) or copy it into a config file
          const file: PlannedFolder = { key: `${cname}:${dest}`, kind: 'file', container: cname, service: slug, hostPath: src, mountPath: dest, readOnly, choice: null, keep: { allowed: false, reason: null }, copy: { allowed: true, reason: null }, volumeName: null, sharedFrom: null, sizeBytes: kind.size, files: null, freeBytes: null, mode: kind.mode === null ? null : (kind.mode & 0o777).toString(8).padStart(4, '0'), uid: kind.uid, gid: kind.gid };
          let hostPath: string | null = null;
          try {
            hostPath = checkHostPath(src, nodeId);
            if (nodeId !== LOCAL) await checkRemoteHostPath(d, hostPath, nodeId);
            file.keep.allowed = true;
          } catch (e) {
            if (unreachable(e)) throw e;
            file.keep.reason = keepFix((e as Error).message, nodeId, posix.dirname(src));
          }
          const others = ((info.Mounts ?? []) as any[]).filter((o) => o.Destination !== dest).map((o) => ({ mountPath: String(o.Destination), hostPath: o.Type === 'bind' ? String(o.Source) : null }));
          let pathProblem: string | null = null;
          try {
            checkFilePath(dest);
          } catch (e) {
            pathProblem = (e as Error).message;
          }
          const clash = mountClash(dest, others);
          // Inside a Docker volume this container uses (taken over by the move): the file can be written into that volume.
          const inVol = ((info.Mounts ?? []) as any[]).find((o) => o.Type === 'volume' && o.Name && normPath(String(o.Destination)) !== normPath(dest) && underDir(normPath(dest), normPath(String(o.Destination))));
          file.volume = inVol
            ? { allowed: kind.size === null || kind.size <= VOLUME_FILE_MAX, reason: kind.size !== null && kind.size > VOLUME_FILE_MAX ? `${src} is ${fmtBytes(kind.size)} — over ${fmtBytes(VOLUME_FILE_MAX)}` : null, dockerName: String(inVol.Name), relPath: posix.relative(normPath(String(inVol.Destination)), normPath(dest)), volumePath: normPath(String(inVol.Destination)) }
            : { allowed: false, reason: 'it is not inside a volume of this container', dockerName: null, relPath: null, volumePath: null };
          if (nodeId === LOCAL && underDir(normPath(src), config.dataDir)) file.copy = { allowed: false, reason: `${src} is Servify's own data — that is never copied` };
          else if (pathProblem) file.copy = { allowed: false, reason: pathProblem };
          else if (clash) file.copy = { allowed: false, reason: `a config file there can't work: ${clash}` };
          else if (kind.size !== null && kind.size > FILE_MAX_BYTES) file.copy = { allowed: false, reason: `${src} is ${fmtBytes(kind.size)} — a config file can be at most ${fmtBytes(FILE_MAX_BYTES)}; put it in a volume instead` };
          const asked = askedChoice(input.folders, [file.key, `${svcName}:${dest}`, `${slug}:${dest}`]);
          file.choice = asked ?? (file.keep.allowed ? 'keep' : file.copy.allowed ? 'copy' : file.volume.allowed ? 'volume' : null);
          folders.push(file);
          const what = `host file ${src} → ${dest}`;
          if (!file.choice) w('block', 'volumes', `${what}: it can't stay in place (${file.keep.reason}) and can't be copied into Servify (${file.copy.reason}).`);
          else if (file.choice === 'volume' && !file.volume.allowed) w('block', 'volumes', `${what}: it can't be copied into a volume: ${file.volume.reason}.`);
          else if (file.choice === 'volume') {
            mounts.push({ kind: 'intoVolume', hostPath: normPath(src), mountPath: dest, dockerName: file.volume.dockerName!, relPath: file.volume.relPath!, volumePath: file.volume.volumePath!, sizeBytes: kind.size, mode: file.mode ?? null, uid: kind.uid, gid: kind.gid });
            warnings.push({ container: cname, service: slug, level: 'warn', setting: 'files', message: `host file ${src} is copied into the volume at ${file.volume.volumePath} (as ${file.volume.relPath}${file.mode ? `, mode ${file.mode}` : ''}) while the container is stopped, so ${slug} finds it at ${dest} as before. From then on it lives in that volume: change it there (inside the container), not on ${where}. A file of that name already in the volume is kept next to it as ${file.volume.relPath}.before-servify. The original on ${where} is left untouched.` });
          }
          else if (file.choice === 'keep' && !file.keep.allowed) w('block', 'volumes', `${what}: it can't stay in place: ${file.keep.reason}.${file.copy.allowed ? ' Choose "Copy into Servify" instead.' : ''}`);
          else if (file.choice === 'copy' && !file.copy.allowed) w('block', 'volumes', `${what}: it can't be copied into Servify: ${file.copy.reason}.${file.keep.allowed ? ' Keep it in place instead.' : ''}`);
          else if (file.choice === 'keep') mounts.push({ kind: 'host', hostPath: hostPath!, mountPath: dest, readOnly });
          else {
            mounts.push({ kind: 'file', hostPath: normPath(src), mountPath: dest, readOnly, sizeBytes: kind.size, mode: file.mode ?? null, uid: kind.uid, gid: kind.gid });
            warnings.push({ container: cname, service: slug, level: 'warn', setting: 'files', message: `host file ${src} is copied into ${slug}'s config files at ${dest} (${fmtBytes(kind.size)}${file.mode ? `, mode ${file.mode}` : ''}${readOnly ? ', read-only' : ''}) while the container is stopped. Changes the app writes to that file inside the container won't survive a redeploy — edit it in the service's settings (Files) instead. The original file on ${where} is left untouched.` });
          }
          continue;
        }
        const folder: PlannedFolder = { key: `${cname}:${dest}`, kind: 'folder', container: cname, service: slug, hostPath: src, mountPath: dest, readOnly, choice: null, keep: { allowed: false, reason: null }, copy: { allowed: true, reason: null }, volumeName: null, sharedFrom: null, sizeBytes: null, files: null, freeBytes: null };
        // ── keep in place: a host folder in Servify (this machine only, under SERVIFY_HOST_MOUNTS)
        let hostPath: string | null = null;
        // On an added server: under the folders allowed for it under Servers, checked there (exists, no link outside).
        try {
          hostPath = checkHostPath(src, nodeId);
          if (nodeId !== LOCAL) await checkRemoteHostPath(d, hostPath, nodeId);
          folder.keep.allowed = true;
        } catch (e) {
          if (unreachable(e)) throw e;
          folder.keep.reason = keepFix((e as Error).message, nodeId, src);
        }
        // ── copy into a new volume: anywhere, but only real folders and never system paths
        const system = systemPathReason(src) ?? (nodeId === LOCAL && underDir(normPath(src), config.dataDir) ? "Servify's own data" : null);
        if (system) folder.copy = { allowed: false, reason: `${src} is ${system} — that is never copied` };
        else if (nodeId === LOCAL && !config.inContainer) {
          try {
            if (!statSync(src).isDirectory()) folder.copy = { allowed: false, reason: `${src} is a single file, not a folder — only folders can be copied into a volume` };
          } catch {
            /* the helper on that server decides (and says if it is missing) */
          }
        }
        const asked = askedChoice(input.folders, [folder.key, `${svcName}:${dest}`, `${slug}:${dest}`]);
        folder.choice = asked ?? (folder.keep.allowed ? 'keep' : folder.copy.allowed ? 'copy' : null);
        folders.push(folder);
        const what = `host folder ${src} → ${dest}`;
        if (!folder.choice) w('block', 'volumes', `${what}: it can't stay in place (${folder.keep.reason}) and can't be copied into a volume (${folder.copy.reason}).`);
        else if (folder.choice === 'keep' && !folder.keep.allowed) w('block', 'volumes', `${what}: it can't stay in place: ${folder.keep.reason}.${folder.copy.allowed ? ' Choose "Copy into a volume" instead.' : ''}`);
        else if (folder.choice === 'copy' && !folder.copy.allowed) w('block', 'volumes', `${what}: it can't be copied into a volume: ${folder.copy.reason}.${folder.keep.allowed ? ' Keep it in place instead.' : ''}`);
        else if (folder.choice === 'keep') {
          mounts.push({ kind: 'host', hostPath: hostPath!, mountPath: dest, readOnly });
          if (m.Propagation && !/^r?private$/.test(m.Propagation)) w('warn', 'volumes', `${src}: bind propagation "${m.Propagation}" isn't kept.`);
        } else {
          const pm: Extract<PlannedMount, { kind: 'copy' }> = { kind: 'copy', hostPath: normPath(src), mountPath: dest, readOnly, name: '', sizeBytes: null, files: null, sharedFrom: null };
          mounts.push(pm);
          copyMounts.push({ folder, mount: pm, slug });
        }
      } else if (m.Type === 'tmpfs') {
        // A tmpfs from a Compose long syntax / --mount: its size and mode are in HostConfig.Mounts.
        const spec = ((hc.Mounts ?? []) as any[]).find((x) => x.Type === 'tmpfs' && x.Target === dest);
        const o = spec?.TmpfsOptions ?? {};
        tmpfsFound.push({ path: dest, ...(o.SizeBytes ? { sizeMb: Math.max(1, Math.ceil(o.SizeBytes / 1048576)) } : {}), ...(o.Mode ? { mode: (o.Mode & 0o7777).toString(8).padStart(4, '0') } : {}) });
      } else {
        w('block', 'volumes', `a ${m.Type} mount at ${dest} isn't supported.`);
      }
    }
    for (const [dest, opts] of Object.entries((hc.Tmpfs ?? {}) as Record<string, string>)) {
      if (tmpfsFound.some((t) => t.path === dest)) continue;
      tmpfsFound.push(parseTmpfsOptions(dest, opts));
    }

    // ── hardening (hardening.ts): capabilities, no-new-privileges, read-only root, tmpfs — carried over as they were
    const sec = parseSecurityOpts(hc.SecurityOpt);
    const { value: hv, problems: hp } = normalizeHardening({ capAdd: hc.CapAdd ?? null, capDrop: hc.CapDrop ?? null, noNewPrivileges: sec.noNewPrivileges, readOnlyRootfs: hc.ReadonlyRootfs === true, tmpfs: tmpfsFound }, { strict: false });
    for (const p of hp) w('warn', 'hardening', `${p} — left out.`);
    const hardening = hardeningOf(hv);
    if (hardening.tmpfs?.length) {
      const planned = mounts.filter((x) => x.kind !== 'dropped' && x.kind !== 'intoVolume').map((x) => ({ mountPath: x.mountPath, hostPath: x.kind === 'host' ? x.hostPath : null }));
      hardening.tmpfs = hardening.tmpfs.filter((t) => {
        const why = tmpfsClash([t], planned) ?? mounts.filter((x) => x.kind === 'file').map((x) => mountClash(x.mountPath, [{ mountPath: t.path, tmpfs: true }])).find(Boolean) ?? null;
        if (why) w('warn', 'tmpfs', `${why} — the tmpfs at ${t.path} isn't kept.`);
        return !why;
      });
      if (!hardening.tmpfs.length) delete hardening.tmpfs;
    }
    if (hardening.readOnlyRootfs && mounts.some((x) => x.kind === 'file')) {
      // Copied host files become config files, which Docker can't place into a read-only root filesystem.
      delete hardening.readOnlyRootfs;
      w('warn', 'read_only', `its root filesystem was read-only, but its host files are copied into config files, which need a writable one — in Servify it is writable.${nodeId === LOCAL ? ' Keep the files in place instead to stay read-only.' : ''}`);
    }

    // ── names on the network
    const aliases = new Set<string>();
    const add = (a: string | undefined | null) => {
      const x = String(a ?? '').toLowerCase();
      if (x && x !== slug && ALIAS_RE.test(x) && !/^[0-9a-f]{12,64}$/.test(x)) aliases.add(x);
    };
    add(svcName);
    add(cname);
    for (const [net, n] of Object.entries((info.NetworkSettings?.Networks ?? {}) as Record<string, any>)) {
      for (const a of n?.Aliases ?? []) add(a);
      if (['bridge', 'host', 'none'].includes(net)) continue;
      let ni = networkCache.get(net);
      if (ni === undefined) {
        ni = await d.inspectNetwork(net).catch(() => null);
        networkCache.set(net, ni);
      }
      const others = Object.entries((ni?.Containers ?? {}) as Record<string, any>)
        .filter(([cid]) => !selected.has(cid))
        .map(([, c]) => String(c.Name ?? ''))
        .filter(Boolean);
      if (others.length) w('warn', 'networks', `it shares the network ${net} with ${others.slice(0, 4).join(', ')}${others.length > 4 ? ` and ${others.length - 4} more` : ''} — they reach it by name today and won't after the move (published ports keep working). Bring them in too, or point them at the published port.`);
    }
    const hostnameSet = info.Config?.Hostname && !info.Id.startsWith(info.Config.Hostname) ? String(info.Config.Hostname) : null;
    if (hostnameSet) {
      add(hostnameSet);
      w('warn', 'hostname', `its own hostname was ${hostnameSet}; inside Servify it is ${slug}-0 (others still reach it as ${hostnameSet}).`);
    }
    const deps = new Set(parseDependsOn(labels));
    for (const link of (hc.Links ?? []) as string[]) {
      const [target, alias] = link.split(':');
      const tName = target.replace(/^\//, '');
      deps.add(tName);
      const aliasName = alias?.split('/').pop();
      const tInfo = infos.find((i) => nameOf(i) === tName || i.Config?.Labels?.['com.docker.compose.service'] === tName);
      if (!tInfo) w('warn', 'links', `link to ${tName} is lost (it isn't part of this move).`);
      else if (aliasName && aliasName !== tName) w('warn', 'links', `link alias ${aliasName} → ${tName}: ${tName} also answers to ${aliasName} in Servify.`);
    }

    // ── settings Servify doesn't carry
    if (hc.Privileged) w('warn', 'privileged', 'runs without privileged mode in Servify — if it needs it (hardware, kernel features), it fails its start and everything rolls back.');
    if (hc.Devices?.length) w('warn', 'devices', `devices (${hc.Devices.map((x: any) => x.PathOnHost).join(', ')}) aren't passed through.`);
    if (hc.DeviceRequests?.length) w('warn', 'gpus', 'GPU access (--gpus) isn\'t passed through.');
    if (/^(host|container:)/.test(hc.PidMode ?? '')) w('warn', 'pid', `PID namespace "${hc.PidMode}" isn't shared.`);
    if (/^(host|container:)/.test(hc.IpcMode ?? '')) w('warn', 'ipc', `IPC namespace "${hc.IpcMode}" isn't shared.`);
    if (hc.Dns?.length || hc.DnsSearch?.length || hc.DnsOptions?.length) w('warn', 'dns', 'custom DNS servers/search domains aren\'t kept — it uses Docker\'s resolver on the project network.');
    if (hc.ExtraHosts?.length) w('warn', 'extra_hosts', `extra /etc/hosts entries (${hc.ExtraHosts.slice(0, 3).join(', ')}) aren't kept.`);
    if (hc.Sysctls && Object.keys(hc.Sysctls).length) w('warn', 'sysctls', `sysctls (${Object.keys(hc.Sysctls).join(', ')}) aren't set.`);
    if (hc.Ulimits?.length) w('warn', 'ulimits', `ulimits (${hc.Ulimits.map((u: any) => u.Name).join(', ')}) aren't set — Docker's defaults apply.`);
    if (sec.other.length) w('warn', 'security_opt', `security options (${sec.other.join(', ')}) aren't kept — Docker's default profiles apply (no-new-privileges is kept).`);
    if (hc.LogConfig?.Type && !['json-file', 'local'].includes(hc.LogConfig.Type)) w('warn', 'logging', `logs went to the "${hc.LogConfig.Type}" driver; in Servify they are kept by Servify (and Docker's json-file).`);
    if (hc.Runtime && hc.Runtime !== 'runc') w('warn', 'runtime', `the "${hc.Runtime}" runtime isn't kept.`);
    if (hc.GroupAdd?.length) w('warn', 'group_add', `extra groups (${hc.GroupAdd.join(', ')}) aren't added.`);
    if (hc.UsernsMode) w('warn', 'userns', `user namespace "${hc.UsernsMode}" isn't kept.`);
    if (hc.PidsLimit && hc.PidsLimit > 0) w('warn', 'pids_limit', 'its process limit isn\'t kept.');
    if (hc.CpuShares || hc.CpuQuota || hc.CpusetCpus || hc.MemoryReservation || hc.MemorySwap > 0) w('warn', 'resources', 'CPU shares/quota/pinning and memory reservations aren\'t kept (only a CPU and memory limit).');
    if (info.Config?.StopSignal && info.Config.StopSignal !== (img.StopSignal ?? info.Config.StopSignal)) w('warn', 'stop_signal', `its stop signal ${info.Config.StopSignal} isn't kept.`);
    if (info.Config?.Tty || info.Config?.OpenStdin) w('warn', 'tty', 'tty/stdin_open aren\'t kept.');
    if (Object.keys(labels).some((k) => k.startsWith('traefik.') || k.startsWith('caddy'))) w('warn', 'labels', 'its reverse-proxy labels (Traefik/Caddy) aren\'t copied — a proxy that finds containers by label won\'t find it; its published port stays the same.');
    if (hc.Init === false) {
      /* Servify always runs an init process: harmless */
    }

    const restartPolicy = { Name: hc.RestartPolicy?.Name || 'no', ...(hc.RestartPolicy?.MaximumRetryCount ? { MaximumRetryCount: hc.RestartPolicy.MaximumRetryCount } : {}) };
    if (!running) w('warn', 'state', 'it isn\'t running now — Servify sets it up but doesn\'t start it; deploy it when you want it.');
    const skip = input.skipBackup === true || (Array.isArray(input.skipBackup) && (input.skipBackup.includes(slug) || input.skipBackup.includes(cname)));
    services.push({
      containerId: info.Id,
      container: cname,
      name: svcName,
      slug,
      running,
      image: { ref, id: info.Image, tagCurrent, pin },
      icon: iconForImage(ref) ?? 'box',
      entrypoint,
      cmd,
      user,
      workdir,
      env: Object.keys(env).map((key) => ({ key, secret: SECRET_RE.test(key) })),
      protocol,
      port,
      ports,
      health,
      dockerHealth,
      mounts,
      aliases: [...aliases],
      dependsOn: [...deps],
      resources: { cpus: hc.NanoCpus ? hc.NanoCpus / 1e9 : null, memoryMb: hc.Memory ? Math.max(16, Math.round(hc.Memory / 1048576)) : null },
      hardening,
      restartPolicy,
      stopTimeout: Math.max(30, Number(info.Config?.StopTimeout ?? 0) || 0),
      order: 0,
      backup: !skip && mounts.some((m) => m.kind === 'volume' && !m.sharedFrom),
    });
  }

  const copy = await planCopies(d, nodeId, project, services, folders, copyMounts, warnings);
  // Copied files become config files: the per-service total applies.
  let fileCount = 0;
  let fileBytes = 0;
  for (const s of services) {
    const fs = s.mounts.filter((m): m is Extract<PlannedMount, { kind: 'file' }> => m.kind === 'file');
    const total = fs.reduce((n, m) => n + (m.sizeBytes ?? 0), 0);
    const intoVol = s.mounts.filter((m): m is Extract<PlannedMount, { kind: 'intoVolume' }> => m.kind === 'intoVolume');
    fileCount += fs.length + intoVol.length;
    fileBytes += total + intoVol.reduce((n, m) => n + (m.sizeBytes ?? 0), 0);
    if (total > FILES_TOTAL_MAX) warnings.push({ container: s.container, service: s.slug, level: 'block', setting: 'files', message: `the host files copied for ${s.slug} add up to ${fmtBytes(total)} — a service's config files can be at most ${fmtBytes(FILES_TOTAL_MAX)} together. Keep some in place.` });
  }

  // Dependencies → names of planned services; unknown ones are only noted.
  const bySlugOrName = (n: string) => services.find((s) => s.name === n || s.slug === n || s.container === n);
  for (const s of services) {
    const known: string[] = [];
    for (const dep of s.dependsOn) {
      const t = bySlugOrName(dep);
      if (t && t !== s) known.push(t.slug);
      else if (!t) warnings.push({ container: s.container, service: s.slug, level: 'warn', setting: 'depends_on', message: `depends on ${dep}, which isn't part of this move.` });
    }
    s.dependsOn = [...new Set(known)];
  }
  const depth = new Map<string, number>();
  const visit = (slug: string, seen: Set<string>): number => {
    if (depth.has(slug)) return depth.get(slug)!;
    if (seen.has(slug)) return 0;
    seen.add(slug);
    const s = services.find((x) => x.slug === slug)!;
    const v = s.dependsOn.length ? 1 + Math.max(...s.dependsOn.map((x) => visit(x, seen))) : 0;
    depth.set(slug, v);
    return v;
  };
  for (const s of services) s.order = visit(s.slug, new Set());
  services.sort((a, b) => a.order - b.order || a.slug.localeCompare(b.slug));

  const dest = destinationById('local');
  const anyBackup = services.some((s) => s.backup);
  const remote = nodeId === LOCAL ? null : nodeName(nodeId);
  const plan: MigrationPlan = {
    server: serverRef(nodeId),
    project,
    group,
    services,
    warnings,
    blocked: warnings.some((w) => w.level === 'block'),
    backups: { destination: dest?.name ?? 'this machine', where: anyBackup && dest?.path ? join(dest.path, project.slug) : null, from: anyBackup ? remote : null },
    folders,
    copy,
    copyFiles: fileCount ? { files: fileCount, bytes: fileBytes } : null,
    steps: [
      `Pin the exact image each container runs under servify-migrate/…:pre-migration${remote ? ` on ${remote}` : ''} (nothing is pulled)`,
      `Stop the old containers${remote ? ` on ${remote}` : ''} and set their restart policy to "no" (remembered for a rollback)`,
      `${project.isNew ? `Create the project ${project.name}` : `Add the services to ${project.name}`}${remote ? `, running on ${remote},` : ''} and take the volumes over in place (no copy)`,
      anyBackup ? `Back up the volumes while nothing runs (${remote ? `streamed from ${remote} to ` : 'to '}${dest?.name ?? 'this machine'})` : 'No volume backups (none to take, or skipped)',
      ...(copy
        ? [`Copy ${copy.folders === 1 ? 'the host folder' : `${copy.folders} host folders`} (${fmtBytes(copy.bytes)}) into new volumes${remote ? ` on ${remote}` : ''} while nothing runs, check each copy (file count and bytes) and mount it at the same path — the copies aren't backed up: the original folders stay untouched`]
        : []),
      ...(fileCount
        ? [`Copy ${fileCount === 1 ? 'the host file' : `${fileCount} host files`} (${fmtBytes(fileBytes)}) into the services' config files while nothing runs, with their mode, owner and read-only flag — Servify places them at the same path on every start; the original files stay untouched`]
        : []),
      'Start the services in dependency order and wait until each is healthy',
      `If anything fails: remove the new services (data untouched${fileCount ? ', their config files with them' : ''}), release the volumes${copy ? ', delete the copied volumes (the folders stay untouched)' : ''} and start the old containers again`,
      ...(remote ? [`If ${remote} goes offline on the way: nothing is deleted — Servify waits for it, and puts things back once it is reachable`] : []),
    ],
  };
  return { plan, env: envs };
}

/** The dry run. `reveal`: false hides secret-looking values in commands (for tokens). */
export async function planMigration(input: PlanInput, opts: { reveal?: boolean } = {}): Promise<MigrationPlan> {
  const { plan } = await buildPlan(input);
  if (!opts.reveal) for (const s of plan.services) Object.assign(s, { cmd: redactArgv(s.cmd), entrypoint: redactArgv(s.entrypoint) });
  return plan;
}

// ───────────────────────────── the operation ─────────────────────────────

type StepKey = 'check' | 'pin' | 'stop' | 'create' | 'backup' | 'copy' | 'start' | 'verify' | 'rollback';
type Step = { key: StepKey; label: string; status: 'pending' | 'running' | 'done' | 'failed' | 'skipped'; detail: string | null };
export type MigrationRecord = {
  id: string;
  status: 'running' | 'rolling-back' | 'done' | 'rolled-back' | 'failed';
  actor: Actor;
  createdAt: number;
  finishedAt: number | null;
  input: { containers: string[]; project: string | null; name: string | null; skipBackup: string[] | boolean; folders?: Record<string, FolderChoice> };
  /** The server the containers run on (absent in records from before added servers were supported = this machine). */
  nodeId?: string | null;
  serverName?: string;
  /** The server was unreachable when the run ended: the rollback finishes by itself once it reconnects. */
  resumeWhenOnline?: boolean;
  projectId: string | null;
  projectName: string;
  projectSlug: string | null;
  newProject: boolean;
  group: MigrationPlan['group'];
  containers: { id: string; name: string; service: string; wasRunning: boolean; restartPolicy: { Name: string; MaximumRetryCount?: number }; policyChanged: boolean; stopped: boolean; removed: boolean; order: number }[];
  services: { id: string; slug: string; containerId: string; started: boolean }[];
  volumes: { id: string; dockerName: string; service: string }[];
  backups: { service: string; backupId: string | null; destination: string; where: string | null; sizeBytes: number | null; reused: boolean }[];
  /** Host folders copied into new Servify volumes (created by this run: deleted on a rollback; the folders are never touched). */
  copies?: CopyRecord[];
  /** Host files copied into config files of the new services (path, size and mode only — never the content). */
  fileCopies?: FileCopyRecord[];
  steps: Step[];
  log: string[];
  committed: boolean;
  /** container id → the servify-migrate/… tag pinned for it. */
  pins?: Record<string, string>;
  error: string | null;
  rollbackProblems: string[];
  /** Test-only (SERVIFY_TEST_HOOKS=1): make this service's new container exit, to exercise the rollback. */
  testFail?: string | null;
  /** Test-only (SERVIFY_TEST_HOOKS=1): wait this long after starting the services, to restart Servify mid-way. */
  testPauseMs?: number | null;
  /** Where that pause is: after the services started (default), right after they were created (before the commit point) or inside the first folder copy. */
  testPauseAt?: 'created' | 'copying' | 'started' | null;
};
export type FileCopyRecord = { key: string; service: string; hostPath: string; mountPath: string; readOnly: boolean; status: 'pending' | 'done'; sizeBytes: number | null; detail: string | null };
export type CopyRecord = {
  key: string;
  service: string;
  hostPath: string;
  mountPath: string;
  readOnly: boolean;
  /** The service whose copy of the same folder this one shares (no volume of its own). */
  sharedFrom: string | null;
  name: string;
  volumeId: string | null;
  dockerName: string | null;
  status: 'pending' | 'creating' | 'copying' | 'verifying' | 'done' | 'deleted';
  sizeBytes: number | null;
  files: number | null;
  copiedBytes: number | null;
  detail: string | null;
};

const STEPS: [StepKey, string][] = [
  ['check', 'Check the containers again'],
  ['pin', 'Pin the running images'],
  ['stop', 'Stop the old containers'],
  ['create', 'Create the services and take over the volumes'],
  ['backup', 'Back up the volumes'],
  ['copy', 'Copy host folders and files into Servify'],
  ['start', 'Start the services and wait until healthy'],
  ['verify', 'Check they keep running'],
];

function loadAll(): MigrationRecord[] {
  try {
    return JSON.parse(kv.get(KV_KEY) ?? '[]');
  } catch {
    return [];
  }
}
function save(rec: MigrationRecord) {
  const all = loadAll().filter((r) => r.id !== rec.id);
  all.unshift(rec);
  kv.set(KV_KEY, JSON.stringify(all.slice(0, 30)));
}
let active: string | null = null;

export function listMigrations() {
  return loadAll();
}
export function getMigration(mid: string) {
  const r = loadAll().find((x) => x.id === mid);
  if (!r) throw new HttpError(404, 'migration run not found');
  return r;
}

function logLine(rec: MigrationRecord, line: string) {
  rec.log.push(`${new Date().toISOString().slice(11, 19)} ${line}`);
  if (rec.log.length > 300) rec.log.splice(0, rec.log.length - 300);
  console.log(`[migrate ${rec.id.slice(-6)}] ${line}`);
  save(rec);
}
function setStep(rec: MigrationRecord, key: StepKey, status: Step['status'], detail?: string | null) {
  let s = rec.steps.find((x) => x.key === key);
  if (!s) {
    s = { key, label: key === 'rollback' ? 'Roll back' : key, status, detail: null };
    rec.steps.push(s);
  }
  s.status = status;
  if (detail !== undefined) s.detail = detail;
  save(rec);
}

const recNode = (rec: MigrationRecord) => rec.nodeId || LOCAL;

/**
 * A Docker call on the run's server. If the server drops, wait for it (up to OFFLINE_WAIT_SEC) and try again — the
 * calls used this way (tag, restart policy, stop, start, inspect) are safe to repeat.
 */
async function onServer<T>(rec: MigrationRecord, what: string, fn: (d: DockerClient) => Promise<T>): Promise<T> {
  const node = recNode(rec);
  for (let tries = 0; ; tries++) {
    try {
      return await fn(dockerFor(node));
    } catch (e) {
      if (node === LOCAL || !unreachable(e) || tries >= 3) throw e;
      if (!isOnline(node)) {
        logLine(rec, `! ${nodeName(node)} is offline (${what}) — waiting up to ${OFFLINE_WAIT_SEC} s for it to reconnect`);
        if (!(await waitOnline(node, OFFLINE_WAIT_SEC * 1000))) throw new Error(`${nodeName(node)} went offline and didn't come back within ${OFFLINE_WAIT_SEC} s (${what})`);
        logLine(rec, `${nodeName(node)} is back — carrying on`);
      } else await sleep(2000);
    }
  }
}

/** Start a migration (owner only — host folders and published ports). Returns at once; progress is in the record. */
export async function startMigration(actor: Actor, input: PlanInput & { testFail?: string; testPauseMs?: number; testPauseAt?: 'created' | 'copying' | 'started' }) {
  if (actor.type !== 'user') throw new HttpError(403, 'Bringing containers into Servify can only be done by the owner in the dashboard, not with an agent token');
  if (active) throw new HttpError(409, 'another "bring in" is running — wait for it to finish');
  const { plan } = await buildPlan(input);
  if (plan.blocked) throw new HttpError(409, `can't bring these in yet: ${plan.warnings.filter((w) => w.level === 'block').map((w) => `${w.container}: ${w.message}`).join(' ')}`);
  const hooks = process.env.SERVIFY_TEST_HOOKS === '1';
  const rec: MigrationRecord = {
    id: id('mig'),
    status: 'running',
    actor: { type: actor.type, name: actor.name },
    createdAt: Date.now(),
    finishedAt: null,
    // The resolved choice per folder (defaults included), so the check after the stop can't flip one.
    input: { containers: plan.services.map((s) => s.containerId), project: plan.project.id, name: plan.project.isNew ? plan.project.name : null, skipBackup: input.skipBackup ?? false, folders: Object.fromEntries(plan.folders.filter((f) => f.choice).map((f) => [f.key, f.choice!])) },
    nodeId: plan.server.id,
    serverName: plan.server.name,
    projectId: plan.project.id,
    projectName: plan.project.name,
    projectSlug: plan.project.isNew ? null : plan.project.slug,
    newProject: plan.project.isNew,
    group: plan.group,
    containers: plan.services.map((s) => ({ id: s.containerId, name: s.container, service: s.slug, wasRunning: s.running, restartPolicy: s.restartPolicy, policyChanged: false, stopped: false, removed: false, order: s.order })),
    services: [],
    volumes: [],
    backups: [],
    steps: STEPS.map(([key, label]) => ({ key, label, status: 'pending', detail: null })),
    log: [],
    committed: false,
    error: null,
    rollbackProblems: [],
    ...(hooks && input.testFail ? { testFail: input.testFail } : {}),
    ...(hooks && input.testPauseMs ? { testPauseMs: Math.min(120_000, input.testPauseMs), testPauseAt: input.testPauseAt === 'created' || input.testPauseAt === 'copying' ? input.testPauseAt : 'started' } : {}),
  };
  save(rec);
  recordActivity(actor, 'migration.started', `Bringing ${plan.services.length} container${plan.services.length === 1 ? '' : 's'}${plan.server.id === LOCAL ? '' : ` on ${plan.server.name}`} into ${plan.project.name}`, plan.project.id);
  active = rec.id;
  void run(rec).finally(() => {
    if (active === rec.id) active = null;
  });
  return rec;
}

async function waitDeployment(depId: string, timeoutMs: number): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const dep = deploymentsTable.get(depId);
    if (!dep) throw new Error('the deployment disappeared');
    if (dep.status === 'active') return;
    if (dep.status === 'failed' || dep.status === 'cancelled' || dep.status === 'removed') throw new Error(dep.error || `the deploy ${dep.status}`);
    await sleep(1000);
  }
  throw new Error(`not healthy after ${Math.round(timeoutMs / 1000)} s`);
}

/** The image's own Docker health check, when it has one: wait for "healthy". */
async function waitDockerHealth(rec: MigrationRecord, serviceId: string, timeoutMs: number): Promise<string | null> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const r = replicasOf(serviceId).find((x) => x.dockerState === 'running');
    if (!r) return 'its container is not running';
    const info = await onServer(rec, 'reading its health', (d) => d.inspectContainer(r.containerId)).catch((e) => {
      if (unreachable(e)) throw e;
      return null;
    });
    const h = info?.State?.Health?.Status;
    if (!h || h === 'healthy') return null;
    if (h === 'unhealthy') return `Docker reports it unhealthy (${String(info.State.Health.Log?.at(-1)?.Output ?? '').trim().slice(0, 160)})`;
    await sleep(2000);
  }
  return `its Docker health check didn't pass within ${Math.round(timeoutMs / 1000)} s`;
}

async function verify(rec: MigrationRecord) {
  setStep(rec, 'verify', 'running', null);
  const node = recNode(rec);
  // Replica states of an offline server say nothing: wait for it first.
  if (!(await waitOnline(node, OFFLINE_WAIT_SEC * 1000))) throw new Error(`${nodeName(node)} is offline — can't check that the services run`);
  await sleep(5000);
  const check = () => {
    const problems: string[] = [];
    for (const s of rec.services.filter((x) => x.started)) {
      const svc = servicesTable.get(s.id);
      const up = replicasOf(s.id).some((r) => r.dockerState === 'running');
      if (!svc || !up || ['crashed', 'failed'].includes(svc.status)) problems.push(`${s.slug} isn't running (${svc?.status ?? 'gone'})`);
    }
    return problems;
  };
  let problems = check();
  // A server that just (re)connected: its containers are adopted a few seconds after the agent is back.
  for (const end = Date.now() + 60_000; problems.length && node !== LOCAL && Date.now() < end; problems = check()) await sleep(3000);
  if (problems.length) throw new Error(problems.join('; '));
  setStep(rec, 'verify', 'done', `${rec.services.filter((x) => x.started).length} running`);
}

async function run(rec: MigrationRecord) {
  const actor = rec.actor;
  const node = recNode(rec);
  const ops = await import('./ops.ts');
  try {
    // ── check: the plan again, from the containers as they are now
    setStep(rec, 'check', 'running');
    const { plan, env } = await buildPlan({ containers: rec.input.containers, project: rec.input.project ?? undefined, name: rec.input.name ?? undefined, skipBackup: rec.input.skipBackup, server: node, folders: rec.input.folders ?? null }, { exceptMigration: rec.id });
    if (plan.blocked) throw new Error(plan.warnings.filter((w) => w.level === 'block').map((w) => `${w.container}: ${w.message}`).join(' '));
    setStep(rec, 'check', 'done', `${plan.services.length} container${plan.services.length === 1 ? '' : 's'}, ${plan.warnings.length} note${plan.warnings.length === 1 ? '' : 's'}`);

    // ── pin
    setStep(rec, 'pin', 'running');
    for (const s of plan.services) {
      await onServer(rec, 'pinning the images', (d) => d.tagImage(s.image.id, s.image.pin));
      rec.pins = { ...rec.pins, [s.containerId]: s.image.pin };
      logLine(rec, `Pinned ${s.container}'s image (${s.image.ref}) as ${s.image.pin}`);
    }
    setStep(rec, 'pin', 'done', plan.services.map((s) => s.image.pin).join(', '));

    // ── stop (dependents first), restart policy → no first so nothing brings them back
    setStep(rec, 'stop', 'running');
    for (const s of [...plan.services].reverse()) {
      const c = rec.containers.find((x) => x.id === s.containerId)!;
      // Marked before the call: if the answer is lost (a dropped server), the rollback restores it anyway.
      c.policyChanged = true;
      save(rec);
      await onServer(rec, `setting ${c.name}'s restart policy`, (d) => d.setRestartPolicy(c.id, { Name: 'no' }));
      if (s.running) {
        logLine(rec, `Stopping ${c.name} (up to ${s.stopTimeout} s)`);
        await onServer(rec, `stopping ${c.name}`, (d) => d.stopContainer(c.id, s.stopTimeout));
      }
      c.stopped = true;
      save(rec);
    }
    setStep(rec, 'stop', 'done', `${plan.services.filter((s) => s.running).length} stopped, restart policies set to "no"`);

    // ── create
    setStep(rec, 'create', 'running');
    let projectId = rec.projectId;
    if (!projectId) {
      const p = ops.createProject(actor, { name: plan.project.name });
      projectId = p.id;
      rec.projectId = p.id;
      rec.projectSlug = p.slug;
      rec.projectName = p.name;
      save(rec);
      logLine(rec, `Created the project ${p.name}`);
    }
    const ignore = rec.containers.map((c) => c.id);
    for (const [i, s] of plan.services.entries()) {
      const r = await ops.createService(actor, projectId, { name: s.slug, image: s.image.pin, protocol: s.protocol, ...(s.port ? { port: s.port } : {}), env: env.get(s.containerId) ?? {}, deploy: false, ...(node !== LOCAL ? { server: node } : {}), x: s.order * 320, y: i * 200 });
      const sid = r.service.id as string;
      rec.services.push({ id: sid, slug: r.service.slug, containerId: s.containerId, started: false });
      save(rec);
      const svc = servicesTable.get(sid)!;
      Object.assign(svc, {
        icon: s.icon || svc.icon,
        aliases: s.aliases.filter((a) => a !== svc.slug),
        publicTcpPort: null,
        publicHttp: false,
        imageAutoUpdate: false,
        secretKeys: Object.keys(env.get(s.containerId) ?? {}).filter((k) => SECRET_RE.test(k)),
        cmd: s.cmd,
        entrypoint: s.entrypoint,
        user: s.user,
        workdir: s.workdir,
        // Owner only (startMigration), so extra capabilities come along as the container had them.
        ...hardeningOf(s.hardening ?? {}),
        resources: s.resources,
        healthcheck: { ...svc.healthcheck, path: null, graceSec: GRACE_SEC },
        updatedAt: Date.now(),
      });
      if (rec.testFail && (s.slug === rec.testFail || s.container === rec.testFail)) {
        svc.entrypoint = ['/bin/sh', '-c', 'echo "test: failing on purpose (SERVIFY_TEST_HOOKS)"; exit 3'];
        svc.cmd = null;
        logLine(rec, `Test hook: ${s.slug} will fail its start`);
      }
      servicesTable.put(svc);
      const hostMounts = s.mounts.filter((m): m is Extract<PlannedMount, { kind: 'host' }> => m.kind === 'host');
      const patch: Record<string, unknown> = {};
      if (hostMounts.length) patch.volumes = hostMounts.map((m) => ({ name: (m.hostPath.split('/').pop() || 'host').replace(/[^a-zA-Z0-9_.-]/g, '-'), mountPath: m.mountPath, hostPath: m.hostPath, ...(m.readOnly ? { readOnly: true } : {}) }) satisfies Volume);
      if (s.ports.length) patch.ports = s.ports;
      if (Object.keys(patch).length) await ops.updateService(actor, sid, patch as any, { quiet: true });
      for (const m of s.mounts) {
        if (m.kind !== 'volume' || m.sharedFrom) continue;
        let name = m.name;
        for (let n = 2; volumesTable.all('WHERE project_id = ?', projectId).some((v) => v.name === name); n++) name = `${m.name.slice(0, 44)}-${n}`;
        const res: any = await adoptVolume(actor, projectId, { dockerName: m.dockerName, serviceId: sid, mountPath: m.mountPath, name }, { ignoreStopped: ignore });
        const vid = res?.volume?.id ?? res?.id;
        rec.volumes.push({ id: vid, dockerName: m.dockerName, service: s.slug });
        save(rec);
        logLine(rec, `Took over the volume ${m.dockerName} for ${s.slug} at ${m.mountPath}`);
      }
      logLine(rec, `Created ${s.slug}${s.ports.length ? ` (ports ${s.ports.map((p) => `${p.host}/${p.protocol}`).join(', ')})` : ''}`);
    }
    // Shares: a volume several containers used — mounted from the service that owns it.
    for (const s of plan.services) {
      for (const m of s.mounts) {
        if (m.kind !== 'volume' || !m.sharedFrom) continue;
        const v = rec.volumes.find((x) => x.dockerName === m.dockerName);
        const sid = rec.services.find((x) => x.containerId === s.containerId)!.id;
        if (v) {
          await shareVolume(actor, v.id, sid, m.mountPath, { writable: !m.readOnly });
          logLine(rec, `${s.slug} shares ${m.dockerName} (${m.readOnly ? 'read-only' : 'read and write'}) at ${m.mountPath}`);
        }
      }
    }
    if (rec.testPauseMs && rec.testPauseAt === 'created') {
      logLine(rec, `Test hook: pausing ${rec.testPauseMs} ms after creating the services`);
      await sleep(rec.testPauseMs);
    }
    setStep(rec, 'create', 'done', `${rec.services.length} service${rec.services.length === 1 ? '' : 's'}, ${rec.volumes.length} volume${rec.volumes.length === 1 ? '' : 's'} taken over`);

    // ── backup (nothing runs: the files are consistent)
    const toBackUp = plan.services.filter((s) => s.backup);
    const copiesNote = plan.copy ? ' — copied folders aren’t backed up: the originals stay untouched' : '';
    if (!toBackUp.length) setStep(rec, 'backup', 'skipped', `${rec.input.skipBackup ? 'skipped as asked' : 'no volumes to back up'}${copiesNote}`);
    else {
      setStep(rec, 'backup', 'running');
      for (const s of toBackUp) {
        const sid = rec.services.find((x) => x.containerId === s.containerId)!.id;
        logLine(rec, `Backing up ${s.slug}'s volumes`);
        const out = await ensureSafetyBackup(servicesTable.get(sid)!, { purpose: 'switch', actor, what: `bringing ${s.container} into Servify`, log: (l) => logLine(rec, l.replace(/^[▸✓!] /, '')) });
        const b = out.backup;
        const dest = b ? destinationById(b.destinationId) : null;
        rec.backups.push({ service: s.slug, backupId: b?.id ?? null, destination: b?.destinationName ?? '—', where: b?.key ? (dest?.type === 'local' && dest.path ? join(dest.path, b.key) : b.key) : null, sizeBytes: b?.sizeBytes ?? null, reused: out.status === 'reused' });
        save(rec);
      }
      setStep(rec, 'backup', 'done', rec.backups.map((b) => `${b.service}: ${b.where ?? b.destination}`).join('; ') + copiesNote);
    }

    // ── copy host folders into new volumes (after the backup: the untouched folders are their way back)
    await copyFolders(rec, plan, projectId);
    await copyFiles(rec, plan);

    // ── start in dependency order, each healthy before the next
    setStep(rec, 'start', 'running');
    for (const s of plan.services) {
      if (!s.running) {
        logLine(rec, `${s.slug} wasn't running before — left stopped`);
        continue;
      }
      const entry = rec.services.find((x) => x.containerId === s.containerId)!;
      logLine(rec, `Starting ${s.slug}…`);
      const dep = ops.deployService(actor, entry.id, 'manual');
      entry.started = true;
      save(rec);
      try {
        await waitDeployment(dep.id, (GRACE_SEC + 240) * 1000);
      } catch (e) {
        throw new Error(`${s.slug} didn't start healthy: ${(e as Error).message}`);
      }
      if (s.dockerHealth) {
        const bad = await waitDockerHealth(rec, entry.id, GRACE_SEC * 1000);
        if (bad) throw new Error(`${s.slug}: ${bad}`);
      }
      logLine(rec, `${s.slug} is healthy`);
    }
    setStep(rec, 'start', 'done', `${rec.services.filter((x) => x.started).length} started`);
    if (rec.testPauseMs && (rec.testPauseAt ?? 'started') === 'started') {
      logLine(rec, `Test hook: pausing ${rec.testPauseMs} ms before the final check`);
      await sleep(rec.testPauseMs);
    }
    await verify(rec);
    finish(rec);
  } catch (e) {
    rec.error = (e as Error).message.slice(0, 1500);
    const cur = rec.steps.find((s) => s.status === 'running');
    if (cur) cur.status = 'failed';
    logLine(rec, `✗ ${rec.error}`);
    await rollback(rec);
  }
}

/** The last lines a helper printed (stdout and stderr, demultiplexed). */
async function tailLogs(d: DockerClient, cid: string): Promise<string> {
  try {
    const res = await d.logs(cid, { tail: 20, timestamps: false });
    let buf = Buffer.alloc(0);
    for await (const ch of res) buf = Buffer.concat([buf, ch as Buffer]);
    const out: Buffer[] = [];
    for (let i = 0; i + 8 <= buf.length; ) {
      const n = buf.readUInt32BE(i + 4);
      out.push(buf.subarray(i + 8, i + 8 + n));
      i += 8 + n;
    }
    return Buffer.concat(out).toString('utf8').trim().slice(-400);
  } catch {
    return '';
  }
}

/** Every host folder chosen for copying: a new Servify volume on the run's server, filled, checked and mounted. */
async function copyFolders(rec: MigrationRecord, plan: MigrationPlan, projectId: string) {
  const items = plan.services.flatMap((s) => s.mounts.flatMap((m) => (m.kind === 'copy' ? [{ s, m }] : [])));
  if (!items.length) return setStep(rec, 'copy', 'skipped', 'no host folders to copy');
  rec.copies = items.map(({ s, m }) => ({ key: `${s.container}:${m.mountPath}`, service: s.slug, hostPath: m.hostPath, mountPath: m.mountPath, readOnly: m.readOnly, sharedFrom: m.sharedFrom, name: m.name, volumeId: null, dockerName: null, status: 'pending', sizeBytes: m.sizeBytes, files: m.files, copiedBytes: null, detail: null }));
  save(rec);
  const owners = rec.copies.filter((c) => !c.sharedFrom);
  setStep(rec, 'copy', 'running', `0 of ${owners.length} folder${owners.length === 1 ? '' : 's'} copied`);
  const sidOf = (i: number) => rec.services.find((x) => x.containerId === items[i].s.containerId)!.id;
  let n = 0;
  for (const [i, c] of rec.copies.entries()) {
    if (c.sharedFrom) continue;
    let name = c.name;
    for (let k = 2; volumesTable.all('WHERE project_id = ?', projectId).some((v) => v.name === name); k++) name = `${c.name.slice(0, 44)}-${k}`;
    c.name = name;
    c.status = 'creating';
    save(rec); // the intent first: a rollback also finds a volume created just before a restart (see copyVolumesOf)
    const sid = sidOf(i);
    const res: any = await createVolume(rec.actor, projectId, { name, serviceId: sid, mountPath: c.mountPath });
    const v = res?.volume ?? res;
    c.volumeId = v.id;
    c.dockerName = v.dockerName;
    save(rec);
    if (c.readOnly) {
      const svc = servicesTable.get(sid)!;
      svc.volumes = svc.volumes.map((x) => (x.volumeId === v.id ? { ...x, readOnly: true } : x));
      servicesTable.put(svc);
    }
    logLine(rec, `Created the volume ${name} for ${c.service} at ${c.mountPath}${c.readOnly ? ' (read-only)' : ''}`);
    await copyInto(rec, c, `${++n} of ${owners.length}`, n === 1);
  }
  for (const [i, c] of rec.copies.entries()) {
    if (!c.sharedFrom) continue;
    const owner = owners.find((o) => o.hostPath === c.hostPath && o.volumeId);
    if (!owner) throw new Error(`the copy of ${c.hostPath} for ${c.service} is missing`);
    await shareVolume(rec.actor, owner.volumeId!, sidOf(i), c.mountPath, { writable: !c.readOnly });
    c.status = 'done';
    c.detail = `shares ${owner.name} (${c.readOnly ? 'read-only' : 'read and write'})`;
    logLine(rec, `${c.service} shares the copy ${owner.name} at ${c.mountPath}`);
  }
  setStep(rec, 'copy', 'done', owners.map((c) => `${c.hostPath} → ${c.name} (${(c.files ?? 0).toLocaleString('en')} entries, ${fmtBytes(c.sizeBytes)})`).join('; '));
}

/**
 * Host files written into a volume of their own container (they sat inside that volume's mount, which the move took
 * over): a helper on the run's server with the file read-only and the volume mounted copies it to the same place, with
 * its mode and owner. A file already there is kept next to it as <name>.before-servify. The original is untouched.
 */
async function copyIntoVolumes(rec: MigrationRecord, plan: MigrationPlan) {
  const items = plan.services.flatMap((s) => s.mounts.flatMap((m) => (m.kind === 'intoVolume' ? [{ s, m }] : [])));
  for (const [i, { s, m }] of items.entries()) {
    setStep(rec, 'copy', 'running', `Writing ${m.hostPath} into the volume at ${m.volumePath}`);
    const script = 'set -e; f="/vol/$1"; mkdir -p "$(dirname "$f")"; if [ -e "$f" ] && [ ! -e "$f.before-servify" ]; then cp -a "$f" "$f.before-servify"; fi; cp -p /from "$f"; [ -z "$2" ] || chown "$2" "$f"; [ -z "$3" ] || chmod "$3" "$f"; stat -c "%s %a %u:%g" "$f"';
    const out = await onServer(rec, `writing ${m.hostPath} into ${m.volumePath}`, (d) =>
      withHelper(d, `svf-migvol-${rec.id.slice(-6)}-${i}`, [bindRo(m.hostPath), { Type: 'volume', Source: m.dockerName, Target: '/vol' }], { [COPY_LABEL]: rec.id }, async (cid) => {
        const r = await d.execCapture(cid, ['sh', '-c', script, 'write', m.relPath, m.uid !== null && m.gid !== null ? `${m.uid}:${m.gid}` : '', m.mode ?? ''], { timeoutMs: 120_000 });
        if (r.exitCode !== 0) throw new Error(`could not write ${m.relPath} into the volume: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
        return r.stdout.trim();
      }),
    );
    logLine(rec, `Wrote ${m.hostPath} into the volume at ${m.volumePath} as ${m.relPath} (${out}) — ${s.slug} finds it at ${m.mountPath}; the original is untouched`);
  }
}

/**
 * Every host file chosen for copying: read on the run's server now that nothing runs (helper, file mounted read-only)
 * and stored as a config file of its new service at the same path, with its mode, owner and read-only flag.
 */
async function copyFiles(rec: MigrationRecord, plan: MigrationPlan) {
  await copyIntoVolumes(rec, plan);
  const items = plan.services.flatMap((s) => s.mounts.flatMap((m) => (m.kind === 'file' ? [{ s, m }] : [])));
  if (!items.length) return;
  const where = serverLabel(recNode(rec));
  const before = rec.steps.find((x) => x.key === 'copy');
  const folderDetail = before?.status === 'done' ? before.detail : null;
  rec.fileCopies = items.map(({ s, m }) => ({ key: `${s.container}:${m.mountPath}`, service: s.slug, hostPath: m.hostPath, mountPath: m.mountPath, readOnly: m.readOnly, status: 'pending', sizeBytes: m.sizeBytes, detail: null }));
  setStep(rec, 'copy', 'running', `0 of ${items.length} file${items.length === 1 ? '' : 's'} copied`);
  for (const [i, { s, m }] of items.entries()) {
    const fc = rec.fileCopies[i];
    const sid = rec.services.find((x) => x.containerId === s.containerId)!.id;
    const f = await onServer(rec, `reading ${m.hostPath}`, (d) => readHostFile(d, m.hostPath, { [COPY_LABEL]: rec.id }, `svf-migfile-${rec.id.slice(-6)}-${i}`));
    if (f.data.length > FILE_MAX_BYTES) throw new Error(`${m.hostPath} on ${where} is ${fmtBytes(f.data.length)} now — a config file can be at most ${fmtBytes(FILE_MAX_BYTES)}`);
    const mode = (f.mode & 0o777).toString(8).padStart(4, '0');
    setServiceFile(rec.actor, servicesTable.get(sid)!, { path: m.mountPath, content: f.data.toString('base64'), encoding: 'base64', mode, uid: f.uid, gid: f.gid, readOnly: m.readOnly }, { quiet: true });
    fc.status = 'done';
    fc.sizeBytes = f.data.length;
    fc.detail = `${fmtBytes(f.data.length)}, mode ${mode}, owner ${f.uid}:${f.gid}${m.readOnly ? ', read-only' : ''}`;
    setStep(rec, 'copy', 'running', `${i + 1} of ${items.length} file${items.length === 1 ? '' : 's'} copied`);
    logLine(rec, `Copied the file ${m.hostPath} into ${s.slug}'s config files at ${m.mountPath} (${fc.detail}) — the original is untouched`);
  }
  setStep(rec, 'copy', 'done', [folderDetail, rec.fileCopies.map((c) => `${c.hostPath} → ${c.service}:${c.mountPath} (${c.detail})`).join('; ')].filter(Boolean).join('; '));
}

/**
 * Copy one folder into its new (empty) volume with a helper on the run's server — `cp -a`: owners, permissions,
 * timestamps, symlinks as symlinks — then compare entries and bytes on both sides. The folder is mounted read-only
 * throughout: it is never changed.
 */
async function copyInto(rec: MigrationRecord, c: CopyRecord, label: string, first: boolean) {
  const node = recNode(rec);
  const where = serverLabel(node);
  const labels = { [COPY_LABEL]: rec.id };
  const long = 12 * 3600_000;
  const progress = (detail: string) => {
    c.detail = detail;
    setStep(rec, 'copy', 'running', `Folder ${label}: ${c.hostPath} → ${c.name} — ${detail}`);
  };
  c.status = 'copying';
  progress('measuring it now that nothing runs');
  const before = await onServer(rec, 'measuring a folder', (d) => measureFolder(d, c.hostPath, { timeoutMs: long, disk: c.dockerName!, labels }));
  if (!before.facts) throw new Error(`could not measure ${c.hostPath} on ${where}: ${before.error}`);
  if (!before.facts.dir) throw new Error(`${c.hostPath} on ${where} is not a folder`);
  c.sizeBytes = before.facts.bytes;
  c.files = before.facts.entries;
  save(rec);
  if (before.freeBytes !== null) {
    const reserve = reserveFor(before.totalBytes);
    if (before.facts.bytes + reserve > before.freeBytes) throw new Error(`no room to copy ${c.hostPath}: it holds ${fmtBytes(before.facts.bytes)}, and the Docker disk on ${where} has ${fmtBytes(before.freeBytes)} free (Servify keeps ${fmtBytes(reserve)} of it free)`);
  }
  const pause = first && rec.testPauseMs && rec.testPauseAt === 'copying' ? `sleep ${Math.ceil(rec.testPauseMs / 1000)}; ` : '';
  if (pause) logLine(rec, `Test hook: pausing ${rec.testPauseMs} ms inside the copy`);
  // The folder itself (owner, mode, time) too: `cp -a /from/. /to/` fills the volume but the volume's root is Docker's.
  const script = `${pause}cp -a /from/. /to/ && chown "$(stat -c %u:%g /from)" /to && chmod "$(stat -c %a /from)" /to && touch -r /from /to`;
  const name = `svf-migcopy-${rec.id.slice(-6)}-${c.volumeId!.slice(-8)}`;
  logLine(rec, `Copying ${c.hostPath} (${fmtBytes(c.sizeBytes)}, ${before.facts.entries.toLocaleString('en')} entries) into ${c.name}`);
  const cid = await onServer(rec, 'starting the copy', async (d) => {
    await ensureHelperImage(d);
    await d.removeContainer(name, true, true).catch(() => {});
    const hid = await d.createContainer(name, { Image: HELPER_IMAGE, Cmd: ['sh', '-c', script], Labels: { 'servify.helper': 'migrate', ...labels }, HostConfig: { Mounts: [bindRo(c.hostPath), { Type: 'volume', Source: c.dockerName, Target: '/to' }], NetworkMode: 'none' } });
    await d.startContainer(hid);
    return hid;
  });
  try {
    let lastDu = 0;
    progress(`copying (${fmtBytes(c.sizeBytes)})`);
    for (;;) {
      const info = await onServer(rec, 'following the copy', (d) => d.inspectContainer(cid));
      if (!info?.State?.Running) {
        const code = info?.State?.ExitCode;
        if (code !== 0) {
          const tail = await tailLogs(dockerFor(node), cid);
          throw new Error(`copying ${c.hostPath} failed (exit ${code})${tail ? `: ${tail}` : ''}`);
        }
        break;
      }
      if (Date.now() - lastDu > 10_000) {
        lastDu = Date.now();
        const du = await dockerFor(node).execCapture(cid, ['du', '-sk', '/to'], { timeoutMs: 60_000 }).catch(() => null);
        const kb = Number(du?.stdout.trim().split(/\s+/)[0]);
        if (du && Number.isFinite(kb)) {
          c.copiedBytes = kb * 1024;
          progress(`copying: ${fmtBytes(c.copiedBytes)} of ${fmtBytes(c.sizeBytes)}`);
        }
      }
      await sleep(2000);
    }
  } finally {
    await dockerFor(node).removeContainer(cid, true, true).catch(() => {});
  }
  c.status = 'verifying';
  progress('checking the copy');
  const check = await onServer(rec, 'checking the copy', (d) =>
    withHelper(d, `svf-migverify-${rec.id.slice(-6)}-${c.volumeId!.slice(-8)}`, [bindRo(c.hostPath), { Type: 'volume', Source: c.dockerName, Target: '/to', ReadOnly: true }], labels, async (hid) => {
      const a = await d.execCapture(hid, ['sh', '-c', inspectSh('/from')], { timeoutMs: long });
      const b = await d.execCapture(hid, ['sh', '-c', inspectSh('/to')], { timeoutMs: long });
      return { from: parseFacts(a.stdout), to: parseFacts(b.stdout), err: `${a.stderr}${b.stderr}`.trim().slice(-200) };
    }),
  );
  if (!check.from || !check.to) throw new Error(`could not check the copy of ${c.hostPath}: ${check.err || 'no answer'}`);
  const f = check.from;
  const t = check.to;
  if (f.entries !== t.entries || f.bytes !== t.bytes) throw new Error(`the copy of ${c.hostPath} doesn't match the folder: ${t.entries} entries and ${t.bytes} bytes in the volume, ${f.entries} and ${f.bytes} in the folder (did something else write to the folder meanwhile?)`);
  if (f.meta !== t.meta) throw new Error(`the copy of ${c.hostPath} has another owner or mode at the top (${t.meta}, the folder has ${f.meta})`);
  c.status = 'done';
  c.copiedBytes = t.bytes;
  c.detail = `${t.entries.toLocaleString('en')} entries, ${fmtBytes(t.bytes)} — checked`;
  save(rec);
  logLine(rec, `Copied ${c.hostPath} into ${c.name}: ${c.detail}`);
}

/** The volumes this run created for copies: recorded ones, and any created just before a restart (never adopted ones). */
function copyVolumesOf(rec: MigrationRecord) {
  const ids = new Set((rec.copies ?? []).map((c) => c.volumeId).filter(Boolean) as string[]);
  const svcIds = new Set(rec.services.map((s) => s.id));
  const takenOver = new Set(rec.volumes.map((v) => v.id));
  if ((rec.copies ?? []).some((c) => !c.volumeId && c.status === 'creating') && rec.projectId) {
    for (const v of volumesTable.all('WHERE project_id = ?', rec.projectId)) {
      if (!v.adopted && !takenOver.has(v.id) && ((v.serviceId && svcIds.has(v.serviceId)) || (v.lastServiceId && svcIds.has(v.lastServiceId)))) ids.add(v.id);
    }
  }
  return [...ids].map((x) => volumesTable.get(x)).filter((v): v is NonNullable<typeof v> => !!v);
}

/** Delete a copy's volume and its data (a copy: the original folder is untouched). Only Servify's own containers are removed from it. */
async function dropCopyVolume(rec: MigrationRecord, v: NonNullable<ReturnType<typeof volumesTable.get>>) {
  const users = await onServer(rec, 'reading who uses a copied volume', (d) => d.containersUsingVolume(v.dockerName, true));
  const foreign = users.filter((u) => !Object.keys(u.Labels ?? {}).some((k) => k.startsWith('servify.')) && !(u.Names ?? []).some((x) => x.replace(/^\//, '').startsWith('svf-')));
  if (foreign.length) throw new Error(`${v.dockerName} is used by ${foreign.map((u) => u.Names?.[0]?.replace(/^\//, '') ?? u.Id.slice(0, 12)).join(', ')} — not deleted`);
  for (const u of users) await onServer(rec, 'removing a helper', (d) => d.removeContainer(u.Id, true, true));
  await onServer(rec, `deleting the volume ${v.dockerName}`, (d) => d.removeVolume(v.dockerName));
  const still = await onServer(rec, 'checking the volume is gone', (d) => d.listVolumes()).then((l) => l.some((x) => x.Name === v.dockerName));
  if (still) throw new Error(`Docker didn't delete ${v.dockerName}`);
  volumesTable.delete(v.id);
  bus.publish({ type: 'volume.deleted', volumeId: v.id, projectId: v.projectId });
  const c = rec.copies?.find((x) => x.volumeId === v.id);
  if (c) c.status = 'deleted';
  save(rec);
  logLine(rec, `Deleted the copied volume ${v.name}${c ? ` (the folder ${c.hostPath} is untouched)` : ''}`);
}

function finish(rec: MigrationRecord) {
  rec.committed = true;
  rec.status = 'done';
  rec.finishedAt = Date.now();
  logLine(rec, '✓ Done — the old containers stay stopped until you remove them');
  recordActivity(rec.actor, 'migration.done', `Brought ${rec.services.length} container${rec.services.length === 1 ? '' : 's'}${recNode(rec) === LOCAL ? '' : ` on ${nodeName(recNode(rec))}`} into ${rec.projectName} (the old ones are stopped, not removed)`, rec.projectId);
}

/** Undo whatever was done, in any state (idempotent: safe to run again after a restart or once a server is back). */
async function rollback(rec: MigrationRecord) {
  const ops = await import('./ops.ts');
  const node = recNode(rec);
  rec.status = 'rolling-back';
  rec.resumeWhenOnline = false;
  setStep(rec, 'rollback', 'running', null);
  if (!isOnline(node)) {
    logLine(rec, `${nodeName(node)} is offline — waiting up to ${OFFLINE_WAIT_SEC} s before putting things back (nothing is deleted meanwhile)`);
    await waitOnline(node, OFFLINE_WAIT_SEC * 1000);
  }
  const problems: string[] = [];
  const attempt = async (what: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (e) {
      problems.push(`${what}: ${(e as Error).message}`);
      logLine(rec, `! ${what}: ${(e as Error).message}`);
    }
  };
  if (!isOnline(node)) return stuckOffline(rec, problems);

  for (const s of [...rec.services].reverse()) {
    if (!servicesTable.get(s.id)) continue;
    await attempt(`removing the new service ${s.slug}`, async () => {
      await ops.deleteService(rec.actor, s.id, { quiet: true, deleteVolumes: false });
      logLine(rec, `Removed the new service ${s.slug} (its data stays)`);
    });
  }
  // Stragglers by label (e.g. after a restart, before the engine re-adopted them).
  let straggling = false;
  for (const s of rec.services) {
    if (!isOnline(node)) {
      straggling = true; // gone again: don't wait the full timeout once per service
      break;
    }
    const found = await onServer(rec, 'looking for leftover containers', (d) => d.listContainers([`${LABEL.service}=${s.id}`, `${LABEL.instance}=${INSTANCE_ID}`])).catch(() => null);
    if (!found) straggling = true;
    for (const c of found ?? []) {
      await onServer(rec, 'removing a leftover container', (d) => d.removeContainer(c.Id, true)).catch(() => {
        straggling = true;
      });
    }
  }
  // A folder copy may still run (e.g. after a restart in the middle of it): its helpers go first.
  if (rec.copies?.length && isOnline(node)) {
    await attempt('removing the copy helpers', async () => {
      const helpers = await onServer(rec, 'looking for copy helpers', (d) => d.listContainers([`${COPY_LABEL}=${rec.id}`], true));
      for (const h of helpers) await onServer(rec, 'removing a copy helper', (d) => d.removeContainer(h.Id, true, true));
    });
  }
  // The old containers use the same volumes: they only start again once no new service (or its container) is left.
  const left = rec.services.filter((s) => servicesTable.get(s.id));
  if (left.length || straggling) {
    problems.push(`the old containers stay stopped because ${left.length ? `the new service${left.length === 1 ? '' : 's'} ${left.map((s) => s.slug).join(', ')} still exist${left.length === 1 ? 's' : ''}` : 'a new container may still run'} and would use the same data`);
    if (!isOnline(node)) return stuckOffline(rec, problems);
    return endRollback(rec, problems);
  }
  // Copied volumes were made by this run (never taken over): deleted. The original folders were never touched.
  for (const v of copyVolumesOf(rec)) await attempt(`deleting the copied volume ${v.name}`, () => dropCopyVolume(rec, v));
  for (const v of rec.volumes) {
    if (!v.id || !volumesTable.get(v.id)) continue;
    await attempt(`releasing the volume ${v.dockerName}`, async () => {
      await deleteVolume(rec.actor, v.id, { keepData: true });
      logLine(rec, `Released the volume ${v.dockerName} (data untouched)`);
    });
  }
  if (rec.newProject && rec.projectId && projectsTable.get(rec.projectId)) {
    const rest = servicesTable.all('WHERE project_id = ?', rec.projectId);
    if (!rest.length) await attempt('removing the new project', async () => ops.deleteProject(rec.actor, rec.projectId!));
  }
  // The pin tags this operation made, unless a Servify service runs from one (the image itself stays: the old container uses it).
  for (const c of rec.containers) {
    const pin = rec.pins?.[c.id];
    if (pin && !servicesTable.all().some((s) => s.source.type === 'image' && s.source.image === pin)) await onServer(rec, 'removing a pin tag', (d) => d.removeImage(pin)).catch(() => {});
  }
  const order = [...rec.containers].sort((a, b) => a.order - b.order);
  for (const c of order) {
    if (!c.policyChanged) continue;
    await attempt(`restoring ${c.name}'s restart policy`, async () => {
      await onServer(rec, `restoring ${c.name}'s restart policy`, (d) => d.setRestartPolicy(c.id, c.restartPolicy));
      c.policyChanged = false;
      save(rec);
    });
  }
  for (const c of order) {
    if (!c.wasRunning) continue;
    // Not only the ones recorded as stopped: a stop that failed half-way, or a restart during it, never got recorded.
    let now: any;
    try {
      now = await onServer(rec, `reading ${c.name}`, (d) => d.inspectContainer(c.id));
    } catch (e) {
      problems.push((e as any)?.status === 404 ? `${c.name} no longer exists` : `${c.name} could not be read: ${(e as Error).message}`);
      continue;
    }
    if (now?.State?.Running) {
      if (c.stopped) logLine(rec, `${c.name} is already running`);
      c.stopped = false;
      save(rec);
      continue;
    }
    await attempt(`starting ${c.name} again`, async () => {
      let last: Error | null = null;
      for (let i = 0; i < 6; i++) {
        try {
          await onServer(rec, `starting ${c.name}`, (d) => d.startContainer(c.id));
          last = null;
          break;
        } catch (e) {
          // 304: already running. A port can stay busy for a moment after the new container went.
          if ((e as any)?.status === 304) {
            last = null;
            break;
          }
          last = e as Error;
          if (unreachable(e)) break;
          await sleep(2000);
        }
      }
      if (last) throw last;
      c.stopped = false;
      save(rec);
      logLine(rec, `Started ${c.name} again`);
    });
  }
  if (problems.length && node !== LOCAL && !isOnline(node)) return stuckOffline(rec, problems);
  endRollback(rec, problems);
}

/** What is left by hand (or for the automatic retry) when the server can't be reached. */
function leftToDo(rec: MigrationRecord): string[] {
  const out: string[] = [];
  const svcs = rec.services.filter((s) => servicesTable.get(s.id));
  if (svcs.length) out.push(`the new service${svcs.length === 1 ? '' : 's'} ${svcs.map((s) => s.slug).join(', ')} still exist${svcs.length === 1 ? 's' : ''} in ${rec.projectName} (data untouched)`);
  const vols = rec.volumes.filter((v) => v.id && volumesTable.get(v.id));
  if (vols.length) out.push(`the volume${vols.length === 1 ? '' : 's'} ${vols.map((v) => v.dockerName).join(', ')} still belong${vols.length === 1 ? 's' : ''} to Servify`);
  const copies = copyVolumesOf(rec);
  if (copies.length) out.push(`the copied volume${copies.length === 1 ? '' : 's'} ${copies.map((v) => v.name).join(', ')} still exist${copies.length === 1 ? 's' : ''} (to be deleted; the original folders are untouched)`);
  const stopped = rec.containers.filter((c) => c.wasRunning && (c.stopped || c.policyChanged));
  if (stopped.length) out.push(`the old container${stopped.length === 1 ? '' : 's'} ${stopped.map((c) => `${c.name} (its restart policy was "${c.restartPolicy.Name}")`).join(', ')} ${stopped.length === 1 ? 'is' : 'are'} stopped with restart policy "no"`);
  const policies = rec.containers.filter((c) => !c.wasRunning && c.policyChanged);
  if (policies.length) out.push(`restart policies to restore: ${policies.map((c) => `${c.name} → ${c.restartPolicy.Name}`).join(', ')}`);
  return out;
}

/** The server stays unreachable: nothing more is touched there; the rollback finishes when it reconnects. */
function stuckOffline(rec: MigrationRecord, problems: string[]) {
  const node = recNode(rec);
  const todo = leftToDo(rec);
  rec.resumeWhenOnline = true;
  rec.rollbackProblems = [
    `${nodeName(node)} is offline, so nothing more was changed there. Servify finishes putting things back by itself when it reconnects. Left to do:`,
    ...todo,
    ...problems.filter((p) => !unreachable({ message: p })),
  ];
  rec.status = 'failed';
  rec.finishedAt = Date.now();
  setStep(rec, 'rollback', 'failed', `waiting for ${nodeName(node)} to come back online — ${todo.length ? todo.join('; ') : 'nothing left to undo'}`);
  recordActivity(rec.actor, 'migration.rolled-back', `Bringing containers into ${rec.projectName} failed and ${nodeName(node)} is offline: nothing was deleted, and Servify finishes the rollback when it reconnects. Left: ${todo.join('; ').slice(0, 300)}`, null);
}

function endRollback(rec: MigrationRecord, problems: string[]) {
  rec.rollbackProblems = problems;
  rec.status = problems.length ? 'failed' : 'rolled-back';
  rec.finishedAt = Date.now();
  setStep(rec, 'rollback', problems.length ? 'failed' : 'done', problems.length ? problems.join('; ') : 'the old containers run again, as before');
  recordActivity(
    rec.actor,
    'migration.rolled-back',
    problems.length ? `Bringing containers into ${rec.projectName} failed and the rollback had problems: ${problems.join('; ').slice(0, 300)}` : `Bringing containers into ${rec.projectName} failed (${(rec.error ?? '').slice(0, 160)}) — rolled back, the old containers run again`,
    null,
  );
}

/** After a restart: an unfinished operation rolls back, or — if it was only checking that everything keeps running — finishes. */
export function startMigrations() {
  // Only runs that were unfinished when this process started: one started in the first seconds is not "interrupted".
  const interrupted = new Set(loadAll().filter((r) => r.status === 'running' || r.status === 'rolling-back').map((r) => r.id));
  if (interrupted.size) active = [...interrupted][0]; // no new run until they are dealt with
  setTimeout(() => {
    void (async () => {
      for (const rec of loadAll()) {
        if (!interrupted.has(rec.id) || (rec.status !== 'running' && rec.status !== 'rolling-back')) continue;
        active = rec.id;
        try {
          const startDone = rec.steps.find((s) => s.key === 'start')?.status === 'done';
          if (rec.status === 'running' && startDone) {
            logLine(rec, 'Servify restarted during the final check — checking again');
            try {
              await verify(rec);
              finish(rec);
              continue;
            } catch (e) {
              rec.error = `after a restart: ${(e as Error).message}`;
            }
          } else if (rec.status === 'running') rec.error = 'Servify restarted in the middle of bringing the containers in';
          logLine(rec, `Resuming the rollback (${rec.error ?? 'interrupted'})`);
          const cur = rec.steps.find((s) => s.status === 'running' && s.key !== 'rollback');
          if (cur) cur.status = 'failed';
          await rollback(rec);
        } catch (e) {
          console.error('[migrate] resume failed:', e);
        } finally {
          active = null;
        }
      }
      if (active && interrupted.has(active)) active = null; // none of them needed anything after all
    })();
  }, 4000).unref?.();
  // A rollback that stopped because its server was offline finishes once the server is back.
  onNodeChange((_nodeId, online) => {
    if (online) setTimeout(() => void finishOfflineRollbacks(), 3000).unref?.();
  });
  setInterval(() => void finishOfflineRollbacks(), 30_000).unref?.();
}

async function finishOfflineRollbacks() {
  for (const rec of loadAll()) {
    if (!rec.resumeWhenOnline || active || !isOnline(recNode(rec))) continue;
    active = rec.id;
    try {
      logLine(rec, `${nodeName(recNode(rec))} is back online — finishing the rollback`);
      await rollback(rec);
    } catch (e) {
      console.error('[migrate] finishing a rollback failed:', e);
    } finally {
      active = null;
    }
  }
}

/** Delete the old (stopped) containers of a finished operation. Never their volumes. */
export async function removeOldContainers(actor: Actor, mid: string) {
  if (actor.type !== 'user') throw new HttpError(403, 'Removing containers outside Servify can only be done by the owner in the dashboard, not with an agent token');
  const rec = getMigration(mid);
  if (rec.status !== 'done') throw new HttpError(409, 'only after a successful bring-in');
  const d = dockerFor(recNode(rec)); // 503 "server … is offline" when it can't be reached
  const removed: string[] = [];
  const problems: string[] = [];
  for (const c of rec.containers) {
    if (c.removed) continue;
    const info = await d.inspectContainer(c.id).catch((e) => ((e as any)?.status === 404 ? 'gone' : null));
    if (info === 'gone') {
      c.removed = true;
      continue;
    }
    if (!info) {
      problems.push(`${c.name}: could not be read`);
      continue;
    }
    if (info.State?.Running) {
      problems.push(`${c.name} is running again (started outside Servify) — stop it first; it uses the same data as the Servify service`);
      continue;
    }
    await d.removeContainer(c.id, false, false);
    c.removed = true;
    removed.push(c.name);
  }
  save(rec);
  if (removed.length) recordActivity(actor, 'migration.cleaned', `Removed the old containers ${removed.join(', ')} (their volumes stay, now used by Servify)`, rec.projectId);
  const compose = rec.group?.kind === 'compose' ? { project: rec.group.name, workingDir: rec.group.workingDir, hint: `cd ${rec.group.workingDir ?? '<the compose folder>'} && docker compose down   # without -v: removes what is left (the network); the volumes now belong to Servify` } : null;
  if (problems.length && !removed.length) throw new HttpError(409, problems.join('; '));
  return { removed, problems, compose, migration: rec };
}
