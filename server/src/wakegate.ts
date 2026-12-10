/**
 * Wake gates: what lets a service sleep although other services reach it over the private network.
 *
 * While sleeping is on, each such service gets a small gate container (the stock node:22-alpine image, like the
 * mesh relays and port keepers) on its server and project network. The gate answers to the service's names
 * (`db`, its aliases) and listens on its ports; the replicas keep only `<name>-<index>`. A connection to `db:5432`
 * reaches the gate, which passes it straight on to a healthy replica (on the same network, not through Servify).
 *
 * The gate tells Servify how many connections are open and when data last moved, so a database whose app keeps a
 * connection pool open counts as busy, and an idle one can sleep. While the service sleeps the gate holds new
 * connections, asks Servify to wake it, and passes them on once a replica is healthy. It also holds connections
 * while a replica restarts or a stop-first deploy runs, instead of refusing them.
 *
 * Servify talks to the gate over a control port, reached like the replicas themselves (127.0.0.1 on the server, the
 * agent tunnel for other servers, the container's address when Servify runs in a container), so the gate never has to
 * reach the host. The control connection starts with a token derived from a secret only Servify knows.
 *
 * Renaming replicas means reconnecting them to the network (open connections drop once). That's done while the
 * service sleeps (its containers are stopped then), at its next deploy, or at once for services that couldn't sleep
 * before (anything but HTTP). If a gate stays unreachable, the replicas get their names back.
 */
import net from 'node:net';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { deployments as deploymentsTable, kv, nodesTable, projects as projectsTable, services as servicesTable } from './db.ts';
import { dockerFor, forwardPort, isOnline, LOCAL, nodeOf, onlineNodes, onNodeChange } from './nodes.ts';
import { adopt, allRuntime, busy, INSTANCE_ID, joinNetwork, LABEL, networkName, replicasOf, setGatedNames, upstreamsFor } from './engine.ts';
import { bus, recordActivity, SYSTEM } from './events.ts';
import { config } from './config.ts';
import { open, seal } from './crypto.ts';
import { cannotSleep, isWaking, setGateHooks, touch, wake } from './sleep.ts';
import { handoffPorts } from './porthandoff.ts';
import type { Service } from './types.ts';

const IMAGE = 'node:22-alpine';
export const GATE = 'servify.wakegate';
const INTERVAL = Number(process.env.SERVIFY_GATE_INTERVAL_MS) || 10_000;
const STATS_MS = Number(process.env.SERVIFY_GATE_STATS_MS) || 5_000;
/** A report older than this means "unknown": the service counts as busy. */
const FRESH_MS = STATS_MS * 3;
/** A wanted gate unreachable for this long: give the replicas their names back so the service stays reachable. */
const DOWN_MS = 60_000;

// ─── tokens ───

let secretCache: Buffer | null = null;
function gateSecret(): Buffer {
  if (secretCache) return secretCache;
  const stored = kv.get('wakegate_secret');
  if (stored) secretCache = Buffer.from(open(stored), 'hex');
  else {
    secretCache = randomBytes(32);
    kv.set('wakegate_secret', seal(secretCache.toString('hex')));
  }
  return secretCache;
}
const tokenFor = (serviceId: string) => createHmac('sha256', gateSecret()).update(`wakegate:${serviceId}`).digest('hex');
/** Marks Servify's own uptime checks to this service's gate (header QUIET_HEADER), so they aren't counted as visits. */
export const quietTokenFor = (serviceId: string) => createHmac('sha256', gateSecret()).update(`wakegate-quiet:${serviceId}`).digest('hex').slice(0, 32);
export const QUIET_HEADER = 'x-servify-quiet';

/**
 * The Servify service an external route leads to: one whose published TCP port is the route's address (a service on
 * another server reached through its port, e.g. `http://<that server>:8088`). Its uptime checks pass that service's
 * gate quietly, and its monitor pauses while that service sleeps.
 */
const routedCache = new Map<string, { at: number; id: string | null }>();
export function routedService(route: Service): Service | null {
  if (route.source.type !== 'external') return null;
  // Asked on every request through a route: remember the answer for a few seconds.
  const hit = routedCache.get(route.id);
  if (hit && Date.now() - hit.at < 10_000) return hit.id ? servicesTable.get(hit.id) ?? null : null;
  const found = findRouted(route);
  routedCache.set(route.id, { at: Date.now(), id: found?.id ?? null });
  return found;
}
function findRouted(route: Service): Service | null {
  if (route.source.type !== 'external') return null;
  const { host, port } = route.source;
  const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  for (const s of servicesTable.all()) {
    if (s.id === route.id || !s.ports?.length) continue;
    const node = nodeOf(s);
    const addr = node === LOCAL ? null : nodesTable.get(node)?.info?.address;
    const here = (p: { hostIp?: string | null }) => p.hostIp === host || (!!addr && addr === host) || (loopback && node === LOCAL && !p.hostIp);
    if (s.ports.some((p) => p.protocol === 'tcp' && p.host === port && here(p))) return s;
  }
  return null;
}

// ─── the gate inside each container ───

/** Kept tiny and dependency-free: it runs as `node -e` in the stock image. */
const GATE_JS = `
const net=require('net'),crypto=require('crypto');
const E=process.env,PORTS=JSON.parse(E.PORTS),TOKEN=Buffer.from(E.TOKEN),STATS=+E.STATS_MS||5000;
const HTTP=+E.HTTP_PORT||0,QUIET=E.QUIET||'';
let targets=JSON.parse(E.TARGETS||'[]'),held=E.HELD==='1',open=0,quietOpen=0,pending=0,last=Date.now(),parked=[],ctl=null,rr=0;
const send=o=>{if(ctl)ctl.write(JSON.stringify(o)+'\\n')};
const stats=()=>send({t:'stats',open:open+pending,parked:parked.length,idle:Date.now()-last});
setInterval(stats,STATS);
function backend(port,cb){
  const list=targets.slice();let i=0;
  const next=()=>{
    if(i>=list.length)return cb(null);
    const u=net.connect({host:list[(rr+i++)%list.length],port});
    const t=setTimeout(()=>u.destroy(new Error('timeout')),3000);
    u.once('connect',()=>{clearTimeout(t);u.removeAllListeners('error');rr++;cb(u)});
    u.once('error',()=>{clearTimeout(t);next()});
  };next();
}
function splice(c,u,head,quiet){
  let done=false;if(quiet)quietOpen++;else{open++;last=Date.now()}
  const touch=quiet?()=>{}:()=>{last=Date.now()};
  const end=()=>{if(done)return;done=true;if(quiet)quietOpen--;else{open--;last=Date.now()}c.destroy();u.destroy();stats()};
  c.on('data',touch);u.on('data',touch);
  c.on('error',end);u.on('error',end);c.on('close',end);u.on('close',end);
  if(head)u.write(head);
  c.pipe(u);u.pipe(c);c.resume();
}
function park(c,port,head){
  const p={c,port,head,peer:c.remoteAddress||''};parked.push(p);
  const drop=()=>{const i=parked.indexOf(p);if(i>=0)parked.splice(i,1)};
  c.once('close',drop);p.timer=setTimeout(()=>{drop();c.destroy()},100000);
  send({t:'wake',peer:p.peer});
}
function admit(c,port,head,quiet){
  if(!quiet)pending++;
  backend(port,u=>{
    if(!quiet)pending--;
    if(c.destroyed){if(u)u.destroy();return}
    if(u)return splice(c,u,head,quiet);
    if(quiet)return c.destroy();
    park(c,port,head);
  });
}
function flush(tries){
  const list=parked;parked=[];
  for(const p of list){
    clearTimeout(p.timer);if(p.c.destroyed)continue;
    if(held){parked.push(p);continue}
    pending++;
    backend(p.port,u=>{
      pending--;
      if(p.c.destroyed){if(u)u.destroy();return}
      if(u)return splice(p.c,u,p.head,false);
      if(tries>0){parked.push(p);setTimeout(()=>flush(tries-1),500)}else p.c.destroy();
    });
  }
}
// Servify's own uptime checks, forwarded from another server's router, carry a header with QUIET: they pass but are
// no visit (not counted, no keeping awake, no waking). Only HTTP gates look, at the first bytes the client sends.
function isQuiet(d){if(!QUIET)return false;const i=d.indexOf('\\r\\n\\r\\n');const h=(i<0?d:d.subarray(0,i)).toString('latin1').toLowerCase();return h.includes('\\r\\nx-servify-quiet: '+QUIET+'\\r\\n')||h.endsWith('\\r\\nx-servify-quiet: '+QUIET)}
function arrive(c,port,head,quiet){if(c.destroyed)return;if(held){if(quiet)return c.destroy();park(c,port,head)}else admit(c,port,head,quiet)}
for(const port of PORTS)net.createServer({allowHalfOpen:false},c=>{
  c.pause();c.on('error',()=>{});c.setNoDelay(true);
  if(port!==HTTP)return arrive(c,port,null,false);
  let got=false;
  const t=setTimeout(()=>{if(got)return;got=true;c.removeListener('data',f);c.pause();arrive(c,port,null,false)},1500);
  const f=d=>{if(got)return;got=true;clearTimeout(t);c.pause();arrive(c,port,d,isQuiet(d))};
  c.once('data',f);c.resume();
}).on('error',e=>{console.error('listen '+port+': '+e.message);process.exit(1)}).listen(port,'0.0.0.0');
net.createServer(s=>{
  let buf='',ok=false;s.setEncoding('utf8');s.on('error',()=>{});
  s.on('close',()=>{if(ctl===s)ctl=null});
  s.on('data',d=>{
    buf+=d;if(buf.length>65536)return s.destroy();
    let i;while((i=buf.indexOf('\\n'))>=0){
      const line=buf.slice(0,i);buf=buf.slice(i+1);let m;
      try{m=JSON.parse(line)}catch{return s.destroy()}
      if(!ok){
        const g=Buffer.from(String(m.token||''));
        if(m.t!=='hello'||g.length!==TOKEN.length||!crypto.timingSafeEqual(g,TOKEN))return s.destroy();
        ok=true;if(ctl&&ctl!==s)ctl.destroy();ctl=s;
      }
      if(m.targets)targets=m.targets;
      if(m.t==='hello'||m.t==='sync'){const was=held;held=!!m.held;if(was&&!held)flush(3);stats();for(const p of parked)send({t:'wake',peer:p.peer})}
      else if(m.t==='hold'){held=true;send({t:'held',open:open+pending,parked:parked.length})}
      else if(m.t==='go'){held=false;flush(3)}
      else if(m.t==='fail'){const list=parked;parked=[];for(const p of list){clearTimeout(p.timer);p.c.destroy()}}
    }
  });
}).listen(+E.CTRL,'0.0.0.0',()=>console.log('gate for '+E.NAME+' on '+PORTS.join(',')));
`.trim();

// ─── which services get a gate, and how ───

type Spec = { svc: Service; node: string; name: string; aliases: string[]; ports: number[]; httpPort: number | null; ctrl: number; hash: string };

/** The names other services use for it on the private network. */
const publicNames = (svc: Service) => [...new Set([svc.slug, ...(svc.aliases ?? [])])];
/** A replica's names without a gate. */
const fullAliases = (svc: Service, index: number) => [...new Set([svc.slug, `${svc.slug}-${index}`, ...(svc.aliases ?? [])])];

/** Sleeping is on and possible: the service's private names should belong to a gate. */
export function gateWanted(svc: Service): boolean {
  if (!svc.sleepAfterMinutes || cannotSleep(svc)) return false;
  const dep = svc.activeDeploymentId ? deploymentsTable.get(svc.activeDeploymentId) : null;
  return !!dep?.image;
}

/** Why a wanted gate couldn't be set up (shown once in the activity log). */
const problems = new Map<string, string>();
function problem(svc: Service, msg: string | null) {
  if (!msg) {
    problems.delete(svc.id);
    return;
  }
  if (problems.get(svc.id) === msg) return;
  problems.set(svc.id, msg);
  recordActivity(SYSTEM, 'service.sleep_unavailable', `${svc.name} can’t sleep: ${msg}`, svc.projectId, svc.id);
}
export const gateProblem = (serviceId: string) => problems.get(serviceId) ?? null;

const imagePorts = new Map<string, { at: number; tcp: number[]; udp: number[] }>();
async function exposedPorts(node: string, image: string) {
  const key = `${node}|${image}`;
  const hit = imagePorts.get(key);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit;
  const info = await dockerFor(node).inspectImage(image);
  const keys = Object.keys(info?.Config?.ExposedPorts ?? {});
  const pick = (proto: string) => keys.filter((k) => k.endsWith(`/${proto}`)).map((k) => Number(k.split('/')[0])).filter((n) => n > 0 && n < 65536);
  const out = { at: Date.now(), tcp: pick('tcp'), udp: pick('udp') };
  imagePorts.set(key, out);
  return out;
}

async function specFor(svc: Service): Promise<Spec | null> {
  const dep = svc.activeDeploymentId ? deploymentsTable.get(svc.activeDeploymentId) : null;
  const project = projectsTable.get(svc.projectId);
  const port = svc.port ?? dep?.port ?? null; // set on the service, or detected by its deploy
  if (!dep?.image || !project || !port) return null;
  const node = nodeOf(svc);
  const img = await exposedPorts(node, dep.image);
  // HTTP services: an image's UDP port is HTTP/3 (QUIC), and HTTP works over TCP through the router and the gate too.
  if (img.udp.length && svc.protocol !== 'http') {
    problem(svc, `its image expects UDP traffic (port ${img.udp.join(', ')}), which a gate can’t pass on`);
    return null;
  }
  // Everything that reaches it by name must pass the gate: its port, what the image exposes, what the keeper forwards.
  const ports = [...new Set([port, ...img.tcp, ...handoffPorts(dep.config as any).map((p) => p.container)])].sort((a, b) => a - b);
  let ctrl = 61999;
  while (ports.includes(ctrl)) ctrl--;
  const aliases = publicNames(svc);
  const name = `svf-gate-${project.slug}-${svc.slug}`.slice(0, 120);
  const httpPort = svc.protocol === 'http' ? port : null;
  const hash = createHash('sha256')
    .update(JSON.stringify({ ports, httpPort, aliases, network: networkName(svc.projectId), IMAGE, js: GATE_JS.length, ctrl, stats: STATS_MS }))
    .digest('hex')
    .slice(0, 16);
  problem(svc, null);
  return { svc, node, name, aliases, ports, httpPort, ctrl, hash };
}

const targetsOf = (svc: Service) => upstreamsFor(svc).map((r) => `${svc.slug}-${r.index}`);

async function ensureImage(node: string) {
  const d = dockerFor(node);
  if (await d.inspectImage(IMAGE).catch(() => null)) return;
  await d.pullImage(IMAGE);
}

async function create(s: Spec) {
  const d = dockerFor(s.node);
  await ensureImage(s.node);
  const network = networkName(s.svc.projectId);
  await d.ensureNetwork(network, { [LABEL.managed]: 'true', [LABEL.instance]: INSTANCE_ID, [LABEL.project]: s.svc.projectId });
  const remote = s.node !== LOCAL;
  const id = await d.createContainer(s.name, {
    Image: IMAGE,
    Cmd: ['node', '--max-old-space-size=24', '-e', GATE_JS],
    Env: [
      `PORTS=${JSON.stringify(s.ports)}`,
      `TARGETS=${JSON.stringify(targetsOf(s.svc))}`,
      `HELD=${s.svc.sleeping ? '1' : '0'}`,
      `TOKEN=${tokenFor(s.svc.id)}`,
      `HTTP_PORT=${s.httpPort ?? ''}`,
      `QUIET=${quietTokenFor(s.svc.id)}`,
      `CTRL=${s.ctrl}`,
      `STATS_MS=${STATS_MS}`,
      `NAME=${s.svc.name}`,
    ],
    ExposedPorts: { [`${s.ctrl}/tcp`]: {} },
    // Not servify.managed: the reconciler must never take it for a replica.
    Labels: { [GATE]: s.svc.id, [`${GATE}.hash`]: s.hash, [`${GATE}.ctrl`]: String(s.ctrl), [LABEL.instance]: INSTANCE_ID, [LABEL.project]: s.svc.projectId },
    HostConfig: {
      RestartPolicy: { Name: 'unless-stopped' },
      Memory: 64 * 1024 * 1024,
      PortBindings: remote || !config.inContainer ? { [`${s.ctrl}/tcp`]: [{ HostIp: '127.0.0.1', HostPort: '' }] } : undefined,
      CapDrop: ['ALL'],
      CapAdd: ['NET_BIND_SERVICE'],
      SecurityOpt: ['no-new-privileges:true'],
      ReadonlyRootfs: true,
    },
    NetworkingConfig: { EndpointsConfig: { [network]: { Aliases: s.aliases } } },
  });
  await d.startContainer(id);
  return id;
}

// ─── control connections ───

type Conn = {
  serviceId: string;
  containerId: string;
  sock: net.Socket;
  ready: boolean;
  report: { open: number; parked: number; at: number } | null;
  sent: string; // last sync sent (JSON), to send only changes
  sentAt: number;
  heldWaiters: ((r: { open: number; parked: number } | null) => void)[];
};
const conns = new Map<string, Conn>();
const connecting = new Set<string>();
/** Asked to hold (going to sleep): the sync loop must not undo that. */
const holding = new Set<string>();
/** Since when a wanted gate has been unreachable. */
const downSince = new Map<string, number>();

function sendTo(c: Conn, msg: object) {
  if (c.ready && !c.sock.destroyed) c.sock.write(`${JSON.stringify(msg)}\n`);
}

function bindingPort(info: any, port: number): number | null {
  const list: { HostIp?: string; HostPort?: string }[] = info?.NetworkSettings?.Ports?.[`${port}/tcp`] ?? [];
  const b = list.find((x) => x.HostIp === '127.0.0.1') ?? list[0];
  return b?.HostPort ? Number(b.HostPort) : null;
}

async function controlAddress(node: string, containerId: string, ctrl: number, network: string): Promise<{ host: string; port: number } | null> {
  const info = await dockerFor(node).inspectContainer(containerId);
  if (info?.State?.Status !== 'running') return null;
  if (node !== LOCAL) {
    const p = bindingPort(info, ctrl);
    return p ? { host: '127.0.0.1', port: await forwardPort(node, p) } : null;
  }
  if (config.inContainer) {
    await joinNetwork(network);
    const ip = info.NetworkSettings?.Networks?.[network]?.IPAddress;
    return ip ? { host: ip, port: ctrl } : null;
  }
  const p = bindingPort(info, ctrl);
  return p ? { host: '127.0.0.1', port: p } : null;
}

async function connect(svc: Service, node: string, containerId: string, ctrl: number) {
  if (connecting.has(svc.id)) return;
  connecting.add(svc.id);
  try {
    const addr = await controlAddress(node, containerId, ctrl, networkName(svc.projectId));
    if (!addr) return;
    const sock = net.connect({ host: addr.host, port: addr.port });
    const c: Conn = { serviceId: svc.id, containerId, sock, ready: false, report: null, sent: '', sentAt: 0, heldWaiters: [] };
    sock.setNoDelay(true);
    sock.setEncoding('utf8');
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('timeout')), 5000);
      sock.once('connect', () => {
        clearTimeout(t);
        resolve();
      });
      sock.once('error', (e) => {
        clearTimeout(t);
        reject(e);
      });
    });
    sock.on('error', () => {});
    c.ready = true;
    conns.get(svc.id)?.sock.destroy();
    conns.set(svc.id, c);
    downSince.delete(svc.id);
    const fresh = servicesTable.get(svc.id) ?? svc;
    const held = heldFor(fresh);
    const targets = targetsOf(fresh);
    sendTo(c, { t: 'hello', token: tokenFor(svc.id), held, targets });
    c.sent = JSON.stringify({ held, targets });
    c.sentAt = Date.now();
    let buf = '';
    sock.on('data', (d: string) => {
      buf += d;
      if (buf.length > 65536) return sock.destroy();
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        try {
          onMessage(c, JSON.parse(line));
        } catch {}
      }
    });
    sock.on('close', () => {
      if (conns.get(svc.id) === c) conns.delete(svc.id);
      for (const w of c.heldWaiters.splice(0)) w(null);
    });
  } catch {
    // not reachable yet (just created, starting): the next pass tries again
  } finally {
    connecting.delete(svc.id);
  }
}

/** Which service a private address belongs to, for "woke up for a connection from web". */
async function whoIs(svc: Service, peer: string): Promise<string | null> {
  const ip = peer.replace(/^::ffff:/, '');
  if (!ip) return null;
  try {
    const info = await dockerFor(nodeOf(svc)).inspectNetwork(networkName(svc.projectId));
    for (const [cid, c] of Object.entries<any>(info?.Containers ?? {})) {
      if (String(c.IPv4Address ?? '').split('/')[0] !== ip) continue;
      const r = allRuntime().find((x) => x.containerId === cid);
      const from = r ? servicesTable.get(r.serviceId) : null;
      if (from) return from.name;
      const name = String(c.Name ?? '');
      if (name.startsWith('svf-ports-')) return 'its published port'; // the port keeper (porthandoff.ts)
      if (name.startsWith('svf-mesh-')) return 'another server'; // a mesh relay (mesh.ts)
      return name.replace(/^svf-gate-/, '') || null;
    }
  } catch {}
  return null;
}

function onMessage(c: Conn, m: any) {
  const svc = servicesTable.get(c.serviceId);
  if (!svc) return;
  if (m.t === 'stats') {
    c.report = { open: Number(m.open) || 0, parked: Number(m.parked) || 0, at: Date.now() };
    if (Number.isFinite(m.idle)) touch(svc.id, Date.now() - Math.max(0, Number(m.idle)));
    if (c.report.open > 0) touch(svc.id);
  } else if (m.t === 'held') {
    c.report = { open: Number(m.open) || 0, parked: Number(m.parked) || 0, at: Date.now() };
    for (const w of c.heldWaiters.splice(0)) w({ open: c.report.open, parked: c.report.parked });
  } else if (m.t === 'wake') {
    touch(svc.id);
    if (svc.stopped) return sendTo(c, { t: 'fail' });
    void (async () => {
      const from = await whoIs(svc, String(m.peer ?? ''));
      await wake(svc.id, from ? `a connection from ${from}` : 'a connection on the private network'); // wake() releases or fails the gate
    })();
  }
}

/** Hold new connections while asleep, going to sleep, or waking up (until a replica is healthy). */
const heldFor = (svc: Service) => !!svc.sleeping || holding.has(svc.id) || isWaking(svc.id);

/** Bring each gate's state in line: held while asleep (or going to sleep), and the healthy replicas to send to. */
function syncAll() {
  for (const c of conns.values()) {
    const svc = servicesTable.get(c.serviceId);
    if (!svc) continue;
    const held = heldFor(svc);
    const targets = targetsOf(svc);
    const want = JSON.stringify({ held, targets });
    if (want === c.sent && Date.now() - c.sentAt < 30_000) continue;
    sendTo(c, { t: 'sync', held, targets });
    c.sent = want;
    c.sentAt = Date.now();
  }
}

// ─── replica names ───

/** containerId → whether it answers to the service's names ('full') or only to `<name>-<index>` ('gated'). */
const aliasMode = new Map<string, 'full' | 'gated'>();

async function modeOf(svc: Service, nodeId: string, containerId: string): Promise<'full' | 'gated' | null> {
  const known = aliasMode.get(containerId);
  if (known) return known;
  try {
    const info = await dockerFor(nodeId).inspectContainer(containerId);
    const have: string[] = info?.NetworkSettings?.Networks?.[networkName(svc.projectId)]?.Aliases ?? [];
    const mode = publicNames(svc).some((a) => have.includes(a)) ? 'full' : 'gated';
    aliasMode.set(containerId, mode);
    return mode;
  } catch {
    return null;
  }
}

async function rename(svc: Service, r: { containerId: string; nodeId: string; index: number }, gated: boolean) {
  const d = dockerFor(r.nodeId);
  const network = networkName(svc.projectId);
  await d.disconnectNetwork(network, r.containerId).catch(() => {});
  await d.connectNetwork(network, r.containerId, gated ? [`${svc.slug}-${r.index}`] : fullAliases(svc, r.index));
  aliasMode.set(r.containerId, gated ? 'gated' : 'full');
  await adopt(r.containerId, r.nodeId); // its address (or published port) may have changed
}

/**
 * Give the replicas the right names. To the gate: while stopped (asleep), or at once for services that couldn't sleep
 * before gates (anything but HTTP). Back to full names: at once (sleeping off, or the gate is gone).
 */
async function fixNames(svc: Service, gated: boolean) {
  if (svc.cluster || busy.has(svc.id)) return; // clusters name their members themselves; a deploy is left alone
  for (const r of replicasOf(svc.id)) {
    if (!isOnline(r.nodeId)) continue;
    const mode = await modeOf(svc, r.nodeId, r.containerId);
    if (!mode || (mode === 'gated') === gated) continue;
    if (gated && r.dockerState === 'running' && svc.protocol === 'http') continue; // wait until it sleeps
    try {
      await rename(svc, r, gated);
      if (gated && r.dockerState === 'running') recordActivity(SYSTEM, 'service.gated', `${svc.name}: connections now pass its wake gate (open connections were reset once)`, svc.projectId, svc.id);
    } catch (e) {
      console.error(`[wakegate] renaming ${svc.name} #${r.index}:`, (e as Error).message);
    }
  }
}

const gateUp = (serviceId: string) => !!conns.get(serviceId)?.ready;

// ─── keeping the gates in place ───

let running = false;
export async function reconcileGates() {
  if (running) return;
  running = true;
  try {
    const wanted = new Map<string, Service>();
    for (const svc of servicesTable.all()) if (gateWanted(svc)) wanted.set(svc.id, svc);
    for (const node of onlineNodes()) {
      const have = await dockerFor(node)
        .listContainers([GATE, `${LABEL.instance}=${INSTANCE_ID}`])
        .catch(() => null);
      if (!have) continue;
      // Gates no longer wanted: names back to the replicas first, then the gate goes.
      for (const c of have) {
        const sid = c.Labels[GATE];
        const svc = wanted.get(sid);
        if (svc && nodeOf(svc) === node) continue;
        const gone = servicesTable.get(sid);
        if (gone) await fixNames(gone, false);
        conns.get(sid)?.sock.destroy();
        conns.delete(sid);
        await dockerFor(node).removeContainer(c.Id, true).catch(() => {});
      }
      for (const svc of wanted.values()) {
        if (nodeOf(svc) !== node) continue;
        const spec = await specFor(svc).catch((e) => {
          problem(svc, (e as Error).message);
          return null;
        });
        if (!spec) continue;
        let cid: string | null = null;
        for (const c of have.filter((x) => x.Labels[GATE] === svc.id)) {
          if (!cid && c.Labels[`${GATE}.hash`] === spec.hash) {
            cid = c.Id;
            if (c.State !== 'running') await dockerFor(node).startContainer(c.Id).catch(() => {});
          } else {
            if (conns.get(svc.id)?.containerId === c.Id) conns.get(svc.id)?.sock.destroy();
            await dockerFor(node).removeContainer(c.Id, true).catch(() => {});
          }
        }
        if (!cid) {
          cid = await create(spec).catch((e) => {
            problem(svc, `its wake gate couldn’t start (${(e as Error).message})`);
            return null;
          });
          if (!cid) continue;
        }
        if (conns.get(svc.id)?.containerId !== cid) await connect(svc, node, cid, spec.ctrl);
      }
    }
    // Names: to the gate where it answers, back to the replicas where it doesn't (for a while).
    for (const svc of servicesTable.all()) {
      const want = wanted.has(svc.id);
      if (want && gateUp(svc.id)) {
        downSince.delete(svc.id);
        await fixNames(svc, true);
      } else if (want) {
        const since = downSince.get(svc.id) ?? Date.now();
        downSince.set(svc.id, since);
        if (Date.now() - since > DOWN_MS) await fixNames(svc, false);
      } else if (!svc.cluster && replicasOf(svc.id).some((r) => aliasMode.get(r.containerId) !== 'full')) {
        await fixNames(svc, false);
      }
    }
    for (const cid of aliasMode.keys()) if (!allRuntime().some((r) => r.containerId === cid)) aliasMode.delete(cid);
  } finally {
    running = false;
  }
}

// ─── what sleep.ts and the engine ask ───

const hooks: Parameters<typeof setGateHooks>[0] = {
  problem: gateProblem,
  report(serviceId) {
    const c = conns.get(serviceId);
    if (!c?.ready || !c.report || Date.now() - c.report.at > FRESH_MS) return null;
    return { open: c.report.open, parked: c.report.parked };
  },
  covers(serviceId) {
    const reps = replicasOf(serviceId);
    return reps.length > 0 && reps.every((r) => aliasMode.get(r.containerId) === 'gated');
  },
  hold(serviceId) {
    const c = conns.get(serviceId);
    if (!c?.ready) return Promise.resolve(null);
    holding.add(serviceId);
    return new Promise((resolve) => {
      const t = setTimeout(() => done(null), 5000);
      const done = (r: { open: number; parked: number } | null) => {
        clearTimeout(t);
        resolve(r);
      };
      c.heldWaiters.push(done);
      sendTo(c, { t: 'hold' });
    }).finally(() => holding.delete(serviceId)) as Promise<{ open: number; parked: number } | null>;
  },
  release(serviceId) {
    const c = conns.get(serviceId);
    const svc = servicesTable.get(serviceId);
    if (!c || !svc) return;
    const targets = targetsOf(svc);
    sendTo(c, { t: 'go', targets });
    c.sent = JSON.stringify({ held: false, targets });
    c.sentAt = Date.now();
  },
  fail(serviceId) {
    const c = conns.get(serviceId);
    if (c) sendTo(c, { t: 'fail' });
  },
  slept(serviceId) {
    const svc = servicesTable.get(serviceId);
    if (svc && gateUp(serviceId)) void fixNames(svc, true).catch(() => {});
  },
};

export function startWakeGates() {
  // Registered here, not at import, so engine.ts and sleep.ts are fully loaded first.
  setGatedNames((svc) => gateWanted(svc) && gateUp(svc.id));
  setGateHooks(hooks);
  const tick = () => void reconcileGates().catch((e) => console.error('[wakegate]', (e as Error).message));
  setTimeout(tick, 5000).unref();
  setInterval(tick, INTERVAL).unref();
  setInterval(syncAll, 2000).unref();
  onNodeChange(() => setTimeout(tick, 2000));
  // Sleeping turned on or off, a deploy finished: set the gate up (or take it away) without waiting for the next pass.
  let soon: NodeJS.Timeout | null = null;
  bus.subscribe((ev) => {
    if (ev.type !== 'service.updated' && ev.type !== 'deployment.updated') return;
    if (soon) return;
    soon = setTimeout(() => {
      soon = null;
      tick();
    }, 3000);
    soon.unref();
  });
}
