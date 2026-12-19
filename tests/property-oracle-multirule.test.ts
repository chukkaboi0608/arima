import assert from 'node:assert/strict';
import test from 'node:test';
import { parseBlackBoxExperimentJson } from '../src/m3/contracts.js';
import { deriveExpectedObservations } from '../src/m3/property-oracle.js';
import { evaluateDerivedChecks } from '../src/m3/property-adjudication.js';

test('P-N1 and P-N2 derive exact traces for ordered rules', () => {
  const spec = parseBlackBoxExperimentJson(JSON.stringify({ schemaVersion: 1, states: ['q0', 'q1', 'q2', 'q3'], initialState: 'q0',
    transitions: [{ trigger: 'adv1', source: 'q0', dest: 'q1' },
      { trigger: 'ev', source: 'q1', dest: 'q2', guard: 'allow' },
      { trigger: 'ev', source: 'q1', dest: 'q3', guard: 'deny', callback: 'throw_after_change' }],
    queued: false, modelIds: ['m0'], operations: [{ op: 'trigger', model: 'm0', trigger: 'adv1' },
      { op: 'trigger', model: 'm0', trigger: 'ev' }] }));
  assert.deepEqual(deriveExpectedObservations('P-N1-first-match-wins', spec, 1), [
    { field: 'returned', expectedValue: true }, { field: 'state', expectedValue: 'q2' },
    { field: 'traceEquals', expectedValue: '["before:adv1","after:adv1","before:ev","after:ev"]' },
  ]);
});

test('traceEquals adjudicates the entire ordered trace', () => {
  const check = [{ field: 'traceEquals' as const, expectedValue: '["before:ev","after:ev"]' }];
  const base = { observations: [{ index: 0, op: 'trigger' as const, model: 'm0', trace: ['before:ev', 'after:ev'] }] };
  assert.deepEqual(evaluateDerivedChecks(check, 0, 'm0', base as never), { status: 'held', observed: 'trace=["before:ev","after:ev"]' });
  const changed = { observations: [{ ...base.observations[0], trace: ['after:ev', 'before:ev'] }] };
  assert.equal(evaluateDerivedChecks(check, 0, 'm0', changed as never).status, 'violated');
});

type Rule = { trigger: string; source: string; dest: string | null; guard?: string; callback?: string };
const ADV: Rule = { trigger: 'adv1', source: 'q0', dest: 'q1' };
const spec = (rules: readonly Rule[], ops: readonly string[], queued = false) => parseBlackBoxExperimentJson(JSON.stringify({
  schemaVersion: 1, states: ['q0', 'q1', 'q2', 'q3'], initialState: 'q0', transitions: [ADV, ...rules], queued, modelIds: ['m0'],
  operations: ops.map(trigger => ({ op: 'trigger', model: 'm0', trigger })) }));
const derive = (id: string, rules: readonly Rule[], ops: readonly string[] = ['adv1', 'ev'], queued = false, index = ops.length - 1) =>
  deriveExpectedObservations(id, spec(rules, ops, queued), index);
const executed = (state: string) => [{ field: 'returned', expectedValue: true }, { field: 'state', expectedValue: state },
  { field: 'traceEquals', expectedValue: '["before:adv1","after:adv1","before:ev","after:ev"]' }];
const P_N1 = 'P-N1-first-match-wins';
const P_N2 = 'P-N2-failed-condition-falls-through';
const P_N8 = 'P-N8-condition-reevaluated-per-call';
const ev = (dest: string | null, guard?: string, callback?: string): Rule =>
  ({ trigger: 'ev', source: 'q1', dest, ...(guard ? { guard } : {}), ...(callback ? { callback } : {}) });

test('P-N1: reflexive and internal first rules stay in S; every precondition failure yields nothing', () => {
  assert.deepEqual(derive(P_N1, [ev('q1'), ev('q2')]), executed('q1'));
  assert.deepEqual(derive(P_N1, [ev(null, undefined, 'record'), ev('q2', 'deny')]), executed('q1'));
  assert.deepEqual(derive(P_N1, [ev('q3', 'allow', 'record'), ev('q2', undefined, 'throw_before_change')]), executed('q3'));
  assert.equal(derive(P_N1, [ev('q2')]), null); // a single rule is P-I1, not first-match
  assert.equal(derive(P_N1, [ev('q2', 'deny'), ev('q3')]), null); // the first rule fails: that is P-N2
  assert.equal(derive(P_N1, [ev('q2', undefined, 'throw_before_change'), ev('q3')]), null);
  assert.equal(derive(P_N1, [ev('q2', undefined, 'throw_after_change'), ev('q3')]), null);
  assert.equal(derive(P_N1, [ev('q2'), ev('q3')], ['adv1', 'ev'], true), null); // queued
});

test('P-N2: the first passing rule after denied ones executes; every precondition failure yields nothing', () => {
  assert.deepEqual(derive(P_N2, [ev('q2', 'deny'), ev('q3', 'deny', 'record'), ev('q0', 'allow'), ev('q2', 'allow')]), executed('q0'));
  assert.deepEqual(derive(P_N2, [ev('q2', 'deny'), ev(null, undefined, 'record'), ev('q3', undefined, 'throw_before_change')]),
    executed('q1'));
  assert.equal(derive(P_N2, [ev('q2'), ev('q3')]), null); // no leading deny
  assert.equal(derive(P_N2, [ev('q2', 'deny', 'throw_after_change'), ev('q3')]), null);
  assert.equal(derive(P_N2, [ev('q2', 'deny'), ev('q3', 'deny')]), null); // nothing passes: that is P-I2
  assert.equal(derive(P_N2, [ev('q2', 'deny'), ev('q3', undefined, 'throw_before_change')]), null);
  assert.equal(derive(P_N2, [ev('q2', 'deny'), ev('q3')], ['adv1', 'ev'], true), null); // queued
});

test('P-N8: the second consecutive call fails a once-passing condition; every exclusion yields nothing', () => {
  const second = [{ field: 'returned', expectedValue: false }, { field: 'state', expectedValue: 'q1' },
    { field: 'traceEquals', expectedValue: '["before:adv1","after:adv1","before:ev","after:ev"]' }];
  assert.deepEqual(derive(P_N8, [ev('q1', 'toggle_once')], ['adv1', 'ev', 'ev']), second);
  assert.deepEqual(derive(P_N8, [ev(null, 'toggle_once', 'record')], ['adv1', 'ev', 'ev']), second);
  assert.equal(derive(P_N8, [ev('q1', 'toggle_once')], ['adv1', 'ev', 'ev'], false, 1), null); // first call: key unconsumed
  assert.equal(derive(P_N8, [ev('q1', 'toggle_once')], ['adv1', 'ev', 'ev', 'ev']), null); // key consumed before the previous call
  assert.equal(derive(P_N8, [ev('q1', 'toggle_once'), ev('q2')], ['adv1', 'ev', 'ev']), null); // fallback transition
  assert.equal(derive(P_N8, [ev('q2', 'toggle_once')], ['adv1', 'ev', 'ev']), null); // leaves S
  assert.equal(derive(P_N8, [ev('q1', 'toggle_once'), { trigger: 'dx', source: 'q2', dest: 'q3', guard: 'toggle_once' }],
    ['adv1', 'ev', 'ev']), null); // another toggle_once rule
  assert.equal(derive(P_N8, [ev('q1', 'toggle_once', 'throw_after_change')], ['adv1', 'ev', 'ev']), null);
  assert.equal(derive(P_N8, [ev('q1', 'toggle_once')], ['adv1', 'ev', 'ev'], true), null); // queued
});

test('toggle-aware replay is confined to P-N8: other properties keep the strict universal preconditions', () => {
  // A toggle_once rule anywhere, or an internal prefix transition, still disqualifies every other property.
  assert.equal(derive('P-I1-unconditional-enters-dest', [ev('q2'), { trigger: 'dx', source: 'q3', dest: 'q0', guard: 'toggle_once' }]), null);
  assert.equal(derive('P-I1-unconditional-enters-dest', [{ trigger: 'stay', source: 'q1', dest: null }, ev('q2')],
    ['adv1', 'stay', 'ev']), null);
  assert.deepEqual(derive('P-I1-unconditional-enters-dest', [ev('q2')]),
    [{ field: 'returned', expectedValue: true }, { field: 'state', expectedValue: 'q2' }]);
});
