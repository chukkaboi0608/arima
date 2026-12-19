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

test('semantic topology distinguishes revisits while ignoring state names', () => {
  const generated = [...enumerateInstances('P-I1-unconditional-enters-dest', 4, 300)][0];
  assert.ok(generated);
  const make = (middleDest: string, rename = false) => {
    const a = rename ? 'p' : 'a'; const b = rename ? 'q' : 'b'; const c = rename ? 'r' : 'c';
    const spec = { ...generated.spec, states: [a, b, c], initialState: a, queued: false, modelIds: ['m0'],
      transitions: [{ trigger: 'x', source: a, dest: b }, { trigger: 'y', source: b, dest: middleDest === 'a' ? a : c },
        { trigger: 'z', source: middleDest === 'a' ? a : c, dest: b }],
      operations: [{ op: 'trigger' as const, model: 'm0', trigger: 'x' }, { op: 'trigger' as const, model: 'm0', trigger: 'y' },
        { op: 'trigger' as const, model: 'm0', trigger: 'z' }] };
    return { ...generated, spec, opIndex: 2, checks: [] };
  };
  const revisit = make('a'); const chain = make('c');
  assert.ok(semanticKey(revisit) && semanticKey(chain), 'both histories satisfy the universal preconditions');
  assert.notEqual(semanticKey(revisit), semanticKey(chain));
  assert.equal(semanticKey(revisit), semanticKey(make('a', true)));
});

test('planner batches are fair and batch-size invariant', () => {
  const options = { propertyIds: INSTANCE_PROPERTY_IDS, seed: 1, exhaustAfter: 50 };
  const run = (sizes: readonly number[]) => {
    const planner = new ExplorationPlanner(options); const result: unknown[][] = []; let n = 0; let batch: readonly { propertyId: string; attempt: number; semanticKey: string }[];
    do { batch = planner.next(sizes[n++ % sizes.length] ?? 1); result.push(...batch.map(x => [x.propertyId, x.attempt, x.semanticKey])); } while (batch.length > 0);
    return result;
  };
  const reference = run([100000]);
  assert.deepEqual(run([1]), reference); assert.deepEqual(run([2]), reference); assert.deepEqual(run([3]), reference);
  assert.deepEqual(run([5, 1, 4, 2, 7, 3]), reference);
  assert.equal(new Set(reference.map(x => JSON.stringify(x))).size, reference.length);
  const fair = new ExplorationPlanner(options); const first = [...Array(INSTANCE_PROPERTY_IDS.length * 2)].flatMap(() => [...fair.next(1)]);
  assert.ok(INSTANCE_PROPERTY_IDS.every(id => first.some(x => x.propertyId === id)));
  assert.ok(INSTANCE_PROPERTY_IDS.every(id => !fair.exhausted(id)));
});

test('hydration replays durable records at arbitrary cuts and rejects tampering', () => {
  const options = { propertyIds: INSTANCE_PROPERTY_IDS, seed: 1, exhaustAfter: 50 };
  const referencePlanner = new ExplorationPlanner(options); const instances = [...referencePlanner.next(100000)];
  const records = referencePlanner.drainRecords();
  const firstExhausted = records.findIndex(r => r.kind === 'exhausted');
  const cuts = new Set([0, 1, 3, 7, Math.max(0, firstExhausted - 1), firstExhausted, firstExhausted + 1, records.length]);
  for (const cut of cuts) {
    const planner = new ExplorationPlanner(options); planner.hydrate(records.slice(0, cut));
    const remaining = [...planner.next(100000)];
    assert.deepEqual(planner.drainRecords(), records.slice(cut));
    assert.deepEqual(remaining.map(x => x.record), records.slice(cut).filter(r => r.kind === 'planned'));
    assert.deepEqual(remaining.map(x => [x.propertyId, x.attempt, x.semanticKey]),
      instances.slice(records.slice(0, cut).filter(r => r.kind === 'planned').length).map(x => [x.propertyId, x.attempt, x.semanticKey]));
  }
  const fresh = () => new ExplorationPlanner(options);
  const badDigest = { ...records[0]!, plannerDigest: 'bad' };
  assert.throws(() => fresh().hydrate([badDigest]), /Invalid exploration record/);
  assert.throws(() => fresh().hydrate([records[0]!, records[0]!]), /Invalid exploration record/);
  assert.throws(() => fresh().hydrate([records[1]!, records[0]!]), /Invalid exploration record/);
  assert.throws(() => fresh().hydrate([{ ...records[0]!, attempt: records[0]!.attempt + 1 }]), /Invalid exploration record/);
  assert.throws(() => fresh().hydrate([{ ...records[0]!, semanticKey: 'a'.repeat(64) }]), /Invalid exploration record/);
  const other = new ExplorationPlanner({ ...options, seed: 2 });
  assert.throws(() => other.hydrate(records.slice(0, 1)), /Invalid exploration record/);
  const started = fresh(); started.next(1); assert.throws(() => started.hydrate([]), /already started/);
  const complete = fresh(); complete.hydrate(records); assert.equal(complete.next(10).length, 0);
  const beyond = { ...records.at(-1)!, turn: records.length };
  assert.throws(() => fresh().hydrate([...records, beyond]), /Invalid exploration record/);
});

test('observed semantic inventory is positive and exhaustion is measured', () => {
  const inventory = measureSemanticInventory(INSTANCE_PROPERTY_IDS, 1, 2000);
  console.log('semantic inventory', JSON.stringify(inventory));
  assert.ok(INSTANCE_PROPERTY_IDS.every(id => (inventory[id] ?? 0) > 0));
  const planner = new ExplorationPlanner({ propertyIds: INSTANCE_PROPERTY_IDS, seed: 1, exhaustAfter: 2000 });
  while (planner.next(1000).length > 0) { /* exhaust */ }
  assert.ok(INSTANCE_PROPERTY_IDS.every(id => planner.exhausted(id)));
});
