/**
 * One notification instead of one per site when the server's own connection is the problem (uptimegroup.ts), and the
 * state behind it in uptime.ts, run against a throwaway database and a DNS that this test breaks and repairs.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { failingTogether, isConnectionProblem, nameList, connectionDownMessage } from './uptimegroup.ts';

const at = (hms: string) => Date.parse(`2026-12-24T${hms}Z`);
const failing = (since: string, ...hosts: string[]) => hosts.map((host) => ({ host, name: host, since: at(since) }));

test('a partial outage counts: 3 sites down, 5 more failing once, the rest still answering', () => {
  const all = [...failing('10:46:20', 'a.example', 'b.example', 'c.example'), ...failing('10:47:33', 'd.example', 'e.example', 'f.example', 'g.example', 'h.example')];
  const together = failingTogether(at('10:46:20'), all);
  assert.equal(together.length, 8);
  assert.ok(isConnectionProblem(together));
  assert.match(connectionDownMessage(together.map((f) => f.name), 'connection timed out after 10 s'), /^8 sites stopped answering .*a\.example, b\.example, c\.example, d\.example, e\.example and 3 more\./);
});

test('not the connection: one or two sites, one host checked several times, or failures at different times', () => {
  assert.ok(!isConnectionProblem(failing('10:46:20', 'a.example', 'b.example')));
  assert.ok(!isConnectionProblem(failing('10:46:20', 'a.example', 'a.example', 'a.example')));
  assert.ok(!isConnectionProblem(failingTogether(at('10:46:20'), [...failing('10:46:20', 'a.example'), ...failing('09:00:00', 'b.example', 'c.example')])));
  assert.equal(nameList(['a', 'b']), 'a and b');
});

// ── with uptime.ts ──

const dir = mkdtempSync(join(tmpdir(), 'servify-uptime-'));
Object.assign(process.env, {
  SERVIFY_DATA_DIR: dir,
  SERVIFY_UPTIME_MIN_INTERVAL_MS: '1000',
  SERVIFY_UPTIME_GRACE_MS: '0',
  SERVIFY_UPTIME_GROUP_HOLD_MS: '1500',
  SERVIFY_UPTIME_GROUP_SETTLE_MS: '3000',
});
const broken = new Set<string>();
const realLookup = dns.lookup;
(dns as any).lookup = (host: string, o: any, cb: any) => {
  if (!host.endsWith('.example')) return (realLookup as any)(host, o, cb);
  if (broken.has(host)) return cb(Object.assign(new Error(`getaddrinfo EAI_AGAIN ${host}`), { code: 'EAI_AGAIN' }));
  return o?.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4);
};
let status = 200;
const server = http.createServer((req, res) => {
  res.statusCode = req.headers.host!.startsWith('error') ? status : 200;
  res.end('ok');
});
after(() => {
  (dns as any).lookup = realLookup;
  server.closeAllConnections();
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

test('uptime.ts: one alert and one all-clear for the connection, and separate ones for everything else', async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const uptime = await import('./uptime.ts');
  const { listAlerts } = await import('./push.ts');
  const actor = { type: 'user', name: 'test' } as any;
  const add = (name: string) => uptime.createMonitor(actor, { name, url: `http://${name}.example:${port}/`, intervalSec: 1, timeoutSec: 1 });
  const ids = Object.fromEntries(['one', 'two', 'three', 'four', 'error1', 'error2', 'error3'].map((n) => [n, add(n).id]));
  const state = (n: string) => uptime.getMonitor(ids[n])!.state;
  let seen = 0;
  const news = () => {
    const list = listAlerts({ since: seen, visible: () => true }).reverse();
    if (list.length) seen = list[list.length - 1].id;
    return list.map((a) => a.title);
  };
  const until = async (what: string, fn: () => boolean) => {
    for (let i = 0; i < 200; i++) {
      if (fn()) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.fail(`timed out: ${what}`);
  };
  const settle = () => new Promise((r) => setTimeout(r, 2500));
  const say = "This server's internet connection is";
  uptime.startUptime();
  await until('all up', () => Object.keys(ids).every((n) => state(n).status === 'up'));

  // The connection breaks for four sites and comes back for all.
  for (const n of ['one', 'two', 'three', 'four']) broken.add(`${n}.example`);
  await until('grouped', () => ['one', 'two', 'three', 'four'].every((n) => state(n).notice === 'grouped'));
  await settle();
  assert.deepEqual(news(), [`${say} down or unstable`]);
  assert.equal(uptime.listIncidents(null).filter((i) => !i.endedAt).length, 4, 'the history still has every site');
  broken.clear();
  await until('back', () => ['one', 'two', 'three', 'four'].every((n) => state(n).status === 'up'));
  await settle();
  assert.deepEqual(news(), [`${say} back up`]);

  // One site stays down after the others are back: its own alert, and its own all-clear.
  for (const n of ['one', 'two', 'three']) broken.add(`${n}.example`);
  await until('grouped again', () => ['one', 'two', 'three'].every((n) => state(n).notice === 'grouped'));
  broken.delete('one.example');
  broken.delete('two.example');
  await until('the last one on its own', () => state('three').notice === 'sent');
  assert.deepEqual(news(), [`${say} down or unstable`, `${say} back up`, 'three is down']);
  broken.clear();
  await until('three is back', () => state('three').status === 'up');
  assert.deepEqual(news(), ['three is back up']);

  // A single site that doesn't answer is reported under its own name.
  broken.add('one.example');
  await until('one is down', () => state('one').notice === 'sent');
  assert.deepEqual(news(), ['one is down']);
  broken.clear();
  await until('one is back', () => state('one').status === 'up');
  assert.deepEqual(news(), ['one is back up']);

  // Three sites answering 503 together did answer: that isn't the connection.
  status = 503;
  await until('errors are down', () => ['error1', 'error2', 'error3'].every((n) => state(n).status === 'down'));
  assert.deepEqual(news().sort(), ['error1 is down', 'error2 is down', 'error3 is down']);
});
