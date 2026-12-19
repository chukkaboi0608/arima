import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ExperimentSpec, Hypothesis } from '../src/m3/contracts.js';
import {
  ExplorationCoverage, experimentFeatures, experimentSignature, featureCatalogue, INTERACTION_FEATURES,
} from '../src/m3/interaction.js';

type Op = ExperimentSpec['operations'][number];
const spec = (overrides: Partial<ExperimentSpec> = {}): ExperimentSpec => ({
  schemaVersion: 1, states: ['A', 'B'], initialState: 'A', queued: false, modelIds: ['m1'],
  transitions: [{ trigger: 'go', source: 'A', dest: 'B', guard: 'allow', callback: 'none' }],
  operations: [{ op: 'trigger', model: 'm1', trigger: 'go' }], ...overrides,
});
const hyp = (experimentSpec: ExperimentSpec, predicate: Hypothesis['failurePredicate'] = { opIndex: 0, field: 'state', expectedValue: 'B' }) =>
  ({ experimentSpec, failurePredicate: predicate });

test('the three live-short-2 White Red hypotheses are single-rule restatements and are rejected as trivial', () => {
  // Structures copied from the live-short-2 ledger (m3.hypotheses-submitted).
  const live = [
    hyp(spec()),
    hyp(spec({ transitions: [{ trigger: 'go', source: 'A', dest: 'B', guard: 'deny', callback: 'none' }] }), { opIndex: 0, field: 'state', expectedValue: 'A' }),
    hyp(spec({ states: ['A'], transitions: [{ trigger: 'tick', source: 'A', dest: null, guard: 'allow', callback: 'record' }],
      operations: [{ op: 'trigger', model: 'm1', trigger: 'tick' }] }), { opIndex: 0, field: 'state', expectedValue: 'A' }),
  ];
  const coverage = new ExplorationCoverage();
  assert.deepEqual(live.map(h => coverage.assess(h)).map(v => [v.accepted, v.accepted ? null : v.reason, v.features]), [
    [false, 'trivial-restatement', []],
    [false, 'trivial-restatement', []],
    [false, 'trivial-restatement', ['internal-transition']],
  ]);
});

test('features count only exercised transitions and cover every catalogue entry', () => {
  const ops: Op[] = [
    { op: 'trigger', model: 'm1', trigger: 'go', enqueueTrigger: 'back' },
    { op: 'trigger', model: 'm2', trigger: 'go' },
    { op: 'trigger', model: 'm1', trigger: 'nowhere' },
    { op: 'add_model', model: 'm2' },
  ];
  const all = spec({
    queued: true, modelIds: ['m1', 'm2'], operations: ops,
    transitions: [
      { trigger: 'go', source: 'A', dest: 'B', guard: 'toggle_once', callback: 'throw_before_change' },
      { trigger: 'go', source: 'A', dest: 'A', guard: 'allow', callback: 'throw_after_change' },
      { trigger: 'back', source: 'B', dest: null, guard: 'allow', callback: 'record' },
      { trigger: 'unused', source: 'A', dest: 'B', guard: 'toggle_once', callback: 'throw_before_change' },
    ],
  });
  assert.deepEqual(experimentFeatures(all), [...INTERACTION_FEATURES]);
  // A raising callback on a transition no operation fires is not exercised.
  assert.deepEqual(experimentFeatures(spec({ transitions: [
    { trigger: 'go', source: 'A', dest: 'B', guard: 'allow', callback: 'none' },
    { trigger: 'other', source: 'A', dest: 'B', guard: 'allow', callback: 'throw_before_change' }] })), []);
  // A toggle_once guard fired once is not a toggle; queued without a trigger is not exercised.
  assert.deepEqual(experimentFeatures(spec({ transitions: [{ trigger: 'go', source: 'A', dest: 'B', guard: 'toggle_once', callback: 'none' }] })), []);
  assert.deepEqual(experimentFeatures(spec({ queued: true, operations: [{ op: 'get_state', model: 'm1' }] })), []);
  assert.equal(featureCatalogue().length, INTERACTION_FEATURES.length);
});

test('structural duplicates are rejected even when states, triggers and models are renamed', () => {
  const coverage = new ExplorationCoverage();
  const interaction = (s: string, t: string, m: string) => hyp(spec({
    states: [`${s}1`, `${s}2`], initialState: `${s}1`, queued: true, modelIds: [m],
    transitions: [{ trigger: t, source: `${s}1`, dest: `${s}2`, guard: 'allow', callback: 'throw_after_change' }],
    operations: [{ op: 'trigger', model: m, trigger: t }],
  }), { opIndex: 0, field: 'traceIncludes', expectedValue: `after:${t}` });
  const first = coverage.assess(interaction('S', 'go', 'm1'));
  assert.ok(first.accepted);
  assert.deepEqual(first.features, ['queued', 'callback-raise-after']);
  assert.equal(first.newPairs, 1);
  coverage.record(interaction('S', 'go', 'm1'));
  const renamed = coverage.assess(interaction('Q', 'run', 'x9'));
  assert.deepEqual(renamed.accepted ? null : renamed.reason, 'duplicate-experiment');
  // Attributed records: a different source corroborates, the same source duplicates, unattributed stays a duplicate.
  const attributed = new ExplorationCoverage();
  attributed.record(interaction('S', 'go', 'm1'), { source: 'operator', hypothesisId: 'op-1' });
  const fromRed = attributed.assess(interaction('Q', 'run', 'x9'), 'black-red');
  assert.deepEqual(fromRed.accepted ? null : [fromRed.reason, fromRed.reason === 'corroboration' ? fromRed.corroborates : null],
    ['corroboration', { source: 'operator', hypothesisId: 'op-1' }]);
  const fromOperator = attributed.assess(interaction('Q', 'run', 'x9'), 'operator');
  assert.equal(fromOperator.accepted ? null : fromOperator.reason, 'duplicate-experiment');
  assert.equal((() => { const v = coverage.assess(interaction('Q', 'run', 'x9'), 'black-red'); return v.accepted ? null : v.reason; })(),
    'duplicate-experiment');
  assert.equal(experimentSignature(interaction('S', 'go', 'm1').experimentSpec, interaction('S', 'go', 'm1').failurePredicate),
    experimentSignature(interaction('Q', 'run', 'x9').experimentSpec, interaction('Q', 'run', 'x9').failurePredicate));
  // A different predicate on the same structure is a different experiment, but covers no new pair.
  const other = coverage.assess({ ...interaction('S', 'go', 'm1'), failurePredicate: { opIndex: 0, field: 'state', expectedValue: 'S2' } });
  assert.ok(other.accepted && other.newPairs === 0);
  const summary = coverage.summary();
  assert.equal(summary.experiments, 1);
  assert.deepEqual(summary.coveredFeaturePairs, ['queued+callback-raise-after']);
  assert.ok(!summary.uncoveredFeatures.includes('queued') && summary.uncoveredFeatures.includes('guard-toggle'));
  // Per-source history: a role sees only its own structures, and repeating its own corroboration is a duplicate.
  const independent = new ExplorationCoverage();
  independent.record(interaction('S', 'go', 'm1'), { source: 'white-red', hypothesisId: 'wr-1' });
  assert.equal(independent.summary('black-red').experiments, 0);
  assert.deepEqual(independent.summary('black-red').coveredFeaturePairs, []);
  assert.equal(independent.summary('white-red').experiments, 1);
  assert.equal(independent.summary().experiments, 1);
  const corroborating = independent.assess(interaction('Q', 'run', 'x9'), 'black-red');
  assert.equal(corroborating.accepted ? null : corroborating.reason, 'corroboration');
  if (!corroborating.accepted && corroborating.reason === 'corroboration') independent.noteCorroboration(corroborating.signature, 'black-red');
  const again = independent.assess(interaction('Z', 'jump', 'k2'), 'black-red');
  assert.equal(again.accepted ? null : again.reason, 'duplicate-experiment');
});
