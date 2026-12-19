import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { hashBaselineEvidence, runScheduledMissionWorkflow } from '../src/adapters/omega.js';
import { baselinePins, scannerBaselineSha } from '../src/contracts/baseline-pins.js';
import type { MissionConfig } from '../src/contracts/mission.js';
import { LedgerStore, type MissionPins } from '../src/ledger/store.js';
import { M2RoleAuthUnavailable } from '../src/local/production-m2-models.js';
import type { CapturedSnapshot } from '../src/local/snapshot-baseline.js';
import { IndependentSubmissionStore } from '../src/m3/adjudication.js';
import { ExplorationCoverage } from '../src/m3/interaction.js';
import type { Invariant } from '../src/m3/contracts.js';
import {
  blackRedContext, hydrateRedCorroborations, hydrateRedSubmissions, MAX_RED_ROUNDS, normalizeRedHypotheses,
  planMissionBudget, RED_CORROBORATION_EVENT, RED_SUBMISSION_EVENT, redRoleTask, redRoundsPerRole,
  REPAIR_REQUEST_RESERVE, whiteRedContext, type RedModels,
} from '../src/m3/red-roles.js';
import { DEFAULT_RESOURCE_LIMITS } from '../src/m4/scheduler.js';
import { runMissionBaseline } from '../src/mission-baseline.js';

const baselineSha = scannerBaselineSha;
const SOURCE_CANARY = 'SOURCE_ONLY_CANARY_TOKEN';
const file = (path: string, text: string) => ({ path, mode: 0o644 as const, size: Buffer.byteLength(text),
  readBytes: () => Buffer.from(text) });
const snapshot: CapturedSnapshot = { treeDigest: 'x', files: [
  file('README.md', '# Intro\nhello\n## Callbacks and transitions\nCallbacks run in order.\n## License\nMIT\n'),
  file('transitions/core.py', `class Machine:\n    def add_transition(self):\n        x = "${SOURCE_CANARY}"\n`),
  file('tests/test_core.py', 'def test_transition():\n    pass\ndef test_queued():\n    pass\n'),
  file('transitions/other.py', 'def not_allowed():\n    pass\n'),
] };
const config = { allowedPaths: ['transitions/core.py'], publicContractPaths: ['README.md'] };
const oracle: Invariant = { id: 'inv-start-dest', statement: 'start from idle must enter active', component: 'transitions.core',
  sourceType: 'contract', sourceRef: 'README.md#states', applicableSha: baselineSha, status: 'approved', rationale: 'contract' };
const flat = (overrides: Record<string, unknown> = {}) => ({ component: 'transitions.core', expected: 'state becomes active',
  oracleInvariantId: oracle.id, rationale: 'destination contract', estimatedEffort: 1, novelty: 2,
  states: ['idle', 'active'], initialState: 'idle', queued: false, modelIds: ['m1', 'm2'],
  transitions: [{ trigger: 'start', source: 'idle', dest: 'active', guard: 'allow', callback: 'none' }],
  // Two models and a trigger sequence: the minimum interaction a Red hypothesis must exercise.
  operations: [{ op: 'trigger', model: 'm1', trigger: 'start', enqueueTrigger: '' }, { op: 'trigger', model: 'm2', trigger: 'start', enqueueTrigger: '' },
    { op: 'get_state', model: 'm1', trigger: '', enqueueTrigger: '' }],
  failurePredicate: { opIndex: 0, field: 'returned', expectedValue: 'true' }, ...overrides });
const reply = (session: string, hypotheses: unknown[]) => ({ text: JSON.stringify({ hypotheses }), session, evidenceSha256: 'e'.repeat(64) });

test('White Red sees only approved-path declarations and test names; Black Red sees only public contract sections', () => {
  const white = whiteRedContext(snapshot, config);
  assert.match(white.sourceOutline, /# transitions\/core\.py\nclass Machine:\n {4}def add_transition\(self\):/u);
  assert.doesNotMatch(white.sourceOutline, new RegExp(`${SOURCE_CANARY}|not_allowed`, 'u'));
  assert.deepEqual(white.testNames, ['test_transition', 'test_queued']);
  const black = blackRedContext(snapshot, config);
  assert.match(black.publicContract, /Callbacks run in order/u);
  assert.doesNotMatch(black.publicContract, new RegExp(`${SOURCE_CANARY}|class Machine|License`, 'u'));
});

test('Red replies are converted, fully validated and counted; leaks and malformed entries are dropped', () => {
  const submissions = new IndependentSubmissionStore();
  const white = normalizeRedHypotheses('white-red', reply('sess_aaaaaaaaaaaaaaaa', [flat(),
    flat({ states: ['idle', 'idle'] }), flat({ operations: [{ op: 'exec', model: 'm1', trigger: '', enqueueTrigger: '' }] })]), submissions);
  assert.equal(white.accepted.length, 1);
  assert.equal(white.rejected, 2);
  const [h] = white.accepted;
  assert.equal(h.role, 'white-red');
  assert.equal(h.sessionId, 'sess_aaaaaaaaaaaaaaaa');
  assert.equal(h.failurePredicate.expectedValue, true);
  assert.deepEqual(h.experimentSpec.operations[0], { op: 'trigger', model: 'm1', trigger: 'start' });
  const black = normalizeRedHypotheses('black-red', reply('sess_bbbbbbbbbbbbbbbb', [flat({ rationale: 'see core.py' }), flat()]), submissions);
  assert.equal(black.accepted.length, 1);
  assert.equal(black.rejected, 1);
  // A Black Red session may not reuse a White Red session.
  assert.equal(normalizeRedHypotheses('black-red', reply('sess_aaaaaaaaaaaaaaaa', [flat({ novelty: 3 })]), submissions).rejected, 1);
  assert.throws(() => normalizeRedHypotheses('white-red', reply('sess_cccccccccccccccc', [flat(), flat(), flat(), flat()]), submissions));
  // Shared mission coverage: a single-rule restatement and a repeat of an explored structure are discarded.
  const coverage = new ExplorationCoverage();
  const single = flat({ modelIds: ['m1'], operations: [{ op: 'trigger', model: 'm1', trigger: 'start', enqueueTrigger: '' }] });
  const first = normalizeRedHypotheses('white-red', reply('sess_dddddddddddddddd', [single, flat()]), submissions, coverage);
  assert.deepEqual([first.accepted.length, first.rejectedReasons], [1, { invalid: 0, trivial: 1, duplicate: 0 }]);
  assert.deepEqual(first.novelty, [1]);
  // Black Red independently proposing White Red's structure corroborates it: recorded, linked, not re-run.
  const repeat = normalizeRedHypotheses('black-red', reply('sess_eeeeeeeeeeeeeeee', [flat({ rationale: 'other words' })]), submissions, coverage);
  assert.deepEqual([repeat.accepted.length, repeat.rejectedReasons], [0, { invalid: 0, trivial: 0, duplicate: 0 }]);
  assert.equal(repeat.corroborations.length, 1);
  assert.deepEqual(repeat.corroborations[0]?.corroborates, { source: 'white-red', hypothesisId: first.accepted[0]?.id });
  // The same role repeating its own structure is a plain duplicate.
  const again = normalizeRedHypotheses('white-red', reply('sess_ffffffffffffffff', [flat({ rationale: 'third words' })]), submissions, coverage);
  assert.deepEqual([again.rejectedReasons.duplicate, again.corroborations.length], [1, 0]);
  assert.throws(() => normalizeRedHypotheses('white-red', { ...reply('sess_c', []), text: '{"hypotheses":[],"x":1}' }, submissions));
});

async function baselined(t: import('node:test').TestContext, id: string) {
  const root = mkdtempSync('/tmp/arima-red-roles-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new LedgerStore(join(root, 'ledger.sqlite'));
  t.after(() => store.close());
  const deadlineUtc = new Date(Date.now() + 6 * 3_600_000).toISOString();
  const pins: MissionPins = { id, configSha256: 'a'.repeat(64), baselineSha, deadlineUtc };
  store.createMission(pins);
  const proof = { baselineSha, brokerSucceeded: true, exitCode: 0, testsPassed: 1, testsFailed: 0, timedOut: false, oom: false,
    stdoutTruncated: false, stderrTruncated: false, provenance: { imageId: `sha256:${'a'.repeat(64)}`,
      baseImageId: `sha256:${'b'.repeat(64)}`, sourceTreeDigest: baselinePins[baselineSha].tree, sourceArchiveSha256: 'c'.repeat(64),
      wheelManifestDigest: 'd'.repeat(64), wheelArchiveSha256: 'e'.repeat(64), containerId: 'f'.repeat(64), testsSkipped: 0 } };
  await runMissionBaseline(store, pins, { requireProductionProof: true, preflight: () => pins,
    baseline: async () => ({ ...proof, evidenceSha256: hashBaselineEvidence(pins, proof) }) });
  const m = store.getMission(id)!;
  store.appendEvent(id, m.seq, 'test.state', null, { state: 'DISCOVERING', checkpoint: m.checkpoint });
  const missionConfig: MissionConfig = { schemaVersion: 1, repository: baselinePins[baselineSha].repository, baselineSha,
    targetRoot: '/nonexistent', publicContractPaths: ['README.md'], allowedPaths: ['transitions/core.py'], testProfile: 'pytest',
    deadlineUtc, requestLimit: 10, concurrency: 1, paidInr: 0, publish: false, sonarRegion: 'US',
    sonarProjectKey: baselinePins[baselineSha].sonar.project, sonarOrganization: baselinePins[baselineSha].sonar.organization,
    dataClassification: 'synthetic', inference: { providerProfile: 'google', baseModel: 'gemini-3.5-flash-lite' } };
  return { store, pins, missionConfig };
}

test('corroborations are restored into the corroborating role history after restart', async t => {
  const { store, pins } = await baselined(t, 'red-corroboration-hydrate');
  const coverage = new ExplorationCoverage();
  const submissions = new IndependentSubmissionStore();
  const black = normalizeRedHypotheses('black-red', reply('sess_aaaaaaaaaaaaaaaa', [flat()]), submissions, coverage).accepted[0]!;
  coverage.record(black, { source: 'black-red', hypothesisId: black.id });
  const corroboration = normalizeRedHypotheses('white-red', reply('sess_bbbbbbbbbbbbbbbb', [flat()]), submissions, coverage).corroborations[0]!;
  const append = (signature: string) => {
    const m = store.getMission(pins.id)!;
    store.appendEvent(pins.id, m.seq, RED_CORROBORATION_EVENT, JSON.stringify({ role: 'white-red', round: 1,
      sessionId: 'sess_x', hypothesisId: corroboration.hypothesisId, signature, hypothesis: corroboration.hypothesis,
      corroborates: corroboration.corroborates, origin: 'simulated' }), { state: m.state, checkpoint: m.checkpoint });
  };
  append(corroboration.signature);
  const restored = new ExplorationCoverage();
  assert.equal(hydrateRedCorroborations(store, pins.id, restored), 1);
  assert.equal(restored.summary('white-red').experiments, 1);
  restored.record(black, { source: 'black-red', hypothesisId: black.id });
  const repeat = restored.assess(corroboration.hypothesis, 'white-red');
  assert.equal(repeat.accepted ? null : repeat.reason, 'duplicate-experiment');
  append('0'.repeat(64));
  assert.throws(() => hydrateRedCorroborations(store, pins.id, new ExplorationCoverage()), /Invalid persisted Red corroboration/);
});

test('a Red role turn is reserved, journaled and persisted once; restart hydrates instead of re-asking', async t => {
  const { store, pins, missionConfig } = await baselined(t, 'red-turn');
  const seen: { role: string; keys: string[] }[] = [];
  const receipt = { session: 'sess_dddddddddddddddd', evidenceSha256: 'f'.repeat(64), modelSteps: 1,
    usage: { providerAttempts: 1, inputTokens: 100, cachedInputTokens: 0, outputTokens: 20 } };
  const models: RedModels = {
    whiteRed: async (input, run) => {
      seen.push({ role: 'white-red', keys: Object.keys(input).sort() });
      const r = await run('initial', async () => ({ ...receipt, text: JSON.stringify({ hypotheses: [flat()] }) }));
      return { text: r.text, session: r.session, evidenceSha256: r.evidenceSha256 };
    },
    blackRed: async () => assert.fail('not used'),
  };
  const submissions = new IndependentSubmissionStore();
  const task = redRoleTask('white-red', { store, pins, config: missionConfig, origin: 'simulated', invariants: [oracle],
    submissions, snapshot: () => snapshot, models: () => models });
  const ctx = { mode: 'normal' as const, origin: 'simulated' as const, omegaRunId: 'run', activeInvariants: [] };
  const outcome = await task.execute!(ctx);
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.status === 'completed' && outcome.followUp?.length, 1);
  assert.deepEqual(seen, [{ role: 'white-red', keys: ['approvedInvariants', 'baselineSha', 'exploration', 'runnerInterface', 'sourceOutline', 'testNames'] }]);
  assert.equal(store.listInferenceAttempts(pins.id).length, 1);
  const events = store.listEvents(pins.id, 0, 100);
  const submitted = events.filter(e => e.kind === RED_SUBMISSION_EVENT);
  assert.equal(submitted.length, 1);
  assert.equal(JSON.parse(submitted[0].payload!).receiptSha256, 'f'.repeat(64));
  assert.ok(events.some(e => e.kind === 'm2.model-receipt'));

  // The deterministic attempt ID refuses a second dispatch for the same mission and role.
  let redispatched = 0;
  const again = redRoleTask('white-red', { store, pins, config: missionConfig, origin: 'simulated', invariants: [oracle],
    submissions: new IndependentSubmissionStore(), snapshot: () => snapshot,
    models: () => ({ ...models, whiteRed: async (input, run) => { await run('initial', async () => { redispatched++; return { ...receipt, text: '{}' }; }); return assert.fail(); } }) });
  assert.equal((await again.execute!(ctx)).status, 'uncertain');
  assert.equal(redispatched, 0);
  assert.equal(store.listInferenceAttempts(pins.id).length, 1);

  const hydrated = hydrateRedSubmissions(store, pins.id, new IndependentSubmissionStore());
  assert.deepEqual(hydrated.map(h => h.id), (outcome.status === 'completed' ? outcome.followUp ?? [] : []).map(f => f.blackBox!.hypothesis.id));
});

test('unavailable model-role auth is recorded as blocked without any reservation', async t => {
  const { store, pins, missionConfig } = await baselined(t, 'red-auth');
  const task = redRoleTask('black-red', { store, pins, config: missionConfig, origin: 'live', invariants: [],
    submissions: new IndependentSubmissionStore(), snapshot: () => snapshot,
    models: () => { throw new M2RoleAuthUnavailable('google-role-auth-unavailable'); } });
  const outcome = await task.execute!({ mode: 'normal', origin: 'live', omegaRunId: 'run', activeInvariants: [] });
  assert.deepEqual(outcome, { status: 'completed' });
  assert.equal(store.listInferenceAttempts(pins.id).length, 0);
  const blocked = store.listEvents(pins.id, 0, 100).filter(e => e.kind === 'm3.red-blocked');
  assert.deepEqual(JSON.parse(blocked[0].payload!), { role: 'black-red', round: 1, reason: 'google-role-auth-unavailable', origin: 'live' });
});

test('the scheduled workflow adjudicates Red follow-ups and refuses non-deterministic follow-ups', async t => {
  const resources = () => ({ activeExperimentContainers: 0, activeRepairWorkers: 0, missionStorageBytes: 0,
    freeDiskBytes: DEFAULT_RESOURCE_LIMITS.minFreeDiskBytes + 1 });
  const { store, pins, missionConfig } = await baselined(t, 'red-workflow');
  const submissions = new IndependentSubmissionStore();
  const [h] = normalizeRedHypotheses('black-red', reply('sess_eeeeeeeeeeeeeeee', [flat()]), submissions).accepted;
  const { discoveryTask } = await import('../src/m3/red-roles.js');
  const generator = { id: 'gen', operationId: 'gen', kind: 'discovery' as const, requiresAi: false, estimatedDurationMs: 1000, novel: true,
    priority: { impact: 3 as const, evidenceConfidence: 3 as const, novelty: 3 as const, riskRelevance: 3 as const,
      estimatedEffort: 0 as const, repeatPenalty: 0 as const, rationale: 'gen' },
    execute: async () => ({ status: 'completed' as const, followUp: [discoveryTask(h, [oracle], 'red')] }) };
  const result = await runScheduledMissionWorkflow(store, pins, missionConfig, { origin: 'simulated', resources,
    tasks: [generator], memory: { schemaVersion: 1, invariants: [oracle], knownFindingFingerprints: [], rejectedPaths: [] } });
  assert.equal(result.terminalState, 'COMPLETED');
  assert.deepEqual([...result.completedOperationIds].sort(), ['gen', `discovery-${h.id}`].sort());
  assert.equal(result.findings.length, 1);

  const second = await baselined(t, 'red-workflow-bad');
  const bad = { ...generator, execute: async () => ({ status: 'completed' as const,
    followUp: [{ ...discoveryTask(h, [oracle], 'red'), execute: async () => ({ status: 'completed' as const }) }] }) };
  await assert.rejects(runScheduledMissionWorkflow(second.store, second.pins, second.missionConfig,
    { origin: 'simulated', resources, tasks: [bad] }), /Invalid scheduled follow-up task/);
});

test('a caller-held open discovery image lifetime is not uncertain work; other held IDs are refused', async t => {
  const resources = () => ({ activeExperimentContainers: 0, activeRepairWorkers: 0, missionStorageBytes: 0,
    freeDiskBytes: DEFAULT_RESOURCE_LIMITS.minFreeDiskBytes + 1 });
  const intent = (store: LedgerStore, id: string, opId: string, kind: string) =>
    store.recordIntent(id, store.getMission(id)!.seq, { id: opId, kind, requestSha256: 'a'.repeat(64) });
  const ok = await baselined(t, 'red-held-image');
  intent(ok.store, 'red-held-image', 'baseline-image-held', 'baseline.image');
  let released = 0;
  const result = await runScheduledMissionWorkflow(ok.store, ok.pins, ok.missionConfig, { origin: 'simulated', resources,
    tasks: [], heldImageOperationIds: ['baseline-image-held'], releaseHeldImages: async () => {
      released++;
      ok.store.recordResult('red-held-image', ok.store.getMission('red-held-image')!.seq, 'baseline-image-held', 'released');
    } });
  assert.equal(released, 1);
  assert.equal(result.terminalState, 'COMPLETED');
  assert.deepEqual(result.uncertainOperationIds, []);
  assert.equal(ok.store.listUnresolved('red-held-image', '', 10).length, 0);

  // A release that fails can never be hidden behind a clean terminal state.
  const stuck = await baselined(t, 'red-held-stuck');
  intent(stuck.store, 'red-held-stuck', 'baseline-image-stuck', 'baseline.image');
  const stuckResult = await runScheduledMissionWorkflow(stuck.store, stuck.pins, stuck.missionConfig, { origin: 'simulated', resources,
    tasks: [], heldImageOperationIds: ['baseline-image-stuck'], releaseHeldImages: async () => { throw new Error('docker down'); } });
  assert.equal(stuckResult.terminalState, 'PARTIAL');
  assert.deepEqual(stuckResult.uncertainOperationIds, ['baseline-image-stuck']);
  assert.ok(stuck.store.listEvents('red-held-stuck', 0, 100).some(e => e.kind === 'mission.held-resource-unreleased'));
  const noCallback = await baselined(t, 'red-held-nocb');
  intent(noCallback.store, 'red-held-nocb', 'baseline-image-nocb', 'baseline.image');
  await assert.rejects(runScheduledMissionWorkflow(noCallback.store, noCallback.pins, noCallback.missionConfig,
    { origin: 'simulated', resources, tasks: [], heldImageOperationIds: ['baseline-image-nocb'] }), /require a release callback/);

  const unheld = await baselined(t, 'red-unheld-image');
  intent(unheld.store, 'red-unheld-image', 'baseline-image-open', 'baseline.image');
  const partial = await runScheduledMissionWorkflow(unheld.store, unheld.pins, unheld.missionConfig, { origin: 'simulated', resources, tasks: [] });
  assert.equal(partial.terminalState, 'PARTIAL');
  assert.deepEqual(partial.uncertainOperationIds, ['baseline-image-open']);

  const other = await baselined(t, 'red-held-other');
  intent(other.store, 'red-held-other', 'repair-op', 'm2.repair');
  for (const held of [['repair-op'], ['missing-op']]) {
    await assert.rejects(runScheduledMissionWorkflow(other.store, other.pins, other.missionConfig,
      { origin: 'simulated', resources, tasks: [], heldImageOperationIds: held }), /not an open baseline image lifetime/);
  }
});

test('Red rounds get their own request identity, rank below earlier rounds and stop once a role saturates', async t => {
  const { store, pins, missionConfig } = await baselined(t, 'red-rounds');
  const sessions = ['sess_r1r1r1r1r1r1r1r1', 'sess_r2r2r2r2r2r2r2r2', 'sess_r3r3r3r3r3r3r3r3'];
  let calls = 0;
  // Round 1 proposes a new experiment; round 2 only repeats it, so round 3 must not ask the model.
  const models: RedModels = {
    whiteRed: async (_input, run) => {
      const session = sessions[calls++];
      const r = await run('initial', async () => ({ session, evidenceSha256: 'f'.repeat(64), modelSteps: 1,
        text: JSON.stringify({ hypotheses: [flat()] }), usage: { providerAttempts: 1, inputTokens: 100, cachedInputTokens: 0, outputTokens: 20 } }));
      return { text: r.text, session: r.session, evidenceSha256: r.evidenceSha256 };
    },
    blackRed: async () => assert.fail('not used'),
  };
  const shared = { store, pins, config: missionConfig, origin: 'simulated' as const, invariants: [oracle],
    submissions: new IndependentSubmissionStore(), coverage: new ExplorationCoverage(), snapshot: () => snapshot, models: () => models };
  const rounds = [1, 2, 3].map(round => redRoleTask('white-red', { ...shared, round }));
  assert.deepEqual(rounds.map(r => r.id), ['red-white-red-red-rounds', 'red-white-red-r02-red-rounds', 'red-white-red-r03-red-rounds']);
  assert.deepEqual(rounds.map(r => r.priority.repeatPenalty), [0, 1, 2]);
  const ctx = { mode: 'normal' as const, origin: 'simulated' as const, omegaRunId: 'run', activeInvariants: [] };

  // A later round before its predecessor has submitted does not ask the model.
  assert.equal((await rounds[1].execute!(ctx)).status, 'completed');
  for (const task of rounds) assert.equal((await task.execute!(ctx)).status, 'completed');
  assert.equal(calls, 2);
  assert.equal(store.listInferenceAttempts(pins.id).length, 2);
  const events = store.listEvents(pins.id, 0, 100);
  assert.deepEqual(events.filter(e => e.kind === RED_SUBMISSION_EVENT).map(e => {
    const p = JSON.parse(e.payload!);
    return [p.round, p.accepted.length, p.rejectedReasons.duplicate];
  }), [[1, 1, 0], [2, 0, 1]]);
  assert.deepEqual(events.filter(e => e.kind === 'm3.red-round-stopped').map(e => JSON.parse(e.payload!).reason),
    ['previous-round-incomplete', 'previous-round-saturated']);
  assert.throws(() => redRoleTask('white-red', { ...shared, round: MAX_RED_ROUNDS + 1 }), /Invalid Red round/);
});

test('Red round allocation never takes the repair reserve', () => {
  assert.equal(REPAIR_REQUEST_RESERVE, 6);
  assert.equal(redRoundsPerRole(1, 10), 1);
  assert.equal(redRoundsPerRole(5, 10), 2);
  assert.equal(redRoundsPerRole(20, 46), 20);
  assert.equal(redRoundsPerRole(20, 30), 12);
  assert.equal(redRoundsPerRole(3, 4), 2);
  assert.equal(redRoundsPerRole(1, 7), 0);
  assert.equal(redRoundsPerRole(1, 8), 1);
  for (const [requested, limit] of [[0, 10], [21, 100], [1.5, 10], [1, 0]]) {
    assert.throws(() => redRoundsPerRole(requested, limit), /Invalid Red round allocation/);
  }
});

test('small budgets defer stages explicitly instead of claiming a reserve', () => {
  assert.deepEqual(planMissionBudget(3, 4, true), { requestLimit: 4, repairReserve: 0, redRoundsPerRole: 2,
    deferred: [{ stage: 'repair', reason: 'request-budget', required: 6, available: 4 }] });
  assert.deepEqual(planMissionBudget(1, 7, true), { requestLimit: 7, repairReserve: 6, redRoundsPerRole: 0,
    deferred: [{ stage: 'red', reason: 'request-budget', required: 2, available: 1 }] });
  assert.deepEqual(planMissionBudget(1, 1, true).deferred, [
    { stage: 'repair', reason: 'request-budget', required: 6, available: 1 },
    { stage: 'red', reason: 'request-budget', required: 2, available: 1 },
  ]);
  assert.deepEqual(planMissionBudget(2, 10, false), { requestLimit: 10, repairReserve: 6, redRoundsPerRole: 0, deferred: [] });
  for (let limit = 1; limit <= 40; limit++) for (let requested = 1; requested <= 20; requested++) {
    const plan = planMissionBudget(requested, limit, true);
    assert.ok(plan.repairReserve + 2 * plan.redRoundsPerRole <= limit);
  }
});
