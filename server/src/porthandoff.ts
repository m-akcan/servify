/**
 * Zero-downtime deploys for services with published TCP ports ("port handoff", opt-in per service).
 *
 * Normally a published port is bound by the service's container itself, so two versions can't run at once: a deploy
 * stops the old container first and the port is closed until the new one is up. With port handoff, a small keeper
 * container (the stock node:22-alpine image, like the mesh relays) holds the host ports for good and forwards every
 * new connection to the service's name on the project network. The replicas don't bind those ports any more, so a
 * deploy starts the new version next to the old one: during the overlap Docker's DNS answers with both, then only
 * with the new one once the old is drained. The app sees connections coming from the keeper, not from the client's
 * own address (fine behind a router that passes X-Forwarded-For, not for apps that need the client IP). UDP ports
 * are not handed off: they stay bound by the container (and keep the old stop-first deploy).
 */
import { createHash } from 'node:crypto';
import { services as servicesTable, projects as projectsTable, deployments as deploymentsTable } from './db.ts';
import { networkName, LABEL, INSTANCE_ID, busy } from './engine.ts';
import { dockerFor, isOnline, nodeOf, onlineNodes } from './nodes.ts';
import type { PublishedPort, Service } from './types.ts';
import { cannotSleep } from './sleep.ts';

const IMAGE = 'node:22-alpine';
export const KEEPER = 'servify.portkeeper';

type PortsConfig = { ports?: PublishedPort[] | null; portHandoff?: boolean | null };

/** The published ports a keeper holds for this config (TCP, when handoff is on). */
export const handoffPorts = (c: PortsConfig | null | undefined): PublishedPort[] => (c?.portHandoff ? (c.ports ?? []).filter((p) => p.protocol === 'tcp') : []);
/** The published ports the replica containers bind themselves. */
export const directPorts = (c: PortsConfig | null | undefined): PublishedPort[] => (c?.portHandoff ? (c.ports ?? []).filter((p) => p.protocol !== 'tcp') : (c?.ports ?? []));

/** Kept tiny and dependency-free: it runs as `node -e` in the stock image. One listener per port; each connection resolves the target again (Docker DNS: every healthy replica). */
const KEEPER_JS = `
const net = require('net');
const map = JSON.parse(process.env.PORTS || '[]');
for (const m of map) {
  net.createServer((c) => {
    c.setNoDelay(true);
    const u = net.connect(m.port, m.host);
    u.setNoDelay(true);
    const end = () => { c.destroy(); u.destroy(); };
    c.on('error', end); u.on('error', end); c.on('close', end); u.on('close', end);
    c.pipe(u); u.pipe(c);
  }).on('error', (e) => { console.error('listen ' + m.listen + ': ' + e.message); process.exit(1); }).listen(m.listen, '0.0.0.0', () => console.log('holding ' + m.listen + ' -> ' + m.host + ':' + m.port));
}
`;

function keeperName(svc: Service) {
  const project = projectsTable.get(svc.projectId);
  return `svf-ports-${project?.slug ?? 'p'}-${svc.slug}`.slice(0, 120);
}

function wantFor(svc: Service, ports: PublishedPort[]) {
  const map = ports.map((p) => ({ listen: p.container, host: svc.slug, port: p.container }));
  const hash = createHash('sha256')
    .update(JSON.stringify({ ports: ports.map((p) => [p.host, p.container, p.hostIp ?? '']), map, network: networkName(svc.projectId), IMAGE, js: KEEPER_JS.length }))
    .digest('hex')
    .slice(0, 16);
  return { map, hash };
}

async function ensureImage(node: string) {
  const d = dockerFor(node);
  if (await d.inspectImage(IMAGE).catch(() => null)) return;
  await d.pullImage(IMAGE);
}

/** The keeper containers of a service (normally one) on a server. */
async function keepersOf(node: string, serviceId: string) {
  return dockerFor(node)
    .listContainers([`${KEEPER}=${serviceId}`, `${LABEL.instance}=${INSTANCE_ID}`])
    .catch(() => [] as any[]);
}

/**
 * Make sure the service's keeper runs with these ports (the active deployment's, or the one being switched to).
 * A keeper with other ports is replaced: the ports close for a moment only when the published ports themselves change.
 */
export async function ensureKeeper(svc: Service, ports: PublishedPort[]) {
  const node = nodeOf(svc);
  if (!isOnline(node)) return;
  if (!ports.length) return removeKeepers(svc.id);
  const d = dockerFor(node);
  const { map, hash } = wantFor(svc, ports);
  const have = await keepersOf(node, svc.id);
  let ok = false;
  for (const c of have) {
    if (!ok && c.Labels[`${KEEPER}.hash`] === hash) {
      ok = true;
      if (c.State !== 'running') await d.startContainer(c.Id).catch(() => {});
    } else await d.removeContainer(c.Id, true).catch(() => {});
  }
  if (ok) return;
  await ensureImage(node);
  const network = networkName(svc.projectId);
  await d.ensureNetwork(network, { [LABEL.managed]: 'true', [LABEL.instance]: INSTANCE_ID, [LABEL.project]: svc.projectId });
  const bindings: Record<string, { HostIp: string; HostPort: string }[]> = {};
  for (const p of ports) (bindings[`${p.container}/tcp`] ??= []).push({ HostIp: p.hostIp || '0.0.0.0', HostPort: String(p.host) });
  const id = await d.createContainer(keeperName(svc), {
    Image: IMAGE,
    Cmd: ['node', '-e', KEEPER_JS],
    Env: [`PORTS=${JSON.stringify(map)}`],
    ExposedPorts: Object.fromEntries(ports.map((p) => [`${p.container}/tcp`, {}])),
    // Not servify.managed: the reconciler must never take it for a replica.
    Labels: { [KEEPER]: svc.id, [`${KEEPER}.hash`]: hash, [LABEL.instance]: INSTANCE_ID, [LABEL.project]: svc.projectId },
    HostConfig: { RestartPolicy: { Name: 'unless-stopped' }, Memory: 64 * 1024 * 1024, PortBindings: bindings, CapDrop: ['ALL'], CapAdd: ['NET_BIND_SERVICE'], SecurityOpt: ['no-new-privileges:true'], ReadonlyRootfs: true },
    NetworkingConfig: { EndpointsConfig: { [network]: {} } },
  });
  await d.startContainer(id);
}

/** Remove a service's keeper (handoff turned off, service stopped or deleted). */
export async function removeKeepers(serviceId: string, onNode?: string) {
  const svc = servicesTable.get(serviceId);
  const nodes = onNode ? [onNode] : svc ? [nodeOf(svc)] : onlineNodes();
  for (const node of nodes) {
    if (!isOnline(node)) continue;
    for (const c of await keepersOf(node, serviceId)) await dockerFor(node).removeContainer(c.Id, true).catch(() => {});
  }
}

let reconciling = false;
/**
 * Every so often: a keeper for each running service whose active deployment hands its ports off, none for anything
 * else. Services in the middle of a deploy are left to the deployer.
 */
export async function reconcileKeepers() {
  if (reconciling) return;
  reconciling = true;
  try {
    const wanted = new Map<string, Service>();
    for (const svc of servicesTable.all()) {
      const dep = svc.activeDeploymentId ? deploymentsTable.get(svc.activeDeploymentId) : null;
      // Asleep: keep the ports open only when a wake gate answers for the service (wakegate.ts), so a connection wakes it.
      if (!dep || svc.stopped || (svc.sleeping && !(svc.sleepAfterMinutes && !cannotSleep(svc)))) continue;
      const ports = handoffPorts(dep.config as PortsConfig);
      if (!ports.length) continue;
      wanted.set(svc.id, svc);
      if (busy.has(svc.id)) continue;
      await ensureKeeper(svc, ports).catch((e) => console.error(`[ports] keeper for ${svc.name}:`, (e as Error).message));
    }
    for (const node of onlineNodes()) {
      // dockerFor throws when the server went offline since onlineNodes(): skip it until the next round.
      try {
        const docker = dockerFor(node);
        const all = await docker.listContainers([KEEPER, `${LABEL.instance}=${INSTANCE_ID}`]).catch(() => [] as any[]);
        for (const c of all) {
          const sid = c.Labels[KEEPER];
          const svc = wanted.get(sid);
          if (busy.has(sid)) continue;
          if (!svc || nodeOf(svc) !== node) await docker.removeContainer(c.Id, true).catch(() => {});
        }
      } catch {
        /* offline now */
      }
    }
  } finally {
    reconciling = false;
  }
}

let timer: NodeJS.Timeout | null = null;
export function startPortKeepers() {
  if (timer) return;
  setTimeout(() => void reconcileKeepers(), 5_000).unref();
  timer = setInterval(() => void reconcileKeepers(), 20_000);
  timer.unref();
}
