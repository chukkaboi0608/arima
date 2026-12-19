import assert from 'node:assert/strict';
import test from 'node:test';
import { ExplorationPlanner, semanticKey } from '../src/m3/exploration-planner.js';
import { enumerateInstances, INSTANCE_PROPERTY_IDS, instancePreconditionsHold } from '../src/m3/property-generator.js';

const ids = [
  'P-N1-first-match-wins',
  'P-N2-failed-condition-falls-through',
  'P-N8-condition-reevaluated-per-call',
] as const;

test('new multirule properties generate valid executable instances', () => {
  for (const id of ids) {
    const instances = [...enumerateInstances(id, 11, 3000)];
    assert.ok(instances.length >= 20, id);
    for (const instance of instances) {
      assert.equal(instancePreconditionsHold(instance), true);
      assert.notEqual(semanticKey(instance), null);
      assert.equal(instance.checks.at(-1)?.field, 'traceEquals');
    }
  }
});

test('multirule generation includes the requested distinctive cases', () => {
  const firstMatch = [...enumerateInstances('P-N1-first-match-wins', 11, 3000)];
  assert.ok(firstMatch.some(instance => instance.spec.transitions.find(rule => rule.trigger === 'ev')?.dest === null));
  assert.ok(firstMatch.some(instance => {
    const first = instance.spec.transitions.find(rule => rule.trigger === 'ev');
    return first?.dest === first?.source;
  }));
  assert.ok(firstMatch.some(instance => instance.spec.transitions.filter(rule => rule.trigger === 'ev').slice(1)
    .some(rule => rule.callback === 'throw_after_change')));

  const fallsThrough = [...enumerateInstances('P-N2-failed-condition-falls-through', 11, 3000)];
  assert.ok(fallsThrough.some(instance => instance.spec.transitions.filter(rule => rule.trigger === 'ev')
    .slice(0, 2).every(rule => rule.guard === 'deny')));

  const reevaluated = [...enumerateInstances('P-N8-condition-reevaluated-per-call', 11, 3000)];
  assert.ok(reevaluated.every(instance => {
    const second = instance.spec.operations[instance.opIndex];
    const previous = instance.spec.operations[instance.opIndex - 1];
    return second?.op === 'trigger' && second.trigger === 'ev' && previous?.op === 'trigger' && previous.trigger === 'ev';
  }));
});

test('the eight existing property streams are bit-identical: they reproduce the inventory measured on Docker', () => {
  // Golden values: the planner inventory of the 2026-12-19 Docker measurement (seed 1, saturation after 2000 attempts),
  // which ran before P-N1, P-N2 and P-N8 existed. Any change to a P-I* random stream or to its semantic key changes these.
  const planner = new ExplorationPlanner({ propertyIds: INSTANCE_PROPERTY_IDS.filter(id => id.startsWith('P-I')), seed: 1,
    exhaustAfter: 2000 });
  while (planner.next(500).length > 0) { /* drain to saturation */ }
  const byProperty = Object.fromEntries(Object.entries(planner.summary().byProperty).map(([id, value]) => [id, value.planned]));
  assert.deepEqual(byProperty, {
    'P-I1-unconditional-enters-dest': 56, 'P-I2-false-condition-halts': 362, 'P-I3-queued-returns-true': 363,
    'P-I4-internal-keeps-state': 20, 'P-I5-reflexive-same-state': 20, 'P-I6-after-runs-on-success': 56,
    'P-I7-before-exception-halts': 38, 'P-I8-after-exception-keeps-change': 28,
  });
});

test('semantic keys ignore distractors but preserve target rule shapes', () => {
  for (const id of ['P-N1-first-match-wins', 'P-N2-failed-condition-falls-through'] as const) {
    const instance = [...enumerateInstances(id, 11, 500)][0];
    assert.ok(instance);
    const changed = { ...instance, spec: { ...instance.spec, transitions: [...instance.spec.transitions,
      { trigger: 'unrelated', source: instance.spec.initialState, dest: null }] } };
    assert.equal(semanticKey(instance), semanticKey(changed));
  }
  // Behavioural key contract for multi-rule properties: rules after the executing one never run, so changing their destination
  // or callback is cosmetic and keeps the key; adding or removing a competitor (a later rule that would also pass) changes it.
  const base = [...enumerateInstances('P-N1-first-match-wins', 11, 3000)]
    .find(instance => instance.spec.transitions.filter(rule => rule.trigger === 'ev').length === 2);
  assert.ok(base);
  const withRules = (rules: (typeof base.spec.transitions)[number][]) =>
    ({ ...base, spec: { ...base.spec, transitions: [...base.spec.transitions.filter(rule => rule.trigger !== 'ev'), ...rules] } });
  const evRules = base.spec.transitions.filter(rule => rule.trigger === 'ev');
  const [firstRule, laterRule] = [evRules[0]!, evRules[1]!];
  const cosmetic = withRules([firstRule, { ...laterRule, dest: null, callback: 'throw_after_change' as const }]);
  const flipped = withRules([firstRule, { ...laterRule, guard: laterRule.guard === 'deny' ? 'allow' as const : 'deny' as const }]);
  assert.equal(semanticKey(cosmetic), semanticKey(withRules([firstRule, { ...laterRule, dest: laterRule.dest, callback: 'record' as const }])));
  assert.notEqual(semanticKey(base), semanticKey(flipped));
  const changedExecuting = withRules([{ ...firstRule, dest: null }, laterRule]);
  if (firstRule.dest !== null) assert.notEqual(semanticKey(base), semanticKey(changedExecuting));

  const passInstances = [...enumerateInstances('P-N1-first-match-wins', 11, 3000)];
  const internal = passInstances.find(instance => instance.spec.transitions.find(rule => rule.trigger === 'ev')?.dest === null);
  const reflexive = passInstances.find(instance => {
    const rule = instance.spec.transitions.find(candidate => candidate.trigger === 'ev');
    return rule !== undefined && rule.dest === rule.source;
  });
  assert.ok(internal && reflexive);
  assert.notEqual(semanticKey(internal), semanticKey(reflexive));
});
