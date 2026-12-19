import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  evaluateOvernightReadiness,
  MIN_QUALIFYING_UNATTENDED_MS,
  summarizeUnattendedInterval,
  TARGET_UNATTENDED_MS,
  type HeartbeatRecord,
} from '../src/m4/overnight-readiness.js';
import { DEFAULT_RESOURCE_LIMITS, FINALIZATION_RESERVE_MS } from '../src/m4/scheduler.js';

function makeHeartbeats(startUtcMs: number, count: number, stepMs = 60_000, drill = false): HeartbeatRecord[] {
  return Array.from({ length: count }, (_, i) => ({
    utcMs: startUtcMs + i * stepMs,
    monotonicMs: i * stepMs,
    ...(drill ? { isManualRestartDrill: true } : {}),
  }));
}

test('overnight readiness blocks launch when provider unavailable or prerequisites missing', () => {
  const blocked = evaluateOvernightReadiness({
    baselineVerified: true,
    scoutMcpVerified: false,
    providerAvailable: false,
    roleIsolationVerified: false,
    judgeGateVerified: false,
    restartDrillPassedSeparately: false,
    morningVerdictVerified: true,
    unresolvedOperations: 0,
    providerBudgetOverrun: false,
    paidInr: 0,
    freeDiskBytes: DEFAULT_RESOURCE_LIMITS.minFreeDiskBytes,
    missionStorageBytes: 1024,
    plannedDurationMs: TARGET_UNATTENDED_MS,
    finalizationReserveMs: FINALIZATION_RESERVE_MS,
    unapprovedFallbackEnabled: false,
  });
  assert.equal(blocked.ready, false);
  assert.ok(blocked.blockers.includes('provider-unavailable'));
  assert.ok(blocked.blockers.includes('scout-mcp-unverified'));
  assert.ok(blocked.blockers.includes('role-isolation-unverified'));
  assert.ok(blocked.blockers.includes('judge-exact-gate-unverified'));
  assert.ok(blocked.warnings.includes('separate-clean-clone-restart-drill-still-required-for-h04'));

  const ready = evaluateOvernightReadiness({
    baselineVerified: true,
    scoutMcpVerified: true,
    providerAvailable: true,
    roleIsolationVerified: true,
    judgeGateVerified: true,
    restartDrillPassedSeparately: true,
    morningVerdictVerified: true,
    unresolvedOperations: 0,
    providerBudgetOverrun: false,
    paidInr: 0,
    freeDiskBytes: DEFAULT_RESOURCE_LIMITS.minFreeDiskBytes,
    missionStorageBytes: 1024,
    plannedDurationMs: TARGET_UNATTENDED_MS,
    finalizationReserveMs: FINALIZATION_RESERVE_MS,
    unapprovedFallbackEnabled: false,
  });
  assert.equal(ready.ready, true);
  assert.deepEqual(ready.blockers, []);
});

test('unattended interval rejects summing disconnected runs and excludes manual restart drill (H03/H04)', () => {
  const t0 = Date.parse('2026-12-20T00:00:00Z');
  // Two 4-hour segments separated by a manual intervention -> must NOT sum to 8h!
  const seg1 = makeHeartbeats(t0, 241, 60_000);
  const seg2 = makeHeartbeats(t0 + 4 * 3_600_000 + 600_000, 241, 60_000).map(h => ({
    ...h,
    monotonicMs: h.monotonicMs + 4 * 3_600_000 + 600_000,
  }));
  const drill = makeHeartbeats(t0 + 10 * 3_600_000, 60, 60_000, true);
  const split = summarizeUnattendedInterval([...seg1, ...seg2, ...drill], [
    { utcMs: t0 + 4 * 3_600_000 + 300_000, reason: 'human-intervention' },
  ]);
  assert.equal(split.longestContinuousMs, 4 * 3_600_000);
  assert.equal(split.qualifiesSixHours, false);
  assert.equal(split.brokenByInterventions, 1);
  assert.equal(split.excludedDrillHeartbeats, 60);
  assert.equal(split.neverSummedDisconnectedRuns, true);

  // Single continuous 6h interval with zero useful activity must NOT qualify (heartbeats alone are insufficient)
  const sixHoursNoActivity = summarizeUnattendedInterval(makeHeartbeats(t0, 361, 60_000), []);
  assert.equal(sixHoursNoActivity.longestContinuousMs, MIN_QUALIFYING_UNATTENDED_MS);
  assert.equal(sixHoursNoActivity.usefulActivityCount, 0);
  assert.equal(sixHoursNoActivity.qualifiesSixHours, false);
  assert.equal(sixHoursNoActivity.reachesSevenHourTarget, false);
  assert.equal(sixHoursNoActivity.disqualificationReason, 'no-useful-autonomous-activity');

  // Single continuous 6h interval WITH useful autonomous activity qualifies; 7h meets target
  const sixHours = summarizeUnattendedInterval(
    makeHeartbeats(t0, 361, 60_000),
    [],
    5 * 60_000,
    [{ utcMs: t0 + 30 * 60_000, kind: 'mission.task-completed', operationId: 'op-1' }],
  );
  assert.equal(sixHours.longestContinuousMs, MIN_QUALIFYING_UNATTENDED_MS);
  assert.equal(sixHours.usefulActivityCount, 1);
  assert.equal(sixHours.disqualificationReason, null);
  assert.equal(sixHours.qualifiesSixHours, true);
  assert.equal(sixHours.reachesSevenHourTarget, false);

  const sevenHours = summarizeUnattendedInterval(
    makeHeartbeats(t0, 421, 60_000),
    [],
    5 * 60_000,
    [{ utcMs: t0 + 30 * 60_000, kind: 'mission.discovery-adjudicated', operationId: 'op-2' }],
  );
  assert.equal(sevenHours.longestContinuousMs, TARGET_UNATTENDED_MS);
  assert.equal(sevenHours.usefulActivityCount, 1);
  assert.equal(sevenHours.disqualificationReason, null);
  assert.equal(sevenHours.qualifiesSixHours, true);
  assert.equal(sevenHours.reachesSevenHourTarget, true);
});
