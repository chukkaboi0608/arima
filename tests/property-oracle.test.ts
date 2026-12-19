import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalJson, catalogueDigest, deriveExpectedObservations, propertyDefinitionDigest } from '../src/m3/property-oracle.js';
import { PROPERTY_CATALOGUE } from '../src/m3/property-catalogue.js';
import { INSTANCE_PROPERTY_IDS, enumerateInstances, instancePreconditionsHold } from '../src/m3/property-generator.js';

test('canonical JSON sorts keys and digests bind every word', () => {
  assert.equal(canonicalJson({ b: 1, a: [2, { d: true, c: null }] }), '{"a":[2,{"c":null,"d":true}],"b":1}');
  assert.throws(() => canonicalJson({ f: () => 1 }));
  assert.throws(() => canonicalJson(Infinity));
  const def = PROPERTY_CATALOGUE[0];
  assert.ok(def);
  const digest = propertyDefinitionDigest(def);
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.notEqual(propertyDefinitionDigest({ ...def, statement: `${def.statement} changed` }), digest);
  assert.equal(propertyDefinitionDigest(Object.fromEntries(Object.entries(def).reverse()) as typeof def), digest);
  assert.equal(catalogueDigest(), catalogueDigest());
  assert.notEqual(catalogueDigest(), catalogueDigest(PROPERTY_CATALOGUE.map((d, i) => i === 0 ? { ...d, statement: `${d.statement} ` } : d)));
});

test('the oracle derives exactly the generator\'s checks for every executable property', () => {
  for (const id of INSTANCE_PROPERTY_IDS) {
    for (const instance of [...enumerateInstances(id, 3, 1000)].slice(0, 50)) {
      assert.deepEqual(deriveExpectedObservations(id, instance.spec, instance.opIndex), instance.checks);
      assert.equal(instancePreconditionsHold(instance), true);
    }
  }
});

test('non-executable, exploratory and unknown properties yield nothing', () => {
  const instance = [...enumerateInstances('P-I1-unconditional-enters-dest', 3, 1000)][0];
  assert.ok(instance);
  for (const id of ['M4-added-model-initial-state', 'M3-model-isolation-shared-machine', 'M1-renaming-invariance', 'P-N3-invalid-trigger-raises', 'nope'])
    assert.equal(deriveExpectedObservations(id, instance.spec, instance.opIndex), null);
  assert.equal(deriveExpectedObservations(instance.propertyId, instance.spec, -1), null);
  assert.equal(deriveExpectedObservations(instance.propertyId, instance.spec, instance.spec.operations.length), null);
});

test('adversarial specs fail the universal preconditions', () => {
  const instance = [...enumerateInstances('P-I1-unconditional-enters-dest', 2, 200)].find(value => value.opIndex >= 1);
  assert.ok(instance);
  const { spec, opIndex } = instance;
  const reject = (candidate: unknown, index = opIndex): void => {
    assert.equal(deriveExpectedObservations('P-I1-unconditional-enters-dest', candidate as never, index), null);
  };
  const first = spec.operations[0];
  assert.ok(first);
  reject({ ...spec, operations: spec.operations.map((op, i) => i === 0 ? { ...op, enqueueTrigger: 'ev' } : op) });
  reject({ ...spec, modelIds: [...spec.modelIds, 'm9'], operations: spec.operations.map((op, i) => i === 0 ? { ...op, model: 'm9' } : op) });
  reject({ ...spec, operations: [{ op: 'add_model', model: 'm0' }, ...spec.operations] }, opIndex + 1);
  const prefix = spec.transitions.find(rule => rule.trigger === (first.op === 'trigger' ? first.trigger : ''));
  assert.ok(prefix);
  reject({ ...spec, transitions: spec.transitions.map(rule => rule === prefix ? { ...rule, guard: 'deny' } : rule) });
  reject({ ...spec, transitions: spec.transitions.map(rule => rule.trigger === 'ev' ? { ...rule, trigger: 'to_q1' } : rule),
    operations: spec.operations.map(op => op.op === 'trigger' && op.trigger === 'ev' ? { ...op, trigger: 'to_q1' } : op) });
  reject({ ...spec, transitions: [...spec.transitions, { ...spec.transitions[0], guard: 'toggle_once' }] });
  reject({ ...spec, queued: true });
  const queued = [...enumerateInstances('P-I3-queued-returns-true', 2, 50)][0];
  assert.ok(queued);
  assert.equal(deriveExpectedObservations('P-I3-queued-returns-true', {
    ...queued.spec,
    operations: [...queued.spec.operations, { op: 'trigger', model: 'm0', trigger: 'ev', enqueueTrigger: 'ev' }],
  } as never, queued.opIndex), null);
});

test('a tampered generated check is not trusted', () => {
  const instance = [...enumerateInstances('P-I1-unconditional-enters-dest', 3, 1000)]
    .find(value => value.checks.some(check => check.field === 'state' && check.expectedValue !== 'q0'));
  assert.ok(instance);
  const copy = { ...instance, checks: [{ field: 'returned', expectedValue: true }, { field: 'state', expectedValue: 'q0' }] };
  assert.equal(instancePreconditionsHold(copy as never), false);
});
