import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LedgerStore, eventsOfKinds } from '../src/ledger/store.js';
import { scannerBaselineSha } from '../src/contracts/baseline-pins.js';
import { EXPLORATION_ADJUDICATED_EVENT, explorationSource, EXPLORATION_PLANNED_EVENT } from '../src/m3/exploration-tasks.js';
import { runSimulatedBlackBoxExperiment } from '../src/m3/black-box-runner.js';
import type { PlannerOptions } from '../src/m3/exploration-planner.js';
import type { PropertyInstance } from '../src/m3/property-generator.js';

const planner: PlannerOptions = { propertyIds: ['P-I4-internal-keeps-state', 'P-I5-reflexive-same-state'], seed: 1, exhaustAfter: 200 };
function fixture(exhaustAfter = planner.exhaustAfter) {
  const dir = mkdtempSync(join(tmpdir(), 'exploration-'));
  chmodSync(dir, 0o700);
  const store = new LedgerStore(join(dir, 'm.sqlite'));
  const id = 'x-001';
  store.createMission({ id, configSha256: 'a'.repeat(64), baselineSha: scannerBaselineSha,
    deadlineUtc: new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString() });
  const mission = store.getMission(id)!;
  store.appendEvent(id, mission.seq, 'test.baselined', '{}', { state: 'BASELINED', checkpoint: null });
  let calls = 0;
  const source = (opts = planner) => explorationSource({ store, missionId: id, baselineSha: scannerBaselineSha,
    origin: 'simulated', planner: { ...opts, exhaustAfter }, approval: null, oracles: [], evidenceMode: 'fixture',
    runPair: async (instance: PropertyInstance, seeds) => {
      calls++;
      return [runSimulatedBlackBoxExperiment(instance.spec, { targetSha: scannerBaselineSha, seed: seeds[0], runIndex: 0 }),
        runSimulatedBlackBoxExperiment(instance.spec, { targetSha: scannerBaselineSha, seed: seeds[1], runIndex: 1 })];
    } });
  return { dir, store, source, calls: () => calls, close: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('refill persists planner records before returning tasks', () => {
  const f = fixture();
  try {
    const tasks = f.source().refill(3);
    assert.equal(tasks.length, 3);
    assert.ok(tasks.every(task => task.deterministic === true && task.id.startsWith('explore-')));
    const records = [...eventsOfKinds(f.store, 'x-001', [EXPLORATION_PLANNED_EVENT])].map(e => JSON.parse(e.payload ?? 'null') as { semanticKey: string });
    assert.ok(records.length >= 3);
    for (const task of tasks) assert.ok(records.some(record => task.id.includes(record.semanticKey.slice(0, 32))));
  } finally { f.close(); }
});

test('executing a task adjudicates once; re-executing is idempotent', async () => {
  const f = fixture();
  try {
    const task = f.source().refill(1)[0]!;
    const context = { mode: 'normal', origin: 'simulated', omegaRunId: 'r', activeInvariants: [] } as never;
    await task.execute!(context); await task.execute!(context);
    assert.equal(f.calls(), 1);
    const events = [...eventsOfKinds(f.store, 'x-001', ['m3.property-adjudicated'])];
    assert.equal(events.length, 1);
    const result = JSON.parse(events[0]!.payload ?? 'null') as { classification: string; observed: string };
    assert.equal(result.classification, 'ambiguity');
    assert.equal(result.observed, 'property-status=unapproved');
  } finally { f.close(); }
});

test('restart re-offers unsettled instances first, never re-executes adjudicated ones and never re-plans', async () => {
  const f = fixture();
  try {
    const a = f.source(); const first = a.refill(3); await first[0]!.execute!({} as never);
    assert.equal(f.calls(), 1);
    // Without a scheduler nothing is settled: the adjudicated instance is offered again for recovery (and settlement),
    // but executing it never re-runs its experiments.
    const b = f.source();
    assert.equal(b.summary().recovered, 3);
    const again = b.refill(3);
    assert.deepEqual(again.map(task => task.id), first.map(task => task.id));
    await again[0]!.execute!({} as never);
    assert.equal(f.calls(), 1);
    assert.equal([...eventsOfKinds(f.store, 'x-001', [EXPLORATION_ADJUDICATED_EVENT])].length, 1);
    // Once settled by the scheduler, it is no longer offered.
    const m = f.store.getMission('x-001')!;
    f.store.appendEvent('x-001', m.seq, 'mission.task-completed', JSON.stringify({ taskId: first[0]!.id, operationId: first[0]!.id }),
      { state: m.state, checkpoint: m.checkpoint });
    const c = f.source();
    assert.equal(c.summary().recovered, 2);
    assert.deepEqual(c.refill(2).map(task => task.id), first.slice(1).map(task => task.id));
    assert.ok(!first.map(task => task.id).includes(c.refill(1)[0]!.id));
  } finally { f.close(); }
});

test('a tampered planner record fails closed', () => {
  const f = fixture();
  try {
    f.source().refill(1);
    const event = [...eventsOfKinds(f.store, 'x-001', [EXPLORATION_PLANNED_EVENT])][0]!;
    const record = JSON.parse(event.payload ?? 'null') as Record<string, unknown>;
    record.attempt = Number(record.attempt) + 1;
    const mission = f.store.getMission('x-001')!;
    f.store.appendEvent('x-001', mission.seq, EXPLORATION_PLANNED_EVENT, JSON.stringify(record),
      { state: mission.state, checkpoint: mission.checkpoint });
    assert.throws(() => f.source(), /Invalid exploration record|Invalid persisted exploration record/);
  } finally { f.close(); }
});

test('saturation ends refilling', () => {
  const f = fixture(30);
  try {
    const s = f.source(); const ids = new Set<string>();
    for (let i = 0; i < 100; i++) {
      const tasks = s.refill(50);
      for (const task of tasks) ids.add(task.id);
      if (tasks.length === 0) break;
    }
    assert.equal(ids.size, s.summary().planned);
    assert.deepEqual(s.refill(5), []);
  } finally { f.close(); }
});
