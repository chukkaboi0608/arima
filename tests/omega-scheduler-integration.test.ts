import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runScheduledMissionWorkflow } from '../src/adapters/omega.js';
import { baselinePins, scannerBaselineSha } from '../src/contracts/baseline-pins.js';
import type { MissionConfig } from '../src/contracts/mission.js';
import { LedgerStore, type MissionPins } from '../src/ledger/store.js';
import type { BlackBoxDockerExec } from '../src/local/production-m3-runner.js';
import type { Hypothesis, Invariant } from '../src/m3/contracts.js';
import type { MemorySnapshot } from '../src/m4/memory.js';
import { hydrateSchedulerFromLedger } from '../src/m4/production-gate.js';
import { DEFAULT_RESOURCE_LIMITS, FINALIZATION_RESERVE_MS, type ResourceSnapshot } from '../src/m4/scheduler.js';
import { MIN_QUALIFYING_UNATTENDED_MS } from '../src/m4/overnight-readiness.js';

// P0-F: ARIMA turns Omega's tool journal off on purpose; Omega must never warn that it is absent.
const omegaWarnings: string[] = [];
process.on('warning', warning => { omegaWarnings.push(String((warning as Error & { code?: string }).code ?? warning.name)); });

const BASELINE_SHA = scannerBaselineSha;
const OTHER_SHA = 'b'.repeat(40);
const IMAGE_ID = 'sha256:' + 'c'.repeat(64);
const START_MS = Date.parse('2026-12-20T00:00:00.000Z');
const DEADLINE_UTC = '2026-12-20T07:00:00.000Z';

const HEALTHY_RESOURCES: ResourceSnapshot = {
  activeExperimentContainers: 0,
  activeRepairWorkers: 0,
  missionStorageBytes: 1024,
  freeDiskBytes: DEFAULT_RESOURCE_LIMITS.minFreeDiskBytes + 1024,
};

function setupLedger(t: { after(fn: () => void): void }, overrides: Partial<MissionConfig> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'arima-omega-m4-'));
  chmodSync(dir, 0o700);
  const ledgerPath = join(dir, 'mission.sqlite');
  const store = new LedgerStore(ledgerPath);
  t.after(() => {
    try { store.close(); } catch { /* closed */ }
    rmSync(dir, { recursive: true, force: true });
  });
  const config: MissionConfig = {
    schemaVersion: 1,
    repository: 'chukkaboi0608/transitions',
    baselineSha: BASELINE_SHA,
    targetRoot: join(dir, 'target'),
    publicContractPaths: ['README.md'],
    allowedPaths: ['transitions/core.py'],
    testProfile: 'pytest',
    deadlineUtc: DEADLINE_UTC,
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
  const configSha256 = createHash('sha256').update(JSON.stringify(config)).digest('hex');
  const pins: MissionPins = { id: 'm4-int-001', configSha256, baselineSha: BASELINE_SHA, deadlineUtc: DEADLINE_UTC };
  store.createMission(pins);
  const m = store.getMission(pins.id)!;
  store.appendEvent(pins.id, m.seq, 'test.baselined', '{}', { state: 'BASELINED', checkpoint: null });
  return { dir, store, config, pins };
}

function makeClock(startUtcMs = START_MS, stepMs = 60_000) {
  let utc = startUtcMs;
  let mono = 1000;
  return {
    nowMs: () => { const v = utc; utc += stepMs; return v; },
    monotonicMs: () => { const v = mono; mono += stepMs; return v; },
  };
}

const sampleOracle: Invariant = {
  id: 'inv-start-dest',
  statement: 'start from idle must enter active',
  component: 'transitions.core',
  sourceType: 'contract',
  sourceRef: 'README.md#states',
  applicableSha: BASELINE_SHA,
  status: 'approved',
  rationale: 'Authoritative contract for transition destination.',
};

const sampleHypothesis: Hypothesis = {
  id: 'hyp-start-dest',
  role: 'black-red',
  sessionId: 'br-sess-001',
  component: 'transitions.core',
  expected: 'state becomes active',
  oracleInvariantId: sampleOracle.id,
  experimentSpec: {
    schemaVersion: 1,
    states: ['idle', 'active', 'broken'],
    initialState: 'idle',
    transitions: [{ trigger: 'start', source: 'idle', dest: 'active' }],
    queued: false,
    modelIds: ['m1'],
    operations: [{ op: 'trigger', model: 'm1', trigger: 'start' }],
  },
  failurePredicate: { opIndex: 0, field: 'state', expectedValue: 'active' },
  estimatedEffort: 1,
  novelty: 2,
  rationale: 'Verify deterministic transition reaches expected destination state.',
};

test('hydrateSchedulerFromLedger restores completed ops, uncertain ops, blocked roles, and budget', t => {
  const { store, config, pins } = setupLedger(t);
  let m = store.getMission(pins.id)!;
  store.appendEvent(pins.id, m.seq, 'mission.task-completed', JSON.stringify({ operationId: 'op-done' }), m);
  m = store.getMission(pins.id)!;
  store.appendEvent(pins.id, m.seq, 'mission.task-uncertain', JSON.stringify({ operationId: 'op-unknown' }), m);
  m = store.getMission(pins.id)!;
  store.appendEvent(pins.id, m.seq, 'mission.degraded', JSON.stringify({
    reason: 'http-401-credential-correction-required',
    affectedRoles: ['scout'],
    blockRoles: true,
  }), m);
  store.reserveInferenceAttempt(pins.id, 'att-1', 100, {
    requestsPerMinute: 10, tokensPerMinute: 1000, requestsPerDay: 10,
  }, START_MS, 2);

  const hydrated = hydrateSchedulerFromLedger(store, pins.id, config);
  assert.equal(hydrated.remainingRequests, 3);
  assert.equal(hydrated.degraded, true);
  assert.equal(hydrated.isRoleBlocked('scout'), true);
  assert.equal(hydrated.hasCompletedOperation('op-done'), true);
  assert.equal(hydrated.hasUncertainOperation('op-unknown'), true);
  assert.throws(() => hydrated.enqueue({
    id: 'replay-done',
    operationId: 'op-done',
    kind: 'deterministic-verification',
    requiresAi: false,
    estimatedDurationMs: 1_000,
    novel: false,
    priority: { impact: 1, evidenceConfidence: 1, novelty: 0, riskRelevance: 1, estimatedEffort: 0, repeatPenalty: 0, rationale: 'test' },
  }));
  assert.throws(() => hydrated.enqueue({
    id: 'replay-unknown',
    operationId: 'op-unknown',
    kind: 'repair',
    requiresAi: true,
    estimatedDurationMs: 1_000,
    novel: false,
    priority: { impact: 1, evidenceConfidence: 1, novelty: 0, riskRelevance: 1, estimatedEffort: 0, repeatPenalty: 0, rationale: 'test' },
  }));
});

test('Omega scheduled coordinator wires memory invalidation, simulated discovery, heartbeats, and clean completion', async t => {
  const { store, config, pins } = setupLedger(t, { dataClassification: 'synthetic' });
  const memory: MemorySnapshot = {
    schemaVersion: 1,
    invariants: [
      sampleOracle,
      { ...sampleOracle, id: 'inv-stale-old-sha', applicableSha: OTHER_SHA },
    ],
    knownFindingFingerprints: ['fp-already-known'],
    rejectedPaths: [{ fingerprint: 'fp-rejected', reason: 'scope', baselineSha: BASELINE_SHA, missionId: 'prev-m' }],
  };
  const executed: string[] = [];
  const res = await runScheduledMissionWorkflow(store, pins, config, {
    origin: 'simulated',
    memory,
    clock: makeClock(),
    resources: () => HEALTHY_RESOURCES,
    readiness: {
      baselineVerified: true,
      scoutMcpVerified: true,
      providerAvailable: true,
      roleIsolationVerified: true,
      judgeGateVerified: true,
      restartDrillPassedSeparately: false,
      morningVerdictVerified: true,
      unresolvedOperations: 0,
      providerBudgetOverrun: false,
      paidInr: 0,
      freeDiskBytes: DEFAULT_RESOURCE_LIMITS.minFreeDiskBytes + 1,
      missionStorageBytes: 0,
      plannedDurationMs: MIN_QUALIFYING_UNATTENDED_MS,
      finalizationReserveMs: FINALIZATION_RESERVE_MS,
      unapprovedFallbackEnabled: false,
    },
    requireOvernightReadiness: true,
    tasks: [
      {
        id: 't-mem-skip',
        kind: 'discovery',
        requiresAi: false,
        estimatedDurationMs: 1_000,
        novel: false,
        findingFingerprint: 'fp-already-known',
        priority: { impact: 2, evidenceConfidence: 2, novelty: 0, riskRelevance: 2, estimatedEffort: 1, repeatPenalty: 0, rationale: 'dup' },
        execute: async () => { executed.push('t-mem-skip'); return { status: 'completed' }; },
      },
      {
        id: 't-blackbox-sim',
        kind: 'discovery',
        requiresAi: false,
        estimatedDurationMs: 2_000,
        novel: true,
        priority: { impact: 3, evidenceConfidence: 2, novelty: 2, riskRelevance: 2, estimatedEffort: 1, repeatPenalty: 0, rationale: 'p0' },
        blackBox: { hypothesis: sampleHypothesis, simulatedFault: 'wrong-destination', seed: 7 },
      },
      {
        id: 't-verify',
        kind: 'deterministic-verification',
        requiresAi: false,
        estimatedDurationMs: 1_000,
        novel: false,
        priority: { impact: 2, evidenceConfidence: 3, novelty: 0, riskRelevance: 2, estimatedEffort: 0, repeatPenalty: 0, rationale: 'verify' },
        execute: async () => { executed.push('t-verify'); return { status: 'completed' }; },
      },
    ],
  });

  assert.equal(res.terminalState, 'COMPLETED');
  assert.equal(res.origin, 'simulated');
  assert.deepEqual(res.memorySkippedTaskIds, ['t-mem-skip']);
  assert.deepEqual(executed, ['t-verify']);
  assert.deepEqual(res.memorySummary, {
    activeInvariants: 1,
    staleInvariants: 1,
    knownFingerprints: 1,
    rejectedPaths: 1,
  });
  assert.equal(res.findings.length, 1);
  assert.equal(res.findings[0].classification, 'verified');
  assert.ok(res.findings[0].uncertainty.includes('simulated P0 runner'));
  assert.ok(res.unattendedInterval.longestContinuousMs > 0);
  assert.equal(res.unattendedInterval.neverSummedDisconnectedRuns, true);
  assert.equal(res.unattendedInterval.excludedDrillHeartbeats, 0);

  // Attempting to run again on terminal mission is rejected.
  await assert.rejects(() => runScheduledMissionWorkflow(store, pins, config, {
    origin: 'simulated', clock: makeClock(), tasks: [], resources: () => HEALTHY_RESOURCES,
  }));
});

test('Omega degraded mode runs only deterministic non-AI work, blocks AI retries on auth/uncertain, and finalizes PARTIAL', async t => {
  const { store, config, pins } = setupLedger(t);
  const ran: string[] = [];
  const res = await runScheduledMissionWorkflow(store, pins, config, {
    origin: 'live',
    clock: makeClock(),
    resources: () => HEALTHY_RESOURCES,
    tasks: [
      {
        id: 't-ai-auth-fail',
        operationId: 'op-ai-1',
        role: 'blue',
        kind: 'repair',
        requiresAi: true,
        estimatedDurationMs: 2_000,
        estimatedRequests: 1,
        novel: false,
        priority: { impact: 3, evidenceConfidence: 3, novelty: 0, riskRelevance: 3, estimatedEffort: 0, repeatPenalty: 0, rationale: 'repair' },
        execute: async () => {
          ran.push('t-ai-auth-fail');
          return {
            status: 'provider-failure',
            httpStatus: 401,
            operationOutcome: 'auth-failure',
            affectedRoles: ['blue'],
          };
        },
      },
      {
        id: 't-ai-blocked-role',
        operationId: 'op-ai-2',
        role: 'blue',
        kind: 'challenge',
        requiresAi: true,
        estimatedDurationMs: 1_000,
        estimatedRequests: 1,
        novel: false,
        priority: { impact: 3, evidenceConfidence: 2, novelty: 0, riskRelevance: 2, estimatedEffort: 0, repeatPenalty: 0, rationale: 'challenge' },
        execute: async () => { ran.push('t-ai-blocked-role'); return { status: 'completed' }; },
      },
      {
        id: 't-det-ok',
        operationId: 'op-det-1',
        kind: 'deterministic-verification',
        requiresAi: false,
        estimatedDurationMs: 1_000,
        novel: false,
        priority: { impact: 1, evidenceConfidence: 2, novelty: 0, riskRelevance: 1, estimatedEffort: 0, repeatPenalty: 0, rationale: 'det' },
        execute: async ctx => {
          assert.equal(ctx.mode, 'degraded-deterministic');
          ran.push('t-det-ok');
          return { status: 'completed' };
        },
      },
    ],
  });

  assert.equal(res.terminalState, 'PARTIAL');
  assert.deepEqual(ran, ['t-ai-auth-fail', 't-det-ok']);
  assert.equal(res.degradedIntervals.length, 1);
  assert.equal(res.providerFailureDecisions.length, 1);
  assert.equal(res.providerFailureDecisions[0].providerRetriesDisabled, true);
  assert.equal(res.providerFailureDecisions[0].unapprovedFallbackPermitted, false);
  assert.equal(res.providerFailureDecisions[0].blockRole, true);
  assert.equal(res.deferReason, 'role-blocked');
  assert.ok(res.completedOperationIds.includes('op-det-1'));
  assert.equal(res.completedOperationIds.includes('op-ai-2'), false);
});

test('Omega live black-box discovery enforces S03 isolation and invokes Docker runner without model calls', async t => {
  const { dir, store, config, pins } = setupLedger(t);
  const brRoot = join(dir, 'black-red');
  mkdirSync(brRoot, { mode: 0o700 });
  const dockerCalls: string[] = [];
  const mockDocker: BlackBoxDockerExec = async (cmd) => {
    dockerCalls.push(cmd);
    if (cmd === 'start') {
      return {
        ok: true, exitCode: 0, exitSignal: null, timedOut: false, aborted: false,
        stdout: {
          bytes: Buffer.from(JSON.stringify({
            schemaVersion: 1,
            observations: [{
              index: 0, op: 'trigger', model: 'm1', returned: true, state: 'active',
              trace: ['before:start', 'after:start'], exceptionCategory: 'none',
            }],
          })),
          truncated: false,
        },
        stderr: { bytes: Buffer.alloc(0), truncated: false },
      };
    }
    return {
      ok: true, exitCode: 0, exitSignal: null, timedOut: false, aborted: false,
      stdout: { bytes: Buffer.alloc(0), truncated: false },
      stderr: { bytes: Buffer.alloc(0), truncated: false },
    };
  };

  const res = await runScheduledMissionWorkflow(store, pins, config, {
    origin: 'live',
    clock: makeClock(),
    resources: () => HEALTHY_RESOURCES,
    blackRedIsolation: {
      blackRedRoot: brRoot,
      protectedPaths: [config.targetRoot],
      imageId: IMAGE_ID,
      docker: mockDocker,
    },
    tasks: [{
      id: 't-live-br',
      operationId: 'op-live-br',
      kind: 'discovery',
      requiresAi: false,
      estimatedDurationMs: 2_000,
      novel: true,
      priority: { impact: 2, evidenceConfidence: 2, novelty: 2, riskRelevance: 2, estimatedEffort: 1, repeatPenalty: 0, rationale: 'live-br' },
      blackBox: { hypothesis: sampleHypothesis, oracle: sampleOracle, seed: 10 },
    }],
  });

  assert.equal(res.terminalState, 'COMPLETED');
  assert.deepEqual(dockerCalls, ['create', 'start', 'kill', 'rm', 'create', 'start', 'kill', 'rm']);
  assert.equal(res.findings.length, 1);
  assert.equal(res.findings[0].classification, 'rejected'); // oracle held both runs!
  assert.ok(!res.findings[0].uncertainty.includes('simulated'));

  // Forbidden MCP file in black-red root fails closed on a fresh mission.
  const second = setupLedger(t);
  const badBr = join(second.dir, 'br-bad');
  mkdirSync(badBr, { mode: 0o700 });
  writeFileSync(join(badBr, 'sonar-mcp.toml'), '', { mode: 0o600 });
  await assert.rejects(() => runScheduledMissionWorkflow(second.store, second.pins, second.config, {
    origin: 'live',
    // The fixture deadline is a fixed instant: without the injected clock this call depends on wall-clock time.
    clock: makeClock(),
    resources: () => HEALTHY_RESOURCES,
    blackRedIsolation: {
      blackRedRoot: badBr,
      protectedPaths: [second.config.targetRoot],
      imageId: IMAGE_ID,
      docker: mockDocker,
    },
    tasks: [{
      id: 't-live-br-bad',
      kind: 'discovery',
      requiresAi: false,
      estimatedDurationMs: 2_000,
      novel: true,
      priority: { impact: 2, evidenceConfidence: 2, novelty: 2, riskRelevance: 2, estimatedEffort: 1, repeatPenalty: 0, rationale: 'bad' },
      blackBox: { hypothesis: sampleHypothesis, oracle: sampleOracle, seed: 10 },
    }],
  }), /Forbidden entry in black-red role root/u);
});

test('Omega overnight readiness gate fails closed when required and blocks synthetic-as-live', async t => {
  const { store, config, pins } = setupLedger(t);
  const res = await runScheduledMissionWorkflow(store, pins, config, {
    origin: 'live',
    clock: makeClock(),
    resources: () => HEALTHY_RESOURCES,
    requireOvernightReadiness: true,
    readiness: {
      baselineVerified: true,
      scoutMcpVerified: false, // blocker!
      providerAvailable: false, // blocker!
      roleIsolationVerified: true,
      judgeGateVerified: true,
      restartDrillPassedSeparately: false,
      morningVerdictVerified: true,
      unresolvedOperations: 0,
      providerBudgetOverrun: false,
      paidInr: 0,
      freeDiskBytes: DEFAULT_RESOURCE_LIMITS.minFreeDiskBytes + 1,
      missionStorageBytes: 0,
      plannedDurationMs: MIN_QUALIFYING_UNATTENDED_MS,
      finalizationReserveMs: FINALIZATION_RESERVE_MS,
      unapprovedFallbackEnabled: false,
    },
    tasks: [],
  });
  assert.equal(res.terminalState, 'FAILED');
  assert.equal(res.finalizeReason, 'overnight-readiness-blocked');
  assert.equal(res.readiness?.ready, false);
  assert.ok(res.readiness?.blockers.includes('scout-mcp-unverified'));

  const synth = setupLedger(t, { dataClassification: 'synthetic' });
  await assert.rejects(() => runScheduledMissionWorkflow(synth.store, synth.pins, synth.config, {
    origin: 'live', tasks: [], resources: () => HEALTHY_RESOURCES,
  }), /Synthetic mission config cannot run with live origin/u);
});

test('Omega human stop and non-replay across restart preserve exact durable state', async t => {
  const { store, config, pins } = setupLedger(t);
  const controller = new AbortController();
  controller.abort();
  const stopped = await runScheduledMissionWorkflow(store, pins, config, {
    origin: 'live',
    signal: controller.signal,
    clock: makeClock(),
    isManualRestartDrill: true,
    resources: () => HEALTHY_RESOURCES,
    tasks: [{
      id: 't-never',
      operationId: 'op-never',
      kind: 'deterministic-verification',
      requiresAi: false,
      estimatedDurationMs: 1_000,
      novel: false,
      priority: { impact: 1, evidenceConfidence: 1, novelty: 0, riskRelevance: 1, estimatedEffort: 0, repeatPenalty: 0, rationale: 'stop' },
    }],
  });
  assert.equal(stopped.terminalState, 'STOPPED');
  assert.equal(stopped.finalizeReason, 'human-stop');
  assert.ok(stopped.unattendedInterval.excludedDrillHeartbeats >= 1);
  assert.equal(stopped.unattendedInterval.longestContinuousMs, 0);

  // Separate mission: record completed operation, then run coordinator and confirm it is NOT replayed.
  const second = setupLedger(t);
  const m = second.store.getMission(second.pins.id)!;
  second.store.appendEvent(second.pins.id, m.seq, 'mission.task-completed', JSON.stringify({ operationId: 'op-prior' }), m);
  let replayed = false;
  const resumed = await runScheduledMissionWorkflow(second.store, second.pins, second.config, {
    origin: 'live',
    clock: makeClock(),
    resources: () => HEALTHY_RESOURCES,
    tasks: [
      {
        id: 't-prior',
        operationId: 'op-prior',
        kind: 'deterministic-verification',
        requiresAi: false,
        estimatedDurationMs: 1_000,
        novel: false,
        priority: { impact: 1, evidenceConfidence: 1, novelty: 0, riskRelevance: 1, estimatedEffort: 0, repeatPenalty: 0, rationale: 'skip' },
        execute: async () => { replayed = true; return { status: 'completed' }; },
      },
      {
        id: 't-next',
        operationId: 'op-next',
        kind: 'deterministic-verification',
        requiresAi: false,
        estimatedDurationMs: 1_000,
        novel: false,
        priority: { impact: 1, evidenceConfidence: 1, novelty: 0, riskRelevance: 1, estimatedEffort: 0, repeatPenalty: 0, rationale: 'next' },
      },
    ],
  });
  assert.equal(replayed, false);
  assert.deepEqual(resumed.skippedCompletedTaskIds, ['t-prior']);
  assert.ok(resumed.completedOperationIds.includes('op-next'));
  assert.equal(resumed.terminalState, 'COMPLETED');
});

test('P0-F: scheduled workflows run with the Omega tool journal explicitly off and emit no journal warning', async () => {
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(!omegaWarnings.includes('OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT'), omegaWarnings.join(','));
});
