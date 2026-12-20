#!/usr/bin/env node
/**
 * servify CLI
 *   servify start              start the platform (dashboard, router, engine)
 *   servify mcp                MCP stdio bridge → a running Servify (SERVIFY_URL, SERVIFY_TOKEN)
 *   servify token <name> [--scope read|deploy|write] [--project <id or slug>]…   create an API token directly in the
 *                              local database (default: write, all projects; --read = --scope read; --project repeats
 *                              or takes a comma list, and limits the token to those projects and their environments)
 *   servify service install | uninstall | status | print   run in the background, start at login/boot
 *   servify agent --join <url> --token <t> --fingerprint <fp>   let a Servify run services on this machine
 *   servify cert import <host> <fullchain.pem> <privkey.pem>   take over an existing certificate
 *   servify selftest           load the server without starting it (the updater runs this on a new release)
 *   servify auth reset [--keep-password] [--password-stdin] [--remove-passkeys] [--sign-out-devices]
 *                              locked out? On the Servify machine (needs the data folder): set a new owner password,
 *                              allow password sign-in everywhere again and end every dashboard session
 *   servify auth status        the password policy, passkeys, sessions and signed-in phones (local)
 *   servify recover <file.svfbak> --key <recovery key file or line> [--force] [--drill]   bring this Servify back from its own
 *                              backup on a new (or wiped) machine, into SERVIFY_DATA_DIR (default ~/.servify). From a
 *                              bucket instead of a file: --bucket b --endpoint url [--region r] [--prefix p]
 *                              --access-key-id id --secret-access-key-file f [--path-style] [--name <file>] (newest
 *                              by default; --list shows them). Services that ran here come back stopped and are
 *                              brought back from the dashboard (Settings → Servify backup → Recovery)
 *                              --drill: a copy to test the backup while the real Servify keeps running; it reaches
 *                              nothing outside (off-site destinations read-only, no scheduled backups, jobs, DNS,
 *                              certificates, notifications, git polling or update checks)
 *   servify reclaim [--dry-run] [--yes] [--skip-safety-backup]   on the Servify machine: list what Servify left behind
 *                              here that nothing uses (volumes of deleted services, their images, stopped containers,
 *                              networks of deleted projects) and delete it after a confirmation; --dry-run only lists
 *
 * From your own machine, against a Servify here or on a server (SERVIFY_URL + SERVIFY_TOKEN, or `servify login`):
 *   servify login [url] [--token t] · logout      save (or forget) the URL and an API token
 *   servify link [project] [service] · unlink    remember which project/service this folder deploys to
 *   servify up [--service name] [--replace]      upload this folder, build and deploy it, follow the build
 *   servify deploy [--tag t] [--skip-safety-backup]   redeploy the service (--tag: switch an image service's tag)
 *   servify restart [--skip-safety-backup]       restart it with the image it runs
 *   servify rollback [deployment] [--skip-safety-backup]   back to the previous live image (or that deployment)
 *   servify deployments [--limit n]              recent deployments (ids for rollback)
 *   servify logs [-f] [--build] [--tail n]       runtime logs, or the latest build log
 *   servify variables [list] [--reveal] · get NAME · set NAME=value… [--from-file .env] · unset NAME…
 *                              the service's variables (--shared: the project's; --deploy: redeploy now; alias: vars)
 *   servify backup [create] [--destination d] [--no-wait] · backup list · backup test <id> · backup download <id> [-o f]
 *   servify restore <backup id> [--yes]          replace the service's data with a backup, follow it
 *   servify run [--] <command…>                  a local command with the service's variables
 *   servify exec [--] <command…>                 a command inside the running service (its exit code is passed on)
 *   servify status · open                        the project's services · open the service's URL
 * Commands that act on a project or service take --project/-p and --service/-s (or SERVIFY_PROJECT / SERVIFY_SERVICE,
 * names or ids); otherwise the folder's link decides.
 * `servify help <command>` (or `servify <command> --help`) shows the details.
 */
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const [cmd = 'start', ...rest] = process.argv.slice(2);

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 18)) {
  console.error(`servify needs Node.js 22.18+ (for native TypeScript). You have ${process.versions.node}.`);
  process.exit(1);
}

const CLIENT = ['login', 'logout', 'link', 'unlink', 'up', 'deploy', 'restart', 'rollback', 'deployments', 'logs', 'variables', 'vars', 'backup', 'restore', 'run', 'exec', 'status', 'open'];

if (CLIENT.includes(cmd) || (cmd === 'help' && CLIENT.includes(rest[0]))) {
  const { main } = await import(pathToFileURL(join(here, '../src/cli.ts')).href);
  await main(cmd, rest);
} else if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
  const { readFileSync } = await import('node:fs');
  console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0].replace(/^#!.*\n\/\*\*\n/, '').replace(/^ \* ?/gm, ''));
} else if (cmd === 'start') {
  // Right after an update: count this start, and roll back if the new version keeps failing (see update-guard.mjs).
  const { guardStart } = await import(pathToFileURL(join(here, 'update-guard.mjs')).href);
  guardStart(here);
  await import(pathToFileURL(join(here, '../src/main.ts')).href);
} else if (cmd === 'selftest') {
  // Used by the updater on a freshly unpacked release: load every part of the server without starting it.
  if (!process.env.SERVIFY_DATA_DIR) {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    process.env.SERVIFY_DATA_DIR = mkdtempSync(join(tmpdir(), 'servify-selftest-'));
  }
  for (const m of ['config.ts', 'db.ts', 'api.ts', 'mcp.ts', 'engine.ts', 'deployer.ts', 'proxy.ts', 'nodes.ts', 'mesh.ts', 'sleep.ts', 'backups.ts', 'updater.ts']) {
    await import(pathToFileURL(join(here, '../src', m)).href);
  }
  const { config } = await import(pathToFileURL(join(here, '../src/config.ts')).href);
  console.log(`selftest ok ${config.version}`);
  process.exit(0);
} else if (cmd === 'mcp') {
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const url = new URL((process.env.SERVIFY_URL ?? 'http://localhost:7700').replace(/\/$/, '') + '/mcp');
  const token = process.env.SERVIFY_TOKEN;
  if (!token) {
    console.error('Set SERVIFY_TOKEN (create one in Servify → Agents, or `servify token <name>`).');
    process.exit(1);
  }
  // A transparent pipe: stdio JSON-RPC in, Streamable HTTP out.
  const stdio = new StdioServerTransport();
  const http = new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
  stdio.onmessage = (m) => http.send(m).catch((e) => console.error('[servify-mcp]', e.message));
  http.onmessage = (m) => stdio.send(m);
  http.onerror = (e) => console.error('[servify-mcp]', e.message);
  // Exit when the client goes away. StdioServerTransport doesn't report stdin's end, and the HTTP side (an open
  // request or event stream to /mcp) would keep the process alive forever: over SSH every closed session left an
  // orphan behind (issue #8). Also on hang-up/termination, and when the parent is gone (reparented to PID 1).
  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    setTimeout(() => process.exit(0), 2000).unref();
    http.close().catch(() => {}).finally(() => process.exit(0));
  };
  stdio.onclose = shutdown;
  process.stdin.on('end', shutdown);
  process.stdin.on('close', shutdown);
  for (const sig of ['SIGHUP', 'SIGTERM', 'SIGINT']) process.on(sig, shutdown);
  const parent = process.ppid;
  setInterval(() => {
    if (process.ppid !== parent) shutdown();
  }, 5000).unref();
  await http.start();
  await stdio.start();
} else if (cmd === 'token') {
  let name = null;
  let scope = null;
  const projects = [];
  const usage = 'usage: servify token <name> [--scope read|deploy|write] [--project <id or slug>]…';
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const value = (flag) => {
      if (a.startsWith(`${flag}=`)) return a.slice(flag.length + 1);
      const v = rest[++i];
      if (v === undefined || v.startsWith('--')) {
        console.error(`${flag} needs a value — ${usage}`);
        process.exit(1);
      }
      return v;
    };
    if (a === '--read') scope = scope && scope !== 'read' ? 'conflict' : 'read';
    else if (a === '--scope' || a.startsWith('--scope=')) {
      const v = value('--scope');
      scope = scope && scope !== v ? 'conflict' : v;
    } else if (a === '--project' || a.startsWith('--project=')) projects.push(...value('--project').split(',').map((x) => x.trim()).filter(Boolean));
    else if (a.startsWith('-')) {
      console.error(`unknown option ${a} — ${usage}`);
      process.exit(1);
    } else if (name === null) name = a;
    else {
      console.error(`one name only — ${usage}`);
      process.exit(1);
    }
  }
  if (scope === 'conflict' || (scope && !['read', 'deploy', 'write'].includes(scope))) {
    console.error(`--scope must be one of read, deploy, write — ${usage}`);
    process.exit(1);
  }
  const { createToken, normalizeTokenProjects } = await import(pathToFileURL(join(here, '../src/auth.ts')).href);
  try {
    const ids = projects.length ? normalizeTokenProjects(projects) : null;
    const { token, record } = createToken(name ?? 'agent', scope ?? 'write', 'agent', ids);
    const where = ids ? ` for ${ids.length} project${ids.length === 1 ? '' : 's'} (${projects.join(', ')}) and their environments` : '';
    console.log(`Created ${record.scope} token "${record.name}"${where}:\n\n  ${token}\n\nIt won't be shown again.`);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
} else if (cmd === 'cert' && rest[0] === 'import') {
  const [, host, chainFile, keyFile] = rest;
  if (!host || !chainFile || !keyFile) {
    console.error('usage: servify cert import <host> <fullchain.pem> <privkey.pem>');
    process.exit(1);
  }
  const { readFileSync } = await import('node:fs');
  const { importCertificate } = await import(pathToFileURL(join(here, '../src/certs.ts')).href);
  try {
    const r = importCertificate(host, readFileSync(chainFile, 'utf8'), readFileSync(keyFile, 'utf8'));
    console.log(`imported ${r.host} (${r.issuer}), valid until ${new Date(r.expiresAt).toISOString().slice(0, 10)} — restart Servify to serve it`);
  } catch (e) {
    console.error(`${host}: ${e.message}`);
    process.exit(1);
  }
} else if (cmd === 'auth') {
  await authCommand(rest);
} else if (cmd === 'reclaim') {
  await reclaimCommand(rest);
} else if (cmd === 'recover') {
  await recoverCommand(rest);
} else if (cmd === 'agent') {
  await import(pathToFileURL(join(here, 'agent.mjs')).href);
} else if (cmd === 'service') {
  const { serviceCommand } = await import(pathToFileURL(join(here, 'service.mjs')).href);
  await serviceCommand(rest[0] ?? 'status', fileURLToPath(import.meta.url));
} else {
  console.log('usage: servify <command> — run `servify help` for the list');
  process.exit(cmd === 'help' || cmd === '--help' ? 0 : 1);
}

/**
 * `servify recover`: restore this Servify (its database, master key and upload sources) from a backup made under
 * Settings → Servify backup. Runs without Servify running; writes into the data folder (SERVIFY_DATA_DIR or
 * ~/.servify). Nothing from the folder Servify had before is deleted: with --force it is moved aside first.
 */
async function recoverCommand(args) {
  const { existsSync, mkdirSync, readFileSync, renameSync, rmSync, chmodSync, cpSync, readdirSync } = await import('node:fs');
  const opt = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const flag = (name) => args.includes(name);
  const fail = (msg) => {
    console.error(`servify recover: ${msg}`);
    process.exit(1);
  };
  const { config } = await import(pathToFileURL(join(here, '../src/config.ts')).href);
  const file = await import(pathToFileURL(join(here, '../src/selfbackupfile.ts')).href);

  // From a bucket: the destination comes from the command line (the settings that held it are inside the backup).
  let dest = null;
  if (opt('--bucket')) {
    const secretFile = opt('--secret-access-key-file');
    const secret = secretFile ? readFileSync(secretFile, 'utf8').trim() : process.env.SERVIFY_RECOVER_S3_SECRET;
    if (!opt('--access-key-id') || !secret) fail('a bucket needs --access-key-id and --secret-access-key-file (or SERVIFY_RECOVER_S3_SECRET)');
    dest = { id: 'recover', name: 'recover', type: 's3', endpoint: opt('--endpoint'), region: opt('--region'), bucket: opt('--bucket'), prefix: opt('--prefix'), accessKeyId: opt('--access-key-id'), secretAccessKey: secret, forcePathStyle: flag('--path-style') || undefined };
    if (flag('--list')) {
      const list = await file.listBucketBackups(dest);
      if (!list.length) console.log('No Servify backups there.');
      for (const o of list) console.log(`  ${o.key.split('/').pop().padEnd(60)} ${(o.size / 1024 / 1024).toFixed(1).padStart(8)} MB  ${new Date(o.modified).toISOString().replace('T', ' ').slice(0, 16)}`);
      process.exit(0);
    }
  }
  const keyArg = opt('--key');
  if (!keyArg) fail('--key is required: the recovery key file you downloaded, or its line (svfrk1.…)');
  let recovery;
  try {
    recovery = file.parseRecoveryKey(existsSync(keyArg) ? readFileSync(keyArg, 'utf8') : keyArg);
  } catch (e) {
    fail(e.message);
  }

  // Not while a Servify runs on this data folder.
  const pidFile = join(config.dataDir, 'servify.pid');
  if (existsSync(pidFile)) {
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    let alive = false;
    try {
      process.kill(pid, 0);
      alive = pid > 0;
    } catch {}
    if (alive) fail(`Servify is running on ${config.dataDir} (pid ${pid}): stop it first (systemctl --user stop servify, or Ctrl-C)`);
  }
  const db = join(config.dataDir, 'servify.db');
  if (existsSync(db) && !flag('--force')) fail(`${config.dataDir} already holds a Servify. Use --force to move it aside (nothing is deleted), or point SERVIFY_DATA_DIR at an empty folder.`);

  const tmp = join(config.dataDir, 'tmp', `recover-${Date.now()}`);
  mkdirSync(tmp, { recursive: true });
  const WITH_VALUE = ['--key', '--bucket', '--endpoint', '--region', '--prefix', '--access-key-id', '--secret-access-key-file', '--name'];
  let backupFile = args.find((a, i) => !a.startsWith('--') && !(i > 0 && WITH_VALUE.includes(args[i - 1])));
  try {
    if (dest) {
      const list = await file.listBucketBackups(dest);
      const pick = opt('--name') ? list.find((o) => o.key.endsWith(`/${opt('--name')}`) || o.key === opt('--name')) : list[0];
      if (!pick) fail(opt('--name') ? `no backup called ${opt('--name')} there (--list shows them)` : 'no Servify backups in that bucket and prefix');
      backupFile = join(tmp, 'backup.svfbak');
      console.log(`downloading ${pick.key} (${(pick.size / 1024 / 1024).toFixed(1)} MB)…`);
      await file.downloadBackup(dest, pick.key, backupFile);
    }
    if (!backupFile || !existsSync(backupFile)) fail('give the backup file (servify-….svfbak), or --bucket … to fetch it');
    const { header } = file.readHeader(backupFile);
    console.log(`backup of ${header.host}, made ${header.created.replace('T', ' ').slice(0, 16)} UTC with Servify ${header.version}${header.services != null ? ` (${header.projects} projects, ${header.services} services)` : ''}`);
    const out = join(tmp, 'unpacked');
    await file.unpackBackup(backupFile, recovery, out);
    console.log('decrypted and checked');

    if (existsSync(db)) {
      const aside = join(config.dataDir, `before-recover-${new Date().toISOString().replace(/[:.]/g, '-')}`);
      mkdirSync(aside, { recursive: true });
      for (const f of ['servify.db', 'servify.db-wal', 'servify.db-shm', 'master.key']) if (existsSync(join(config.dataDir, f))) renameSync(join(config.dataDir, f), join(aside, f));
      console.log(`the Servify that was here is in ${aside}`);
    }
    renameSync(join(out, 'servify.db'), db);
    renameSync(join(out, 'master.key'), join(config.dataDir, 'master.key'));
    chmodSync(join(config.dataDir, 'master.key'), 0o600);
    chmodSync(db, 0o600);
    if (existsSync(join(out, 'uploads'))) cpSync(join(out, 'uploads'), join(config.dataDir, 'uploads'), { recursive: true });

    // Services that ran on this machine come back stopped: their images and data were on the old one. The dashboard
    // brings them back (redeploy + restore of their latest off-site backups). Services on added servers are untouched:
    // they kept running there, and Servify takes them over again when their agents reconnect.
    const { DatabaseSync } = await import('node:sqlite');
    const sql = new DatabaseSync(db);
    const items = [];
    for (const row of sql.prepare('SELECT id, data FROM services').all()) {
      const s = JSON.parse(row.data);
      const local = !s.nodeId || s.nodeId === 'local';
      const route = s.source?.type === 'external' || s.source?.type === 'redirect';
      if (!local || route || !s.activeDeploymentId) continue;
      if (!s.stopped) {
        s.stopped = true;
        sql.prepare('UPDATE services SET data = ? WHERE id = ?').run(JSON.stringify(s), row.id);
        items.push({ serviceId: row.id, state: 'waiting' });
      }
    }
    sql.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('recovery.pending', JSON.stringify({ restoredAt: Date.now(), from: { created: header.created, host: header.host, version: header.version }, items }));
    // A drill (server/src/drill.ts): this copy reaches nothing outside while the real Servify keeps running.
    const drill = flag('--drill');
    if (drill) {
      // Its own instance id: on a Docker that also runs the original, neither may take the other's containers for its
      // own (and the drill's recovery refuses such a Docker anyway — the volume names come from the same records).
      const put = sql.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
      const original = sql.prepare("SELECT value FROM kv WHERE key = 'instance_id'").get()?.value ?? null;
      const { randomBytes } = await import('node:crypto');
      put.run('instance_id', `ins_drill${randomBytes(6).toString('hex')}`);
      put.run('drill', JSON.stringify({ since: Date.now(), from: { created: header.created ?? null, host: header.host ?? null, version: header.version ?? null, instance: original } }));
    }
    sql.close();
    if (process.env.SERVIFY_MASTER_KEY) console.log('note: SERVIFY_MASTER_KEY is set here; it must be the same value as on the old machine (or unset it: the master key from the backup is in master.key)');
    console.log(`\nServify is restored into ${config.dataDir}${drill ? ' as a RECOVERY DRILL' : ''}.`);
    if (drill) {
      console.log('  This copy reaches nothing outside: off-site backup destinations are read-only, and scheduled backups, jobs,');
      console.log('  DNS, certificates, notifications, git polling and update checks are off. Give it its own ports (SERVIFY_PORT,');
      console.log('  SERVIFY_PROXY_PORT, SERVIFY_HTTPS_PORT, SERVIFY_AGENT_PORT) if the real Servify runs on this machine.');
    }
    console.log(`  ${items.length} service${items.length === 1 ? '' : 's'} that ran on the old machine wait${items.length === 1 ? 's' : ''} stopped. Start Servify (servify start, or servify service install),`);
    console.log('  then open Settings → Servify backup → Recovery: it redeploys them and restores their volumes from their latest off-site backups.');
    console.log('  Added servers reconnect by themselves if this machine answers on the same agent address (SERVIFY_AGENT_PUBLIC_HOST / DNS).');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * `servify reclaim [--dry-run] [--yes] [--skip-safety-backup]`: on the Servify machine (needs the data folder), list
 * what Servify left behind on this machine that nothing uses any more, then delete it after a confirmation. Same
 * rules as Settings → Reclaim space (which also covers added servers); every item is checked again before deleting.
 */
async function reclaimCommand(args) {
  const flags = new Set(args);
  const known = ['--dry-run', '--yes', '--skip-safety-backup'];
  if ([...flags].some((f) => !known.includes(f))) {
    console.error('usage: servify reclaim [--dry-run] [--yes] [--skip-safety-backup]');
    process.exit(1);
  }
  const { existsSync } = await import('node:fs');
  const { config } = await import(pathToFileURL(join(here, '../src/config.ts')).href);
  if (!existsSync(config.dbPath)) {
    console.error(`No Servify data in ${config.dataDir} (set SERVIFY_DATA_DIR to the folder Servify runs with).`);
    process.exit(1);
  }
  const { scanReclaimable, reclaimItems } = await import(pathToFileURL(join(here, '../src/reclaim.ts')).href);
  const size = (n) => (n == null ? '?' : n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n >= 1e3 ? `${(n / 1e3).toFixed(0)} kB` : `${n} B`);
  const report = await scanReclaimable({ localOnly: true });
  const items = report.machines[0]?.items ?? [];
  if (report.machines[0]?.error) {
    console.error(`Could not scan this machine: ${report.machines[0].error}`);
    process.exit(1);
  }
  console.log(`data ${config.dataDir} · instance ${report.instanceId} · this machine only (added servers: use the dashboard)`);
  if (!items.length) {
    console.log('Nothing to reclaim.');
    process.exit(0);
  }
  for (const i of items) {
    const from = [i.project && `project ${i.project}`, i.service && `service ${i.service}`].filter(Boolean).join(', ');
    console.log(`  ${i.kind.padEnd(9)} ${i.name.padEnd(48)} ${size(i.sizeBytes).padStart(9)}  ${i.note}${from ? ` (${from})` : ''}`);
  }
  console.log(`${items.length} item(s), ${size(report.totalBytes)} reclaimable`);
  if (flags.has('--dry-run')) process.exit(0);
  if (!flags.has('--yes')) {
    if (!process.stdin.isTTY) {
      console.error('Not a terminal: pass --yes to delete these, or --dry-run to only list them.');
      process.exit(1);
    }
    const { createInterface } = await import('node:readline/promises');
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question(`Delete all ${items.length}? Volume data is deleted for good${flags.has('--skip-safety-backup') ? ', without a safety backup' : ' (after a safety backup)'}; this can't be undone. Type "delete" to go ahead: `);
    rl.close();
    if (answer.trim() !== 'delete') {
      console.log('Nothing deleted.');
      process.exit(0);
    }
  }
  const r = await reclaimItems({ type: 'user', name: 'owner (command line)' }, items.map((i) => i.key), { skipSafetyBackup: flags.has('--skip-safety-backup') });
  for (const x of r.results) console.log(`  ${x.ok ? 'deleted' : 'kept   '} ${x.name ?? x.key}${x.ok ? '' : `: ${x.error}`}`);
  console.log(`Freed about ${size(r.freedBytes)}.`);
  process.exit(r.results.every((x) => x.ok) ? 0 : 1);
}

/**
 * `servify auth reset|status`: recovery on the Servify machine itself. Whoever can run this can read the data folder
 * (and the master key), so it needs no password. It writes the database directly, which a running Servify reads on
 * every sign-in, so no restart is needed.
 */
async function authCommand(args) {
  const sub = args[0];
  const flags = new Set(args.slice(1));
  const known = ['--keep-password', '--password-stdin', '--remove-passkeys', '--sign-out-devices'];
  const usage = 'usage: servify auth reset [--keep-password] [--password-stdin] [--remove-passkeys] [--sign-out-devices] · servify auth status';
  if ((sub !== 'reset' && sub !== 'status') || [...flags].some((f) => !known.includes(f)) || (sub === 'status' && flags.size)) {
    console.error(usage);
    process.exit(1);
  }
  const { existsSync } = await import('node:fs');
  const { config } = await import(pathToFileURL(join(here, '../src/config.ts')).href);
  if (!existsSync(config.dbPath)) {
    console.error(`No Servify data in ${config.dataDir} (set SERVIFY_DATA_DIR to the folder Servify runs with).`);
    process.exit(1);
  }
  const { kv, sessionsTable, tokensTable, passkeysTable } = await import(pathToFileURL(join(here, '../src/db.ts')).href);
  const { setPassword, PASSWORD_POLICY_KEY } = await import(pathToFileURL(join(here, '../src/auth.ts')).href);
  const devices = () => tokensTable.list().filter((t) => t.kind === 'device');
  if (sub === 'status') {
    const policy = kv.get(PASSWORD_POLICY_KEY) ?? 'everywhere';
    const keys = passkeysTable.all();
    console.log(`data          ${config.dataDir}`);
    console.log(`password      ${kv.get('password_hash') ? 'set' : 'not set yet'}; sign-in ${policy === 'private' ? 'from private networks only' : policy === 'off' ? 'off (passkeys only)' : 'allowed everywhere'}`);
    console.log(`passkeys      ${keys.length ? keys.map((k) => `${k.name} (${k.rpId})`).join(', ') : 'none'}`);
    console.log(`sessions      ${sessionsTable.count()} dashboard session(s), ${devices().length} signed-in phone(s)`);
    return;
  }
  if (config.authMode === 'none') console.log('Note: SERVIFY_AUTH=none is set in this shell; the reset still applies to the data folder.');
  if (!flags.has('--keep-password')) {
    let pw;
    if (flags.has('--password-stdin')) {
      const chunks = [];
      for await (const c of process.stdin) chunks.push(c);
      pw = Buffer.concat(chunks).toString('utf8').split(/\r?\n/)[0];
    } else {
      if (!process.stdin.isTTY) {
        console.error('No terminal to ask for the new password: use --password-stdin (or --keep-password).');
        process.exit(1);
      }
      pw = await askHidden('New owner password: ');
      const again = await askHidden('Again: ');
      if (pw !== again) {
        console.error('The passwords don’t match. Nothing changed.');
        process.exit(1);
      }
    }
    try {
      setPassword(pw);
    } catch (e) {
      console.error(`${e.message}. Nothing changed.`);
      process.exit(1);
    }
  }
  kv.set(PASSWORD_POLICY_KEY, 'everywhere');
  const ended = sessionsTable.deleteAll();
  let removedKeys = 0;
  if (flags.has('--remove-passkeys')) for (const k of passkeysTable.all()) passkeysTable.delete(k.id), removedKeys++;
  let removedDevices = 0;
  if (flags.has('--sign-out-devices')) for (const d of devices()) tokensTable.delete(d.id), removedDevices++;
  const { recordActivity } = await import(pathToFileURL(join(here, '../src/events.ts')).href);
  const what = [
    !flags.has('--keep-password') && 'new owner password',
    'password sign-in allowed everywhere',
    `${ended} dashboard session(s) ended`,
    removedKeys && `${removedKeys} passkey(s) removed`,
    removedDevices && `${removedDevices} phone(s) signed out`,
  ].filter(Boolean);
  recordActivity({ type: 'user', name: 'you' }, 'auth.reset', `Sign-in reset on the Servify machine: ${what.join(', ')}`);
  console.log(`Done: ${what.join(', ')}.`);
  console.log('Sign in again in the dashboard. If your address was locked out after failed attempts, that lasts at most 15 minutes (restarting Servify clears it at once).');
}

function askHidden(question) {
  return new Promise(async (done) => {
    const { createInterface } = await import('node:readline');
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const write = rl._writeToOutput?.bind(rl);
    rl._writeToOutput = (s) => (s.includes(question) ? write?.(s) : write?.(''));
    rl.question(question, (a) => {
      rl.close();
      process.stdout.write('\n');
      done(a);
    });
  });
}
