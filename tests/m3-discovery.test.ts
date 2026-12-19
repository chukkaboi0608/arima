import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  adjudicateHypothesis,
  correlateAndDeduplicate,
  IndependentSubmissionStore,
} from '../src/m3/adjudication.js';
import { runSimulatedBlackBoxExperiment } from '../src/m3/black-box-runner.js';
import {
  isAuthoritativeOracle,
  parseBlackBoxExperimentJson,
  validateInvariant,
  type ExperimentSpec,
  type Invariant,
} from '../src/m3/contracts.js';

const BASELINE = 'a4f4d815ea3cc7715e73e15a26852c22a179794e';

function baseOracle(overrides: Partial<Invariant> = {}): Invariant {
  return validateInvariant({
    id: 'inv-transition-dest',
    statement: 'Explicit transition moves model from idle to active.',
    component: 'core.machine',
    sourceType: 'contract',
    sourceRef: 'README.md#transitions',
    applicableSha: BASELINE,
    status: 'approved',
    rationale: 'Approved P0 core contract.',
    ...overrides,
  });
}

function baseSpec(overrides: Partial<ExperimentSpec> = {}): ExperimentSpec {
  return {
    schemaVersion: 1,
    states: ['idle', 'active', 'done'],
    initialState: 'idle',
    transitions: [
      { trigger: 'start', source: 'idle', dest: 'active' },
      { trigger: 'finish', source: 'active', dest: 'done' },
      { trigger: 'ping', source: 'active', dest: null },
    ],
    queued: false,
    modelIds: ['m1', 'm2'],
    operations: [{ op: 'trigger', model: 'm1', trigger: 'start' }],
    ...overrides,
  };
}

test('black-box runner rejects code, imports, paths, extra keys, duplicate keys, and oversize specs', () => {
  const validJson = JSON.stringify(baseSpec());
  const parsed = parseBlackBoxExperimentJson(validJson);
  assert.equal(parsed.initialState, 'idle');

  // Extra top-level key
  assert.throws(() => parseBlackBoxExperimentJson(JSON.stringify({ ...baseSpec(), extra: true })));
  // Duplicate JSON key
  assert.throws(() => parseBlackBoxExperimentJson(
    '{"schemaVersion":1,"schemaVersion":1,"states":["idle"],"initialState":"idle","transitions":[{"trigger":"go","source":"idle","dest":"idle"}],"queued":false,"modelIds":["m1"],"operations":[{"op":"get_state","model":"m1"}]}',
  ));
  // Code / path injection in state or trigger name
  assert.throws(() => parseBlackBoxExperimentJson(JSON.stringify({ ...baseSpec(), states: ['../etc', 'active'] })));
  assert.throws(() => parseBlackBoxExperimentJson(JSON.stringify({
    ...baseSpec(),
    transitions: [{ trigger: 'import_os', source: 'idle', dest: 'active' }],
  })));
  assert.throws(() => parseBlackBoxExperimentJson(JSON.stringify({
    ...baseSpec(),
    operations: [{ op: 'eval', model: 'm1' }],
  })));
  // Undeclared model ID
  assert.throws(() => parseBlackBoxExperimentJson(JSON.stringify({
    ...baseSpec(),
    operations: [{ op: 'get_state', model: 'ghost' }],
  })));
  // Too many operations (>20)
  assert.throws(() => parseBlackBoxExperimentJson(JSON.stringify({
    ...baseSpec(),
    operations: Array.from({ length: 21 }, () => ({ op: 'get_state', model: 'm1' })),
  })));
  // Oversized payload (>16 KiB)
  assert.throws(() => parseBlackBoxExperimentJson(' '.repeat(16 * 1024 + 1) + validJson));
});

test('simulated P0 runner covers explicit/internal transitions, guards, callbacks, exceptions, queues, and model isolation', () => {
  // Explicit + internal transition (internal has no exit/enter)
  const internalSpec = baseSpec({
    operations: [
      { op: 'trigger', model: 'm1', trigger: 'start' },
      { op: 'trigger', model: 'm1', trigger: 'ping' },
      { op: 'get_state', model: 'm2' },
    ],
  });
  const res = runSimulatedBlackBoxExperiment(internalSpec, { targetSha: BASELINE, seed: 1 });
  assert.equal(res.origin, 'simulated');
  assert.equal(res.observations[0].state, 'active');
  assert.deepEqual(res.observations[0].trace, ['before:start', 'exit:idle', 'enter:active', 'after:start']);
  assert.ok(res.observations[1].trace.includes('internal:ping'));
  assert.equal(res.observations[1].trace.filter(t => t === 'exit:active').length, 0);
  // Model isolation: m2 stayed in idle
  assert.equal(res.observations[2].state, 'idle');

  // Guard blocks transition
  const guardSpec = baseSpec({
    transitions: [{ trigger: 'start', source: 'idle', dest: 'active', guard: 'deny' }],
  });
  const guardRes = runSimulatedBlackBoxExperiment(guardSpec, { targetSha: BASELINE, seed: 2 });
  assert.equal(guardRes.observations[0].returned, false);
  assert.equal(guardRes.observations[0].state, 'idle');

  // Exception before state change prevents change; exception after change does not roll back
  const excBefore = runSimulatedBlackBoxExperiment(baseSpec({
    transitions: [{ trigger: 'start', source: 'idle', dest: 'active', callback: 'throw_before_change' }],
  }), { targetSha: BASELINE, seed: 3 });
  assert.equal(excBefore.observations[0].exceptionCategory, 'controlled_before_change');
  assert.equal(excBefore.observations[0].state, 'idle');

  const excAfter = runSimulatedBlackBoxExperiment(baseSpec({
    transitions: [{ trigger: 'start', source: 'idle', dest: 'active', callback: 'throw_after_change' }],
  }), { targetSha: BASELINE, seed: 4 });
  assert.equal(excAfter.observations[0].exceptionCategory, 'controlled_after_change');
  assert.equal(excAfter.observations[0].state, 'active');

  // Queued event completes current transition before next; queued trigger returns true even if guard later fails
  const queuedSpec = baseSpec({
    queued: true,
    transitions: [
      { trigger: 'start', source: 'idle', dest: 'active' },
      { trigger: 'finish', source: 'active', dest: 'done', guard: 'deny' },
    ],
    operations: [{ op: 'trigger', model: 'm1', trigger: 'start', enqueueTrigger: 'finish' }],
  });
  const queuedRes = runSimulatedBlackBoxExperiment(queuedSpec, { targetSha: BASELINE, seed: 5 });
  assert.equal(queuedRes.observations[0].returned, true);
  assert.equal(queuedRes.observations[0].state, 'active');
  assert.ok(queuedRes.observations[0].trace.includes('guard_blocked:finish'));

  // Remove model clears queue and rejects subsequent access
  const removeRes = runSimulatedBlackBoxExperiment(baseSpec({
    operations: [
      { op: 'remove_model', model: 'm1' },
      { op: 'get_state', model: 'm1' },
    ],
  }), { targetSha: BASELINE, seed: 6 });
  assert.equal(removeRes.observations[1].exceptionCategory, 'invalid_operation');
});

test('independent submission store enforces role/session isolation before correlation', () => {
  const store = new IndependentSubmissionStore();
  store.submit({
    id: 'hyp-white-1',
    role: 'white-red',
    sessionId: 'sess_white_1',
    component: 'core.machine',
    expected: 'Model transitions to active',
    oracleInvariantId: 'inv-transition-dest',
    experimentSpec: baseSpec(),
    failurePredicate: { opIndex: 0, field: 'state', expectedValue: 'active' },
    estimatedEffort: 1,
    novelty: 2,
    rationale: 'Inspect explicit transition contract.',
  });

  // Cross-role session reuse must fail
  assert.throws(() => store.submit({
    id: 'hyp-black-bad-session',
    role: 'black-red',
    sessionId: 'sess_white_1',
    component: 'core.machine',
    expected: 'Model transitions to active',
    oracleInvariantId: 'inv-transition-dest',
    experimentSpec: baseSpec(),
    failurePredicate: { opIndex: 0, field: 'state', expectedValue: 'active' },
    estimatedEffort: 1,
    novelty: 2,
    rationale: 'Behavioral check.',
  }));

  // Black-red referencing source paths or Sonar MCP must fail
  assert.throws(() => store.submit({
    id: 'hyp-black-leak',
    role: 'black-red',
    sessionId: 'sess_black_1',
    component: 'core.machine',
    expected: 'Check transitions/core.py behavior',
    oracleInvariantId: 'inv-transition-dest',
    experimentSpec: baseSpec(),
    failurePredicate: { opIndex: 0, field: 'state', expectedValue: 'active' },
    estimatedEffort: 1,
    novelty: 2,
    rationale: 'Saw mcp__sonarqube_ci__search_sonar_issues_in_projects output.',
  }));

  // Legitimate independent black-red submission succeeds
  store.submit({
    id: 'hyp-black-1',
    role: 'black-red',
    sessionId: 'sess_black_1',
    component: 'core.machine',
    expected: 'Model transitions to active',
    oracleInvariantId: 'inv-transition-dest',
    experimentSpec: baseSpec(),
    failurePredicate: { opIndex: 0, field: 'state', expectedValue: 'active' },
    estimatedEffort: 1,
    novelty: 2,
    rationale: 'Derived strictly from public transition specification.',
  });
  assert.equal(store.list().length, 2);
});

test('adjudication requires authoritative oracle, twice-reproduced failure, and rejects infra errors/flakes', () => {
  const store = new IndependentSubmissionStore();
  const hWhite = store.submit({
    id: 'hyp-1',
    role: 'white-red',
    sessionId: 'sess_w1',
    component: 'core.machine',
    expected: 'Model reaches active state',
    oracleInvariantId: 'inv-transition-dest',
    experimentSpec: baseSpec(),
    failurePredicate: { opIndex: 0, field: 'state', expectedValue: 'active' },
    estimatedEffort: 1,
    novelty: 2,
    rationale: 'Check explicit transition destination.',
  }).hypothesis;
  const hBlack = store.submit({
    id: 'hyp-2',
    role: 'black-red',
    sessionId: 'sess_b1',
    component: 'core.machine',
    expected: 'Model reaches active state',
    oracleInvariantId: 'inv-transition-dest',
    experimentSpec: baseSpec(),
    failurePredicate: { opIndex: 0, field: 'state', expectedValue: 'active' },
    estimatedEffort: 1,
    novelty: 2,
    rationale: 'Public contract check.',
  }).hypothesis;

  const oracle = baseOracle();
  assert.equal(isAuthoritativeOracle(oracle, BASELINE), true);
  assert.equal(isAuthoritativeOracle(baseOracle({ status: 'candidate', sourceType: 'inferred' }), BASELINE), false);

  // Unapproved oracle -> ambiguity
  const unapproved = adjudicateHypothesis({
    hypothesis: hWhite,
    oracle: baseOracle({ status: 'candidate', sourceType: 'inferred' }),
    baselineSha: BASELINE,
    runs: [
      runSimulatedBlackBoxExperiment(hWhite.experimentSpec, { targetSha: BASELINE, seed: 1, fault: 'wrong-destination' }),
      runSimulatedBlackBoxExperiment(hWhite.experimentSpec, { targetSha: BASELINE, seed: 1, fault: 'wrong-destination' }),
    ],
  });
  assert.equal(unapproved.classification, 'ambiguity');

  // Stale oracle -> rejected
  const stale = adjudicateHypothesis({
    hypothesis: hWhite,
    oracle: baseOracle({ status: 'stale' }),
    baselineSha: BASELINE,
    runs: [
      runSimulatedBlackBoxExperiment(hWhite.experimentSpec, { targetSha: BASELINE, seed: 1, fault: 'wrong-destination' }),
      runSimulatedBlackBoxExperiment(hWhite.experimentSpec, { targetSha: BASELINE, seed: 1, fault: 'wrong-destination' }),
    ],
  });
  assert.equal(stale.classification, 'rejected');

  // Infra error -> rejected (never a defect)
  const infra = adjudicateHypothesis({
    hypothesis: hWhite,
    oracle,
    baselineSha: BASELINE,
    runs: [
      runSimulatedBlackBoxExperiment(hWhite.experimentSpec, { targetSha: BASELINE, seed: 1, fault: 'infra-error' }),
      runSimulatedBlackBoxExperiment(hWhite.experimentSpec, { targetSha: BASELINE, seed: 1, fault: 'wrong-destination' }),
    ],
  });
  assert.equal(infra.classification, 'rejected');

  // Flaky single failure -> suspected
  const flaky = adjudicateHypothesis({
    hypothesis: hWhite,
    oracle,
    baselineSha: BASELINE,
    runs: [
      runSimulatedBlackBoxExperiment(hWhite.experimentSpec, { targetSha: BASELINE, seed: 1, runIndex: 0, fault: 'flaky-once' }),
      runSimulatedBlackBoxExperiment(hWhite.experimentSpec, { targetSha: BASELINE, seed: 1, runIndex: 1, fault: 'flaky-once' }),
    ],
  });
  assert.equal(flaky.classification, 'suspected');

  // Oracle holds -> rejected
  const clean = adjudicateHypothesis({
    hypothesis: hWhite,
    oracle,
    baselineSha: BASELINE,
    runs: [
      runSimulatedBlackBoxExperiment(hWhite.experimentSpec, { targetSha: BASELINE, seed: 1 }),
      runSimulatedBlackBoxExperiment(hWhite.experimentSpec, { targetSha: BASELINE, seed: 1 }),
    ],
  });
  assert.equal(clean.classification, 'rejected');

  // Twice-reproduced deterministic fault -> verified, and correlation deduplicates second matching submission
  const f1 = adjudicateHypothesis({
    hypothesis: hWhite,
    oracle,
    baselineSha: BASELINE,
    runs: [
      runSimulatedBlackBoxExperiment(hWhite.experimentSpec, { targetSha: BASELINE, seed: 1, fault: 'wrong-destination' }),
      runSimulatedBlackBoxExperiment(hWhite.experimentSpec, { targetSha: BASELINE, seed: 1, fault: 'wrong-destination' }),
    ],
  });
  const f2 = adjudicateHypothesis({
    hypothesis: hBlack,
    oracle,
    baselineSha: BASELINE,
    runs: [
      runSimulatedBlackBoxExperiment(hBlack.experimentSpec, { targetSha: BASELINE, seed: 1, fault: 'wrong-destination' }),
      runSimulatedBlackBoxExperiment(hBlack.experimentSpec, { targetSha: BASELINE, seed: 1, fault: 'wrong-destination' }),
    ],
  });
  assert.equal(f1.classification, 'verified');
  assert.equal(f2.classification, 'verified');
  const correlated = correlateAndDeduplicate([
    { hypothesis: hWhite, finding: f1 },
    { hypothesis: hBlack, finding: f2 },
  ]);
  assert.equal(correlated[0].classification, 'verified');
  assert.equal(correlated[1].classification, 'duplicate');
  assert.equal(correlated[1].duplicateOf, correlated[0].id);
});
