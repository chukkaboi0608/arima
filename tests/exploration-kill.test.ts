import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createMission, ledgerEvents, pairLog, runExplorationMission, type ExploreKill } from './omega-durable-scheduler-fixture.js';

type Events = ReturnType<typeof ledgerEvents>;
const planned = (events: Events) => events.filter(event => event.kind === 'm3.exploration-planned' &&
  event.payload.kind === 'planned').map(event => event.payload);
const adjudicated = (events: Events) => events.filter(event => event.kind === 'm3.property-adjudicated').map(event => event.payload);

function scenario(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'arima-exploration-kill-'));
  chmodSync(dir, 0o700);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  createMission(dir);
  return dir;
}

function crash(dir: string, kill: ExploreKill): void {
  const child = fileURLToPath(new URL('./omega-durable-scheduler-child.js', import.meta.url));
  const result = spawnSync(process.execPath, [child, dir, `explore:${kill}`], { encoding: 'utf8' });
  assert.equal(result.signal, 'SIGKILL', result.stderr);
}

const byText = (a: string, b: string): number => a.localeCompare(b);
// The exact semantic-key inventory: planned keys and adjudicated keys must both equal the uninterrupted run's.
const keySet = (events: Events) => ({
  planned: planned(events).map(item => String(item.semanticKey)).sort(byText),
  adjudicated: adjudicated(events).map(item => String(item.semanticKey)).sort(byText),
});

function assertAdjudicatedOnce(events: Events): void {
  const keys = planned(events).map(item => item.semanticKey);
  const found = adjudicated(events).map(item => item.semanticKey);
  for (const key of keys) assert.equal(found.filter(value => value === key).length, 1);
  assert.deepEqual([...found].sort((a, b) => String(a).localeCompare(String(b))), [...keys].sort((a, b) => String(a).localeCompare(String(b))));
}

test('the scheduler drains a lazily refilled exploration source to saturation and completes', async t => {
  const dir = scenario(t);
  const result = await runExplorationMission(dir, 'none');
  const events = ledgerEvents(dir);
  const records = planned(events);
  const results = adjudicated(events);
  assert.equal(result.terminalState, 'COMPLETED');
  assert.ok(records.length > 4);
  assert.equal(records.length, results.length);
  assertAdjudicatedOnce(events);
  for (const item of results) {
    assert.equal(item.classification, 'ambiguity');
    assert.equal(item.observed, 'property-status=unapproved');
    assert.equal(new Set(item.runIds as string[]).size, 2);
  }
  const exhausted = events.filter(event => event.kind === 'm3.exploration-planned' && event.payload.kind === 'exhausted');
  assert.deepEqual(new Set(exhausted.map(item => item.payload.propertyId)),
    new Set(['P-I4-internal-keeps-state', 'P-I5-reflexive-same-state']));
  assert.equal(pairLog(dir).done.length, results.length);
  assert.equal(events.filter(event => event.kind === 'mission.task-attempt').length, results.length);
});

test('killed after-plan: restart completes and every planned behaviour is adjudicated exactly once', async t => {
  const dir = scenario(t);
  crash(dir, 'after-plan');
  const before = ledgerEvents(dir);
  assert.equal(pairLog(dir).started.length, 0);
  assert.ok(planned(before).length > 0);
  const result = await runExplorationMission(dir, 'none');
  const events = ledgerEvents(dir);
  assert.equal(result.terminalState, 'COMPLETED');
  assertAdjudicatedOnce(events);
  assert.equal(new Set(planned(events).map(item => item.semanticKey)).size, planned(events).length);
  const baselineDir = scenario(t);
  const baseline = await runExplorationMission(baselineDir, 'none');
  assert.equal(baseline.terminalState, 'COMPLETED');
  assert.deepEqual(keySet(events), keySet(ledgerEvents(baselineDir))); // the exact behaviour inventory, not just its size
  assert.equal(pairLog(dir).done.length, adjudicated(events).length);
});

for (const kill of ['during-run', 'after-adjudication', 'after-step'] as const) {
  test(`killed at ${kill}: restart completes and every planned behaviour is adjudicated exactly once`, async t => {
    const dir = scenario(t);
    crash(dir, kill);
    // The instance the crash interrupted is the first one the child started, whatever its planning turn.
    const killedKey = pairLog(dir).started[0]!;
    assert.ok(killedKey);
    const result = await runExplorationMission(dir, 'none');
    const events = ledgerEvents(dir);
    assert.equal(result.terminalState, 'COMPLETED');
    assertAdjudicatedOnce(events);
    assert.equal(new Set(planned(events).map(item => item.semanticKey)).size, planned(events).length);
    const baselineDir = scenario(t);
    const baseline = await runExplorationMission(baselineDir, 'none');
    assert.equal(baseline.terminalState, 'COMPLETED');
    assert.deepEqual(keySet(events), keySet(ledgerEvents(baselineDir))); // the exact behaviour inventory, not just its size
    const log = pairLog(dir);
    const results = adjudicated(events);
    // The interrupted instance is settled exactly once, whichever boundary the crash hit.
    assert.equal(events.filter(event => event.kind === 'mission.task-completed' &&
      event.payload.operationId === `explore-${killedKey.slice(0, 32)}`).length, 1);
    if (kill === 'during-run') {
      const firstKey = killedKey;
      assert.equal(log.started.filter(key => key === firstKey).length, 2);
      assert.equal(log.done.filter(key => key === firstKey).length, 1);
      const operation = `explore-${firstKey.slice(0, 32)}`;
      assert.ok(events.some(event => event.kind === 'mission.task-recovery' && event.payload.operationId === operation &&
        event.payload.decision === 'restart-deterministic'));
    } else {
      assert.equal(log.started.length, results.length);
      assert.equal(log.done.length, results.length);
      if (kill === 'after-step') {
        const key = killedKey;
        assert.ok(events.some(event => event.kind === 'mission.task-recovery' &&
          event.payload.operationId === `explore-${key.slice(0, 32)}`));
      }
    }
  });
}
