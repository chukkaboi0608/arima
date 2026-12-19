import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PYTRANSITIONS_ADAPTER } from '../src/targets/pytransitions.js';
import { INSTANCE_PROPERTY_IDS, enumerateInstances } from '../src/m3/property-generator.js';
import { catalogueDigest } from '../src/m3/property-oracle.js';
import { productionTraceView, runSimulatedBlackBoxExperiment } from '../src/m3/black-box-runner.js';
import { parsePropertyApproval } from '../src/m3/property-adjudication.js';
import { PROPERTY_BASELINE_SHA } from '../src/m3/property-catalogue.js';

test('PyTransitions adapter identity and property order are stable', () => {
  assert.deepEqual(PYTRANSITIONS_ADAPTER.identity, {
    adapterId: 'pytransitions-state-machine', adapterVersion: '1', repository: 'pytransitions/transitions',
    component: 'transitions.core', catalogueSha256: catalogueDigest(),
  });
  assert.equal(PYTRANSITIONS_ADAPTER.identity.catalogueSha256, catalogueDigest());
  assert.deepEqual(PYTRANSITIONS_ADAPTER.propertyIds, INSTANCE_PROPERTY_IDS);
  assert.ok(Object.isFrozen(PYTRANSITIONS_ADAPTER));
  assert.ok(Object.isFrozen(PYTRANSITIONS_ADAPTER.identity));
});

test('simulated adapter preserves production trace projection', () => {
  const targetSha = 'a'.repeat(40);
  const instances = [...enumerateInstances('P-N1-first-match-wins', 7, 300)].slice(0, 5);
  for (const { spec } of instances) {
    for (const fault of [undefined, 'guard-inversion'] as const) {
      const options = { targetSha, seed: 11, runIndex: 0 as const, ...(fault ? { fault } : {}) };
      assert.deepEqual(PYTRANSITIONS_ADAPTER.runSimulated(spec, options), productionTraceView(
        runSimulatedBlackBoxExperiment(spec, options)));
    }
  }
});

test('adapter refuses seeded approval for upstream target', () => {
  const approval = parsePropertyApproval(JSON.stringify({
    schemaVersion: 3, baselineSha: PROPERTY_BASELINE_SHA, catalogueSha256: catalogueDigest(), approvedBy: 'operator',
    approvedUtc: '2026-12-19T20:00:00Z', approvedProperties: [{ id: 'P-I1-unconditional-enters-dest',
      definitionSha256: '0'.repeat(64) }],
    target: { kind: 'seeded-benchmark', benchmarkId: 'sample', derivedFromSha: PROPERTY_BASELINE_SHA,
      treeSha256: 'a'.repeat(64), seedSha256: 'b'.repeat(64) },
  }));
  assert.throws(() => PYTRANSITIONS_ADAPTER.approvedOracles(approval, 'c'.repeat(64), { kind: 'upstream' }),
    /Property approval does not bind this target\./u);
});
