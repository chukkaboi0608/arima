import assert from 'node:assert/strict';
import { test } from 'node:test';
import { INSTANCE_PROPERTY_IDS, enumerateInstances, instancePreconditionsHold } from '../src/m3/property-generator.js';
import { parseBlackBoxExperimentJson } from '../src/m3/contracts.js';
import { runSimulatedBlackBoxExperiment } from '../src/m3/black-box-runner.js';

test('generator is deterministic for a seed', () => {
  for (const property of INSTANCE_PROPERTY_IDS) {
    const first = [...enumerateInstances(property, 7, 200)].slice(0, 20).map(instance => instance.signature);
    const second = [...enumerateInstances(property, 7, 200)].slice(0, 20).map(instance => instance.signature);
    assert.deepEqual(first, second);
  }
});

test('every generated instance is a valid spec whose preconditions hold', () => {
  for (const property of INSTANCE_PROPERTY_IDS) {
    const instances = [...enumerateInstances(property, 11, 2000)].slice(0, 100);
    const signatures = new Set<string>();
    for (const instance of instances) {
      assert.doesNotThrow(() => parseBlackBoxExperimentJson(JSON.stringify(instance.spec)));
      assert.equal(instancePreconditionsHold(instance), true);
      assert.equal(signatures.has(instance.signature), false);
      signatures.add(instance.signature);
    }
    assert.ok(instances.length >= 30);
  }
});

test('precondition checker rejects tampered instances', () => {
  const alter = (property: (typeof INSTANCE_PROPERTY_IDS)[number], change: (rule: Record<string, unknown>) => Record<string, unknown>) => {
    const instance = [...enumerateInstances(property, 1, 1)][0];
    assert.ok(instance);
    const spec = { ...instance.spec, transitions: instance.spec.transitions.map(rule =>
      rule.trigger === 'ev' ? change({ ...rule }) : rule) };
    return { ...instance, spec };
  };
  assert.equal(instancePreconditionsHold(alter('P-I1-unconditional-enters-dest', rule => ({ ...rule, guard: 'deny' })) as never), false);
  assert.equal(instancePreconditionsHold(alter('P-I7-before-exception-halts', rule => ({ ...rule, callback: 'record' })) as never), false);
  const queued = [...enumerateInstances('P-I3-queued-returns-true', 1, 1)][0];
  assert.ok(queued);
  assert.equal(instancePreconditionsHold({ ...queued, spec: { ...queued.spec, queued: false } } as never), false);
  const prefixed = [...enumerateInstances('P-I1-unconditional-enters-dest', 1, 50)]
    .find(instance => instance.opIndex >= 1);
  assert.ok(prefixed);
  const copy = {
    ...prefixed,
    spec: {
      ...prefixed.spec,
      operations: [{ op: 'remove_model' as const, model: 'm0' }, ...prefixed.spec.operations.slice(1)],
    },
  };
  assert.equal(instancePreconditionsHold(copy as never), false);
});

test('checks hold on the reference simulator for supported properties', () => {
  for (const property of INSTANCE_PROPERTY_IDS.filter(id => id !== 'P-I3-queued-returns-true')) {
    for (const instance of [...enumerateInstances(property, 19, 200)].slice(0, 30)) {
      const result = runSimulatedBlackBoxExperiment(instance.spec, { targetSha: 'a'.repeat(40), seed: 1 });
      const observation = result.observations[instance.opIndex];
      assert.ok(observation);
      for (const check of instance.checks) {
        if (check.field === 'state') assert.equal(observation.state, check.expectedValue);
        else if (check.field === 'returned') assert.equal(observation.returned, check.expectedValue);
        else if (check.field === 'exceptionCategory') assert.equal(observation.exceptionCategory, check.expectedValue);
        // The simulator's trace is a superset of the production runner's (it adds exit:/enter:/internal: entries); traceEquals is
        // defined on the production vocabulary, so compare the projection. The production runner itself is checked on Docker.
        else if (check.field === 'traceEquals') assert.equal(JSON.stringify(observation.trace.filter(entry =>
          entry.startsWith('before:') || entry.startsWith('after:'))), check.expectedValue, property);
        else assert.ok(observation.trace.includes(check.expectedValue as string));
      }
    }
  }
});

test('checks detect a wrong destination', () => {
  let detected = false;
  for (const instance of [...enumerateInstances('P-I1-unconditional-enters-dest', 31, 200)].slice(0, 30)) {
    if (instance.spec.states.length < 3) continue;
    const result = runSimulatedBlackBoxExperiment(instance.spec, {
      targetSha: 'a'.repeat(40), seed: 1, fault: 'wrong-destination',
    });
    const observation = result.observations[instance.opIndex];
    if (observation && instance.checks.some(check => check.field === 'state' && observation.state !== check.expectedValue)) detected = true;
  }
  assert.equal(detected, true);
});
