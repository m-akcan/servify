#!/usr/bin/env node
/**
 * Upgrades, end to end: an earlier PUBLISHED release, installed from its package, with real data, updated to this
 * checkout through its own updater — the real path: signed manifest, download, self-test, database copy, folder
 * swap, restart by a service manager — then checked; then two broken releases (one fails its self-test, one passes it
 * but can't start) that must leave or bring back the good version and its data; then the schema rule (a version must
 * refuse data it can't read) and the way back (the earlier release still reads the upgraded data).
 *
 *   node scripts/acceptance-upgrade.mjs                    from the newest release older than this checkout
 *   UPGRADE_FROM=v0.7.0 node scripts/acceptance-upgrade.mjs   from that release (the oldest we promise to update from)
 *
 * Starts its own Servify (no other one may use its ports: SERVIFY_PORT, default 7950, and the proxy/agent/TCP ports
 * of scripts/ci-acceptance.mjs, which runs it as the `upgrade` group). Builds this checkout's release package
 * (`pnpm build` first). Needs Docker and network access to github.com (GH_TOKEN, if set, for the release list).
 * The signing key is a throwaway one made here; the release feed is a local fake. Everything goes under
 * UPGRADE_WORK (default a new temp folder) and is removed afterwards, with the test project.
 */
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign as edSign, randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import http from 'node:http';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPO = process.env.SERVIFY_UPDATE_REPO || 'm-akcan/servify';
const PORT = Number(process.env.SERVIFY_PORT || 7950);
const PROXY = Number(process.env.SERVIFY_PROXY_PORT || 8450);
const FEED_PORT = Number(process.env.UPGRADE_FEED_PORT || 17898);
const BASE = `http://localhost:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (b) => createHash('sha256').update(b).digest('hex');
let failures = 0;
function check(name, ok, detail = '') {
  if (ok) console.log(`  ✓ ${name}`);
  else {
    failures++;
    console.log(`  ✗ ${name}${detail ? ` — ${String(detail).slice(0, 400)}` : ''}`);
  }
}
const parseV = (v) => v.replace(/^v/, '').split(/[.-]/).slice(0, 3).map(Number);
const newer = (a, b) => {
  const [x, y] = [parseV(a), parseV(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
};

const work = process.env.UPGRADE_WORK || mkdtempSync(join(tmpdir(), 'servify-upgrade-'));
const install = join(work, 'servify'); // the install folder the updater swaps (servify.prev / .next / .failed next to it)
const data = join(work, 'data');
const passFile = join(work, 'owner-pass');
mkdirSync(data, { recursive: true });
const password = randomBytes(18).toString('base64url');
writeFileSync(passFile, password, { mode: 0o600 });
const current = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;

// ───────────────────────────── the earlier release ─────────────────────────────
async function gh(path) {
  const res = await fetch(`https://api.github.com/repos/${REPO}${path}`, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'servify-acceptance', ...(process.env.GH_TOKEN ? { authorization: `Bearer ${process.env.GH_TOKEN}` } : {}) } });
  if (!res.ok) throw new Error(`GitHub ${path}: ${res.status}`);
  return res.json();
}
async function pickFrom() {
  const want = process.env.UPGRADE_FROM;
  if (want && want !== 'previous') return want.startsWith('v') ? want : `v${want}`;
  const list = await gh('/releases?per_page=50');
  const tags = list.filter((r) => !r.draft && !r.prerelease && /^v\d+\.\d+\.\d+$/.test(r.tag_name) && newer(current, r.tag_name)).map((r) => r.tag_name);
  if (!tags.length) throw new Error(`no published release older than ${current}`);
  return tags.sort((a, b) => (newer(a, b) ? -1 : 1))[0];
}
async function download(tag, into) {
  const v = tag.replace(/^v/, '');
  const url = (f) => `https://github.com/${REPO}/releases/download/${tag}/${f}`;
  const pkg = Buffer.from(await (await fetch(url(`servify-v${v}.tar.gz`))).arrayBuffer());
  const want = (await (await fetch(url(`servify-v${v}.tar.gz.sha256`))).text()).trim().split(/\s+/)[0];
  if (sha(pkg) !== want) throw new Error(`${tag}: the package doesn't match its .sha256`);
  const file = join(work, `servify-v${v}.tar.gz`);
  writeFileSync(file, pkg);
  rmSync(into, { recursive: true, force: true });
  mkdirSync(into, { recursive: true });
  execFileSync('tar', ['-xzf', file, '-C', into, '--strip-components=1']);
  return v;
}

// ───────────────────────────── the release feed (fake, signed with a throwaway key) ─────────────────────────────
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const pubB64 = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64');
const feed = { release: null };
const feedServer = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const rel = feed.release;
  if (u.pathname === '/repos/test/servify/releases/latest') {
    res.writeHead(rel ? 200 : 404, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(rel ? { tag_name: rel.tag, html_url: '', body: `Servify ${rel.version}`, published_at: new Date().toISOString(), assets: Object.keys(rel.files).map((n) => ({ name: n, browser_download_url: `http://127.0.0.1:${FEED_PORT}/dl/${n}` })) } : { message: 'Not Found' }));
  }
  const f = rel?.files[decodeURIComponent(u.pathname.replace(/^\/dl\//, ''))];
  if (u.pathname.startsWith('/dl/') && f) {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': f.length });
    return res.end(f);
  }
  res.writeHead(404);
  res.end();
});
/** Offer a package (a tar.gz of one top folder) as release `version`, with a manifest signed by the throwaway key. */
function offer(version, pkg) {
  const name = `servify-v${version}.tar.gz`;
  const manifest = Buffer.from(JSON.stringify({ format: 1, product: 'servify', version, tag: `v${version}`, createdAt: new Date().toISOString(), assets: { [name]: { sha256: sha(pkg), size: pkg.length } } }, null, 2) + '\n');
  feed.release = { tag: `v${version}`, version, files: { [name]: pkg, [`${name}.sha256`]: Buffer.from(`${sha(pkg)}  ${name}\n`), [`servify-v${version}.manifest.json`]: manifest, [`servify-v${version}.manifest.json.sig`]: Buffer.from(edSign(null, manifest, privateKey).toString('base64') + '\n') } };
}
/** This checkout's package, unpacked, changed by `edit(dir)`, packed again as `version`. */
function variant(goodPkgFile, version, edit) {
  const dir = join(work, `variant-${version}-${randomBytes(3).toString('hex')}`);
  const top = join(dir, `servify-v${version}`);
  mkdirSync(top, { recursive: true });
  execFileSync('tar', ['-xzf', goodPkgFile, '-C', top, '--strip-components=1']);
  const pj = JSON.parse(readFileSync(join(top, 'package.json'), 'utf8'));
  pj.version = version;
  writeFileSync(join(top, 'package.json'), JSON.stringify(pj, null, 2) + '\n');
  edit(top);
  const out = join(dir, `servify-v${version}.tar.gz`);
  execFileSync('tar', ['-czf', out, '-C', dir, `servify-v${version}`]);
  return readFileSync(out);
}

// ───────────────────────────── the service manager ─────────────────────────────
const ENV = {
  ...process.env,
  SERVIFY_DATA_DIR: data,
  SERVIFY_PORT: String(PORT),
  SERVIFY_PROXY_PORT: String(PROXY),
  SERVIFY_HTTPS_PORT: process.env.SERVIFY_HTTPS_PORT || '8850',
  SERVIFY_TCP_PORT_START: process.env.SERVIFY_TCP_PORT_START || '19500',
  SERVIFY_AGENT_PORT: process.env.SERVIFY_AGENT_PORT || '7951',
  SERVIFY_SUPERVISED: '1',
  SERVIFY_UPDATE_FEED: `http://127.0.0.1:${FEED_PORT}/repos/test/servify/releases/latest`,
  SERVIFY_UPDATE_KEYS: pubB64,
  SERVIFY_UPDATE_CHECK: '0',
  SERVIFY_MOBILE_MIRROR: '0',
  SERVIFY_UPDATE_DEADLINE_MS: '60000',
};
delete ENV.SERVIFY_AUTH;
let log = '';
const keepLog = (b) => {
  log += b.toString();
  if (log.length > 300_000) log = log.slice(-150_000);
};
/**
 * Starts `<dir>/server/bin/servify.mjs start` again whenever it exits (like systemd's Restart=), up to a limit. Each
 * supervise() is a generation: a restart scheduled by an earlier one never starts anything, and every child started is
 * tracked until it exits — so stopping stops all of them, whichever one came last.
 */
const manager = { on: false, gen: 0, child: null, children: new Set(), starts: 0, exits: [] };
function supervise(dir) {
  manager.on = true;
  const gen = ++manager.gen;
  const start = () => {
    if (!manager.on || manager.gen !== gen) return;
    if (manager.starts >= 25) {
      console.log('  … the service manager gives up (25 starts)');
      manager.on = false;
      return;
    }
    manager.starts++;
    // Its own process group: stopping it stops whatever it started too, so nothing outlives the run on these ports.
    const c = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(dir, 'server/bin/servify.mjs'), 'start'], { env: ENV, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    manager.child = c;
    manager.children.add(c);
    c.stdout.on('data', keepLog);
    c.stderr.on('data', keepLog);
    c.on('exit', (code) => {
      manager.children.delete(c);
      manager.exits.push(code);
      if (manager.child === c) manager.child = null;
      setTimeout(start, 700);
    });
  };
  start();
}
const killGroup = (c, sig) => {
  try {
    process.kill(-c.pid, sig);
  } catch {
    try {
      c.kill(sig);
    } catch {}
  }
};
async function stopManager() {
  manager.on = false;
  manager.gen++;
  for (const c of [...manager.children]) {
    await new Promise((r) => {
      if (c.exitCode !== null || c.signalCode !== null) return r();
      c.once('exit', r);
      killGroup(c, 'SIGTERM');
      setTimeout(() => killGroup(c, 'SIGKILL'), 20_000).unref();
    });
    killGroup(c, 'SIGKILL'); // anything it started that is still there
  }
  manager.child = null;
  await portFree();
}
/** Wait until nothing listens on the dashboard port; if something keeps it, say what (for the log). */
async function portFree(ms = 30_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const busy = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(2000) }).then(() => true, () => false);
    if (!busy) return true;
    await sleep(500);
  }
  const who = spawnSync('sh', ['-c', `(ss -ltnp 2>/dev/null || lsof -nP -iTCP:${PORT} -sTCP:LISTEN 2>/dev/null) | grep -E ':${PORT}\\b' | head -3`], { encoding: 'utf8' }).stdout.trim();
  console.log(`  … port ${PORT} is still in use: ${who || 'by an unknown process'}`);
  return false;
}
/** One start without the manager (for a start that must refuse): its exit code and output. */
function runOnce(dir, ms = 60_000) {
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(dir, 'server/bin/servify.mjs'), 'start'], { env: ENV, encoding: 'utf8', timeout: ms });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}
async function healthy(version, ms = 240_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      const h = await (await fetch(`${BASE}/api/health`)).json();
      if (h.version === version && h.ok) return h;
    } catch {}
    await sleep(1000);
  }
  return null;
}

// ───────────────────────────── the API ─────────────────────────────
let cookie = '';
async function api(method, path, body) {
  const res = await fetch(`${BASE}/api${path}`, { method, headers: { 'content-type': 'application/json', origin: BASE, ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${json?.error ?? text.slice(0, 200)}`);
  return json;
}
async function signIn() {
  await api('POST', '/auth/setup', { password }).catch(() => {});
  const res = await fetch(`${BASE}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: BASE }, body: JSON.stringify({ password }) });
  cookie = (res.headers.get('set-cookie') ?? '').split(';')[0];
  return res.ok && !!cookie;
}
async function waitFor(fn, ms, label) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {}
    await sleep(1000);
  }
  console.log(`  … timed out waiting for ${label}`);
  return null;
}
function hit(host, path = '/') {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: PROXY, path, headers: { host }, agent: false, timeout: 8000 }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    req.on('error', (e) => resolve({ status: 0, body: e.message }));
    req.on('timeout', () => req.destroy());
  });
}
const containers = (serviceId) => execFileSync('docker', ['ps', '-q', '--no-trunc', '--filter', `label=servify.service=${serviceId}`], { encoding: 'utf8' }).split('\n').filter(Boolean).sort();
const schema = () => {
  const d = new DatabaseSync(join(data, 'servify.db'), { readOnly: true });
  try {
    const r = d.prepare("SELECT value FROM kv WHERE key = 'schema'").get();
    return r ? JSON.parse(r.value) : null;
  } finally {
    d.close();
  }
};

// ───────────────────────────── the run ─────────────────────────────
let project = null;
async function main() {
  await new Promise((r, j) => feedServer.once('error', j).listen(FEED_PORT, '127.0.0.1', r));
  check(`port ${PORT} is free before the run`, await portFree());
  const fromTag = await pickFrom();
  console.log(`\n▸ upgrade: ${fromTag} → ${current} (this checkout)`);
  const from = await download(fromTag, install);
  check(`${fromTag} downloaded and matches its checksum`, existsSync(join(install, 'server/bin/servify.mjs')));
  console.log('  building this checkout’s release package…');
  const pkgDir = join(work, 'pkg');
  execFileSync(process.execPath, [join(root, 'scripts/release.mjs'), '--out', pkgDir], { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] });
  const goodFile = join(pkgDir, `servify-v${current}.tar.gz`);
  const good = readFileSync(goodFile);

  supervise(install);
  check(`${from} starts`, !!(await healthy(from)), log.slice(-1500));
  check('signing in as the owner works', await signIn());

  // ── Real data, made by the earlier release.
  console.log(`\n▸ data made by ${from}`);
  project = await api('POST', '/projects', { name: `upgrade-${Date.now().toString(36)}` });
  const secret = `canary-${randomBytes(8).toString('hex')}`;
  const marker = `kept-${randomBytes(6).toString('hex')}`;
  await api('PATCH', `/projects/${project.id}`, { variables: { REGION: 'eu-1', SHARED_KEY: secret }, secretKeys: ['SHARED_KEY'] });
  const web = (await api('POST', `/projects/${project.id}/services`, { name: 'web', image: 'nginx:alpine', port: 80, env: { API_SECRET: secret, FROM_SHARED: '${{shared.REGION}}' }, deploy: false })).service;
  await api('PATCH', `/services/${web.id}`, { secretKeys: ['API_SECRET'], volumes: [{ name: 'site', mountPath: '/usr/share/nginx/html' }], domains: ['upgrade-web.localhost'] });
  await api('POST', `/services/${web.id}/deploy`);
  const who = (await api('POST', `/projects/${project.id}/services`, { name: 'who', image: 'traefik/whoami', port: 80, replicas: 2, deploy: false })).service;
  await api('PATCH', `/services/${who.id}`, { domains: ['upgrade-who.localhost'] });
  await api('POST', `/services/${who.id}/deploy`);
  const up = async (s, n = 1) => waitFor(async () => (await api('GET', `/services/${s.id}`)).status === 'running' && containers(s.id).length >= n, 240_000, `${s.name} running`);
  check('a service with a volume, a secret and a domain runs', !!(await up(web)));
  check('a service with two replicas runs', !!(await up(who, 2)));
  await api('POST', `/services/${web.id}/exec`, { command: `sh -c 'echo ${marker} > /usr/share/nginx/html/index.html'` });
  check('its site serves the file in its volume', (await waitFor(async () => (await hit('upgrade-web.localhost')).body.includes(marker), 30_000, 'site')) === true);
  const backup = await api('POST', `/services/${web.id}/backups`, {});
  check('a backup of the volume', backup.status === 'succeeded', backup.status);
  const tokenOut = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(install, 'server/bin/servify.mjs'), 'token', 'upgrade-test'], { env: ENV, encoding: 'utf8' });
  const token = tokenOut.match(/svf_[A-Za-z0-9_-]+/)?.[0];
  check('an API token', !!token);
  const sink = { hits: 0 };
  const sinkServer = http.createServer((req, res) => {
    sink.hits++;
    req.resume();
    res.end('ok');
  });
  await new Promise((r) => sinkServer.listen(0, '127.0.0.1', r));
  const channel = await api('POST', '/settings/notifications/channels', { name: 'upgrade', type: 'webhook', url: `http://127.0.0.1:${sinkServer.address().port}/hook`, events: ['deploy.succeeded'] });
  const baseline = async () => ({ web: containers(web.id), who: containers(who.id), webDep: (await api('GET', `/services/${web.id}`)).activeDeploymentId, whoDep: (await api('GET', `/services/${who.id}`)).activeDeploymentId });
  let before = await baseline();

  // ── The update, the way the dashboard does it.
  console.log(`\n▸ the update to ${current} (signed release, self-test, database copy, folder swap, restart)`);
  offer(current, good);
  const chk = await api('POST', '/system/update/check');
  check(`${from} sees ${current} as an update it may install`, chk.available === true && !chk.blocked, JSON.stringify({ available: chk.available, blocked: chk.blocked, error: chk.error }));
  const t0 = Date.now();
  const inst = await api('POST', '/system/update', { version: current }).catch((e) => ({ error: e.message }));
  check('the update is accepted', inst?.to === current, JSON.stringify(inst));
  const after = await healthy(current, 300_000);
  check(`${current} runs after the restart`, !!after, log.slice(-2500));
  console.log(`  (${Math.round((Date.now() - t0) / 1000)}s from "Update" to the new version serving)`);
  check('the old version is kept next to the install', existsSync(`${install}.prev`) && JSON.parse(readFileSync(join(`${install}.prev`, 'package.json'), 'utf8')).version === from);
  check('signing in still works (same password)', await signIn());
  const st = await waitFor(async () => {
    const s = await api('GET', '/system/update');
    return s.lastUpdate?.state === 'confirmed' && s;
  }, 120_000, 'the update confirmed');
  check('the update is confirmed (healthy: dashboard and Docker)', !!st, JSON.stringify(st?.lastUpdate));
  const sc = schema();
  check('the database carries the schema record', sc?.version >= 1 && sc?.compat >= 1 && sc?.by === current, JSON.stringify(sc));

  console.log('\n▸ everything is still there');
  const checkAll = async (label) => {
    // A fresh start takes the running containers over (they keep running) and routes them again: how long until both
    // sites answer is a gap visitors see, so it is measured, and must stay short.
    const t = Date.now();
    const settled = await waitFor(async () => {
      const a = await api('GET', `/services/${web.id}`);
      const b = await api('GET', `/services/${who.id}`);
      return a.status === 'running' && b.status === 'running' && (await hit('upgrade-web.localhost')).body.includes(marker) && (await hit('upgrade-who.localhost')).status === 200;
    }, 90_000, `${label}: both sites answering`);
    console.log(`  (${label}: both sites answered ${Math.round((Date.now() - t) / 100) / 10}s after the checks began)`);
    check(`${label}: both sites answer again within 90 s`, !!settled);
    const w = await api('GET', `/services/${web.id}`);
    const o = await api('GET', `/services/${who.id}`);
    check(`${label}: both services running, on the same deployments`, w.status === 'running' && o.status === 'running' && w.activeDeploymentId === before.webDep && o.activeDeploymentId === before.whoDep, `${w.status} ${o.status} ${w.activeDeploymentId} ${o.activeDeploymentId}`);
    check(`${label}: the containers kept running (not recreated)`, JSON.stringify(containers(web.id)) === JSON.stringify(before.web) && JSON.stringify(containers(who.id)) === JSON.stringify(before.who), JSON.stringify({ now: [containers(web.id).length, containers(who.id).length] }));
    check(`${label}: the secret variable reads back (encryption key and data intact)`, w.env?.API_SECRET === secret);
    const p = await api('GET', `/projects/${project.id}`);
    check(`${label}: the shared variables are intact`, p.project?.variables?.REGION === 'eu-1' && p.project?.variables?.SHARED_KEY === secret, JSON.stringify(Object.keys(p.project?.variables ?? {})));
    check(`${label}: the site serves the volume's file through the router`, (await hit('upgrade-web.localhost')).body.includes(marker));
    const ids = new Set();
    for (let i = 0; i < 6; i++) ids.add((await hit('upgrade-who.localhost')).body.match(/Hostname: (\S+)/)?.[1]);
    check(`${label}: requests are spread over both replicas`, ids.size === 2, [...ids].join(','));
    const tk = await fetch(`${BASE}/api/projects`, { headers: { authorization: `Bearer ${token}` } });
    check(`${label}: the API token works`, tk.ok, tk.status);
    const bks = await api('GET', `/services/${web.id}/backups`);
    check(`${label}: the backup is listed`, bks.some((b) => b.id === backup.id && b.status === 'succeeded'));
    const chs = await api('GET', '/settings');
    check(`${label}: the notification channel is kept`, JSON.stringify(chs).includes(channel.id));
  };
  await checkAll('after the update');

  // ── Boot migrations run again on every start: a second start of the new version must find nothing to break.
  console.log('\n▸ a second start of the new version');
  manager.child?.kill('SIGTERM');
  await sleep(3000);
  check(`${current} comes back after a plain restart`, !!(await healthy(current)));
  await signIn();
  await checkAll('after a restart');

  // ── It still works: a deploy, a restore.
  console.log('\n▸ the new version at work');
  const redeploy = await api('POST', `/services/${who.id}/deploy`);
  const done = await waitFor(async () => {
    const d = (await api('GET', `/services/${who.id}/deployments?limit=1`))[0];
    return d && d.id === redeploy.id && ['active', 'failed'].includes(d.status) && d;
  }, 180_000, 'redeploy');
  check('a redeploy goes live', done?.status === 'active', done?.status);
  check('…and the notification channel made before the update fires', (await waitFor(async () => sink.hits > 0, 20_000, 'notification')) === true);
  await api('POST', `/services/${web.id}/exec`, { command: `sh -c 'echo changed > /usr/share/nginx/html/index.html'` });
  await api('POST', `/backups/${backup.id}/restore`);
  const restored = await waitFor(async () => !(await api('GET', `/services/${web.id}`)).restoring && (await hit('upgrade-web.localhost')).body.includes(marker), 240_000, 'restore');
  check('the backup made by the earlier release restores', restored === true);
  before = await baseline(); // the redeploy and the restore replaced containers: what the rollback must keep from here

  // ── A broken release that fails its self-test: nothing changes.
  const bump = (v, n) => {
    const [a, b, c] = parseV(v);
    return `${a}.${b}.${c + n}`;
  };
  const broken = bump(current, 1);
  console.log(`\n▸ a broken release (${broken}) that fails its self-test`);
  offer(
    broken,
    variant(goodFile, broken, (dir) => writeFileSync(join(dir, 'server/src/api.ts'), "throw new Error('broken on purpose (self-test)');\n")),
  );
  await api('POST', '/system/update/check');
  const refused = await api('POST', '/system/update', { version: broken }).catch((e) => e.message);
  check('it is refused before anything is switched', typeof refused === 'string' && /self-test/.test(refused), String(refused).slice(0, 300));
  check(`${current} keeps running, from the same folder`, (await (await fetch(`${BASE}/api/health`)).json()).version === current && JSON.parse(readFileSync(join(install, 'package.json'), 'utf8')).version === current);

  // ── A broken release that passes its self-test but can't start — and changes the data on the way down: the guard must
  // put back the folder AND the database copy, or the good version would refuse the changed data.
  console.log(`\n▸ a broken release (${broken}) that passes its self-test but can't start`);
  offer(
    broken,
    variant(goodFile, broken, (dir) => {
      const main = join(dir, 'server/src/main.ts');
      writeFileSync(main, `import { db } from './db.ts';\ndb.prepare("UPDATE kv SET value = ? WHERE key = 'schema'").run(JSON.stringify({ version: 999, compat: 999, by: '${broken}', at: Date.now() }));\nthrow new Error('broken on purpose (start)');\n${readFileSync(main, 'utf8')}`);
    }),
  );
  await api('POST', '/system/update/check');
  const startsBefore = manager.starts;
  const accepted = await api('POST', '/system/update', { version: broken }).catch((e) => ({ error: e.message }));
  check('it is accepted (its self-test passes)', accepted?.to === broken, JSON.stringify(accepted));
  const back = await waitFor(async () => {
    const h = await (await fetch(`${BASE}/api/health`)).json();
    return h.version === current && manager.starts - startsBefore >= 4 && h;
  }, 300_000, 'rolled back');
  check(`after three failed starts ${current} is back`, !!back, log.slice(-2500));
  check('…from its own folder, with the broken one kept aside', JSON.parse(readFileSync(join(install, 'package.json'), 'utf8')).version === current && existsSync(`${install}.failed`));
  const sc2 = schema();
  check('…and the database from before the switch (the broken start’s change undone)', sc2?.compat === 1 && sc2?.by === current, JSON.stringify(sc2));
  await signIn();
  const st2 = await waitFor(async () => {
    const s = await api('GET', '/system/update');
    return s.lastUpdate?.state === 'rolled-back' && s;
  }, 30_000, 'rolled-back state');
  check('the update says it was rolled back, and why', !!st2 && /didn't start properly/.test(st2.lastUpdate.error ?? ''), JSON.stringify(st2?.lastUpdate));
  await checkAll('after the rollback').catch((e) => check('after the rollback: the data reads', false, e.message));

  // ── The schema rule: data a version can't read is refused before anything is written, with the way back.
  console.log('\n▸ the schema rule');
  await stopManager();
  const dbFile = join(data, 'servify.db');
  const keep = schema();
  {
    const d = new DatabaseSync(dbFile);
    d.prepare("UPDATE kv SET value = ? WHERE key = 'schema'").run(JSON.stringify({ version: 999, compat: 999, by: '99.0.0', at: Date.now() }));
    d.close();
  }
  const refuse = runOnce(install, 60_000);
  check(`${current} refuses data that needs a newer schema (exit 78, before writing)`, refuse.code === 78 && /can't read safely/.test(refuse.out) && schema()?.by === '99.0.0', `${refuse.code} ${refuse.out.slice(-600)}`);
  check('…and says what to do', /Start Servify 99\.0\.0 or newer/.test(refuse.out), refuse.out.slice(-400));
  {
    const d = new DatabaseSync(dbFile);
    d.prepare("UPDATE kv SET value = ? WHERE key = 'schema'").run(JSON.stringify(keep));
    d.close();
  }

  // ── The way back: the earlier release still reads the upgraded data (until a change raises the schema's compat).
  console.log(`\n▸ back to ${from} on the upgraded data`);
  const oldDir = join(work, `servify-${from}`);
  await download(fromTag, oldDir);
  supervise(oldDir);
  check(`${from} starts on the data ${current} wrote`, !!(await healthy(from)), log.slice(-1500));
  check(`${from}: signing in works`, await signIn());
  // Like any fresh start, it takes the running containers over first ("deploying" for a moment).
  const p = (await waitFor(async () => {
    const x = await api('GET', `/projects/${project.id}`);
    return x.services?.length === 2 && x.services.every((s) => s.status === 'running') && x;
  }, 90_000, `${from}: services running`)) ?? (await api('GET', `/projects/${project.id}`).catch((e) => ({ error: e.message })));
  check(`${from}: the project and its services read back`, p.services?.length === 2 && p.services.every((s) => s.status === 'running'), JSON.stringify(p.error ?? p.services?.map((s) => s.status)));
  const w = await api('GET', `/services/${web.id}`).catch(() => null);
  check(`${from}: the secret still reads back`, w?.env?.API_SECRET === secret);
  const sc3 = schema();
  // Never lowered by an older version; a release from before the record (≤ 0.8.3) doesn't touch it at all. (0.8.4 still
  // wrote its own version as "by" for data of the same schema; from 0.8.5 the newest version stays.)
  const hasRecord = !newer('0.8.4', from);
  check(`${from} doesn't lower the schema record`, sc3 && sc3.version >= sc.version && sc3.compat >= sc.compat && (hasRecord || sc3.by === current), JSON.stringify(sc3));
  sinkServer.close();
}

let crashed = null;
try {
  await main();
} catch (e) {
  crashed = e;
  failures++;
  console.log(`  ✗ the run stopped: ${e.stack ?? e.message}`);
}
// Clean up through whichever version runs (or start this checkout's to do it).
try {
  if (project) {
    if (!manager.on || !(await fetch(`${BASE}/api/health`).then((r) => r.ok, () => false))) {
      await stopManager();
      supervise(install);
      await healthy(JSON.parse(readFileSync(join(install, 'package.json'), 'utf8')).version, 120_000);
    }
    await signIn();
    await api('DELETE', `/projects/${project.id}?deleteVolumes=1`).catch((e) => console.log(`  (cleanup: ${e.message})`));
    await sleep(4000);
  }
} catch {}
await stopManager();
check(`nothing is left listening on port ${PORT}`, manager.children.size === 0 && (await portFree(5000)));
feedServer.close();
// Indented with a bar: Servify's own ✗ lines must not read as this test's checks.
if (failures) console.log(`\nServify's output (last lines):\n${log.split('\n').slice(-60).map((l) => `  | ${l}`).join('\n')}`);
if (!process.env.KEEP && !process.env.UPGRADE_WORK) rmSync(work, { recursive: true, force: true });
console.log(failures ? `\n${failures} check(s) failed${crashed ? ' (the run stopped early)' : ''}` : '\nall upgrade checks passed');
process.exit(failures ? 1 : 0);
