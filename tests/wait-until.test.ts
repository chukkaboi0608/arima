import assert from 'node:assert/strict';
import { test } from 'node:test';
import { waitUntil } from './wait-until.js';

// A virtual clock: each sleep advances time, so these tests are exact and take no real time.
function clock() {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => { t += ms; }, at: () => t };
}

test('waitUntil resolves on the condition, however long it takes within the bound', async () => {
  const c = clock();
  await waitUntil(() => c.at() >= 30_000, { timeoutMs: 120_000, intervalMs: 50, what: 'slow start', now: c.now, sleep: c.sleep });
  assert.equal(c.at(), 30_000, 'it polled until the condition held, not a fixed number of times');
  const d = clock();
  await waitUntil(() => true, { timeoutMs: 1, what: 'ready', now: d.now, sleep: d.sleep });
  assert.equal(d.at(), 0, 'no wait when already ready');
});

test('waitUntil fails fast when the other process reports failure, and is bounded otherwise', async () => {
  const c = clock();
  await assert.rejects(waitUntil(() => false, { timeoutMs: 120_000, intervalMs: 50, what: 'child', now: c.now, sleep: c.sleep,
    failed: () => c.at() >= 200 ? 'exited with code 1' : null }), /child: exited with code 1/u);
  assert.equal(c.at(), 200, 'a child that exits stops the wait at once');
  const d = clock();
  await assert.rejects(waitUntil(() => false, { timeoutMs: 1_000, intervalMs: 50, what: 'never', now: d.now, sleep: d.sleep }),
    /never: not reached within 1000 ms/u);
  assert.equal(d.at(), 1_000);
  // Readiness wins over a simultaneous failure report: the condition is checked first.
  const e = clock();
  await waitUntil(() => true, { timeoutMs: 10, what: 'both', now: e.now, sleep: e.sleep, failed: () => 'exited' });
});
