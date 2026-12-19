import { DEFAULT_RESOURCE_LIMITS, FINALIZATION_RESERVE_MS } from './scheduler.js';

export const MIN_QUALIFYING_UNATTENDED_MS = 6 * 3_600_000;
export const TARGET_UNATTENDED_MS = 7 * 3_600_000;

export interface OvernightReadinessInput {
  readonly baselineVerified: boolean;
  readonly scoutMcpVerified: boolean;
  readonly providerAvailable: boolean;
  readonly roleIsolationVerified: boolean;
  readonly judgeGateVerified: boolean;
  readonly restartDrillPassedSeparately: boolean;
  readonly morningVerdictVerified: boolean;
  readonly unresolvedOperations: number;
  readonly providerBudgetOverrun: boolean;
  readonly paidInr: number;
  readonly freeDiskBytes: number;
  readonly missionStorageBytes: number;
  readonly plannedDurationMs: number;
  readonly finalizationReserveMs: number;
  readonly unapprovedFallbackEnabled: boolean;
}

export interface OvernightReadinessReport {
  readonly ready: boolean;
  readonly blockers: readonly string[];
  readonly warnings: readonly string[];
}

/** Deterministic gate checking whether a qualifying 7h unattended mission (H03 / N01) may launch. */
export function evaluateOvernightReadiness(input: OvernightReadinessInput): OvernightReadinessReport {
  const blockers: string[] = [];
  const warnings: string[] = [];
  if (!input.baselineVerified) blockers.push('baseline-unverified');
  if (!input.scoutMcpVerified) blockers.push('scout-mcp-unverified');
  if (!input.providerAvailable) blockers.push('provider-unavailable');
  if (!input.roleIsolationVerified) blockers.push('role-isolation-unverified');
  if (!input.judgeGateVerified) blockers.push('judge-exact-gate-unverified');
  if (!input.morningVerdictVerified) blockers.push('morning-verdict-unverified');
  if (input.unresolvedOperations > 0) blockers.push('unresolved-operations-present');
  if (input.providerBudgetOverrun) blockers.push('provider-attempt-overrun-active');
  if (input.paidInr !== 0) blockers.push('nonzero-paid-spend-requires-approval');
  if (input.unapprovedFallbackEnabled) blockers.push('unapproved-provider-fallback-enabled');
  if (input.freeDiskBytes < DEFAULT_RESOURCE_LIMITS.minFreeDiskBytes) blockers.push('disk-free-below-20gib');
  if (input.missionStorageBytes > DEFAULT_RESOURCE_LIMITS.maxMissionStorageBytes) blockers.push('mission-storage-exceeds-10gib');
  if (input.plannedDurationMs < MIN_QUALIFYING_UNATTENDED_MS) blockers.push('planned-duration-below-6h-minimum');
  if (input.finalizationReserveMs < FINALIZATION_RESERVE_MS) blockers.push('finalization-reserve-below-15m');

  if (!input.restartDrillPassedSeparately) warnings.push('separate-clean-clone-restart-drill-still-required-for-h04');
  if (input.plannedDurationMs < TARGET_UNATTENDED_MS) warnings.push('planned-duration-below-7h-target');

  return Object.freeze({
    ready: blockers.length === 0,
    blockers: Object.freeze(blockers),
    warnings: Object.freeze(warnings),
  });
}

export interface HeartbeatRecord {
  readonly utcMs: number;
  readonly monotonicMs: number;
  readonly isManualRestartDrill?: boolean;
}

export interface InterventionRecord {
  readonly utcMs: number;
  readonly reason: string;
}

export interface UnattendedIntervalSummary {
  readonly longestContinuousMs: number;
  readonly longestStartUtc: string | null;
  readonly longestEndUtc: string | null;
  readonly qualifiesSixHours: boolean;
  readonly reachesSevenHourTarget: boolean;
  readonly segmentCount: number;
  readonly brokenByInterventions: number;
  readonly excludedDrillHeartbeats: number;
  readonly neverSummedDisconnectedRuns: true;
}

/** Measure the single longest continuous unattended interval per H03 / N01.
 * Human interventions and gaps > maxGapMs break the interval.
 * Separate manual restart drill (H04) heartbeats are excluded and runs are never summed. */
export function summarizeUnattendedInterval(
  heartbeats: readonly HeartbeatRecord[],
  interventions: readonly InterventionRecord[],
  maxGapMs = 5 * 60_000,
): UnattendedIntervalSummary {
  const excludedDrillHeartbeats = heartbeats.filter(h => h.isManualRestartDrill === true).length;
  const eligible = heartbeats
    .filter(h => h.isManualRestartDrill !== true)
    .slice()
    .sort((a, b) => a.utcMs - b.utcMs || a.monotonicMs - b.monotonicMs);
  if (eligible.length < 2) {
    return Object.freeze({
      longestContinuousMs: 0,
      longestStartUtc: null,
      longestEndUtc: null,
      qualifiesSixHours: false,
      reachesSevenHourTarget: false,
      segmentCount: eligible.length,
      brokenByInterventions: 0,
      excludedDrillHeartbeats,
      neverSummedDisconnectedRuns: true,
    });
  }

  let segStart = eligible[0];
  let segEnd = eligible[0];
  let bestMs = 0;
  let bestStart: HeartbeatRecord | null = null;
  let bestEnd: HeartbeatRecord | null = null;
  let segmentCount = 1;
  let brokenByInterventions = 0;

  const commitSegment = () => {
    const wall = Math.max(0, segEnd.utcMs - segStart.utcMs);
    const mono = Math.max(0, segEnd.monotonicMs - segStart.monotonicMs);
    // Use the conservative minimum of UTC wall-clock and monotonic elapsed time.
    const duration = Math.min(wall, mono);
    if (duration > bestMs) {
      bestMs = duration;
      bestStart = segStart;
      bestEnd = segEnd;
    }
  };

  for (let i = 1; i < eligible.length; i++) {
    const prev = eligible[i - 1];
    const curr = eligible[i];
    const gapUtc = curr.utcMs - prev.utcMs;
    const gapMono = curr.monotonicMs - prev.monotonicMs;
    const interventionBetween = interventions.some(iv => iv.utcMs > prev.utcMs && iv.utcMs <= curr.utcMs);
    if (interventionBetween) brokenByInterventions++;
    if (interventionBetween || gapUtc < 0 || gapMono < 0 || gapUtc > maxGapMs || gapMono > maxGapMs) {
      commitSegment();
      segStart = curr;
      segEnd = curr;
      segmentCount++;
    } else {
      segEnd = curr;
    }
  }
  commitSegment();

  return Object.freeze({
    longestContinuousMs: bestMs,
    longestStartUtc: bestStart ? new Date((bestStart as HeartbeatRecord).utcMs).toISOString() : null,
    longestEndUtc: bestEnd ? new Date((bestEnd as HeartbeatRecord).utcMs).toISOString() : null,
    qualifiesSixHours: bestMs >= MIN_QUALIFYING_UNATTENDED_MS,
    reachesSevenHourTarget: bestMs >= TARGET_UNATTENDED_MS,
    segmentCount,
    brokenByInterventions,
    excludedDrillHeartbeats,
    neverSummedDisconnectedRuns: true,
  });
}
