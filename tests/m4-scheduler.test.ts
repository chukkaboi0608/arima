import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadMemoryForBaseline } from '../src/m4/memory.js';
import {
  ADAPTIVE_ALLOCATION_MINUTES,
  canTransitionMissionState,
  classifyProviderFailure,
  DEFAULT_RESOURCE_LIMITS,
  FINALIZATION_RESERVE_MS,
  MissionScheduler,
  scorePriority,
  type PriorityFactors,
} from '../src/m4/scheduler.js';

const basePriority: PriorityFactors = {
  impact: 2,
  evidenceConfidence: 2,
  novelty: 1,
  riskRelevance: 2,
  estimatedEffort: 1,
  repeatPenalty: 0,
  rationale: 'Balanced test task.',
};

const healthyResources = {
  activeExperimentContainers: 0,
  activeRepairWorkers: 0,
  missionStorageBytes: 100 * 1024 * 1024,
  freeDiskBytes: 50 * 1024 ** 3,
};

test('priority formula, adaptive 7h allocation, and state transitions match specification', () => {
  assert.equal(scorePriority(basePriority), 3 * 2 + 2 * 2 + 2 * 1 + 2 * 2 - 2 * 1 - 3 * 0);
  assert.throws(() => scorePriority({ ...basePriority, impact: 4 as 3 }));
  assert.throws(() => scorePriority({ ...basePriority, rationale: '  ' }));

  const totalMinutes = Object.values(ADAPTIVE_ALLOCATION_MINUTES).reduce((a, b) => a + b, 0);
  assert.equal(totalMinutes, 420); // 7 hours
  assert.equal(ADAPTIVE_ALLOCATION_MINUTES.finalization, 15);

  assert.equal(canTransitionMissionState('CREATED', 'PREFLIGHT'), true);
  assert.equal(canTransitionMissionState('BASELINED', 'DEGRADED'), true);
  assert.equal(canTransitionMissionState('DEGRADED', 'REPORTING'), true);
  assert.equal(canTransitionMissionState('COMPLETED', 'RUNNING' as 'PREFLIGHT'), false);
  assert.equal(canTransitionMissionState('COMPLETED', 'REPAIRING'), false);
});

test('provider failure classification enforces F04/F05 v2.3 without weakening controls', () => {
  // 401/403 block immediately with zero retries
  for (const status of [401, 403]) {
    const res = classifyProviderFailure({ role: 'scout', httpStatus: status, transientAttemptsUsed: 0, remainingBudgetMs: 3_600_000 });
    assert.equal(res.classification, 'auth-blocked');
    assert.equal(res.retryable, false);
    assert.equal(res.blockRole, true);
    assert.equal(res.nextRetryDelayMs, null);
    assert.equal(res.unapprovedFallbackPermitted, false);
  }

  // Google UNAVAILABLE enters degraded with bounded backoff, capped at 120s
  const unavailable = classifyProviderFailure({
    role: 'scout',
    providerStatus: 'UNAVAILABLE',
    transientAttemptsUsed: 0,
    remainingBudgetMs: 3_600_000,
    jitterMs: 250,
  });
  assert.equal(unavailable.classification, 'transient-unavailable');
  assert.equal(unavailable.retryable, true);
  assert.equal(unavailable.enterDegraded, true);
  assert.equal(unavailable.unapprovedFallbackPermitted, false);
  assert.equal(unavailable.nextRetryDelayMs, 5_250);

  // Honor retry-after, cap at 120s
  const retryAfter = classifyProviderFailure({
    role: 'scout',
    httpStatus: 429,
    retryAfterMs: 300_000,
    transientAttemptsUsed: 1,
    remainingBudgetMs: 3_600_000,
  });
  assert.equal(retryAfter.nextRetryDelayMs, 120_000);

  // Exhausted transient retries (3) stop retrying
  const exhausted = classifyProviderFailure({
    role: 'scout',
    providerStatus: 'UNAVAILABLE',
    transientAttemptsUsed: 3,
    remainingBudgetMs: 3_600_000,
  });
  assert.equal(exhausted.retryable, false);
  assert.equal(exhausted.blockRole, true);

  // Never retry past the 15-minute finalization reserve
  const nearDeadline = classifyProviderFailure({
    role: 'scout',
    providerStatus: 'UNAVAILABLE',
    transientAttemptsUsed: 0,
    remainingBudgetMs: FINALIZATION_RESERVE_MS + 1_000,
  });
  assert.equal(nearDeadline.retryable, false);
  assert.equal(nearDeadline.reason, 'retry-exceeds-finalization-reserve');

  // Unknown error fails closed
  const unknown = classifyProviderFailure({ role: 'scout', transientAttemptsUsed: 0, remainingBudgetMs: 3_600_000 });
  assert.equal(unknown.classification, 'unknown-fail-closed');
  assert.equal(unknown.retryable, false);
  assert.equal(unknown.blockRole, true);
});

test('scheduler enforces degraded mode, resource limits, serialized repairs, 15m reserve, and human stop', () => {
  const now = 1_000_000;
  const scheduler = new MissionScheduler({ deadlineMs: now + 2 * 3_600_000 });

  scheduler.enqueue({
    id: 'ai-high',
    kind: 'discovery',
    requiresAi: true,
    estimatedDurationMs: 60_000,
    novel: false,
    priority: { ...basePriority, impact: 3, evidenceConfidence: 3 },
  });
  scheduler.enqueue({
    id: 'det-report',
    kind: 'deterministic-verification',
    requiresAi: false,
    estimatedDurationMs: 30_000,
    novel: false,
    priority: { ...basePriority, impact: 1 },
  });

  // In degraded mode (provider UNAVAILABLE), AI task is skipped and deterministic task runs!
  scheduler.enterDegraded('2026-12-19T10:00:00Z', 'provider-unavailable', ['scout'], false);
  assert.equal(scheduler.state, 'DEGRADED');
  const d1 = scheduler.nextDispatch(now, healthyResources);
  assert.equal(d1.action, 'dispatch');
  assert.equal(d1.task.id, 'det-report');
  assert.equal(d1.mode, 'degraded-deterministic');

  // With only AI work remaining while degraded, scheduler defers instead of calling provider.
  const d2 = scheduler.nextDispatch(now, healthyResources);
  assert.deepEqual(d2, { action: 'defer', reason: 'provider-unavailable' });

  // Recovering from degraded closes the interval with UTC end timestamp
  scheduler.exitDegraded('2026-12-19T10:05:00Z', 'DISCOVERING');
  assert.equal(scheduler.degradedIntervals.length, 1);
  assert.equal(scheduler.degradedIntervals[0].endUtc, '2026-12-19T10:05:00Z');
  const d3 = scheduler.nextDispatch(now, healthyResources);
  assert.equal(d3.action, 'dispatch');
  assert.equal(d3.task.id, 'ai-high');

  // Serialized repair & disk floor
  scheduler.enqueue({
    id: 'repair-1',
    kind: 'repair',
    requiresAi: true,
    estimatedDurationMs: 60_000,
    novel: false,
    priority: basePriority,
    findingId: 'finding-1',
  });
  assert.deepEqual(
    scheduler.nextDispatch(now, { ...healthyResources, activeRepairWorkers: 1 }),
    { action: 'defer', reason: 'repair-serialized' },
  );
  assert.deepEqual(
    scheduler.nextDispatch(now, { ...healthyResources, freeDiskBytes: DEFAULT_RESOURCE_LIMITS.minFreeDiskBytes - 1 }),
    { action: 'finalize', reason: 'disk-limit' },
  );
  // 15-minute finalization reserve (N11)
  assert.deepEqual(
    scheduler.nextDispatch(now + 2 * 3_600_000 - FINALIZATION_RESERVE_MS, healthyResources),
    { action: 'finalize', reason: 'finalization-reserve' },
  );
  // Human stop (F18)
  scheduler.requestHumanStop();
  assert.equal(scheduler.state, 'STOPPING');
  assert.deepEqual(scheduler.nextDispatch(now, healthyResources), { action: 'finalize', reason: 'human-stop' });
});

test('cross-run memory invalidates stale invariants and exposes prior fingerprints (P10/T14)', () => {
  const oldSha = '1'.repeat(40);
  const newSha = '2'.repeat(40);
  const loaded = loadMemoryForBaseline({
    schemaVersion: 1,
    invariants: [
      {
        id: 'inv-old',
        statement: 'Old baseline invariant',
        component: 'core',
        sourceType: 'contract',
        sourceRef: 'README.md',
        applicableSha: oldSha,
        status: 'approved',
        rationale: 'Valid on old SHA.',
      },
      {
        id: 'inv-current',
        statement: 'Current baseline invariant',
        component: 'core',
        sourceType: 'contract',
        sourceRef: 'README.md',
        applicableSha: newSha,
        status: 'approved',
        rationale: 'Valid on new SHA.',
      },
    ],
    knownFindingFingerprints: ['fp-known'],
    rejectedPaths: [
      { fingerprint: 'fp-old-reject', reason: 'not-reproducible', baselineSha: oldSha, missionId: 'm1' },
      { fingerprint: 'fp-new-reject', reason: 'not-reproducible', baselineSha: newSha, missionId: 'm2' },
    ],
  }, newSha);

  assert.equal(loaded.activeInvariants.length, 1);
  assert.equal(loaded.activeInvariants[0].id, 'inv-current');
  assert.equal(loaded.staleInvariants.length, 1);
  assert.equal(loaded.staleInvariants[0].id, 'inv-old');
  assert.equal(loaded.staleInvariants[0].status, 'stale');
  assert.equal(loaded.knownFindingFingerprints.has('fp-known'), true);
  assert.equal(loaded.rejectedPathFingerprints.has('fp-new-reject'), true);
  assert.equal(loaded.rejectedPathFingerprints.has('fp-old-reject'), false);
});
