// Unit test: a backup waits until a database that was just woken up answers. Run: node --test server/src/*.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { waitUntilAnswers } from './dbready.ts';

/** A probe answering with these exit codes (the last one repeats), on a clock that sleep() advances. */
function setup(codes: (number | Error)[]) {
  let t = 0;
  const s = {
    probes: 0,
    slept: 0,
    probe: async () => {
      const c = codes[Math.min(s.probes++, codes.length - 1)];
      if (c instanceof Error) throw c;
      return c;
    },
    now: () => t,
    sleep: async (ms: number) => void ((t += ms), (s.slept += ms)),
  };
  return s;
}
const wait = (s: ReturnType<typeof setup>, running = () => true) => waitUntilAnswers({ probe: s.probe, running, now: s.now, sleep: s.sleep, limitMs: 10_000, everyMs: 500 });

test('a database that already answers is not delayed', async () => {
  const s = setup([0]);
  assert.equal(await wait(s), 'ready');
  assert.deepEqual([s.probes, s.slept], [1, 0]);
});

test('waits while the server is starting up, also when a probe itself fails', async () => {
  const s = setup([2, 1, new Error('exec timed out'), 0]);
  assert.equal(await wait(s), 'ready');
  assert.deepEqual([s.probes, s.slept], [4, 1500]);
});

test('an image without the probe’s command is not waited for', async () => {
  for (const code of [126, 127]) {
    const s = setup([code]);
    assert.equal(await wait(s), 'no-probe');
    assert.equal(s.slept, 0);
  }
});

test('stops waiting when the container is gone', async () => {
  const s = setup([1]);
  assert.equal(await wait(s, () => s.probes < 3), 'gone');
  assert.equal(s.probes, 3);
});

test('gives up at the limit, without throwing', async () => {
  const s = setup([1]);
  assert.equal(await wait(s), 'timeout');
  assert.ok(s.slept <= 10_000);
});
