import type { MissionState } from '../ledger/store.js';

export const ADAPTIVE_ALLOCATION_MINUTES = Object.freeze({
  baseline: 20,
  knownInvestigation: 100,
  behavioralDiscovery: 100,
  repairRegression: 105,
  challengeVerification: 80,
  finalization: 15,
});

export const FINALIZATION_RESERVE_MS = 15 * 60_000;
export const MAX_TRANSIENT_RETRIES = 3;
export const MAX_BACKOFF_MS = 120_000;
export const MAX_REPAIR_ATTEMPTS_PER_FINDING = 2;

export interface ResourceLimits {
  readonly maxExperimentContainers: number;
  readonly maxRepairWorkers: number;
  readonly maxCpuPerExperiment: number;
  readonly maxMemoryGiBPerExperiment: number;
  readonly maxPidsPerExperiment: number;
  readonly maxMissionStorageBytes: number;
  readonly minFreeDiskBytes: number;
}

export const DEFAULT_RESOURCE_LIMITS: ResourceLimits = Object.freeze({
  maxExperimentContainers: 2,
  maxRepairWorkers: 1,
  maxCpuPerExperiment: 2,
  maxMemoryGiBPerExperiment: 2,
  maxPidsPerExperiment: 128,
  maxMissionStorageBytes: 10 * 1024 ** 3,
  minFreeDiskBytes: 20 * 1024 ** 3,
});

export interface ResourceSnapshot {
  readonly activeExperimentContainers: number;
  readonly activeRepairWorkers: number;
  readonly missionStorageBytes: number;
  readonly freeDiskBytes: number;
}

export interface PriorityFactors {
  readonly impact: 0 | 1 | 2 | 3;
  readonly evidenceConfidence: 0 | 1 | 2 | 3;
  readonly novelty: 0 | 1 | 2 | 3;
  readonly riskRelevance: 0 | 1 | 2 | 3;
  readonly estimatedEffort: 0 | 1 | 2 | 3;
  readonly repeatPenalty: 0 | 1 | 2 | 3;
  readonly rationale: string;
}

/** Transparent deterministic score from docs/01-PRD.md:
 * 3*impact + 2*evidenceConfidence + 2*novelty + 2*riskRelevance - 2*estimatedEffort - 3*repeatPenalty */
export function scorePriority(factors: PriorityFactors): number {
  const vals = [
    factors.impact, factors.evidenceConfidence, factors.novelty,
    factors.riskRelevance, factors.estimatedEffort, factors.repeatPenalty,
  ];
  if (vals.some(v => !Number.isInteger(v) || v < 0 || v > 3) || !factors.rationale.trim()) {
    throw new Error('Invalid priority factors.');
  }
  return 3 * factors.impact +
    2 * factors.evidenceConfidence +
    2 * factors.novelty +
    2 * factors.riskRelevance -
    2 * factors.estimatedEffort -
    3 * factors.repeatPenalty;
}

const ALLOWED_TRANSITIONS: Readonly<Record<MissionState, readonly MissionState[]>> = {
  CREATED: ['PREFLIGHT', 'STOPPING', 'FAILED'],
  PREFLIGHT: ['BASELINED', 'DEGRADED', 'STOPPING', 'FAILED'],
  BASELINED: ['DISCOVERING', 'ADJUDICATING', 'REPAIRING', 'DEGRADED', 'REPORTING', 'STOPPING', 'FAILED', 'PARTIAL'],
  DISCOVERING: ['ADJUDICATING', 'REPAIRING', 'DEGRADED', 'REPORTING', 'STOPPING', 'FAILED', 'PARTIAL'],
  ADJUDICATING: ['DISCOVERING', 'REPAIRING', 'DEGRADED', 'REPORTING', 'STOPPING', 'FAILED', 'PARTIAL'],
  REPAIRING: ['CHALLENGING', 'GATING', 'DISCOVERING', 'DEGRADED', 'REPORTING', 'STOPPING', 'FAILED', 'PARTIAL'],
  CHALLENGING: ['GATING', 'REPAIRING', 'DISCOVERING', 'DEGRADED', 'REPORTING', 'STOPPING', 'FAILED', 'PARTIAL'],
  GATING: ['REPORTING', 'DISCOVERING', 'REPAIRING', 'DEGRADED', 'STOPPING', 'FAILED', 'PARTIAL'],
  DEGRADED: ['BASELINED', 'DISCOVERING', 'ADJUDICATING', 'REPAIRING', 'CHALLENGING', 'GATING', 'REPORTING', 'STOPPING', 'FAILED', 'PARTIAL'],
  REPORTING: ['COMPLETED', 'PARTIAL', 'FAILED', 'STOPPED'],
  STOPPING: ['STOPPED', 'PARTIAL', 'FAILED', 'REPORTING'],
  COMPLETED: [],
  PARTIAL: [],
  FAILED: [],
  STOPPED: [],
};

/** Active states that only follow a durable production baseline (docs/04). Worker and
 * repair/Judge dispatch is permitted only here; CREATED, PREFLIGHT, REPORTING, STOPPING
 * and terminal states are refused. Callers still require the baseline proof checkpoint. */
export const M1_WORKER_STATES: ReadonlySet<MissionState> = new Set<MissionState>([
  'BASELINED', 'DISCOVERING', 'ADJUDICATING', 'REPAIRING', 'CHALLENGING', 'GATING', 'DEGRADED',
]);

export function canTransitionMissionState(from: MissionState, to: MissionState): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export interface ProviderFailureInput {
  readonly role: string;
  readonly httpStatus?: number;
  readonly providerStatus?: string; // e.g. 'UNAVAILABLE', 'RESOURCE_EXHAUSTED'
  readonly timedOut?: boolean;
  readonly retryAfterMs?: number;
  readonly transientAttemptsUsed: number;
  readonly remainingBudgetMs: number;
  readonly jitterMs?: number;
  /** Optional mission-level guards; defaults fail closed when provided. */
  readonly remainingRequests?: number;
  readonly providerBudgetOverrun?: boolean;
  readonly roleBlocked?: boolean;
  readonly operationOutcome?: 'definite-transient-failure' | 'uncertain' | 'auth-failure' | 'completed';
}

export interface ProviderFailureDecision {
  readonly classification: 'auth-blocked' | 'transient-unavailable' | 'unknown-fail-closed';
  readonly retryable: boolean;
  readonly blockRole: boolean;
  readonly enterDegraded: boolean;
  readonly nextRetryDelayMs: number | null;
  readonly unapprovedFallbackPermitted: false;
  readonly providerRetriesDisabled: true;
  readonly reason: string;
}

/** Classify provider/MCP failures per F04/F05 v2.3 without weakening retry or provider controls.
 * Provider-level retries stay disabled; scheduler never replays blocked, overrun, exhausted,
 * completed, or uncertain operations. */
export function classifyProviderFailure(input: ProviderFailureInput): ProviderFailureDecision {
  const {
    httpStatus, providerStatus, timedOut, retryAfterMs, transientAttemptsUsed,
    remainingBudgetMs, jitterMs = 0, remainingRequests, providerBudgetOverrun,
    roleBlocked, operationOutcome,
  } = input;
  const usableBudget = remainingBudgetMs - FINALIZATION_RESERVE_MS;
  if (roleBlocked === true) {
    return Object.freeze({
      classification: 'auth-blocked',
      retryable: false,
      blockRole: true,
      enterDegraded: true,
      nextRetryDelayMs: null,
      unapprovedFallbackPermitted: false,
      providerRetriesDisabled: true,
      reason: 'role-already-blocked',
    });
  }
  if (providerBudgetOverrun === true) {
    return Object.freeze({
      classification: 'unknown-fail-closed',
      retryable: false,
      blockRole: true,
      enterDegraded: true,
      nextRetryDelayMs: null,
      unapprovedFallbackPermitted: false,
      providerRetriesDisabled: true,
      reason: 'provider-budget-overrun',
    });
  }
  if (remainingRequests !== undefined && (!Number.isSafeInteger(remainingRequests) || remainingRequests <= 0)) {
    return Object.freeze({
      classification: 'transient-unavailable',
      retryable: false,
      blockRole: true,
      enterDegraded: true,
      nextRetryDelayMs: null,
      unapprovedFallbackPermitted: false,
      providerRetriesDisabled: true,
      reason: 'mission-request-budget-exhausted',
    });
  }
  if (operationOutcome === 'uncertain') {
    return Object.freeze({
      classification: 'unknown-fail-closed',
      retryable: false,
      blockRole: true,
      enterDegraded: true,
      nextRetryDelayMs: null,
      unapprovedFallbackPermitted: false,
      providerRetriesDisabled: true,
      reason: 'uncertain-operation-requires-reconciliation',
    });
  }
  if (operationOutcome === 'completed') {
    return Object.freeze({
      classification: 'unknown-fail-closed',
      retryable: false,
      blockRole: false,
      enterDegraded: false,
      nextRetryDelayMs: null,
      unapprovedFallbackPermitted: false,
      providerRetriesDisabled: true,
      reason: 'completed-operation-not-replayable',
    });
  }
  if (httpStatus === 401 || httpStatus === 403 || operationOutcome === 'auth-failure') {
    return Object.freeze({
      classification: 'auth-blocked',
      retryable: false,
      blockRole: true,
      enterDegraded: true,
      nextRetryDelayMs: null,
      unapprovedFallbackPermitted: false,
      providerRetriesDisabled: true,
      reason: httpStatus === 401 || httpStatus === 403
        ? `http-${httpStatus}-credential-correction-required`
        : 'auth-failure-credential-correction-required',
    });
  }
  const isTransient = httpStatus === 429 ||
    (httpStatus !== undefined && httpStatus >= 500 && httpStatus <= 599) ||
    providerStatus === 'UNAVAILABLE' ||
    providerStatus === 'RESOURCE_EXHAUSTED' ||
    timedOut === true;
  if (isTransient) {
    const canRetry = transientAttemptsUsed < MAX_TRANSIENT_RETRIES && usableBudget > 0;
    if (!canRetry) {
      return Object.freeze({
        classification: 'transient-unavailable',
        retryable: false,
        blockRole: true,
        enterDegraded: true,
        nextRetryDelayMs: null,
        unapprovedFallbackPermitted: false,
        providerRetriesDisabled: true,
        reason: transientAttemptsUsed >= MAX_TRANSIENT_RETRIES ? 'transient-retry-limit-reached' : 'insufficient-deadline-for-retry',
      });
    }
    const baseDelay = Math.min(MAX_BACKOFF_MS, 5_000 * (2 ** transientAttemptsUsed));
    const safeJitter = Math.max(0, Math.min(1_000, Math.floor(jitterMs)));
    const requestedDelay = retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs >= 0
      ? Math.min(MAX_BACKOFF_MS, Math.max(baseDelay, Math.ceil(retryAfterMs)))
      : Math.min(MAX_BACKOFF_MS, baseDelay + safeJitter);
    if (requestedDelay >= usableBudget) {
      return Object.freeze({
        classification: 'transient-unavailable',
        retryable: false,
        blockRole: true,
        enterDegraded: true,
        nextRetryDelayMs: null,
        unapprovedFallbackPermitted: false,
        providerRetriesDisabled: true,
        reason: 'retry-exceeds-finalization-reserve',
      });
    }
    return Object.freeze({
      classification: 'transient-unavailable',
      retryable: true,
      blockRole: false,
      enterDegraded: true,
      nextRetryDelayMs: requestedDelay,
      unapprovedFallbackPermitted: false,
      providerRetriesDisabled: true,
      reason: providerStatus ? `provider-${providerStatus.toLowerCase()}` : (timedOut ? 'provider-timeout' : `http-${httpStatus}`),
    });
  }
  return Object.freeze({
    classification: 'unknown-fail-closed',
    retryable: false,
    blockRole: true,
    enterDegraded: true,
    nextRetryDelayMs: null,
    unapprovedFallbackPermitted: false,
    providerRetriesDisabled: true,
    reason: 'unknown-provider-error-fail-closed',
  });
}

export type SchedulableTaskKind =
  | 'discovery'
  | 'adjudication'
  | 'repair'
  | 'challenge'
  | 'deterministic-verification'
  | 'reconciliation'
  | 'report';

export interface SchedulableTask {
  readonly id: string;
  readonly kind: SchedulableTaskKind;
  readonly requiresAi: boolean;
  readonly estimatedDurationMs: number;
  readonly novel: boolean;
  readonly priority: PriorityFactors;
  readonly findingId?: string;
  readonly role?: string;
  readonly operationId?: string;
  readonly operationState?: 'fresh' | 'uncertain' | 'completed';
  readonly estimatedRequests?: number;
}

export interface DegradedInterval {
  readonly startUtc: string;
  readonly endUtc: string | null;
  readonly reason: string;
  readonly affectedRoles: readonly string[];
}

export type DispatchDecision =
  | { readonly action: 'dispatch'; readonly task: SchedulableTask; readonly mode: 'normal' | 'degraded-deterministic' }
  | {
    readonly action: 'defer';
    readonly reason:
      | 'provider-unavailable'
      | 'paid-budget-blocked'
      | 'request-budget-exhausted'
      | 'role-blocked'
      | 'uncertain-operation'
      | 'resource-limit'
      | 'queue-empty'
      | 'repair-serialized';
  }
  | { readonly action: 'finalize'; readonly reason: 'finalization-reserve' | 'human-stop' | 'disk-limit' };

/** Deterministic M4 mission scheduler enforcing priority, novel reserve, resource admission,
 * 15-minute finalization reserve, serialized repairs, non-replay of blocked/uncertain operations,
 * mission request budget, and degraded mode for provider unavailability. */
export class MissionScheduler {
  readonly #queue = new Map<string, SchedulableTask>();
  readonly #repairAttempts = new Map<string, number>();
  readonly #blockedRoles = new Set<string>();
  readonly #uncertainOperations = new Set<string>();
  readonly #completedOperations = new Set<string>();
  readonly #degradedIntervals: DegradedInterval[] = [];
  readonly #novelReserveRatio: number;
  readonly #limits: ResourceLimits;
  readonly #deadlineMs: number;
  #state: MissionState = 'BASELINED';
  #degraded = false;
  #paidBudgetBlocked = false;
  #providerBudgetOverrun = false;
  #remainingRequests: number | null = null;
  #stopRequested = false;
  #dispatchedCount = 0;
  #novelDispatchedCount = 0;

  constructor(options: {
    readonly deadlineMs: number;
    readonly novelReserveRatio?: number;
    readonly limits?: ResourceLimits;
    readonly remainingRequests?: number;
  }) {
    const ratio = options.novelReserveRatio ?? 0.25;
    if (!Number.isFinite(options.deadlineMs) || ratio < 0 || ratio > 1) {
      throw new Error('Invalid scheduler options.');
    }
    if (options.remainingRequests !== undefined && (!Number.isSafeInteger(options.remainingRequests) || options.remainingRequests < 0)) {
      throw new Error('Invalid remaining request budget.');
    }
    this.#deadlineMs = options.deadlineMs;
    this.#novelReserveRatio = ratio;
    this.#limits = options.limits ?? DEFAULT_RESOURCE_LIMITS;
    this.#remainingRequests = options.remainingRequests ?? null;
  }

  get state(): MissionState { return this.#state; }
  get degraded(): boolean { return this.#degraded; }
  get degradedIntervals(): readonly DegradedInterval[] { return Object.freeze([...this.#degradedIntervals]); }
  get queueSize(): number { return this.#queue.size; }
  get remainingRequests(): number | null { return this.#remainingRequests; }
  get providerBudgetOverrun(): boolean { return this.#providerBudgetOverrun; }
  get blockedRoles(): readonly string[] { return Object.freeze([...this.#blockedRoles]); }
  get completedOperationIds(): readonly string[] { return Object.freeze([...this.#completedOperations]); }
  get uncertainOperationIds(): readonly string[] { return Object.freeze([...this.#uncertainOperations]); }
  isRoleBlocked(role: string): boolean { return this.#blockedRoles.has(role); }
  hasCompletedOperation(operationId: string): boolean { return this.#completedOperations.has(operationId); }
  hasUncertainOperation(operationId: string): boolean { return this.#uncertainOperations.has(operationId); }

  enqueue(task: SchedulableTask): void {
    if (this.#queue.has(task.id)) throw new Error(`Duplicate task ID: ${task.id}`);
    if (task.operationState === 'completed' || (task.operationId && this.#completedOperations.has(task.operationId))) {
      throw new Error(`Completed operation ${task.operationId ?? task.id} cannot be replayed.`);
    }
    if (task.operationState === 'uncertain' || (task.operationId && this.#uncertainOperations.has(task.operationId))) {
      throw new Error(`Uncertain operation ${task.operationId ?? task.id} requires reconciliation before retry.`);
    }
    if (task.estimatedRequests !== undefined && (!Number.isSafeInteger(task.estimatedRequests) || task.estimatedRequests < 0)) {
      throw new Error('Invalid task request estimate.');
    }
    scorePriority(task.priority);
    if (task.kind === 'repair' && task.findingId) {
      const used = this.#repairAttempts.get(task.findingId) ?? 0;
      if (used >= MAX_REPAIR_ATTEMPTS_PER_FINDING) {
        throw new Error(`Repair attempt ceiling reached for finding ${task.findingId}.`);
      }
    }
    this.#queue.set(task.id, task);
  }

  enterDegraded(nowUtc: string, reason: string, affectedRoles: readonly string[], blockRoles = false): void {
    if (!this.#degraded) {
      this.#degraded = true;
      if (canTransitionMissionState(this.#state, 'DEGRADED')) this.#state = 'DEGRADED';
      this.#degradedIntervals.push({ startUtc: nowUtc, endUtc: null, reason, affectedRoles: Object.freeze([...affectedRoles]) });
    }
    if (blockRoles) {
      for (const role of affectedRoles) this.#blockedRoles.add(role);
    }
  }

  exitDegraded(nowUtc: string, resumeState: MissionState = 'DISCOVERING'): void {
    if (!this.#degraded) return;
    this.#degraded = false;
    const last = this.#degradedIntervals[this.#degradedIntervals.length - 1];
    if (last && last.endUtc === null) {
      this.#degradedIntervals[this.#degradedIntervals.length - 1] = { ...last, endUtc: nowUtc };
    }
    if (canTransitionMissionState(this.#state, resumeState)) this.#state = resumeState;
  }

  setPaidBudgetBlocked(blocked: boolean): void {
    this.#paidBudgetBlocked = blocked;
  }

  recordProviderOverrun(): void {
    this.#providerBudgetOverrun = true;
  }

  setRemainingRequests(count: number): void {
    if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid remaining request budget.');
    this.#remainingRequests = count;
  }

  markOperationUncertain(operationId: string): void {
    this.#uncertainOperations.add(operationId);
  }

  markOperationCompleted(operationId: string): void {
    this.#uncertainOperations.delete(operationId);
    this.#completedOperations.add(operationId);
  }

  requestHumanStop(): void {
    this.#stopRequested = true;
    if (canTransitionMissionState(this.#state, 'STOPPING')) this.#state = 'STOPPING';
  }

  nextDispatch(nowMs: number, resources: ResourceSnapshot): DispatchDecision {
    if (this.#stopRequested) {
      return { action: 'finalize', reason: 'human-stop' };
    }
    if (resources.freeDiskBytes < this.#limits.minFreeDiskBytes ||
        resources.missionStorageBytes > this.#limits.maxMissionStorageBytes) {
      return { action: 'finalize', reason: 'disk-limit' };
    }
    const usableMs = this.#deadlineMs - nowMs - FINALIZATION_RESERVE_MS;
    if (usableMs <= 0) {
      return { action: 'finalize', reason: 'finalization-reserve' };
    }
    const all = [...this.#queue.values()];
    if (all.length === 0) {
      return { action: 'defer', reason: 'queue-empty' };
    }

    const requestBudgetExhausted = this.#remainingRequests !== null && this.#remainingRequests <= 0;
    const aiBlocked = this.#degraded || this.#paidBudgetBlocked || this.#providerBudgetOverrun || requestBudgetExhausted;
    const eligible = all.filter(task => {
      if (task.operationState === 'uncertain' || task.operationState === 'completed') return false;
      if (task.operationId && (this.#uncertainOperations.has(task.operationId) || this.#completedOperations.has(task.operationId))) return false;
      if (task.role && this.#blockedRoles.has(task.role)) return false;
      if (aiBlocked && task.requiresAi) return false;
      if (task.requiresAi && this.#remainingRequests !== null) {
        const needed = task.estimatedRequests ?? 1;
        if (needed > this.#remainingRequests) return false;
      }
      if (task.estimatedDurationMs > usableMs) return false;
      if (task.kind === 'repair') {
        if (resources.activeRepairWorkers >= this.#limits.maxRepairWorkers) return false;
        if (task.findingId && (this.#repairAttempts.get(task.findingId) ?? 0) >= MAX_REPAIR_ATTEMPTS_PER_FINDING) return false;
      }
      if (task.kind === 'discovery' || task.kind === 'adjudication' || task.kind === 'deterministic-verification') {
        if (resources.activeExperimentContainers >= this.#limits.maxExperimentContainers) return false;
      }
      return true;
    });

    if (eligible.length === 0) {
      if (all.some(t => t.operationState === 'uncertain' || (t.operationId && this.#uncertainOperations.has(t.operationId)))) {
        return { action: 'defer', reason: 'uncertain-operation' };
      }
      if (all.some(t => t.role && this.#blockedRoles.has(t.role))) {
        return { action: 'defer', reason: 'role-blocked' };
      }
      if ((this.#providerBudgetOverrun || requestBudgetExhausted) && all.some(t => t.requiresAi)) {
        return { action: 'defer', reason: 'request-budget-exhausted' };
      }
      if (aiBlocked && all.some(t => t.requiresAi)) {
        return { action: 'defer', reason: this.#paidBudgetBlocked ? 'paid-budget-blocked' : 'provider-unavailable' };
      }
      if (all.some(t => t.requiresAi) && this.#remainingRequests !== null) {
        return { action: 'defer', reason: 'request-budget-exhausted' };
      }
      if (all.every(t => t.estimatedDurationMs > usableMs)) {
        return { action: 'finalize', reason: 'finalization-reserve' };
      }
      if (all.some(t => t.kind === 'repair') && resources.activeRepairWorkers >= this.#limits.maxRepairWorkers) {
        return { action: 'defer', reason: 'repair-serialized' };
      }
      return { action: 'defer', reason: 'resource-limit' };
    }

    const sortByScore = (items: SchedulableTask[]) => items.sort((a, b) =>
      scorePriority(b.priority) - scorePriority(a.priority) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    // Novel exploration reserve: prefer novel task when ratio lags (never idle waiting).
    const needNovel = this.#dispatchedCount > 0 &&
      (this.#novelDispatchedCount / this.#dispatchedCount) < this.#novelReserveRatio;
    const novelCandidates = sortByScore(eligible.filter(t => t.novel));
    const chosen = (needNovel && novelCandidates.length > 0 ? novelCandidates : sortByScore(eligible))[0];

    this.#queue.delete(chosen.id);
    this.#dispatchedCount++;
    if (chosen.novel) this.#novelDispatchedCount++;
    if (chosen.requiresAi && this.#remainingRequests !== null) {
      this.#remainingRequests = Math.max(0, this.#remainingRequests - (chosen.estimatedRequests ?? 1));
    }
    if (chosen.kind === 'repair' && chosen.findingId) {
      this.#repairAttempts.set(chosen.findingId, (this.#repairAttempts.get(chosen.findingId) ?? 0) + 1);
    }
    return {
      action: 'dispatch',
      task: chosen,
      mode: this.#degraded ? 'degraded-deterministic' : 'normal',
    };
  }
}
