import assert from 'node:assert/strict';
import { test } from 'node:test';
import { eventsOfKinds } from '../src/ledger/store.js';
import { REPAIR_DEFERRED_EVENT, repairSource } from '../src/m3/repair-tasks.js';
import { REPAIR_PLANNED_EVENT, REPAIR_VERDICT_EVENT } from '../src/m3/behavioral-repair.js';
import type { ConfirmedFinding } from '../src/m3/repair-tasks.js';
import { fixture } from './behavioral-repair-fixture.js';

test('repair sources offer verified findings once, not suspected findings', async () => {
  const f = await fixture();
  try {
    const verified = f.input.finding;
    const suspected = { ...verified, id: 'suspected', classification: 'suspected' as const };
    const source = repairSource({ store: f.input.store, missionId: f.input.missionId, evidenceMode: 'fixture' as const, approval: f.input.approval,
      oracles: [f.input.oracle], confirmed: () => [
        { propertyId: f.input.instance.propertyId, semanticKey: 'a', finding: verified, instance: f.input.instance },
        { propertyId: f.input.instance.propertyId, semanticKey: 'b', finding: suspected, instance: f.input.instance },
      ], context: async () => null });
    assert.equal(source.refill(5).length, 1);
    assert.equal(source.refill(5).length, 0);
  } finally { f.close(); }
});

test('null context defers and persists a terminal outcome', async () => {
  const f = await fixture();
  try {
    const confirmed: ConfirmedFinding = { propertyId: f.input.instance.propertyId, semanticKey: 'a', finding: f.input.finding,
      instance: f.input.instance };
    const options = { store: f.input.store, missionId: f.input.missionId, evidenceMode: 'fixture' as const, approval: f.input.approval,
      oracles: [f.input.oracle], confirmed: () => [confirmed], context: async () => null };
    const task = repairSource(options).refill(1)[0]!;
    await task.execute!({} as never);
    assert.equal([...eventsOfKinds(f.input.store, f.input.missionId, [REPAIR_DEFERRED_EVENT])].length, 1);
    assert.equal(JSON.parse([...eventsOfKinds(f.input.store, f.input.missionId, [REPAIR_DEFERRED_EVENT])][0]!.payload!).reason,
      'behavioural-blue-not-authorized');
    assert.equal(repairSource(options).refill(1).length, 0);
  } finally { f.close(); }
});

test('fixed Blue candidate persists the local-pass verdict and reconciles completed', async () => {
  const f = await fixture();
  try {
    const context = { ...f.input, ports: f.ports };
    const source = repairSource({ store: f.input.store, missionId: f.input.missionId, evidenceMode: 'fixture' as const, approval: f.input.approval,
      oracles: [f.input.oracle], confirmed: () => [{ propertyId: f.input.instance.propertyId, semanticKey: 'a',
        finding: f.input.finding, instance: f.input.instance }], context: async () => context });
    const task = source.refill(1)[0]!;
    await task.execute!({ signal: new AbortController().signal } as never);
    const verdict = [...eventsOfKinds(f.input.store, f.input.missionId, [REPAIR_VERDICT_EVENT])].at(-1)!;
    assert.equal(JSON.parse(verdict.payload!).reason, 'remote-gate-not-run');
    assert.equal(task.reconcileIndeterminate!(), 'completed');
  } finally { f.close(); }
});

test('reconcile distinguishes no plan from an interrupted planned attempt', async () => {
  const f = await fixture();
  try {
    const source = repairSource({ store: f.input.store, missionId: f.input.missionId, evidenceMode: 'fixture' as const, approval: f.input.approval,
      oracles: [f.input.oracle], confirmed: () => [{ propertyId: f.input.instance.propertyId, semanticKey: 'a',
        finding: f.input.finding, instance: f.input.instance }], context: async () => null });
    const task = source.refill(1)[0]!;
    assert.equal(task.reconcileIndeterminate!(), 'not-started');
    const store = f.input.store;
    const mission = store.getMission(f.input.missionId)!;
    store.appendEvent(f.input.missionId, mission.seq, REPAIR_PLANNED_EVENT, JSON.stringify({ findingId: f.input.finding.id }),
      { state: mission.state, checkpoint: mission.checkpoint });
    assert.equal(task.reconcileIndeterminate!(), 'uncertain');
  } finally { f.close(); }
});

test('missing approval offers no repair task', async () => {
  const f = await fixture();
  try {
    const source = repairSource({ store: f.input.store, missionId: f.input.missionId, evidenceMode: 'fixture' as const, approval: null, oracles: [f.input.oracle],
      confirmed: () => [{ propertyId: f.input.instance.propertyId, semanticKey: 'a', finding: f.input.finding,
        instance: f.input.instance }], context: async () => null });
    assert.equal(source.refill(1).length, 0);
  } finally { f.close(); }
});
