import assert from 'node:assert/strict';
import test from 'node:test';
import { parseBlackBoxExperimentJson } from '../src/m3/contracts.js';
import { runSimulatedBlackBoxExperiment } from '../src/m3/black-box-runner.js';
import { semanticKey } from '../src/m3/exploration-planner.js';
import { adjudicatePropertyInstance } from '../src/m3/property-adjudication.js';
import { createRng, enumerateInstances, generateInstance, instancePreconditionsHold, type PropertyInstance } from '../src/m3/property-generator.js';
import { catalogueDigest, deriveExpectedObservations, findProperty, propertyDefinitionDigest } from '../src/m3/property-oracle.js';
import { PROPERTY_BASELINE_SHA } from '../src/m3/property-catalogue.js';

const makeSpec = (queued: boolean, transitions: readonly object[]) => parseBlackBoxExperimentJson(JSON.stringify({
  schemaVersion: 1, states: ['q0', 'q1', 'q2'], initialState: 'q0', transitions, queued, modelIds: ['m0'],
  operations: [{ op: 'trigger', model: 'm0', trigger: 'ev', enqueueTrigger: 'nx' }],
}));
const pN4 = makeSpec(false, [{ trigger: 'ev', source: 'q0', dest: 'q1' }, { trigger: 'nx', source: 'q1', dest: 'q2' }]);

test('nested properties generate valid executable instances', () => {
  for (const id of ['P-N4-unqueued-nested-trigger-immediate', 'P-N6-queued-exception-discards-queue'] as const) {
    const instances = [...enumerateInstances(id, 11, 3000)];
    assert.ok(instances.length >= 5, id);
    for (const instance of instances) {
      assert.equal(instancePreconditionsHold(instance), true);
      assert.notEqual(semanticKey(instance), null);
      const op = instance.spec.operations[instance.opIndex];
      assert.equal(op?.op === 'trigger' ? op.enqueueTrigger : undefined, 'nx');
    }
  }
});

test('P-N4 internal nested transition keeps the outer landing state', () => {
  const instance = [...enumerateInstances('P-N4-unqueued-nested-trigger-immediate', 11, 3000)].find(candidate => {
    const outer = candidate.spec.transitions.find(rule => rule.trigger === 'ev');
    const inner = candidate.spec.transitions.find(rule => rule.trigger === 'nx');
    return outer?.dest !== null && outer?.dest !== outer?.source && inner?.dest === null;
  });
  assert.ok(instance);
  assert.equal(instancePreconditionsHold(instance), true);
});

test('P-N4 oracle checks immediate nested execution and rejects invalid cases', () => {
  assert.deepEqual(deriveExpectedObservations('P-N4-unqueued-nested-trigger-immediate', pN4, 0), [
    { field: 'returned', expectedValue: true }, { field: 'state', expectedValue: 'q2' },
    { field: 'traceEquals', expectedValue: JSON.stringify(['before:ev', 'after:ev', 'before:nx', 'after:nx']) },
  ]);
  assert.equal(deriveExpectedObservations('P-N4-unqueued-nested-trigger-immediate', makeSpec(false, [
    { trigger: 'ev', source: 'q0', dest: 'q1' }, { trigger: 'nx', source: 'q0', dest: 'q2' },
  ]), 0), null);
  assert.equal(deriveExpectedObservations('P-N4-unqueued-nested-trigger-immediate', makeSpec(false, [
    { trigger: 'ev', source: 'q0', dest: 'q1' }, { trigger: 'nx', source: 'q1', dest: 'q2', guard: 'deny' },
  ]), 0), null);
  assert.equal(deriveExpectedObservations('P-N4-unqueued-nested-trigger-immediate', makeSpec(true, [
    { trigger: 'ev', source: 'q0', dest: 'q1' }, { trigger: 'nx', source: 'q1', dest: 'q2' },
  ]), 0), null);
});

test('P-N6 oracle requires queued mode and a raising outer callback', () => {
  const transitions = [{ trigger: 'ev', source: 'q0', dest: 'q1', callback: 'throw_after_change' }, { trigger: 'nx', source: 'q1', dest: 'q2' }];
  assert.deepEqual(deriveExpectedObservations('P-N6-queued-exception-discards-queue', makeSpec(true, transitions), 0), [
    { field: 'state', expectedValue: 'q1' }, { field: 'exceptionCategory', expectedValue: 'controlled_after_change' },
    { field: 'returned', expectedValue: false }, { field: 'traceEquals', expectedValue: JSON.stringify(['before:ev', 'after:ev']) },
  ]);
  assert.equal(deriveExpectedObservations('P-N6-queued-exception-discards-queue', makeSpec(false, transitions), 0), null);
  assert.equal(deriveExpectedObservations('P-N6-queued-exception-discards-queue', makeSpec(true, [
    { trigger: 'ev', source: 'q0', dest: 'q1', callback: 'record' }, transitions[1],
  ]), 0), null);
});

test('enqueue targets remain disallowed for P-I1', () => {
  assert.equal(deriveExpectedObservations('P-I1-unconditional-enters-dest', pN4, 0), null);
});

test('nested semantic keys normalize passing/quiet rules and distinguish nested destinations', () => {
  const base = [...enumerateInstances('P-N4-unqueued-nested-trigger-immediate', 11, 3000)].find(instance => {
    const outer = instance.spec.transitions.find(rule => rule.trigger === 'ev');
    const inner = instance.spec.transitions.find(rule => rule.trigger === 'nx');
    return outer !== undefined && inner !== undefined && inner.dest !== null && inner.dest === (outer.dest ?? outer.source);
  });
  assert.ok(base);
  const alter = (instance: PropertyInstance, trigger: string, change: object): PropertyInstance => ({
    ...instance,
    spec: parseBlackBoxExperimentJson(JSON.stringify({ ...instance.spec,
      transitions: instance.spec.transitions.map(rule => rule.trigger === trigger ? { ...rule, ...change } : rule) })),
  });
  assert.equal(semanticKey(base), semanticKey(alter(base, 'ev', { guard: 'allow' })));
  assert.equal(semanticKey(base), semanticKey(alter(base, 'nx', { callback: 'record' })));
  const inner = base.spec.transitions.find(rule => rule.trigger === 'nx');
  const outer = base.spec.transitions.find(rule => rule.trigger === 'ev');
  assert.ok(inner && outer);
  const other = base.spec.states.find(state => state !== inner.dest && state !== (outer.dest ?? outer.source));
  assert.ok(other);
  assert.notEqual(semanticKey(base), semanticKey(alter(base, 'nx', { dest: other })));
});

test('enumeration preserves the seeded generator stream', () => {
  const first = [...enumerateInstances('P-N1-first-match-wins', 11, 1)][0];
  assert.ok(first);
  assert.equal(first.signature, generateInstance('P-N1-first-match-wins', createRng(11)).signature);
});

test('P-N6 adjudication stays ambiguous despite approval', () => {
  const instance = [...enumerateInstances('P-N6-queued-exception-discards-queue', 11, 3000)][0];
  assert.ok(instance);
  const definition = findProperty(instance.propertyId);
  assert.ok(definition);
  const approval = { baselineSha: PROPERTY_BASELINE_SHA, catalogueSha256: catalogueDigest(),
    approved: new Map([[instance.propertyId, propertyDefinitionDigest(definition)]]), target: { kind: 'upstream' as const } };
  const runs = [0, 1].map(i => runSimulatedBlackBoxExperiment(instance.spec, {
    targetSha: PROPERTY_BASELINE_SHA, seed: 10 + i, runIndex: i as 0 | 1,
  })) as unknown as readonly [ReturnType<typeof runSimulatedBlackBoxExperiment>, ReturnType<typeof runSimulatedBlackBoxExperiment>];
  const finding = adjudicatePropertyInstance({ instance, component: 'm3', oracle: undefined, approval,
    baselineSha: PROPERTY_BASELINE_SHA, evidenceMode: 'fixture', runs });
  assert.equal(finding.classification, 'ambiguity');
});
