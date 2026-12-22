import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runScheduledMissionWorkflow } from '../src/adapters/omega.js';
import { baselinePins, scannerBaselineSha, upstreamBaselineSha } from '../src/contracts/baseline-pins.js';
import type { MissionConfig } from '../src/contracts/mission.js';
import { LedgerStore, type MissionPins } from '../src/ledger/store.js';
import { hasNightWatchStarted, runNightWatch } from '../src/m4/night-watch.js';
import { DEFAULT_RESOURCE_LIMITS, FINALIZATION_RESERVE_MS, type ResourceSnapshot } from '../src/m4/scheduler.js';

const START_MS = Date.parse('2026-12-21T00:00:00.000Z');
const INTERVAL_MS = 15 * 60_000;

const HEALTHY_RESOURCES: ResourceSnapshot = {
  activeExperimentContainers: 0,
  activeRepairWorkers: 0,
  missionStorageBytes: 1024,
  freeDiskBytes: DEFAULT_RESOURCE_LIMITS.minFreeDiskBytes + 1024,
};

function setupMission(t: { after(fn: () => void): void }, overrides: Partial<MissionConfig> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'arima-night-watch-'));
  chmodSync(dir, 0o700);
  const ledgerPath = join(dir, 'mission.sqlite');
  const store = new LedgerStore(ledgerPath);
  t.after(() => {
    try { store.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  });
  const config: MissionConfig = {
    schemaVersion: 1,
    repository: baselinePins[scannerBaselineSha].repository,
    baselineSha: scannerBaselineSha,
    targetRoot: join(dir, 'target'),
    publicContractPaths: ['README.md'],
    allowedPaths: ['transitions/core.py'],
    testProfile: 'pytest',
    deadlineUtc: '2026-12-21T12:00:00.000Z',
    requestLimit: 5,
    concurrency: 1,
    paidInr: 0,
    publish: false,
    sonarRegion: 'US',
    sonarProjectKey: baselinePins[scannerBaselineSha].sonar.project,
    sonarOrganization: baselinePins[scannerBaselineSha].sonar.organization,
    dataClassification: 'public',
    ...overrides,
  };
  const missionId = 'night-watch-001';
  const configSha256 = createHash('sha256').update(JSON.stringify(config)).digest('hex');
  const pins: MissionPins = { id: missionId, configSha256, baselineSha: config.baselineSha, deadlineUtc: config.deadlineUtc };
  store.createMission(pins);
  store.appendEvent(missionId, store.getMission(missionId)!.seq, 'test.baselined', '{}', { state: 'BASELINED', checkpoint: null });
  return { dir, store, missionId, config };
}

const neverSend: typeof fetch = (async (input: string | URL) => {
  throw new Error(`unexpected network call: ${String(input)}`);
}) as typeof fetch;

const alwaysFailSend: typeof fetch = (async () => { throw new Error('simulated network failure'); }) as typeof fetch;

function githubSend(branch: string, sha: string): typeof fetch {
  const url = `https://api.github.com/repos/pytransitions/transitions/branches/${encodeURIComponent(branch)}`;
  return (async (input: string | URL) => {
    if (String(input) !== url) throw new Error(`unexpected fetch: ${String(input)}`);
    return new Response(JSON.stringify({ name: branch, commit: { sha } }), { status: 200 });
  }) as typeof fetch;
}

function makeClock(startMs: number) {
  let t = startMs;
  return { now: () => t, mono: () => t, wait: async (ms: number) => { t += ms; } };
}

function makeOmegaClock(startMs: number) {
  let utc = startMs, mono = 0;
  return { nowMs: () => { const v = utc; utc += 10; return v; }, monotonicMs: () => { const v = mono; mono += 10; return v; } };
}

test('disabled Night Watch (no nightWatch config) stops immediately with invalid-scope and makes no network call', async t => {
  const { store, missionId, config } = setupMission(t);
  assert.equal(hasNightWatchStarted(store, missionId), false);
  const result = await runNightWatch({
    store, missionId, config, resources: () => HEALTHY_RESOURCES,
    priorObligations: [], investigationStopReason: 'queue-empty',
    clock: makeClock(START_MS), send: neverSend,
  });
  assert.equal(result.reason, 'invalid-scope');
  assert.ok(result.obligations.includes('night-watch:invalid-scope'));
  assert.equal(store.listEventsOfKinds(missionId, ['night-watch.stop'], 0, 10).length, 1);
});

test('an unapproved Sonar objective stops before any network call even though GitHub is valid (TDZ regression)', async t => {
  const { store, missionId, config } = setupMission(t, {
    baselineSha: upstreamBaselineSha,
    repository: baselinePins[upstreamBaselineSha].repository,
    sonarProjectKey: 'unapproved-project',
    nightWatch: { upstreamBranch: 'master', sonarBranch: 'm1-baseline', intervalMinutes: 15 },
  });
  const result = await runNightWatch({
    store, missionId, config, resources: () => HEALTHY_RESOURCES,
    priorObligations: [], investigationStopReason: 'queue-empty',
    clock: makeClock(START_MS), send: neverSend,
  });
  assert.equal(result.reason, 'invalid-scope');
});

test('an existing stop is sticky: a second call returns the cached result without appending another stop or any network call', async t => {
  const { store, missionId, config } = setupMission(t);
  const first = await runNightWatch({
    store, missionId, config, resources: () => HEALTHY_RESOURCES,
    priorObligations: [], investigationStopReason: 'queue-empty',
    clock: makeClock(START_MS), send: neverSend,
  });
  const second = await runNightWatch({
    store, missionId, config, resources: () => HEALTHY_RESOURCES,
    priorObligations: [], investigationStopReason: 'queue-empty',
    clock: makeClock(START_MS + 60_000), send: neverSend,
  });
  assert.deepEqual(second, first);
  assert.equal(store.listEventsOfKinds(missionId, ['night-watch.stop'], 0, 10).length, 1);
});

test('a missing investigation stop reason refuses to start monitoring', async t => {
  const { store, missionId, config } = setupMission(t, { nightWatch: { upstreamBranch: 'master' } });
  const result = await runNightWatch({
    store, missionId, config, resources: () => HEALTHY_RESOURCES,
    priorObligations: [], investigationStopReason: null,
    clock: makeClock(START_MS), send: neverSend,
  });
  assert.equal(result.reason, 'invalid-scope');
});

test('mission/config baseline mismatch stops with scope-mismatch', async t => {
  const { store, missionId, config } = setupMission(t);
  const mismatched: MissionConfig = {
    ...config, baselineSha: upstreamBaselineSha,
    repository: baselinePins[upstreamBaselineSha].repository,
    nightWatch: { upstreamBranch: 'master' },
  };
  const result = await runNightWatch({
    store, missionId, config: mismatched, resources: () => HEALTHY_RESOURCES,
    priorObligations: [], investigationStopReason: 'queue-empty',
    clock: makeClock(START_MS), send: neverSend,
  });
  assert.equal(result.reason, 'scope-mismatch');
});

test('an out-of-range interval stops with invalid-cadence', async t => {
  const { store, missionId, config } = setupMission(t, { nightWatch: { upstreamBranch: 'master', intervalMinutes: 4 } });
  const result = await runNightWatch({
    store, missionId, config, resources: () => HEALTHY_RESOURCES,
    priorObligations: [], investigationStopReason: 'queue-empty',
    clock: makeClock(START_MS), send: neverSend,
  });
  assert.equal(result.reason, 'invalid-cadence');
});

test('restart restores the cursor from the latest pulse checkpoint, never replays a completed slot, and dedups an unchanged observation', async t => {
  const limitTarget = START_MS + INTERVAL_MS + 1;
  const deadlineUtc = new Date(limitTarget + FINALIZATION_RESERVE_MS).toISOString();
  const { store, missionId, config } = setupMission(t, { nightWatch: { upstreamBranch: 'master', intervalMinutes: 15 }, deadlineUtc });
  const mission = store.getMission(missionId)!;
  const FAKE_SHA = 'a'.repeat(40);
  const startPayload = {
    nextDueMs: START_MS, slot: 0, investigationStopReason: 'queue-empty', priorObligations: [],
    upstreamBranch: 'master', sonarBranch: null, intervalMs: INTERVAL_MS, startedAtMs: START_MS,
  };
  let seq = mission.seq;
  seq = store.appendEvent(missionId, seq, 'night-watch.start', JSON.stringify(startPayload), { state: mission.state, checkpoint: mission.checkpoint });
  seq = store.appendEvent(missionId, seq, 'night-watch.intent', JSON.stringify({ slot: 1, dueMs: START_MS, startedAtMs: START_MS }), { state: mission.state, checkpoint: mission.checkpoint });
  seq = store.appendEvent(missionId, seq, 'night-watch.complete', JSON.stringify({
    slot: 1, nextDueMs: START_MS + INTERVAL_MS,
    observations: [{ lane: 'github', status: 'initial', headSha: FAKE_SHA }],
    failures: [], startedAtMs: START_MS, endedAtMs: START_MS + 100, activeMs: 100,
  }), { state: mission.state, checkpoint: mission.checkpoint });
  seq = store.appendEvent(missionId, seq, 'night-watch.pulse', JSON.stringify({ slot: 1, nextDueMs: START_MS + INTERVAL_MS }), { state: mission.state, checkpoint: mission.checkpoint });
  assert.equal(hasNightWatchStarted(store, missionId), true);

  const resumeStart = START_MS + INTERVAL_MS;
  const result = await runNightWatch({
    store, missionId, config, resources: () => HEALTHY_RESOURCES,
    priorObligations: [], investigationStopReason: 'queue-empty',
    clock: makeClock(resumeStart), send: githubSend('master', FAKE_SHA),
  });

  assert.equal(result.reason, 'deadline');
  assert.deepEqual([...result.obligations], []);
  const completes = store.listEventsOfKinds(missionId, ['night-watch.complete'], 0, 10).map(e => JSON.parse(e.payload!));
  assert.equal(completes.length, 2);
  assert.deepEqual(completes.map(c => c.slot), [1, 2]);
  assert.equal(completes[1].observations[0].status, 'unchanged');
  assert.equal(completes[1].observations[0].headSha, FAKE_SHA);
  assert.equal(store.listEventsOfKinds(missionId, ['night-watch.missed'], 0, 10).length, 0);
});

test('an orphaned intent from a crash is recorded as missed exactly once and is never replayed', async t => {
  const limitTarget = START_MS + INTERVAL_MS + 1;
  const deadlineUtc = new Date(limitTarget + FINALIZATION_RESERVE_MS).toISOString();
  const { store, missionId, config } = setupMission(t, { nightWatch: { upstreamBranch: 'master', intervalMinutes: 15 }, deadlineUtc });
  const mission = store.getMission(missionId)!;
  const startPayload = {
    nextDueMs: START_MS, slot: 0, investigationStopReason: 'queue-empty', priorObligations: [],
    upstreamBranch: 'master', sonarBranch: null, intervalMs: INTERVAL_MS, startedAtMs: START_MS,
  };
  let seq = mission.seq;
  seq = store.appendEvent(missionId, seq, 'night-watch.start', JSON.stringify(startPayload), { state: mission.state, checkpoint: mission.checkpoint });
  seq = store.appendEvent(missionId, seq, 'night-watch.intent', JSON.stringify({ slot: 1, dueMs: START_MS, startedAtMs: START_MS }), { state: mission.state, checkpoint: mission.checkpoint });
  // Crash here: no matching complete for slot 1.

  const FAKE_SHA = 'b'.repeat(40);
  const result = await runNightWatch({
    store, missionId, config, resources: () => HEALTHY_RESOURCES,
    priorObligations: [], investigationStopReason: 'queue-empty',
    clock: makeClock(START_MS + INTERVAL_MS), send: githubSend('master', FAKE_SHA),
  });

  const missed = store.listEventsOfKinds(missionId, ['night-watch.missed'], 0, 10).map(e => JSON.parse(e.payload!));
  assert.equal(missed.length, 1);
  assert.equal(missed[0].reason, 'orphan-intent');
  assert.equal(missed[0].slot, 1);
  const completes = store.listEventsOfKinds(missionId, ['night-watch.complete'], 0, 10).map(e => JSON.parse(e.payload!));
  assert.ok(completes.every(c => c.slot !== 1));
  assert.ok(result.obligations.includes('night-watch:missed-polls'));
});

test('a resource ceiling or unresolved operation stops the watch before any network call', async t => {
  const { store, missionId, config } = setupMission(t, { nightWatch: { upstreamBranch: 'master' } });
  const badResources: ResourceSnapshot = {
    activeExperimentContainers: 0, activeRepairWorkers: 0,
    missionStorageBytes: DEFAULT_RESOURCE_LIMITS.maxMissionStorageBytes,
    freeDiskBytes: DEFAULT_RESOURCE_LIMITS.minFreeDiskBytes + 1024,
  };
  const result = await runNightWatch({
    store, missionId, config, resources: () => badResources,
    priorObligations: [], investigationStopReason: 'queue-empty',
    clock: makeClock(START_MS), send: neverSend,
  });
  assert.equal(result.reason, 'resource-or-unresolved');
  assert.ok(result.obligations.includes('night-watch:resource-or-unresolved'));
});

test('three consecutive read failures stop the watch without an unbounded retry loop', async t => {
  const { store, missionId, config } = setupMission(t, { nightWatch: { upstreamBranch: 'master', intervalMinutes: 15 } });
  const result = await runNightWatch({
    store, missionId, config, resources: () => HEALTHY_RESOURCES,
    priorObligations: [], investigationStopReason: 'queue-empty',
    clock: makeClock(START_MS), send: alwaysFailSend,
  });
  assert.equal(result.reason, 'consecutive-read-failures');
  const completes = store.listEventsOfKinds(missionId, ['night-watch.complete'], 0, 10).map(e => JSON.parse(e.payload!));
  assert.equal(completes.length, 3);
  assert.ok(completes.every(c => c.observations.length === 0 && c.failures.length === 1));
});

test('omega: an opt-in nightWatch callback keeps the mission PARTIAL and surfaces its obligations in mission.finalized', async t => {
  const { store, missionId, config } = setupMission(t);
  const mission = store.getMission(missionId)!;
  const pins: MissionPins = { id: mission.id, configSha256: mission.configSha256, baselineSha: mission.baselineSha, deadlineUtc: mission.deadlineUtc };
  const result = await runScheduledMissionWorkflow(store, pins, config, {
    origin: 'simulated', tasks: [], resources: () => HEALTHY_RESOURCES, clock: makeOmegaClock(START_MS),
    nightWatch: async () => ({ reason: 'deadline', obligations: ['night-watch:no-observation'] }),
  });
  assert.equal(result.terminalState, 'PARTIAL');
  const finalized = store.listEventsOfKinds(missionId, ['mission.finalized'], 0, 10).at(-1)!;
  const payload = JSON.parse(finalized.payload!);
  assert.deepEqual(payload.unmetObligations, ['night-watch:no-observation']);
});

test('omega: an absent nightWatch callback leaves clean-exhaustion COMPLETED behavior unchanged', async t => {
  const { store, missionId, config } = setupMission(t);
  const mission = store.getMission(missionId)!;
  const pins: MissionPins = { id: mission.id, configSha256: mission.configSha256, baselineSha: mission.baselineSha, deadlineUtc: mission.deadlineUtc };
  const result = await runScheduledMissionWorkflow(store, pins, config, {
    origin: 'simulated', tasks: [], resources: () => HEALTHY_RESOURCES, clock: makeOmegaClock(START_MS),
  });
  assert.equal(result.terminalState, 'COMPLETED');
});
