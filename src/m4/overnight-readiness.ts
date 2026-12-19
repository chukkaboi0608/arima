import { DEFAULT_RESOURCE_LIMITS, FINALIZATION_RESERVE_MS } from './scheduler.js';

export const MIN_QUALIFYING_UNATTENDED_MS = 6 * 3_600_000;
export const TARGET_UNATTENDED_MS = 7 * 3_600_000;

export interface OvernightReadinessInput {
  /** Pre-launch infrastructure: exact pinned target SHA + clean Docker baseline pytest run. */
  readonly baselineVerified: boolean;
  /** Pre-launch infrastructure: required Sonar MCP registration, mutation denial, and live handshake/read capability
   * (NOT the future overnight mission's own new Scout receipt). */
  readonly scoutMcpVerified: boolean;
  /** Pre-launch infrastructure: separately authorized minimal live provider-availability probe passed. */
  readonly providerAvailable: boolean;
  /** Pre-launch infrastructure: S03 role isolation validated (Scout, model role, Black Red). */
  readonly roleIsolationVerified: boolean;
  /** Pre-launch infrastructure: fail-closed Judge/gate verifier, green submission main, and fresh target base scan
   * (NOT the future overnight mission's exact candidate PR gate, which is an outcome). */
  readonly judgeGateVerified: boolean;
  /** Separate H04 deliverable (clean-clone kill/resume drill); warning only, never blocks H03 launch. */
  readonly restartDrillPassedSeparately: boolean;
  /** Pre-launch infrastructure: deterministic offline report renderer/verifier validated
   * (NOT the future overnight mission's final generated report bundle). */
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

export interface OvernightReadinessPrerequisiteClasses {
  readonly infrastructurePreLaunch: readonly string[];
  readonly policyBudgetResources: readonly string[];
  readonly futureMissionOutcomesNotBlockingLaunch: readonly string[];
}

export const OVERNIGHT_PREREQUISITE_CLASSES: OvernightReadinessPrerequisiteClasses = Object.freeze({
  infrastructurePreLaunch: Object.freeze([
    'baselineVerified',
    'scoutMcpVerified',
    'providerAvailable',
    'roleIsolationVerified',
    'judgeGateVerified (verifier + submission main + fresh target base scan)',
    'morningVerdictVerified (offline deterministic renderer/verifier capability)',
  ]),
  policyBudgetResources: Object.freeze([
    'unresolvedOperations === 0',
    'providerBudgetOverrun === false',
    'paidInr === 0',
    'unapprovedFallbackEnabled === false',
    'freeDiskBytes >= 20 GiB',
    'missionStorageBytes <= 10 GiB',
    'plannedDurationMs >= 6h',
    'finalizationReserveMs >= 15m',
  ]),
  futureMissionOutcomesNotBlockingLaunch: Object.freeze([
    'exact candidate PR Sonar gate for newly generated patches',
    'final overnight mission Morning Verdict bundle',
    'continuous >= 6h useful unattended interval (H03)',
    'separate clean-clone manual restart drill (H04)',
  ]),
});

export interface OvernightReadinessReport {
  readonly ready: boolean;
  readonly blockers: readonly string[];
  readonly warnings: readonly string[];
  readonly prerequisiteClasses: OvernightReadinessPrerequisiteClasses;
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
    prerequisiteClasses: OVERNIGHT_PREREQUISITE_CLASSES,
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

/** Durable autonomous engineering activity (excludes heartbeats, memory skips, and drills). */
export interface UsefulActivityRecord {
  readonly utcMs: number;
  readonly kind: string;
  readonly operationId?: string;
}

export interface UnattendedIntervalSummary {
  readonly longestContinuousMs: number;
  readonly longestStartUtc: string | null;
  readonly longestEndUtc: string | null;
  readonly usefulActivityCount: number;
  readonly maxActivityGapMs: number | null;
  readonly disqualificationReason: 'insufficient-heartbeats' | 'duration-below-6h' | 'no-useful-autonomous-activity' | null;
  readonly qualifiesSixHours: boolean;
  readonly reachesSevenHourTarget: boolean;
  readonly segmentCount: number;
  readonly brokenByInterventions: number;
  readonly excludedDrillHeartbeats: number;
  readonly neverSummedDisconnectedRuns: true;
}

/** Measure the single longest continuous unattended interval per H03 / N01.
 * Human interventions and gaps > maxGapMs break the interval.
 * Separate manual restart drill (H04) heartbeats are excluded and runs are never summed.
 * Qualification strictly requires useful autonomous activity inside the winning segment —
 * elapsed time and heartbeat generation alone NEVER qualify. */
export function summarizeUnattendedInterval(
  heartbeats: readonly HeartbeatRecord[],
  interventions: readonly InterventionRecord[],
  maxGapMs = 5 * 60_000,
  activity: readonly UsefulActivityRecord[] = [],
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
      usefulActivityCount: 0,
      maxActivityGapMs: null,
      disqualificationReason: 'insufficient-heartbeats',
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

  const startMs = bestStart ? (bestStart as HeartbeatRecord).utcMs : null;
  const endMs = bestEnd ? (bestEnd as HeartbeatRecord).utcMs : null;
  const segmentActivity = startMs !== null && endMs !== null
    ? activity
      .filter(a => Number.isFinite(a.utcMs) && a.utcMs >= startMs && a.utcMs <= endMs)
      .slice()
      .sort((a, b) => a.utcMs - b.utcMs)
    : [];
  let maxActivityGapMs: number | null = null;
  if (startMs !== null && endMs !== null) {
    if (segmentActivity.length === 0) {
      maxActivityGapMs = bestMs;
    } else {
      let maxGap = segmentActivity[0].utcMs - startMs;
      for (let i = 1; i < segmentActivity.length; i++) {
        maxGap = Math.max(maxGap, segmentActivity[i].utcMs - segmentActivity[i - 1].utcMs);
      }
      maxGap = Math.max(maxGap, endMs - segmentActivity[segmentActivity.length - 1].utcMs);
      maxActivityGapMs = Math.max(0, maxGap);
    }
  }

  const usefulActivityCount = segmentActivity.length;
  const hasUsefulActivity = usefulActivityCount > 0;
  const disqualificationReason = bestMs < MIN_QUALIFYING_UNATTENDED_MS
    ? 'duration-below-6h'
    : (!hasUsefulActivity ? 'no-useful-autonomous-activity' : null);

  return Object.freeze({
    longestContinuousMs: bestMs,
    longestStartUtc: startMs !== null ? new Date(startMs).toISOString() : null,
    longestEndUtc: endMs !== null ? new Date(endMs).toISOString() : null,
    usefulActivityCount,
    maxActivityGapMs,
    disqualificationReason,
    qualifiesSixHours: bestMs >= MIN_QUALIFYING_UNATTENDED_MS && hasUsefulActivity,
    reachesSevenHourTarget: bestMs >= TARGET_UNATTENDED_MS && hasUsefulActivity,
    segmentCount,
    brokenByInterventions,
    excludedDrillHeartbeats,
    neverSummedDisconnectedRuns: true,
  });
}
