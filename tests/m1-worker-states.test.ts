import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { assertM1WorkerMission, hashBaselineEvidence } from '../src/adapters/omega.js';
import type { MissionConfig } from '../src/contracts/mission.js';
import { LedgerStore, MISSION_STATES, type MissionState } from '../src/ledger/store.js';
import { APPROVED_BASELINE_TREE } from '../src/local/snapshot-baseline.js';
import { m2StageJournal } from '../src/m2/stage-journal.js';
import { M1_WORKER_STATES } from '../src/m4/scheduler.js';
import { runMissionBaseline } from '../src/mission-baseline.js';

const baselineSha = 'bd42b38f3627e6bca7274fb4d9af2e105f75da7c';
const deadlineUtc = '2030-01-01T06:00:00Z';
const permitted: readonly MissionState[] = ['BASELINED', 'DISCOVERING', 'ADJUDICATING', 'REPAIRING', 'CHALLENGING', 'GATING', 'DEGRADED'];
const config: MissionConfig = { schemaVersion: 1, repository: 'pytransitions/transitions', baselineSha, targetRoot: '/nonexistent/target',
  publicContractPaths: ['README.md'], allowedPaths: ['transitions/core.py'], testProfile: 'pytest', deadlineUtc,
  requestLimit: 20, concurrency: 1, paidInr: 0, publish: false, sonarRegion: 'US', sonarProjectKey: 'simulated:project',
  sonarOrganization: 'simulated', dataClassification: 'public', inference: { providerProfile: 'openai', baseModel: 'gpt-4.1-mini' } };

async function baselined(t: import('node:test').TestContext, id: string) {
  const root = mkdtempSync('/tmp/arima-worker-states-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new LedgerStore(join(root, 'ledger.sqlite'));
  t.after(() => store.close());
  const pins = { id, configSha256: 'a'.repeat(64), baselineSha, deadlineUtc }; // canonical production key order
  store.createMission(pins);
  const proof = { baselineSha, brokerSucceeded: true, exitCode: 0, testsPassed: 1, testsFailed: 0,
    timedOut: false, oom: false, stdoutTruncated: false, stderrTruncated: false, provenance: {
      imageId: `sha256:${'a'.repeat(64)}`, baseImageId: `sha256:${'b'.repeat(64)}`, sourceTreeDigest: APPROVED_BASELINE_TREE,
      sourceArchiveSha256: 'c'.repeat(64), wheelManifestDigest: 'd'.repeat(64), wheelArchiveSha256: 'e'.repeat(64),
      containerId: 'f'.repeat(64), testsSkipped: 0,
    } };
  await runMissionBaseline(store, pins, { requireProductionProof: true, preflight: () => pins,
    baseline: async () => ({ ...proof, evidenceSha256: hashBaselineEvidence(pins, proof) }) });
  const move = (state: MissionState) => {
    const m = store.getMission(id)!;
    store.appendEvent(id, m.seq, 'test.state', null, { state, checkpoint: m.checkpoint });
  };
  return { store, pins, move };
}

test('the worker allow-list is exactly the post-baseline active states', () => {
  assert.deepEqual([...M1_WORKER_STATES].sort(), [...permitted].sort());
  for (const state of ['CREATED', 'PREFLIGHT', 'REPORTING', 'STOPPING', 'COMPLETED', 'PARTIAL', 'FAILED', 'STOPPED'] as const) {
    assert.equal(M1_WORKER_STATES.has(state), false, state);
  }
  assert.equal(MISSION_STATES.length, permitted.length + 8);
});

test('assertM1WorkerMission accepts each permitted state with the same baseline proof checkpoint', async t => {
  const { store, pins, move } = await baselined(t, 'worker-permitted');
  for (const state of permitted) {
    move(state);
    assert.doesNotThrow(() => assertM1WorkerMission(store, pins), state);
  }
});

test('assertM1WorkerMission refuses reporting, stopping and terminal states', async t => {
  for (const state of ['REPORTING', 'STOPPING', 'COMPLETED', 'PARTIAL', 'FAILED', 'STOPPED'] as const) {
    const { store, pins, move } = await baselined(t, `worker-refused-${state.toLowerCase()}`);
    move(state);
    assert.throws(() => assertM1WorkerMission(store, pins), /completed production baseline/, state);
  }
});

test('a permitted state without the baseline proof checkpoint or with unresolved operations is refused', async t => {
  const { store, pins, move } = await baselined(t, 'worker-no-proof');
  const m = store.getMission(pins.id)!;
  store.appendEvent(pins.id, m.seq, 'test.state', null, { state: 'REPAIRING', checkpoint: null });
  assert.throws(() => assertM1WorkerMission(store, pins), /completed production baseline/);

  const second = await baselined(t, 'worker-unresolved');
  second.move('REPAIRING');
  const mission = second.store.getMission(second.pins.id)!;
  second.store.recordIntent(second.pins.id, mission.seq, { id: 'op-open', kind: 'test.op', requestSha256: 'a'.repeat(64) });
  assert.throws(() => assertM1WorkerMission(second.store, second.pins), /completed production baseline/);
  void move;
});

test('assertM1WorkerMission still refuses mismatched pins in a permitted state', async t => {
  const { store, pins, move } = await baselined(t, 'worker-pins');
  move('REPAIRING');
  assert.throws(() => assertM1WorkerMission(store, { ...pins, configSha256: 'b'.repeat(64) }), /pins do not match/);
});

test('the M2 stage journal dispatches in REPAIRING but refuses REPORTING before any reservation', async t => {
  const { store, pins, move } = await baselined(t, 'journal-states');
  move('REPAIRING');
  const signal = new AbortController().signal;
  let dispatched = 0;
  const receipt = { session: 'sess_0123456789abcdef', text: '{}', evidenceSha256: 'a'.repeat(64), modelSteps: 1,
    usage: { providerAttempts: 1, inputTokens: 10, cachedInputTokens: 0, outputTokens: 2 } };
  const run = m2StageJournal(store, pins, config, 'challenge', signal);
  await run('initial', async () => { dispatched++; return receipt; });
  assert.equal(dispatched, 1);
  assert.equal(store.listInferenceAttempts(pins.id).length, 1);

  move('REPORTING');
  const refused = m2StageJournal(store, pins, config, 'blue', signal);
  await assert.rejects(refused('initial', async () => { dispatched++; return receipt; }));
  assert.equal(dispatched, 1);
  assert.equal(store.listInferenceAttempts(pins.id).length, 1);
});
