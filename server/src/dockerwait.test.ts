// Unit test: Servify waits for Docker at startup instead of exiting (GitHub issue 7). Run: node --test server/src/*.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dockerWaitLimitMs, waitForDocker } from './dockerwait.ts';

/** A fake clock: sleep() advances it instead of waiting. */
function clock() {
  let t = 0;
  const sleeps: number[] = [];
  return { now: () => t, sleep: async (ms: number) => void (sleeps.push(ms), (t += ms)), sleeps };
}

test('waits while Docker is unreachable, then returns once it answers', async () => {
  const c = clock();
  let calls = 0;
  const waiting: string[] = [];
  let readyAfter = -1;
  const v = await waitForDocker({
    init: async () => {
      calls++;
      if (calls <= 5) throw new Error('docker GET /version timed out');
      return { version: '28.1.1' };
    },
    limitMs: 30 * 60_000,
    onWaiting: (e) => waiting.push(e.message),
    onReady: (ms) => (readyAfter = ms),
    now: c.now,
    sleep: c.sleep,
  });
  assert.deepEqual(v, { version: '28.1.1' });
  assert.equal(calls, 6);
  assert.deepEqual(waiting, ['docker GET /version timed out'], 'says it waits once, not on every attempt');
  assert.deepEqual(c.sleeps, [1000, 2000, 4000, 8000, 10_000], 'backs off from 1 s to at most 10 s');
  assert.equal(readyAfter, 25_000);
});

test('answers straight away without waiting or logging', async () => {
  const c = clock();
  let waited = false;
  const v = await waitForDocker({ init: async () => 'ok', limitMs: 60_000, onWaiting: () => (waited = true), now: c.now, sleep: c.sleep });
  assert.equal(v, 'ok');
  assert.equal(waited, false);
  assert.deepEqual(c.sleeps, []);
});

test('gives up with the last error once the limit has passed', async () => {
  const c = clock();
  let calls = 0;
  await assert.rejects(
    waitForDocker({
      init: async () => {
        calls++;
        throw new Error(`attempt ${calls}`);
      },
      limitMs: 20_000,
      now: c.now,
      sleep: c.sleep,
    }),
    /attempt \d+/,
  );
  assert.ok(c.now() <= 20_000, 'never sleeps past the limit');
  assert.ok(calls > 1);
});

test('run by hand it tries once; as a service it waits up to 30 min; the env setting wins', () => {
  assert.equal(dockerWaitLimitMs({}), 0);
  assert.equal(dockerWaitLimitMs({ SERVIFY_SUPERVISED: '1' }), 30 * 60_000);
  assert.equal(dockerWaitLimitMs({ SERVIFY_SUPERVISED: '1', SERVIFY_DOCKER_WAIT_SECONDS: '90' }), 90_000);
  assert.equal(dockerWaitLimitMs({ SERVIFY_DOCKER_WAIT_SECONDS: '0', SERVIFY_SUPERVISED: '1' }), 0);
});
