import assert from 'node:assert/strict';
import test from 'node:test';
import { ExplorationPlanner, measureSemanticInventory, semanticKey } from '../src/m3/exploration-planner.js';
import { replayToTarget } from '../src/m3/property-oracle.js';
import { INSTANCE_PROPERTY_IDS, enumerateInstances } from '../src/m3/property-generator.js';

test('semantic keys ignore names, distractors, unrelated models and trailing reads', () => {
  const original = [...enumerateInstances('P-I1-unconditional-enters-dest', 4, 300)].find(i => i.opIndex >= 1);
  assert.ok(original);
  const key = semanticKey(original);
  assert.ok(key);
  const renamed = { ...original, spec: { ...original.spec,
    states: original.spec.states.map(s => s.replace(/^q(\d+)$/, 's$1')),
    initialState: original.spec.initialState.replace(/^q(\d+)$/, 's$1'),
    transitions: original.spec.transitions.map(r => ({ ...r, source: r.source.replace(/^q(\d+)$/, 's$1'),
      dest: r.dest === null ? null : r.dest.replace(/^q(\d+)$/, 's$1'), trigger: r.trigger === 'adv1' ? 'step1' : r.trigger })),
    operations: original.spec.operations.map(op => op.op === 'trigger' ? { ...op, trigger: op.trigger === 'adv1' ? 'step1' : op.trigger } : op) } };
  assert.equal(semanticKey(renamed), key);
  const distractor = { ...original, spec: { ...original.spec, transitions: [...original.spec.transitions,
    { trigger: 'dzz', source: 'q0', dest: 'q1', guard: 'deny' as const }] } };
  assert.equal(semanticKey(distractor), key);
  assert.equal(semanticKey({ ...original, spec: { ...original.spec, modelIds: [...original.spec.modelIds, 'mx'] } }), key);
  const last = original.spec.operations.at(-1);
  const extra = last?.op === 'get_state' ? { op: 'read_trace' as const, model: 'm0' } : { op: 'get_state' as const, model: 'm0' };
  assert.equal(semanticKey({ ...original, spec: { ...original.spec, operations: [...original.spec.operations, extra] } }), key);
  const target = original.spec.operations[original.opIndex];
  assert.equal(target?.op, 'trigger');
  const context = replayToTarget(original.spec, original.opIndex);
  assert.ok(context);
  const changed = { ...original, spec: { ...original.spec, transitions: original.spec.transitions.map(r =>
    r.trigger === target.trigger && r.source === context.state ? { ...r, callback: r.callback === undefined ? 'record' as const : undefined } : r) } };
  assert.notEqual(semanticKey(changed), key);
});

test('semantic keys separate properties and queueing', () => {
  const a = [...enumerateInstances('P-I1-unconditional-enters-dest', 4, 300)].slice(0, 20).map(semanticKey);
  const b = [...enumerateInstances('P-I6-after-runs-on-success', 4, 300)].slice(0, 20).map(semanticKey);
  assert.ok(a.every(k => k !== null && !b.includes(k)));
});

test('the planner never repeats a semantic key and is deterministic', () => {
  const options = { propertyIds: INSTANCE_PROPERTY_IDS, seed: 1, exhaustAfter: 2000 };
  const a = new ExplorationPlanner(options); const b = new ExplorationPlanner(options);
  const first = a.next(50).map(x => x.semanticKey);
  assert.deepEqual(first, b.next(50).map(x => x.semanticKey));
  const all = [...first, ...a.next(150).map(x => x.semanticKey)];
  assert.equal(new Set(all).size, all.length);
});

test('hydrating from records resumes exactly where the cursor stopped', () => {
  const options = { propertyIds: INSTANCE_PROPERTY_IDS, seed: 1, exhaustAfter: 2000 };
  const a = new ExplorationPlanner(options); const first = a.next(30); const second = a.next(30);
  const b = new ExplorationPlanner(options);
  b.hydrate(first.map(({ propertyId, attempt, semanticKey: key }) => ({ propertyId, attempt, semanticKey: key })));
  assert.deepEqual(b.next(30).map(x => [x.propertyId, x.attempt, x.semanticKey]),
    second.map(x => [x.propertyId, x.attempt, x.semanticKey]));
  assert.throws(() => b.hydrate([]), /already started/);
  const c = new ExplorationPlanner(options); c.next(1); assert.throws(() => c.hydrate([]), /already started/);
  assert.throws(() => new ExplorationPlanner(options).hydrate([{ propertyId: 'unknown', attempt: 0, semanticKey: 'a'.repeat(64) }]), /Invalid exploration record/);
  assert.throws(() => new ExplorationPlanner(options).hydrate([{ propertyId: INSTANCE_PROPERTY_IDS[0] ?? '', attempt: 0, semanticKey: 'bad' }]), /Invalid exploration record/);
});

test('exhaustion is measured, not padded', () => {
  const inventory = measureSemanticInventory(INSTANCE_PROPERTY_IDS, 1, 2000);
  console.log('semantic inventory', JSON.stringify(inventory));
  assert.ok(INSTANCE_PROPERTY_IDS.every(id => (inventory[id] ?? 0) > 0));
  const planner = new ExplorationPlanner({ propertyIds: INSTANCE_PROPERTY_IDS, seed: 1, exhaustAfter: 2000 });
  while (planner.next(1000).length > 0) { /* exhaust */ }
  assert.ok(INSTANCE_PROPERTY_IDS.every(id => planner.exhausted(id)));
});
