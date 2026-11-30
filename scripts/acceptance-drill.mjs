#!/usr/bin/env node
/**
 * Recovery drills, end to end (scripts/ci-acceptance.mjs runs it as the `recovery` group; standalone: it starts its own
 * Servify instances on SERVIFY_PORT etc., default 7950).
 *
 *   1. A "real" Servify (this checkout): a service with a volume, backed up to S3 (a local MinIO) and scheduled every
 *      minute, a notification channel, and Servify's own backup to a folder with a recovery key.
 *   2. It stops; its containers keep running (as on a real machine that's still up).
 *   3. `servify recover <file> --key <key> --drill` into a fresh data folder, and that copy starts.
 *   4. The drill: recovery refuses while the original's containers share this Docker; once they're gone ("the machine is
 *      lost"), it brings the service back from S3 with its data — while the bucket stays exactly as it was (no new
 *      objects, none deleted: the safety backup stays local), nothing is notified, no scheduled backup runs, and backups
 *      to S3, deleting them, DNS and Servify's own backup are refused. Ending the drill makes it a real Servify.
 *
 * Also the first end-to-end check of Servify's own backup and `servify recover`. Needs Docker; MinIO from Chainguard
 * (SERVIFY_ACC_S3_IMAGE / SERVIFY_ACC_MC_IMAGE to change). Everything is removed afterwards.
 */
import { spawn, execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import http from 'node:http';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.SERVIFY_PORT || 7950);
const PROXY = Number(process.env.SERVIFY_PROXY_PORT || 8450);
const BASE = `http://localhost:${PORT}`;
const S3_IMAGE = process.env.SERVIFY_ACC_S3_IMAGE || 'cgr.dev/chainguard/minio:latest';
const MC_IMAGE = process.env.SERVIFY_ACC_MC_IMAGE || 'cgr.dev/chainguard/minio-client:latest';
const MINIO = 'servify-acc-drill-minio';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (name, ok, detail = '') => {
  if (ok) console.log(`  ✓ ${name}`);
  else {
    failures++;
    console.log(`  ✗ ${name}${detail ? ` — ${String(detail).slice(0, 400)}` : ''}`);
  }
};

const work = process.env.DRILL_WORK || mkdtempSync(join(tmpdir(), 'servify-drill-'));
const dataA = join(work, 'real');
const dataB = join(work, 'drill');
const selfDest = join(work, 'self-backups');
for (const d of [dataA, selfDest]) mkdirSync(d, { recursive: true });
const password = randomBytes(18).toString('base64url');
const ENV = { ...process.env, SERVIFY_PORT: String(PORT), SERVIFY_PROXY_PORT: String(PROXY), SERVIFY_HTTPS_PORT: process.env.SERVIFY_HTTPS_PORT || '8850', SERVIFY_TCP_PORT_START: process.env.SERVIFY_TCP_PORT_START || '19500', SERVIFY_AGENT_PORT: process.env.SERVIFY_AGENT_PORT || '7951', SERVIFY_UPDATE_CHECK: '0', SERVIFY_MOBILE_MIRROR: '0' };
delete ENV.SERVIFY_AUTH;

let log = '';
let child = null;
function start(data) {
  child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(root, 'server/bin/servify.mjs'), 'start'], { env: { ...ENV, SERVIFY_DATA_DIR: data }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (b) => (log = (log + b).slice(-200_000)));
  child.stderr.on('data', (b) => (log = (log + b).slice(-200_000)));
}
async function stop() {
  const c = child;
  child = null;
  if (!c || c.exitCode !== null) return;
  await new Promise((r) => {
    c.once('exit', r);
    c.kill('SIGTERM');
    setTimeout(() => c.kill('SIGKILL'), 20_000).unref();
  });
}
async function up(ms = 90_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await fetch(`${BASE}/api/auth/status`).then((r) => r.ok, () => false)) return true;
    await sleep(700);
  }
  return false;
}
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
const err = (p) => p.then(() => 'ok', (e) => String(e.message));
async function signIn() {
  await api('POST', '/auth/setup', { password }).catch(() => {});
  const res = await fetch(`${BASE}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: BASE }, body: JSON.stringify({ password }) });
  cookie = (res.headers.get('set-cookie') ?? '').split(';')[0];
  return res.ok;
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
const hit = (host) =>
  new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: PROXY, path: '/', headers: { host }, agent: false, timeout: 8000 }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    req.on('error', (e) => resolve({ status: 0, body: e.message }));
    req.on('timeout', () => req.destroy());
  });
const kvOf = (data, key) => {
  const d = new DatabaseSync(join(data, 'servify.db'), { readOnly: true });
  try {
    return d.prepare('SELECT value FROM kv WHERE key = ?').get(key)?.value ?? null;
  } finally {
    d.close();
  }
};
const docker = (...a) => spawnSync('docker', a, { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
function findFiles(dir, re) {
  const out = [];
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) out.push(...findFiles(p, re));
    else if (re.test(f)) out.push(p);
  }
  return out;
}

// ── MinIO (generated credentials, never printed) and a notification sink.
const s3user = `acc${randomBytes(5).toString('hex')}`;
const s3pass = randomBytes(20).toString('hex');
const mEnv = { ...process.env, MINIO_ROOT_USER: s3user, MINIO_ROOT_PASSWORD: s3pass, MC_HOST_acc: `http://${s3user}:${s3pass}@127.0.0.1:9000` };
const mc = (args) => execFileSync('docker', ['run', '--rm', '--network', `container:${MINIO}`, '-e', 'MC_HOST_acc', MC_IMAGE, '--config-dir', '/tmp/mc', ...args], { env: mEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const objects = () =>
  mc(['ls', '-r', '--json', 'acc/servify-drill'])
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((o) => o.type === 'file')
    .map((o) => `${o.key} ${o.size}`)
    .sort();
const notes = [];
const sink = http.createServer((req, res) => {
  let b = '';
  req.on('data', (c) => (b += c));
  req.on('end', () => {
    notes.push({ at: Date.now(), body: b });
    res.end('ok');
  });
});

let instanceA = null;
let instanceB = null;
let projectId = null;
async function main() {
  spawnSync('docker', ['rm', '-f', '-v', MINIO]);
  execFileSync('docker', ['run', '-d', '--name', MINIO, '--log-driver', 'none', '-e', 'MINIO_ROOT_USER', '-e', 'MINIO_ROOT_PASSWORD', '--tmpfs', '/data:rw,uid=65532,gid=65532', '-p', '127.0.0.1::9000', S3_IMAGE, 'server', '/data'], { env: mEnv, stdio: 'ignore' });
  const minioPort = Number(execFileSync('docker', ['port', MINIO, '9000/tcp'], { encoding: 'utf8' }).trim().split('\n')[0].split(':').pop());
  await waitFor(async () => (mc(['ready', 'acc']), true), 60_000, 'minio');
  mc(['mb', '-p', 'acc/servify-drill']);
  await new Promise((r) => sink.listen(0, '127.0.0.1', r));

  // ── 1. The real Servify.
  console.log('\n▸ the real Servify: a backed-up service, a channel, and its own backup');
  start(dataA);
  check('it starts', await up(), log.slice(-1500));
  check('signing in works', await signIn());
  instanceA = kvOf(dataA, 'instance_id');
  const s3 = await api('POST', '/settings/backups/destinations', { name: 'Offsite', type: 's3', endpoint: `http://127.0.0.1:${minioPort}`, region: 'us-east-1', bucket: 'servify-drill', prefix: 'real', accessKeyId: s3user, secretAccessKey: s3pass, forcePathStyle: true });
  const folder = await api('POST', '/settings/backups/destinations', { name: 'Self', type: 'local', path: selfDest });
  const P = await api('POST', '/projects', { name: `drill-${Date.now().toString(36)}` });
  projectId = P.id;
  const vault = (await api('POST', `/projects/${P.id}/services`, { name: 'vault', image: 'nginx:alpine', port: 80, deploy: false })).service;
  await api('PATCH', `/services/${vault.id}`, { volumes: [{ name: 'site', mountPath: '/usr/share/nginx/html' }], domains: ['drill-vault.localhost'] });
  await api('POST', `/services/${vault.id}/deploy`);
  check('the service runs', !!(await waitFor(async () => (await api('GET', `/services/${vault.id}`)).status === 'running', 180_000, 'vault running')));
  const marker = `precious-${randomBytes(6).toString('hex')}`;
  await api('POST', `/services/${vault.id}/exec`, { command: `sh -c 'echo ${marker} > /usr/share/nginx/html/index.html'` });
  check('its volume serves the file', (await waitFor(async () => (await hit('drill-vault.localhost')).body.includes(marker), 30_000, 'marker')) === true);
  const bak = await api('POST', `/services/${vault.id}/backups`, { destinationId: s3.id });
  check('a backup to S3', bak.status === 'succeeded', bak.error ?? bak.status);
  await api('PATCH', `/services/${vault.id}`, { backup: { enabled: true, schedule: '* * * * *', destinationId: s3.id } });
  await api('POST', '/settings/notifications/channels', { name: 'drill-sink', type: 'webhook', url: `http://127.0.0.1:${sink.address().port}/hook`, events: ['deploy.succeeded', 'deploy.failed', 'backup.failed', 'service.crashed'] });
  const key = await api('POST', '/settings/self-backup/key');
  const keyFile = join(work, 'recovery-key.txt');
  writeFileSync(keyFile, key.line, { mode: 0o600 });
  await api('PUT', '/settings/self-backup', { enabled: true, destinationId: folder.id, hour: 3 });
  await api('POST', '/settings/self-backup/run');
  const ran = await waitFor(async () => {
    const st = await api('GET', '/settings/self-backup');
    return !st.running && st.runs?.[0] && st.runs[0];
  }, 120_000, 'self-backup');
  const files = findFiles(selfDest, /\.svfbak$/);
  check('Servify’s own backup is made (an .svfbak file)', ran?.ok === true && files.length === 1, JSON.stringify({ ran, files: files.length }));
  const bucketBefore = objects();
  check('the bucket holds the service backup', bucketBefore.length >= 1, JSON.stringify(bucketBefore));
  await stop();
  const theirs = docker('ps', '-q', '--filter', `label=servify.instance=${instanceA}`);
  check('the real Servify stopped; its containers keep running', theirs.length >= 1, String(theirs.length));

  // ── 2. The drill copy.
  console.log('\n▸ servify recover --drill');
  const rec = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(root, 'server/bin/servify.mjs'), 'recover', files[0], '--key', keyFile, '--drill'], { env: { ...ENV, SERVIFY_DATA_DIR: dataB }, encoding: 'utf8' });
  check('it restores into a fresh folder, as a drill', rec.status === 0 && /RECOVERY DRILL/.test(rec.stdout), `${rec.status} ${rec.stdout.slice(-300)} ${rec.stderr.slice(-300)}`);
  instanceB = kvOf(dataB, 'instance_id');
  check('the drill copy has its own instance id', !!instanceB && instanceB !== instanceA && /^ins_drill/.test(instanceB), instanceB);
  log = '';
  const drillStarted = Date.now();
  start(dataB);
  check('the drill copy starts', await up(), log.slice(-1500));
  check('it says at start what stays off', /Recovery drill/.test(log) && /\[drill\] automatic DNS: off/.test(log) && /\[drill\] scheduled backups/.test(log), log.slice(-1200));
  check('the owner password is the same (signing in works)', await signIn());
  const sys = await api('GET', '/system');
  check('/system says it is a drill, and from which instance', sys.drill?.from?.instance === instanceA, JSON.stringify(sys.drill));
  const pending = await api('GET', '/recovery');
  check('the service waits, stopped, in the recovery list', pending?.items?.some((i) => i.serviceId === vault.id && i.state === 'waiting'), JSON.stringify(pending?.items));

  console.log('\n▸ the drill refuses a Docker that also holds the original');
  const shared = await err(api('POST', '/recovery/run', {}));
  check('recovery is refused while the original’s containers are on this Docker', /409/.test(shared) && /also holds the original Servify/.test(shared), shared);

  // "The machine is lost": its containers and volumes go.
  for (const c of docker('ps', '-aq', '--filter', `label=servify.instance=${instanceA}`)) spawnSync('docker', ['rm', '-f', c]);
  for (const v of docker('volume', 'ls', '-q', '--filter', `label=servify.instance=${instanceA}`)) spawnSync('docker', ['volume', 'rm', v]);

  console.log('\n▸ the recovery, from S3, touching nothing there');
  await api('POST', '/recovery/run', {});
  const done = await waitFor(async () => {
    const r = await api('GET', '/recovery');
    const it = r?.items?.find((i) => i.serviceId === vault.id);
    return it && ['done', 'failed'].includes(it.state) && it;
  }, 300_000, 'recovery');
  check('the service comes back, restored from its S3 backup', done?.state === 'done' && /backup of/.test(done.note ?? ''), JSON.stringify(done));
  check('…with its data', (await waitFor(async () => (await hit('drill-vault.localhost')).body.includes(marker), 60_000, 'marker after recovery')) === true);
  const mine = docker('ps', '-q', '--filter', `label=servify.instance=${instanceB}`, '--filter', `label=servify.service=${vault.id}`);
  check('its container is the drill’s own (its instance id)', mine.length === 1, String(mine.length));
  const bks = await api('GET', `/services/${vault.id}/backups`);
  check('the restore’s safety backup stayed on this machine', bks.some((b) => b.trigger === 'pre-restore' && b.destinationId === 'local' && b.status === 'succeeded'), JSON.stringify(bks.map((b) => [b.trigger, b.destinationId, b.status])));

  console.log('\n▸ nothing reaches outside');
  check('a backup to S3 is refused', /409/.test(await err(api('POST', `/services/${vault.id}/backups`, { destinationId: s3.id }))));
  check('deleting a backup at S3 is refused', /409/.test(await err(api('DELETE', `/backups/${bak.id}`))));
  check('automatic DNS is refused', /409/.test(await err(api('PUT', '/settings/dns', { enabled: true, token: 'x', target: { type: 'auto' } }))));
  check('Servify’s own backup is refused', /409/.test(await err(api('POST', '/settings/self-backup/run'))));
  console.log('  (waiting 70 s: the every-minute backup schedule must not run)');
  await sleep(70_000);
  const after = await api('GET', `/services/${vault.id}/backups`);
  check('no scheduled backup ran', !after.some((b) => b.trigger === 'schedule' && b.createdAt >= drillStarted), JSON.stringify(after.filter((b) => b.trigger === 'schedule').map((b) => b.createdAt)));
  check('the bucket is exactly as before: no new objects, none deleted', JSON.stringify(objects()) === JSON.stringify(bucketBefore), JSON.stringify({ before: bucketBefore, now: objects() }));
  check('nothing was notified (the redeploy would have)', notes.filter((n) => n.at >= drillStarted).length === 0 && /\[drill\] notification not sent/.test(log), `${notes.filter((n) => n.at >= drillStarted).length} sent`);

  console.log('\n▸ ending the drill');
  const end = await api('POST', '/system/drill/end');
  const sys2 = await api('GET', '/system');
  check('“End the drill” makes it a real Servify (restart to start the rest)', end.ok && end.restartNeeded && sys2.drill === null, JSON.stringify({ end, drill: sys2.drill }));
}

let crashed = null;
try {
  await main();
} catch (e) {
  crashed = e;
  failures++;
  console.log(`  ✗ the run stopped: ${e.stack ?? e.message}`);
}
await stop();
for (const id of [instanceA, instanceB].filter(Boolean)) {
  for (const c of docker('ps', '-aq', '--filter', `label=servify.instance=${id}`)) spawnSync('docker', ['rm', '-f', c]);
  for (const v of docker('volume', 'ls', '-q', '--filter', `label=servify.instance=${id}`)) spawnSync('docker', ['volume', 'rm', v]);
}
if (projectId) spawnSync('docker', ['network', 'rm', `servify_${projectId}`]);
spawnSync('docker', ['rm', '-f', '-v', MINIO]);
sink.close();
if (failures) console.log(`\nServify's output (last lines):\n${log.split('\n').slice(-50).map((l) => `  | ${l}`).join('\n')}`);
if (!process.env.KEEP && !process.env.DRILL_WORK) rmSync(work, { recursive: true, force: true });
console.log(failures ? `\n${failures} check(s) failed${crashed ? ' (the run stopped early)' : ''}` : '\nall drill checks passed');
process.exit(failures ? 1 : 0);
