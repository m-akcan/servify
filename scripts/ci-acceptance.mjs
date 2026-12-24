#!/usr/bin/env node
/**
 * Runs the Docker acceptance suites against fresh Servify instances — the same way in CI and on a laptop.
 *
 *   node scripts/ci-acceptance.mjs <group>…        e.g. `node scripts/ci-acceptance.mjs api`
 *   node scripts/ci-acceptance.mjs --list          the groups and what each runs
 *
 * A group is one or more runs; every run starts its own Servify (fresh data folder in the system temp dir, its own
 * environment and sign-in mode), runs its suites against it, and stops it. CI runs one job per group
 * (.github/workflows/acceptance.yml).
 *
 * The exit code is non-zero when anything is off: a ✗ check, a suite exiting non-zero, a suite that reports no
 * checks at all (it threw before its first one), Servify not starting, or containers / volumes left behind.
 * Needs Docker (and `docker compose` for the migrate group). Uses ports 7950-7951, 8450, 8850, 19500+ and the fakes'
 * defaults (7958, 7959, …): nothing else should listen there.
 */
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, generateKeyPairSync } from 'node:crypto';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 7950;
const URL_ = `http://localhost:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Docker-in-docker agents must reach this machine: Docker Desktop / OrbStack name it host.docker.internal; on Linux it's the bridge's gateway. */
function agentEnv() {
  if (process.platform !== 'linux') return { SERVIFY_AGENT_HOST: '127.0.0.1', SERVIFY_AGENT_PUBLIC_HOST: 'host.docker.internal' };
  const gw = execFileSync('docker', ['network', 'inspect', 'bridge', '-f', '{{(index .IPAM.Config 0).Gateway}}'], { encoding: 'utf8' }).trim();
  return { SERVIFY_AGENT_HOST: '0.0.0.0', SERVIFY_AGENT_PUBLIC_HOST: gw };
}

/** What every instance gets: its ports, the fakes' addresses, and short timings so the suites don't wait real minutes. */
const BASE_ENV = {
  SERVIFY_PORT: String(PORT),
  SERVIFY_PROXY_PORT: '8450',
  SERVIFY_HTTPS_PORT: '8850',
  SERVIFY_TCP_PORT_START: '19500',
  SERVIFY_AGENT_PORT: '7951',
  SERVIFY_CLOUDFLARE_API: 'http://127.0.0.1:7959/client/v4',
  SERVIFY_PUBLIC_IP_URL: 'http://127.0.0.1:7959/trace',
  SERVIFY_DNS_CHECK_MS: '1000',
  SERVIFY_TEST_HOOKS: '1',
  SERVIFY_MIGRATE_OFFLINE_WAIT_SECONDS: '10',
  SERVIFY_SPIKE_UNIT_MS: '3000',
  SERVIFY_UPTIME_MIN_INTERVAL_MS: '2000',
  SERVIFY_UPTIME_GRACE_MS: '2000',
  SERVIFY_UPTIME_DEPLOY_GRACE_MS: '5000',
  SERVIFY_UPTIME_PRUNE_MS: '5000',
  SERVIFY_SLEEP_UNIT_MS: '5000',
  SERVIFY_SLEEP_CHECK_MS: '1000',
};

const F = 'scripts/acceptance-features.mjs';
/**
 * The oldest release we promise updates straight to the newest: the upgrade test starts from it (and from the release
 * just before this checkout). Raise it deliberately, and say so in the release notes.
 */
const UPGRADE_FLOOR = 'v0.7.0';
/**
 * run: { name, auth: 'password' | 'none', env?, setup?(ctx) → extra env, standalone?, suites: [{ name, script, only?, env?, token? }] }
 * A standalone run starts no Servify of its own: its suite starts (and stops) the instances it needs on the same ports.
 */
const GROUPS = {
  core: [{ name: 'core', auth: 'password', suites: [{ name: 'core', script: 'scripts/acceptance.mjs', token: true }] }],
  // The full run in two halves; FEATURES_SKIP_COVERED leaves out what the backups, special and restarts groups run.
  'features-a': [{ name: 'features (first half)', auth: 'password', env: { FEATURES_SKIP_COVERED: '1' }, suites: [{ name: 'features-a', script: F, only: 'features-a' }] }],
  'features-b': [{ name: 'features (second half)', auth: 'password', env: { FEATURES_SKIP_COVERED: '1' }, suites: [{ name: 'features-b', script: F, only: 'features-b' }] }],
  api: [
    {
      name: 'api',
      auth: 'password',
      suites: ['tokens', 'members', 'dns', 'maintenance', 'files', 'hardening', 'notify', 'logsearch', 'spike-rules', 'spikes', 'uptime', 'push'].map((only) => ({ name: only, script: F, only })),
    },
  ],
  auth: [
    { name: 'auth (direct)', auth: 'password', env: { SERVIFY_AUTH_LOG_QUIET_MS: '3000', SERVIFY_PAIRING_TTL_MS: '15000' }, suites: [{ name: 'auth', script: F, only: 'auth' }] },
    {
      name: 'auth (behind a proxy)',
      auth: 'password',
      env: { SERVIFY_AUTH_LOG_QUIET_MS: '3000', SERVIFY_PAIRING_TTL_MS: '15000', SERVIFY_TRUSTED_PROXIES: '127.0.0.1' },
      suites: [{ name: 'auth', script: F, only: 'auth', env: { SERVIFY_TRUSTED_PROXIES: '127.0.0.1' } }],
    },
  ],
  special: [
    {
      name: 'gitstatus',
      auth: 'password',
      setup: (ctx) => {
        const repos = join(ctx.tmp, 'gitrepos');
        mkdirSync(repos, { recursive: true });
        return { GIT_FAKE_REPOS: repos, SERVIFY_GITHUB_API: 'http://127.0.0.1:7958', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.file://${repos}/.insteadOf`, GIT_CONFIG_VALUE_0: 'https://github.com/' };
      },
      suites: [{ name: 'gitstatus', script: F, only: 'gitstatus' }],
    },
    { name: 'volume-growth', auth: 'password', env: { SERVIFY_VOLUME_POLL_MS: '2000', SERVIFY_VOLUME_SAMPLE_MS: '2000', SERVIFY_VOLUME_GROWTH_WINDOW_MS: '12000' }, suites: [{ name: 'volume-growth', script: F, only: 'volume-growth' }] },
    { name: 'disk', auth: 'password', env: { SERVIFY_DISK_INTERVAL_MS: '3000' }, suites: [{ name: 'disk', script: F, only: 'disk' }] },
  ],
  backups: [{ name: 'backups', auth: 'password', env: { SERVIFY_S3_PART_MB: '5' }, suites: [{ name: 'backups', script: F, only: 'backups', env: { SERVIFY_S3_PART_MB: '5' } }, { name: 'backup-sleeping', script: F, only: 'backup-sleeping' }] }],
  migrate: [
    {
      name: 'migrate',
      auth: 'password',
      setup: () => agentEnv(),
      suites: [
        { name: 'migrate', script: F, only: 'migrate' },
        { name: 'migrate-remote', script: F, only: 'migrate-remote' },
      ],
    },
  ],
  // Cron waits for real clock minutes, so its two parts run side by side.
  'cron-runs': [{ name: 'cron (normal runs)', auth: 'password', env: { SERVIFY_CATCHUP_GRACE_SECONDS: '5' }, suites: [{ name: 'cron-runs', script: F, only: 'cron-runs' }] }],
  'cron-catchup': [{ name: 'cron (catch-up across a restart)', auth: 'password', env: { SERVIFY_CATCHUP_GRACE_SECONDS: '5' }, suites: [{ name: 'cron-catchup', script: F, only: 'cron-catchup' }] }],
  restarts: [
    {
      name: 'restarts',
      auth: 'password',
      // Not shorter: the backoff check compares waits, and below these the restart's own jitter outweighs the doubling.
      env: { SERVIFY_RESTART_AFTER_SECONDS: '10', SERVIFY_RESTART_BACKOFF_SECONDS: '5', SERVIFY_RESTART_MAX: '3', SERVIFY_RESTART_RESET_SECONDS: '20' },
      suites: [{ name: 'restarts', script: F, only: 'restarts' }],
    },
  ],
  extra: [
    {
      name: 'registry',
      auth: 'password',
      // An empty Docker config, so no login on this machine can help a pull; the Docker socket is named outright (the
      // CLI context lives in the usual config folder).
      setup: (ctx) => {
        const dockerHost = process.env.DOCKER_HOST || execFileSync('docker', ['context', 'inspect', '-f', '{{.Endpoints.docker.Host}}'], { encoding: 'utf8' }).trim();
        const cfg = join(ctx.tmp, 'docker-config');
        mkdirSync(cfg, { recursive: true });
        return { DOCKER_HOST: dockerHost, DOCKER_CONFIG: cfg };
      },
      suites: [{ name: 'registry', script: F, only: 'registry' }],
    },
    {
      name: 'mobileapp',
      auth: 'password',
      // A throwaway signing key (never the release key) and the suite's fake release feed.
      setup: (ctx) => {
        const { privateKey, publicKey } = generateKeyPairSync('ed25519');
        const keyFile = join(ctx.tmp, 'throwaway-release-key.pem');
        writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
        return {
          SERVIFY_MOBILE_KEY: keyFile,
          SERVIFY_UPDATE_KEYS: Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64'),
          SERVIFY_UPDATE_FEED: 'http://127.0.0.1:17899/repos/test/servify/releases/latest',
          SERVIFY_MOBILE_MIRROR_DELAY_MS: '86400000',
        };
      },
      suites: [{ name: 'mobileapp', script: F, only: 'mobileapp' }],
    },
  ],
  recovery: [{ name: 'recovery drill', standalone: true, suites: [{ name: 'recovery drill', script: 'scripts/acceptance-drill.mjs', env: (ctx) => ({ DRILL_WORK: join(ctx.tmp, 'drill') }) }] }],
  upgrade: [
    { name: 'from the previous release', standalone: true, suites: [{ name: 'upgrade (previous)', script: 'scripts/acceptance-upgrade.mjs', env: (ctx) => ({ UPGRADE_FROM: 'previous', UPGRADE_WORK: join(ctx.tmp, 'upgrade') }) }] },
    { name: `from ${UPGRADE_FLOOR}`, standalone: true, suites: [{ name: `upgrade (${UPGRADE_FLOOR})`, script: 'scripts/acceptance-upgrade.mjs', env: (ctx) => ({ UPGRADE_FROM: UPGRADE_FLOOR, UPGRADE_WORK: join(ctx.tmp, 'upgrade') }) }] },
  ],
  servers: [
    {
      name: 'servers and hosting',
      auth: 'none',
      setup: (ctx) => {
        mkdirSync(join(ctx.tmp, 'hosttest', 'host'), { recursive: true });
        return { ...agentEnv(), SERVIFY_HOST_MOUNTS: join(ctx.tmp, 'hosttest', 'host') };
      },
      suites: [
        { name: 'servers', script: 'scripts/acceptance-servers.mjs' },
        { name: 'hosting', script: 'scripts/acceptance-hosting.mjs', token: true, env: (ctx) => ({ SERVIFY_TEST_HOST_DIR: join(ctx.tmp, 'hosttest') }) },
      ],
    },
  ],
};

const args = process.argv.slice(2);
if (!args.length || args.includes('--list')) {
  for (const [g, runs] of Object.entries(GROUPS)) console.log(`${g.padEnd(10)} ${runs.map((r) => `${r.name}: ${r.suites.map((s) => s.name).join(', ')}`).join(' | ')}`);
  process.exit(args.length ? 0 : 1);
}
const unknown = args.filter((a) => !GROUPS[a]);
if (unknown.length) {
  console.error(`unknown group: ${unknown.join(', ')} (see --list)`);
  process.exit(2);
}

const docker = (...a) => spawnSync('docker', a, { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).sort();
const snapshot = () => ({
  containers: docker('ps', '-aq'),
  volumes: docker('volume', 'ls', '-q', '--filter', 'label!=com.docker.volume.anonymous'),
  anonymous: docker('volume', 'ls', '-q', '--filter', 'label=com.docker.volume.anonymous'),
  networks: docker('network', 'ls', '--format', '{{.Name}}'),
});
const containerNames = (ids) => docker('ps', '-a', '--format', '{{.ID}} {{.Names}} {{.Status}}').filter((x) => ids.some((id) => x.startsWith(id)));

/**
 * What appeared since `before`. Containers and named volumes are a failure, named after `who`. Anonymous volumes (an
 * image's VOLUME that no Servify volume covers) are left by Docker when a container goes: they're counted, removed
 * (only those that appeared during this run) and reported, but not a failure.
 */
const anonymousLeft = [];
function leftovers(before, who) {
  const after = snapshot();
  const left = (k) => after[k].filter((x) => !before[k].includes(x));
  const c = left('containers');
  const v = left('volumes');
  if (c.length) problems.push(`${who}: containers left behind: ${containerNames(c).join('; ')}`);
  if (v.length) problems.push(`${who}: volumes left behind: ${v.join(', ')}`);
  const a = left('anonymous');
  if (a.length) {
    anonymousLeft.push(`${who}: ${a.length}`);
    for (const id of a) spawnSync('docker', ['volume', 'rm', id]);
  }
  return after;
}

async function post(path, body, cookie) {
  return fetch(URL_ + '/api' + path, { method: 'POST', headers: { 'content-type': 'application/json', origin: URL_, ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
}

function stopServify(child, data) {
  return new Promise((resolve) => {
    // The cron suite restarts Servify itself, so the instance to stop is whatever the pid file names.
    let pid = child?.exitCode === null ? child.pid : null;
    try {
      pid = JSON.parse(readFileSync(join(data, 'servify.pid'), 'utf8')).pid ?? pid;
    } catch {}
    if (!pid) return resolve();
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      return resolve();
    }
    const until = Date.now() + 20_000;
    const t = setInterval(() => {
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
      }
      if (!alive || Date.now() > until) {
        if (alive) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {}
        }
        clearInterval(t);
        resolve();
      }
    }, 300);
  });
}

function runSuite(suite, env) {
  return new Promise((resolve) => {
    const started = Date.now();
    let out = '';
    const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', suite.script], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const take = (b) => {
      const s = b.toString();
      out += s;
      process.stdout.write(s.replace(/^(?=.)/gm, `  [${suite.name}] `));
    };
    p.stdout.on('data', take);
    p.stderr.on('data', take);
    p.on('close', (code) => {
      const passed = (out.match(/^\s*✓/gm) ?? []).length;
      const failed = (out.match(/^\s*✗/gm) ?? []).length;
      resolve({ name: suite.name, code, passed, failed, secs: Math.round((Date.now() - started) / 1000) });
    });
  });
}

const results = [];
const problems = [];

for (const group of args) {
  for (const run of GROUPS[group]) {
    console.log(`\n════ ${group} / ${run.name}`);
    const tmp = mkdtempSync(join(tmpdir(), 'servify-acc-'));
    const data = join(tmp, 'data');
    mkdirSync(data);
    const ctx = { tmp, data };
    const before = snapshot();
    const passFile = join(tmp, 'owner-pass');
    writeFileSync(passFile, randomBytes(18).toString('base64url'), { mode: 0o600 });
    const serverEnv = { ...process.env, ...BASE_ENV, SERVIFY_DATA_DIR: data, ...(run.auth === 'none' ? { SERVIFY_AUTH: 'none' } : {}), ...(run.env ?? {}), ...(run.setup?.(ctx) ?? {}) };
    // The cron suite restarts the same instance with SERVIFY_START_CMD: a script with this exact environment.
    const startScript = join(tmp, 'start-servify.sh');
    writeFileSync(
      startScript,
      `#!/bin/sh\ncd ${JSON.stringify(root)}\n${Object.entries(serverEnv)
        .filter(([k]) => k.startsWith('SERVIFY_') || k.startsWith('GIT_'))
        .map(([k, v]) => `export ${k}=${JSON.stringify(String(v))}`)
        .join('\n')}\nnohup node server/bin/servify.mjs start >> ${JSON.stringify(join(tmp, 'server.log'))} 2>&1 &\n`,
      { mode: 0o700 },
    );
    const child = run.standalone ? null : spawn(process.execPath, ['server/bin/servify.mjs', 'start'], { cwd: root, env: serverEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    let serverLog = '';
    const keep = (b) => {
      serverLog += b.toString();
      if (serverLog.length > 400_000) serverLog = serverLog.slice(-200_000);
    };
    child?.stdout.on('data', keep);
    child?.stderr.on('data', keep);
    let up = !!run.standalone;
    for (let i = 0; i < 90 && child && child.exitCode === null; i++) {
      if (await fetch(URL_ + '/api/auth/status').then((r) => r.ok, () => false)) {
        up = true;
        break;
      }
      await sleep(1000);
    }
    if (!up) {
      problems.push(`${group} / ${run.name}: Servify didn't start`);
      console.log(serverLog.slice(-4000));
      await stopServify(child, data);
      continue;
    }
    const password = readFileSync(passFile, 'utf8');
    let token = null;
    for (const suite of run.suites) {
      const env = { ...process.env, ...serverEnv, SERVIFY_URL: URL_, SERVIFY_PASSWORD_FILE: passFile, SERVIFY_START_CMD: `sh ${startScript}`, ...(typeof suite.env === 'function' ? suite.env(ctx) : (suite.env ?? {})) };
      delete env.SERVIFY_AUTH;
      if (suite.only) env.ONLY = suite.only;
      if (run.auth === 'password' && !run.standalone) {
        await post('/auth/setup', { password }).catch(() => {});
        const r = await post('/auth/login', { password });
        const cookie = (r.headers.get('set-cookie') ?? '').split(';')[0];
        if (!r.ok || !cookie) problems.push(`${group} / ${run.name}: couldn't sign in before ${suite.name} (HTTP ${r.status})`);
        env.SERVIFY_COOKIE = cookie;
      }
      if (suite.token) {
        token ??= execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/bin/servify.mjs', 'token', `acc-${suite.name}`], { cwd: root, env: serverEnv, encoding: 'utf8' }).match(/svf_[A-Za-z0-9_-]+/)?.[0] ?? null;
        if (!token) problems.push(`${group} / ${run.name}: couldn't make a token for ${suite.name}`);
        env.SERVIFY_TOKEN = token ?? '';
      }
      const beforeSuite = snapshot();
      const r = await runSuite(suite, env);
      await sleep(2000);
      leftovers(beforeSuite, `${group} / ${suite.name}`);
      results.push({ group, run: run.name, ...r });
      if (r.code !== 0) problems.push(`${group} / ${suite.name}: exited with ${r.code}`);
      if (r.failed) problems.push(`${group} / ${suite.name}: ${r.failed} check${r.failed === 1 ? '' : 's'} failed`);
      if (!r.passed && !r.failed) problems.push(`${group} / ${suite.name}: reported no checks`);
    }
    await stopServify(child, data);
    if (problems.some((p) => p.startsWith(`${group} /`))) {
      console.log(`\n──── Servify's log (last lines) for ${run.name}`);
      console.log(serverLog.split('\n').slice(-80).join('\n'));
      // A suite that restarts Servify gets a new process, which logs to a file instead.
      const restarted = join(tmp, 'server.log');
      if (existsSync(restarted)) {
        console.log(`\n──── the restarted Servify's log (last lines) for ${run.name}`);
        console.log(readFileSync(restarted, 'utf8').split('\n').slice(-80).join('\n'));
      }
    }
    // What stopping Servify left behind; empty project networks are tidied (and named).
    await sleep(2000);
    const after = leftovers(before, `${group} / ${run.name} (whole run)`);
    const nets = after.networks.filter((x) => !before.networks.includes(x));
    for (const n of nets.filter((x) => x.startsWith('servify_'))) spawnSync('docker', ['network', 'rm', n]);
    if (nets.length) console.log(`  networks left behind (removed if Servify's): ${nets.join(', ')}`);
    if (!process.env.KEEP) rmSync(tmp, { recursive: true, force: true });
  }
}

console.log('\n════ summary');
if (anonymousLeft.length) console.log(`(anonymous volumes Docker kept after Servify's containers, removed: ${anonymousLeft.join(', ')})`);
for (const r of results) console.log(`${r.code === 0 && !r.failed && r.passed ? '✔' : '✘'} ${`${r.group} / ${r.name}`.padEnd(34)} ${String(r.passed).padStart(4)} passed ${String(r.failed).padStart(3)} failed  ${r.secs}s`);
if (problems.length) {
  console.log('\nProblems:');
  for (const p of problems) console.log(`  - ${p}`);
  if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, `### Acceptance: ${args.join(', ')}\n\n${problems.map((p) => `- ${p}`).join('\n')}\n`, { flag: 'a' });
  process.exit(1);
}
if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, `### Acceptance: ${args.join(', ')}\n\n${results.map((r) => `- ${r.name}: ${r.passed} passed (${r.secs}s)`).join('\n')}\n`, { flag: 'a' });
console.log('\nAll good.');
