import { createHash } from 'node:crypto';
import { createOmega, defineWorkflow, tool, toolStep, type AgentWorkflowCheckpoint, type JsonValue, type OmegaDurableTaskJournalStore } from '@future-agi/omega-core';
import { decideTaskRecovery, runTaskStep } from './omega-durable.js';
import {
  eventsOfKinds, type LedgerStore, type Mission, type MissionPins, type MissionState, type OperationIntent, type OperationIntentDescriptor,
} from '../ledger/store.js';
import { baselinePins, isBaselineSha } from '../contracts/baseline-pins.js';
import { runAuthorizedBlackBoxExperiment, type BlackBoxDockerExec } from '../local/production-m3-runner.js';
import {
  adjudicateHypothesis, correlateAndDeduplicate, countDiscoveryOutcomes, discoveryOutcome, DISCOVERY_OUTCOMES,
  type DiscoveryOutcome,
} from '../m3/adjudication.js';
import { runSimulatedBlackBoxExperiment, type SimulatedFault } from '../m3/black-box-runner.js';
import type { ExperimentResult, Finding, Hypothesis, Invariant } from '../m3/contracts.js';
import { recoverDiscovery } from '../m3/recovered-finding.js';
import { loadMemoryForBaseline, type MemorySnapshot } from '../m4/memory.js';
import {
  evaluateOvernightReadiness,
  summarizeUnattendedInterval,
  type HeartbeatRecord,
  type InterventionRecord,
  type OvernightReadinessInput,
  type OvernightReadinessReport,
  type UnattendedIntervalSummary,
  type UsefulActivityRecord,
} from '../m4/overnight-readiness.js';
import { hydrateSchedulerFromLedger, type SchedulerMissionConfig } from '../m4/production-gate.js';
import {
  canTransitionMissionState,
  M1_WORKER_STATES,
  classifyProviderFailure,
  MAX_TRANSIENT_RETRIES,
  type DegradedInterval,
  type ProviderFailureDecision,
  type ProviderFailureInput,
  type ResourceLimits,
  type ResourceSnapshot,
  type SchedulableTask,
} from '../m4/scheduler.js';

const states = ['CREATED', 'PREFLIGHT', 'BASELINED'] as const;
const nodes = ['preflight', 'baseline'] as const;
// The SDK wraps the mission steps in input and final nodes that do not advance ledger state.
const checkpointNodes = ['input', ...nodes, 'final'] as const;
const checkpointStages = [0, 0, 1, 2, 2] as const;
const checkpointEvent = 'workflow.checkpointed';

export type ProductionBaselineProvenance = Readonly<{
  imageId: string;
  baseImageId: string;
  sourceTreeDigest: string;
  sourceArchiveSha256: string;
  wheelManifestDigest: string;
  wheelArchiveSha256: string;
  containerId: string;
  testsSkipped: number;
}>;

export type BaselineProof = {
  readonly baselineSha: string;
  readonly evidenceSha256: string;
  readonly brokerSucceeded: boolean;
  readonly exitCode: number;
  readonly testsPassed: number;
  readonly testsFailed: number;
  readonly timedOut: boolean;
  readonly oom: boolean;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  readonly provenance?: ProductionBaselineProvenance;
};

export type ProductionBaselineProof = BaselineProof & { readonly provenance: ProductionBaselineProvenance };

/** Available only while the trusted baseline callback is running. Writes commit synchronously. */
export interface BaselineJournal {
  recordIntent(operation: OperationIntent, descriptor: OperationIntentDescriptor): void;
  /** The baseline adapter must verify the reference before recording it. */
  recordResult(id: string, verifiedReference: string): void;
}

type BaselineStep<Output> = (journal: BaselineJournal) => Promise<Output>;

type MissionSteps = {
  preflight: () => Promise<void>;
  afterPreflightCheckpoint?: () => void | Promise<void>;
} & (
  { requireBaselineProof: true; requireProductionProof: true; baseline: BaselineStep<ProductionBaselineProof> } |
  { requireBaselineProof: true; requireProductionProof?: false; baseline: BaselineStep<BaselineProof> } |
  { requireBaselineProof?: false; requireProductionProof?: false; baseline: BaselineStep<void> }
);

interface SavedCheckpoint {
  workflowRunId: string;
  checkpoint: AgentWorkflowCheckpoint;
  baselineProof?: BaselineProof;
}

const imageIdPattern = /^sha256:[0-9a-f]{64}(?![\s\S])/;
const digestPattern = /^[0-9a-f]{64}(?![\s\S])/;

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && pattern.test(value);
}

function validateProvenance(value: unknown, baselineSha: string): ProductionBaselineProvenance {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Missing production baseline provenance.');
  }
  const { imageId, baseImageId, sourceTreeDigest, sourceArchiveSha256, wheelManifestDigest, wheelArchiveSha256,
    containerId, testsSkipped } = value as Record<string, unknown>;
  if (!matches(imageId, imageIdPattern) || !matches(baseImageId, imageIdPattern) || imageId === baseImageId ||
      typeof sourceTreeDigest !== 'string' || !isBaselineSha(baselineSha) ||
      sourceTreeDigest !== baselinePins[baselineSha].tree ||
      !matches(sourceArchiveSha256, digestPattern) ||
      !matches(wheelManifestDigest, digestPattern) || !matches(wheelArchiveSha256, digestPattern) ||
      !matches(containerId, digestPattern) || typeof testsSkipped !== 'number' ||
      !Number.isSafeInteger(testsSkipped) || testsSkipped < 0) {
    throw new Error('Invalid production baseline provenance.');
  }
  return Object.freeze({ imageId, baseImageId, sourceTreeDigest, sourceArchiveSha256, wheelManifestDigest,
    wheelArchiveSha256, containerId, testsSkipped });
}

/** Hash trusted broker evidence in a fixed order, retaining the original v1 tuple for fixtures. */
export function hashBaselineEvidence(pins: MissionPins, proof: Omit<BaselineProof, 'evidenceSha256'>): string {
  const { baselineSha, brokerSucceeded, exitCode, testsPassed, testsFailed, timedOut, oom,
    stdoutTruncated, stderrTruncated, provenance } = proof;
  const fields = [provenance === undefined ? 'm1-baseline-evidence-v1' : 'm1-baseline-evidence-v2',
    pins.id, pins.configSha256, baselineSha, pins.deadlineUtc,
    brokerSucceeded, exitCode, testsPassed, testsFailed, timedOut, oom, stdoutTruncated, stderrTruncated];
  if (provenance !== undefined) {
    const { imageId, baseImageId, sourceTreeDigest, sourceArchiveSha256, wheelManifestDigest, wheelArchiveSha256,
      containerId, testsSkipped } = provenance;
    fields.push(imageId, baseImageId, sourceTreeDigest, sourceArchiveSha256, wheelManifestDigest, wheelArchiveSha256,
      containerId, testsSkipped);
  }
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

function validateBaselineProof(pins: MissionPins, value: unknown, requireProductionProof: boolean): BaselineProof {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Missing baseline broker evidence.');
  const { baselineSha, evidenceSha256, brokerSucceeded, exitCode, testsPassed, testsFailed,
    timedOut, oom, stdoutTruncated, stderrTruncated, provenance: rawProvenance } = value as Record<string, unknown>;
  if (baselineSha !== pins.baselineSha || brokerSucceeded !== true || exitCode !== 0 ||
      typeof testsPassed !== 'number' || !Number.isSafeInteger(testsPassed) || testsPassed <= 0 || testsFailed !== 0 ||
      timedOut !== false || oom !== false || stdoutTruncated !== false || stderrTruncated !== false) {
    throw new Error('Unsuccessful or incomplete baseline broker evidence.');
  }
  const provenance = rawProvenance !== undefined || requireProductionProof
    ? validateProvenance(rawProvenance, pins.baselineSha) : undefined;
  // Project only validated, bounded scalars. Nothing else from the callback reaches the SDK or ledger.
  const report = { brokerSucceeded, exitCode, testsPassed, testsFailed, timedOut, oom, stdoutTruncated, stderrTruncated,
    ...(provenance === undefined ? {} : { provenance }) };
  if (evidenceSha256 !== hashBaselineEvidence(pins, { baselineSha, ...report })) {
    throw new Error('Invalid baseline evidence digest.');
  }
  return Object.freeze({ baselineSha, evidenceSha256, ...report });
}

function invalidCheckpoint(): never {
  throw new Error('Invalid Omega checkpoint.');
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalidCheckpoint();
  return value as Record<string, unknown>;
}

function checkpointStage(value: unknown): number {
  const { graphFingerprint, completedNodeIds } = record(value);
  if (typeof graphFingerprint !== 'string' || !graphFingerprint.trim() ||
      !Array.isArray(completedNodeIds) || completedNodeIds.length > checkpointNodes.length ||
      !checkpointNodes.slice(0, completedNodeIds.length).every((id, index) => completedNodeIds[index] === id)) {
    invalidCheckpoint();
  }
  return checkpointStages[completedNodeIds.length];
}

function validRunId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function digest(pins: MissionPins, workflowRunId: string, checkpoint: unknown, resumedFromRunId?: string,
  baselineProof?: BaselineProof): string {
  const fields = [pins, workflowRunId, checkpoint];
  if (resumedFromRunId !== undefined) fields.push(resumedFromRunId);
  if (baselineProof !== undefined) fields.push({ baselineProof });
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

function restore(text: string, pins: MissionPins, expectedStage: number | 'preflight-history', requireBaselineProof: boolean,
  requireProductionProof: boolean): SavedCheckpoint {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    invalidCheckpoint();
  }
  const envelope = record(value);
  if (Object.keys(envelope).some(key => !['workflowRunId', 'resumedFromRunId', 'checkpoint', 'checksum', 'baselineProof'].includes(key))) {
    invalidCheckpoint();
  }
  const { workflowRunId, resumedFromRunId, checkpoint, checksum, baselineProof: storedProof } = envelope;
  const stage = checkpointStage(checkpoint);
  if (expectedStage === 'preflight-history' ? stage > 1 : stage !== expectedStage) invalidCheckpoint();
  let baselineProof: BaselineProof | undefined;
  if (storedProof !== undefined) {
    if (stage !== 2) invalidCheckpoint();
    try {
      baselineProof = validateBaselineProof(pins, storedProof, requireProductionProof);
    } catch {
      invalidCheckpoint();
    }
    if (JSON.stringify(storedProof) !== JSON.stringify(baselineProof)) invalidCheckpoint();
  } else if (stage === 2 && requireBaselineProof) {
    invalidCheckpoint();
  }
  if (!validRunId(workflowRunId) ||
      (resumedFromRunId !== undefined && (!validRunId(resumedFromRunId) || resumedFromRunId === workflowRunId)) ||
      checksum !== digest(pins, workflowRunId, checkpoint, resumedFromRunId, baselineProof)) invalidCheckpoint();
  // The SDK validates the graph against its own fingerprint when resuming.
  return { workflowRunId, checkpoint: checkpoint as AgentWorkflowCheckpoint, baselineProof };
}

/** Validate the bounded M1 checkpoint history without resuming the SDK. A
 * PREFLIGHT recovery must not accept a completed checkpoint or any prior proof. */
export function assertBaselineRecoveryCheckpoint(store: LedgerStore, pins: MissionPins,
  mission: Pick<Mission, 'seq' | 'checkpoint'>): void {
  // Bound validation; a one-shot M1 run has input/preflight checkpoints and
  // at most three intent/result pairs before the baseline proof.
  const events = store.listEvents(pins.id, 0, 16);
  if (mission.checkpoint === null || events.length !== mission.seq || events.some((event, i) => event.seq !== i + 1)) {
    invalidCheckpoint();
  }
  const checkpoints = events.filter(event => event.kind === checkpointEvent);
  if (checkpoints.at(-1)?.payload !== mission.checkpoint) invalidCheckpoint();
  for (const { payload } of checkpoints) {
    if (payload === null) invalidCheckpoint();
    restore(payload, pins, payload === mission.checkpoint ? 1 : 'preflight-history', true, true);
  }
}

/** Gate M1 worker dispatch on the same validated production baseline used by the runtime. */
export function assertM1WorkerMission(store: LedgerStore, pins: MissionPins): void {
  const mission = store.getMission(pins.id);
  if (!mission || mission.configSha256 !== pins.configSha256 || mission.baselineSha !== pins.baselineSha ||
      mission.deadlineUtc !== pins.deadlineUtc) throw new Error('Mission pins do not match the ledger.');
  if (!(Date.parse(pins.deadlineUtc) > Date.now())) throw new Error('Mission deadline has expired.');
  if (!M1_WORKER_STATES.has(mission.state) || !mission.checkpoint || store.listUnresolved(pins.id, '', 1).length) {
    throw new Error('A completed production baseline is required for M1 worker dispatch.');
  }
  restore(mission.checkpoint, pins, 2, true, true);
}

/** Execute one trusted worker callback in Omega, without sending prompts or captures through the SDK. */
export async function runSupervisedM1Worker<T>(execute: (runId: string) => Promise<T>): Promise<T> {
  let runId: string | undefined;
  let invalidRun = false;
  let started = false;
  let completed: { value: T } | undefined;
  let failure: { error: unknown } | undefined;
  const workflow = defineWorkflow({ id: 'm1-sonar-worker', name: 'M1 Sonar worker', steps: [
    toolStep('dispatch', tool({ name: 'dispatch', description: 'Run the supervised read-only Sonar worker.',
      execute: async () => {
        if (invalidRun || started || !runId) throw new Error('Invalid Omega worker dispatch.');
        started = true;
        try { completed = { value: await execute(runId) }; }
        catch (error) { failure = { error }; throw error; }
        return { ok: true };
      },
    }), { arguments: {}, failOnError: true }),
  ] });
  const result = await createOmega({ journal: OMEGA_TOOL_JOURNAL }).runWorkflow(workflow, 'm1-sonar-worker', {
    maxSupersteps: 4, nodeCache: false,
    onEvent: async event => {
      if (event.kind !== checkpointEvent) return;
      const id = event.workflowRunId;
      if (!validRunId(id) || (runId !== undefined && runId !== id)) invalidRun = true;
      else runId = id;
    },
  }).catch(() => { throw failure?.error ?? new Error('Omega worker workflow did not succeed.'); });
  if (failure) throw failure.error;
  if (invalidRun || !completed || result.status !== 'succeeded' || result.id !== runId) {
    throw new Error('Omega worker workflow did not succeed.');
  }
  return completed.value;
}

export type ScheduledTaskOutcome =
  | {
    readonly status: 'completed';
    readonly remoteId?: string;
    /** Validated deterministic black-box discovery tasks produced by this task (Red role output). */
    readonly followUp?: readonly ScheduledMissionTask[];
  }
  | { readonly status: 'uncertain'; readonly reason: string }
  | {
    readonly status: 'provider-failure';
    readonly httpStatus?: number;
    readonly providerStatus?: string;
    readonly timedOut?: boolean;
    readonly retryAfterMs?: number;
    readonly operationOutcome: NonNullable<ProviderFailureInput['operationOutcome']>;
    readonly affectedRoles?: readonly string[];
  };

export interface ScheduledMissionTask extends SchedulableTask {
  /** Local, deterministic, side-effect-free work: an interrupted step is safely re-run. */
  readonly deterministic?: boolean;
  readonly findingFingerprint?: string;
  /** External interrupted steps can be reconciled against ARIMA ledger evidence. */
  readonly reconcileIndeterminate?: () => 'not-started' | 'completed' | 'uncertain';
  readonly blackBox?: Readonly<{
    readonly hypothesis: Hypothesis;
    readonly oracle?: Invariant;
    readonly seed?: number;
    readonly timeoutMs?: number;
    readonly simulatedFault?: SimulatedFault;
  }>;
  readonly execute?: (context: Readonly<{
    readonly mode: 'normal' | 'degraded-deterministic';
    readonly origin: 'live' | 'simulated';
    readonly omegaRunId: string;
    readonly activeInvariants: readonly Invariant[];
    readonly signal?: AbortSignal;
  }>) => Promise<ScheduledTaskOutcome>;
}

export interface ScheduledMissionOptions {
  readonly origin: 'live' | 'simulated';
  readonly tasks: readonly ScheduledMissionTask[];
  /** Lazily planned deterministic work, refilled while fewer than `lowWater` of its tasks are outstanding. */
  readonly exploration?: Readonly<{
    refill: (limit: number) => readonly ScheduledMissionTask[];
    lowWater?: number;
    /** Ordered stages after exploration: called once exploration offers nothing, every exploration task has settled and every
     * task of the previous batch has settled; an empty batch ends the stages. Only repair tasks are accepted, through the
     * same admission path. */
    afterExploration?: () => readonly ScheduledMissionTask[];
  }>;
  /** Adaptive (AI-proposed) investigation, offered only after exploration and every post-exploration stage are done and
   * when none of its own tasks is outstanding. An empty batch ends the stage. */
  readonly adaptive?: Readonly<{ next: () => readonly ScheduledMissionTask[]; obligations?: () => readonly string[] }>;
  /** Opt-in read-only monitoring, started only once normal investigation, exploration and every adaptive
   * stage have cleanly exhausted. Receives the obligations recorded by the investigation and its own
   * defer/stop reason; returns the monitoring stop reason and the obligations to carry into finalization.
   * A non-empty result keeps the mission PARTIAL instead of COMPLETED. */
  readonly nightWatch?: (context: Readonly<{
    readonly priorObligations: readonly string[];
    readonly investigationStopReason: string;
  }>) => Promise<{ reason: string; obligations: readonly string[] }>;
  readonly resources: () => ResourceSnapshot;
  readonly readiness?: OvernightReadinessInput;
  readonly requireOvernightReadiness?: boolean;
  readonly memory?: MemorySnapshot;
  /** Open baseline.image lifetimes the caller holds for discovery. The workflow releases them
   * through releaseHeldImages before any terminal decision; one still open becomes uncertain. */
  readonly heldImageOperationIds?: readonly string[];
  readonly releaseHeldImages?: () => Promise<void>;
  readonly blackRedIsolation?: Readonly<{
    readonly blackRedRoot: string;
    readonly protectedPaths: readonly string[];
    readonly imageId: string;
    readonly docker?: BlackBoxDockerExec;
  }>;
  readonly clock?: Readonly<{
    readonly nowMs: () => number;
    readonly monotonicMs: () => number;
  }>;
  readonly maxGapMs?: number;
  readonly isManualRestartDrill?: boolean;
  readonly novelReserveRatio?: number;
  readonly limits?: ResourceLimits;
  readonly signal?: AbortSignal;
  /** Durable Omega task-step journal; absent preserves ledger-only behavior. */
  readonly taskJournal?: OmegaDurableTaskJournalStore;
  readonly boundaryProbe?: (boundary: 'before-step' | 'after-step' | 'after-adjudication', operationId: string) => void;
}

export interface ScheduledMissionResult {
  readonly missionId: string;
  readonly omegaRunId: string;
  readonly origin: 'live' | 'simulated';
  readonly terminalState: MissionState;
  readonly finalizeReason: string | null;
  readonly deferReason: string | null;
  readonly readiness: OvernightReadinessReport | null;
  readonly memorySummary: {
    readonly activeInvariants: number;
    readonly staleInvariants: number;
    readonly knownFingerprints: number;
    readonly rejectedPaths: number;
  } | null;
  readonly findings: readonly Finding[];
  readonly completedOperationIds: readonly string[];
  readonly uncertainOperationIds: readonly string[];
  readonly skippedCompletedTaskIds: readonly string[];
  readonly memorySkippedTaskIds: readonly string[];
  readonly degradedIntervals: readonly DegradedInterval[];
  readonly providerFailureDecisions: readonly ProviderFailureDecision[];
  readonly unattendedInterval: UnattendedIntervalSummary;
  /** Every adjudication recorded for this mission, across restarts; only `confirmed` is a defect. */
  readonly discoveryOutcomes: Readonly<Record<DiscoveryOutcome, number>>;
  readonly remainingRequests: number | null;
  readonly providerBudgetOverrun: boolean;
}

const TERMINAL_STATES = new Set<MissionState>(['COMPLETED', 'PARTIAL', 'FAILED', 'STOPPED']);

/** Omega's tool journal is off by decision, not by omission (P0-F). ARIMA never resumes an Omega
 * run: every invocation starts a fresh run, and replay safety comes from the ARIMA ledger, where
 * an operation intent without a result is never dispatched again and is reconciled instead. A
 * second durable record of tool outcomes would duplicate that and could disagree with it. */
const OMEGA_TOOL_JOURNAL = false;


const USEFUL_ACTIVITY_EVENT_KINDS = new Set([
  'mission.task-completed',
  'night-watch.complete',
  'mission.discovery-adjudicated',
  'operation-result',
  'm2.scout-admitted',
  'm2.candidate-sealed',
  'm2.verdict',
]);

function collectIntervalRecords(store: LedgerStore, missionId: string): {
  heartbeats: HeartbeatRecord[];
  interventions: InterventionRecord[];
  activity: UsefulActivityRecord[];
  outcomes: DiscoveryOutcome[];
} {
  const heartbeats: HeartbeatRecord[] = [];
  const interventions: InterventionRecord[] = [];
  const activity: UsefulActivityRecord[] = [];
  const outcomes: DiscoveryOutcome[] = [];
  for (const event of eventsOfKinds(store, missionId, ['mission.heartbeat', 'mission.intervention', ...USEFUL_ACTIVITY_EVENT_KINDS])) {
    if (!event.payload) continue;
    let parsed: Record<string, unknown>;
    try {
      const value: unknown = JSON.parse(event.payload);
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      parsed = value as Record<string, unknown>;
    } catch { continue; }
    if (event.kind === 'mission.heartbeat' &&
        typeof parsed.utcMs === 'number' && Number.isFinite(parsed.utcMs) &&
        typeof parsed.monotonicMs === 'number' && Number.isFinite(parsed.monotonicMs)) {
      heartbeats.push({
        utcMs: parsed.utcMs,
        monotonicMs: parsed.monotonicMs,
        ...(parsed.isManualRestartDrill === true ? { isManualRestartDrill: true } : {}),
      });
    } else if (event.kind === 'mission.intervention' &&
        typeof parsed.utcMs === 'number' && Number.isFinite(parsed.utcMs) &&
        typeof parsed.reason === 'string') {
      interventions.push({ utcMs: parsed.utcMs, reason: parsed.reason });
    }
    if (event.kind === 'mission.discovery-adjudicated' && parsed.isManualRestartDrill !== true &&
        DISCOVERY_OUTCOMES.some(outcome => outcome === parsed.outcome)) {
      outcomes.push(parsed.outcome as DiscoveryOutcome);
    }
    if (event.kind === 'mission.heartbeat' || event.kind === 'mission.intervention') continue;
    if (USEFUL_ACTIVITY_EVENT_KINDS.has(event.kind) && parsed.isManualRestartDrill !== true) {
      const utcMs = typeof parsed.utcMs === 'number' && Number.isFinite(parsed.utcMs)
        ? parsed.utcMs
        : Date.parse(event.timestampUtc);
      if (Number.isFinite(utcMs)) {
        const operationId = typeof parsed.operationId === 'string'
          ? parsed.operationId
          : (typeof parsed.id === 'string' ? parsed.id : undefined);
        activity.push({
          utcMs,
          kind: event.kind,
          ...(operationId ? { operationId } : {}),
        });
      }
    }
  }
  return { heartbeats, interventions, activity, outcomes };
}

function targetStateForTask(kind: SchedulableTask['kind'], degraded: boolean): MissionState {
  if (degraded) return 'DEGRADED';
  switch (kind) {
    case 'discovery': return 'DISCOVERING';
    case 'adjudication': return 'ADJUDICATING';
    case 'repair': return 'REPAIRING';
    case 'challenge': return 'CHALLENGING';
    case 'deterministic-verification':
    case 'reconciliation': return 'ADJUDICATING';
    case 'report': return 'REPORTING';
  }
}

/** Run the scheduled M3/M4 mission loop under Omega supervision.
 * Wires hydrateSchedulerFromLedger, MissionScheduler, cross-run memory invalidation,
 * overnight readiness gating, authorized Docker-backed Black Red discovery, durable
 * heartbeats, continuous unattended interval accounting, degraded-mode deterministic
 * execution, and safe finalization directly into the existing Omega coordinator. */
export async function runScheduledMissionWorkflow(
  store: LedgerStore,
  expected: MissionPins,
  config: SchedulerMissionConfig,
  options: ScheduledMissionOptions,
): Promise<ScheduledMissionResult> {
  const { id, configSha256, baselineSha, deadlineUtc } = expected;
  const { origin, signal } = options;
  const nowMs = options.clock?.nowMs ?? (() => Date.now());
  const monotonicMs = options.clock?.monotonicMs ?? (() => Math.floor(performance.now()));

  function requirePinnedMission(): Mission {
    const mission = store.getMission(id);
    if (!mission || mission.configSha256 !== configSha256 || mission.baselineSha !== baselineSha ||
        mission.deadlineUtc !== deadlineUtc) {
      throw new Error('Mission pins do not match the ledger.');
    }
    if (origin === 'live' && config.dataClassification === 'synthetic') {
      throw new Error('Synthetic mission config cannot run with live origin.');
    }
    return mission;
  }

  let current = requirePinnedMission();
  if (current.state === 'CREATED' || current.state === 'PREFLIGHT') {
    throw new Error('Mission has no durable baseline; refusing to schedule.');
  }
  if (TERMINAL_STATES.has(current.state)) {
    throw new Error(`Mission ${id} is already in terminal state ${current.state}.`);
  }

  const held = options.heldImageOperationIds ?? [];
  const openImages = new Set(store.listUnresolved(id, '', 100).filter(op => op.kind === 'baseline.image').map(op => op.id));
  if (held.some(opId => !openImages.has(opId))) throw new Error('Held operation is not an open baseline image lifetime.');
  if (held.length > 0 && typeof options.releaseHeldImages !== 'function') {
    throw new Error('Held image lifetimes require a release callback.');
  }
  const scheduler = hydrateSchedulerFromLedger(store, id, config, {
    ...(options.novelReserveRatio !== undefined ? { novelReserveRatio: options.novelReserveRatio } : {}),
    ...(options.limits ? { limits: options.limits } : {}),
    ...(held.length ? { heldOperationIds: held } : {}),
  });

  function appendEvent(kind: string, payload: unknown, nextState?: MissionState): void {
    current = requirePinnedMission();
    const target = nextState && nextState !== current.state && canTransitionMissionState(current.state, nextState)
      ? nextState
      : current.state;
    const seq = store.appendEvent(id, current.seq, kind, JSON.stringify(payload), {
      state: target,
      checkpoint: current.checkpoint,
    });
    current = { ...current, seq, state: target };
  }

  function emitHeartbeat(nextState?: MissionState): void {
    const utcMs = nowMs();
    const mono = monotonicMs();
    appendEvent('mission.heartbeat', {
      utcMs,
      monotonicMs: mono,
      state: nextState ?? current.state,
      degraded: scheduler.degraded,
      queueSize: scheduler.queueSize,
      remainingRequests: scheduler.remainingRequests,
      origin,
      ...(options.isManualRestartDrill === true ? { isManualRestartDrill: true } : {}),
    }, nextState);
  }

  let omegaRunId: string | undefined;
  let invalidRun = false;
  let outcome: ScheduledMissionResult | undefined;
  let failure: { error: unknown } | undefined;

  const workflow = defineWorkflow({
    id: 'mission-scheduler',
    name: 'Scheduled mission coordinator',
    steps: [
      toolStep('coordinate', tool({
        name: 'coordinate',
        description: 'Execute scheduled discovery, verification, degraded-mode work, and safe finalization.',
        execute: async () => {
          if (invalidRun || !omegaRunId) throw new Error('Invalid Omega mission run ID.');
          try {
            const loadedMemory = options.memory ? loadMemoryForBaseline(options.memory, baselineSha) : undefined;
            const memorySummary = loadedMemory ? {
              activeInvariants: loadedMemory.activeInvariants.length,
              staleInvariants: loadedMemory.staleInvariants.length,
              knownFingerprints: loadedMemory.knownFindingFingerprints.size,
              rejectedPaths: loadedMemory.rejectedPathFingerprints.size,
            } : null;
            if (memorySummary) {
              appendEvent('mission.memory', { ...memorySummary, baselineSha, origin });
            }

            const readinessReport = options.readiness
              ? evaluateOvernightReadiness({
                ...options.readiness,
                unresolvedOperations: Math.max(options.readiness.unresolvedOperations, scheduler.uncertainOperationIds.length),
                providerBudgetOverrun: options.readiness.providerBudgetOverrun || scheduler.providerBudgetOverrun,
              })
              : null;
            if (readinessReport) {
              appendEvent('mission.readiness', { ...readinessReport, origin });
            }

            const resolveOracle = (task: ScheduledMissionTask) => task.blackBox?.oracle ??
              loadedMemory?.activeInvariants.find(inv => inv.id === task.blackBox?.hypothesis.oracleInvariantId);
            // Content-identical rebuilds record their own image ID, so every recorded ID is this mission's pinned image.
            const missionImageIds = new Set<string>();
            for (const event of eventsOfKinds(store, id, ['mission.discovery-image'])) {
              let imageId: unknown;
              try { imageId = (JSON.parse(event.payload ?? 'null') as Record<string, unknown> | null)?.imageId; } catch { imageId = undefined; }
              if (typeof imageId !== 'string' || imageId.length === 0) throw new Error('Invalid persisted discovery image.');
              missionImageIds.add(imageId);
            }
            const adjudicatedByTask = new Map<string, unknown>();
            for (const event of eventsOfKinds(store, id, ['mission.discovery-adjudicated'])) {
              let payload: unknown;
              try { payload = JSON.parse(event.payload ?? 'null'); } catch { throw new Error('Invalid persisted discovery adjudication.'); }
              if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Invalid persisted discovery adjudication.');
              const row = payload as Record<string, unknown>;
              if (typeof row.taskId === 'string') {
                if (adjudicatedByTask.has(row.taskId)) throw new Error('Invalid persisted discovery adjudication.');
                adjudicatedByTask.set(row.taskId, row);
              }
            }
            const taskById = new Map<string, ScheduledMissionTask>();
            const transientAttempts = new Map<string, number>();
            const attempts = new Map<string, number>();
            // Attempt records are the ledger's half of Omega recovery: a damaged one fails closed, never silently resets an epoch.
            for (const event of eventsOfKinds(store, id, ['mission.task-attempt'])) {
              let row: Record<string, unknown> | null = null;
              try {
                const payload: unknown = JSON.parse(event.payload ?? 'null');
                if (payload && typeof payload === 'object' && !Array.isArray(payload)) row = payload as Record<string, unknown>;
              } catch { row = null; }
              const operationId = row?.operationId;
              const attempt = row?.attempt;
              if (!row || typeof operationId !== 'string' || operationId.length === 0 || typeof attempt !== 'number' ||
                  !Number.isSafeInteger(attempt) || attempt !== (attempts.get(operationId) ?? 0) + 1 ||
                  row.epochId !== `${operationId}~${attempt}`) {
                throw new Error('Invalid persisted task attempt.');
              }
              attempts.set(operationId, attempt);
            }
            if (attempts.size > 0 && !options.taskJournal) throw new Error('Mission requires its Omega task journal.');
            const skippedCompletedTaskIds: string[] = [];
            const memorySkippedTaskIds: string[] = [];
            const findingsEntries: { hypothesis: Hypothesis; finding: Finding }[] = [];
            const providerFailureDecisions: ProviderFailureDecision[] = [];

            const finalizeSafely = (
              requestedState: MissionState,
              finalizeReason: string | null,
              deferReason: string | null,
              extraObligations: readonly string[] = [],
            ): ScheduledMissionResult => {
              if (finalizeReason === 'human-stop' && canTransitionMissionState(current.state, 'STOPPING')) {
                emitHeartbeat('STOPPING');
              }
              if (canTransitionMissionState(current.state, 'REPORTING')) {
                emitHeartbeat('REPORTING');
              }
              const terminalState: MissionState = canTransitionMissionState(current.state, requestedState)
                ? requestedState
                : (canTransitionMissionState(current.state, 'PARTIAL') ? 'PARTIAL' : current.state);
              emitHeartbeat(terminalState);
              const { heartbeats, interventions, activity, outcomes } = collectIntervalRecords(store, id);
              const unattendedInterval = summarizeUnattendedInterval(
                heartbeats,
                interventions,
                options.maxGapMs,
                options.isManualRestartDrill === true ? [] : activity,
              );
              const findings = correlateAndDeduplicate(findingsEntries);
              const finalized: ScheduledMissionResult = Object.freeze({
                missionId: id,
                omegaRunId: omegaRunId!,
                origin,
                terminalState,
                finalizeReason,
                deferReason,
                readiness: readinessReport,
                memorySummary,
                findings,
                completedOperationIds: scheduler.completedOperationIds,
                uncertainOperationIds: scheduler.uncertainOperationIds,
                skippedCompletedTaskIds: Object.freeze(skippedCompletedTaskIds),
                memorySkippedTaskIds: Object.freeze(memorySkippedTaskIds),
                degradedIntervals: scheduler.degradedIntervals,
                providerFailureDecisions: Object.freeze(providerFailureDecisions),
                unattendedInterval,
                discoveryOutcomes: countDiscoveryOutcomes(outcomes),
                remainingRequests: scheduler.remainingRequests,
                providerBudgetOverrun: scheduler.providerBudgetOverrun,
              });
              appendEvent('mission.finalized', {
                terminalState,
                finalizeReason,
                deferReason,
                origin,
                completedCount: finalized.completedOperationIds.length,
                uncertainCount: finalized.uncertainOperationIds.length,
                adjudicationCount: outcomes.length,
                discoveryOutcomes: finalized.discoveryOutcomes,
                unattendedInterval,
                providerBudgetOverrun: finalized.providerBudgetOverrun,
                remainingRequests: finalized.remainingRequests,
                ...((unmet => unmet.length > 0 ? { unmetObligations: unmet } : {})(
                  [...(options.adaptive?.obligations?.() ?? []), ...extraObligations])),
              });
              return finalized;
            };

            // Release held image lifetimes before any terminal decision; never hide one that stays open.
            const releaseHeld = async () => {
              if (held.length === 0) return;
              try { await options.releaseHeldImages!(); } catch { /* still-open lifetimes are recorded below */ }
              const open = new Set(store.listUnresolved(id, '', 100).map(op => op.id));
              const unreleased = held.filter(opId => open.has(opId));
              for (const opId of unreleased) scheduler.markOperationUncertain(opId);
              if (unreleased.length) appendEvent('mission.held-resource-unreleased', { operationIds: unreleased, origin });
            };

            emitHeartbeat();

            if (options.requireOvernightReadiness === true && readinessReport && !readinessReport.ready) {
              await releaseHeld();
              outcome = finalizeSafely('FAILED', 'overnight-readiness-blocked', null);
              return { ok: true };
            }

            const settleFromJournal = (task: ScheduledMissionTask, result: JsonValue): boolean => {
              const opId = task.operationId ?? task.id;
              if (task.blackBox) {
                if (!result || typeof result !== 'object' || Array.isArray(result) ||
                    (result as Record<string, unknown>).kind !== 'black-box') return false;
                const row = result as Record<string, unknown>;
                // The mission's origin, never the journaled claim, decides which evidence is admissible.
                const recovered = recoverDiscovery({ value: row, hypothesis: task.blackBox.hypothesis,
                  oracle: resolveOracle(task), baselineSha, origin, missionImageIds });
                if (!recovered) return false;
                const runOrigin = recovered.runs[0].origin;
                findingsEntries.push({ hypothesis: task.blackBox.hypothesis, finding: recovered.finding });
                appendEvent('mission.discovery-adjudicated', { taskId: task.id, findingId: recovered.finding.id,
                  classification: recovered.finding.classification, outcome: discoveryOutcome(recovered.finding), utcMs: nowMs(),
                  origin: runOrigin, finding: recovered.finding, runs: recovered.runs, reconciledFrom: 'omega-journal' });
              } else {
                if (!result || typeof result !== 'object' || Array.isArray(result) ||
                    (result as Record<string, unknown>).kind !== 'execute' ||
                    (result as Record<string, unknown>).status !== 'completed') return false;
              }
              scheduler.markOperationCompleted(opId);
              appendEvent('mission.task-completed', { taskId: task.id, operationId: opId, kind: task.kind,
                utcMs: nowMs(), origin, reconciledFrom: 'omega-journal' });
              return true;
            };

            // Hydrate tasks while refusing completed replay, uncertain retry, or memory-rejected duplicates.
            // One admission path for every task, whether scheduled at start or refilled lazily later, so each receives the
            // same ledger/Omega recovery decisions.
            const admitTask = async (task: ScheduledMissionTask): Promise<void> => {
              taskById.set(task.id, task);
              const opId = task.operationId ?? task.id;
              if (task.blackBox && adjudicatedByTask.has(task.id) && task.operationState !== 'completed' &&
                  !scheduler.hasCompletedOperation(opId)) {
                const payload = adjudicatedByTask.get(task.id);
                const recovered = recoverDiscovery({ value: payload, hypothesis: task.blackBox.hypothesis,
                  oracle: resolveOracle(task), baselineSha, origin, missionImageIds });
                if (recovered) {
                  findingsEntries.push({ hypothesis: task.blackBox.hypothesis, finding: recovered.finding });
                  scheduler.markOperationCompleted(opId);
                  appendEvent('mission.task-completed', { taskId: task.id, operationId: opId, kind: task.kind,
                    utcMs: nowMs(), origin, reconciledFrom: 'arima-ledger-adjudication' });
                  skippedCompletedTaskIds.push(task.id);
                } else {
                  scheduler.markOperationUncertain(opId);
                  appendEvent('mission.task-uncertain', { taskId: task.id, operationId: opId,
                    reason: 'adjudication-without-settlement', origin });
                }
                return;
              }
              const latest = attempts.get(opId);
              if (options.taskJournal && latest !== undefined) {
                let recovery = await decideTaskRecovery({ journal: options.taskJournal, missionId: id,
                  operationId: `${opId}~${latest}`, arimaCompleted: task.operationState === 'completed' || scheduler.hasCompletedOperation(opId),
                  effect: task.blackBox || task.deterministic ? 'deterministic-local' : 'external' });
                if (recovery.action !== 'run') appendEvent('mission.task-recovery', { taskId: task.id, operationId: opId,
                  attempt: latest, decision: recovery.action, ...(recovery.action === 'uncertain' ? { reason: recovery.reason } : {}), origin });
                if (recovery.action === 'settle-from-journal') {
                  if (settleFromJournal(task, recovery.result)) { skippedCompletedTaskIds.push(task.id); return; }
                  recovery = { action: 'uncertain', reason: 'omega-arima-disagreement' };
                }
                if (recovery.action === 'uncertain') {
                  let reason: string = recovery.reason;
                  let notStarted = false;
                  if ((recovery.reason === 'indeterminate-external-effect' || recovery.reason === 'failed-external-step') &&
                      task.reconcileIndeterminate) {
                    // ARIMA's ledger, not Omega's lease, decides what an interrupted external step did.
                    const reconciled = task.reconcileIndeterminate();
                    appendEvent('mission.task-reconciled', { taskId: task.id, operationId: opId, attempt: latest, reconciled, origin });
                    if (reconciled === 'completed') {
                      scheduler.markOperationCompleted(opId);
                      appendEvent('mission.task-completed', { taskId: task.id, operationId: opId, kind: task.kind,
                        utcMs: nowMs(), origin, reconciledFrom: 'arima-ledger' });
                      skippedCompletedTaskIds.push(task.id); return;
                    }
                    notStarted = reconciled === 'not-started';
                    reason = `ledger-${reconciled}`;
                  }
                  if (!notStarted) {
                    scheduler.markOperationUncertain(opId);
                    appendEvent('mission.task-uncertain', { taskId: task.id, operationId: opId, reason, origin });
                    return;
                  }
                  // Provably never dispatched: falls through and runs again under a new attempt epoch.
                }
              }
              if (task.operationState === 'completed' || (task.operationId && scheduler.hasCompletedOperation(task.operationId))) {
                skippedCompletedTaskIds.push(task.id);
                return;
              }
              if (task.operationState === 'uncertain' || (task.operationId && scheduler.hasUncertainOperation(task.operationId))) {
                const opId = task.operationId ?? task.id;
                scheduler.markOperationUncertain(opId);
                appendEvent('mission.task-uncertain', { taskId: task.id, operationId: opId, reason: 'hydrated-uncertain', origin });
                return;
              }
              if (loadedMemory && task.findingFingerprint &&
                  (loadedMemory.rejectedPathFingerprints.has(task.findingFingerprint) ||
                   loadedMemory.knownFindingFingerprints.has(task.findingFingerprint))) {
                memorySkippedTaskIds.push(task.id);
                appendEvent('mission.memory-skip', { taskId: task.id, findingFingerprint: task.findingFingerprint, origin });
                return;
              }
              scheduler.enqueue(task);
            };
            for (const task of options.tasks) await admitTask(task);

            let finalizeReason: string | null = null;
            let deferReason: string | null = null;

            const explorationIds = new Set<string>();
            let explorationDone = false;
            const afterIds = new Set<string>();
            let afterDone = false;
            const adaptiveIds = new Set<string>();
            let adaptiveDone = false;
            const outstandingOf = (ids: ReadonlySet<string>) => [...ids].filter(taskId => {
              const pendingTask = taskById.get(taskId);
              if (!pendingTask) return false;
              const operation = pendingTask.operationId ?? pendingTask.id;
              return !scheduler.hasCompletedOperation(operation) && !scheduler.hasUncertainOperation(operation);
            }).length;
            for (;;) {
              let polled = false;
              if (options.exploration && !explorationDone) {
                const lowWater = options.exploration.lowWater ?? 2;
                const outstanding = [...explorationIds].filter(taskId => {
                  const pendingTask = taskById.get(taskId);
                  if (!pendingTask) return false;
                  const operation = pendingTask.operationId ?? pendingTask.id;
                  return !scheduler.hasCompletedOperation(operation) && !scheduler.hasUncertainOperation(operation);
                }).length;
                if (outstanding < lowWater) {
                  const added = options.exploration.refill(lowWater * 2);
                  // available: the refill offered tasks. waiting: it offered none while exploration tasks are still outstanding; the source
                  // may depend on their results, so it is asked again once fewer than lowWater are outstanding (no event, no heartbeat, no
                  // useful-work accounting). exhausted: it offered none with nothing outstanding; nothing can change, so exploration closes.
                  const state: 'available' | 'waiting' | 'exhausted' = added.length > 0 ? 'available' : outstanding > 0 ? 'waiting' : 'exhausted';
                  if (state === 'exhausted') explorationDone = true;
                  // Only a poll that changed something counts: a waiting source must not spin an empty queue.
                  if (added.length > 0 || state === 'exhausted') polled = true;
                  for (const task of added) {
                    if (task.kind !== 'discovery' || task.deterministic !== true || !task.execute || task.blackBox || task.requiresAi || taskById.has(task.id)) {
                      throw new Error('Invalid exploration task.');
                    }
                    explorationIds.add(task.id);
                    await admitTask(task);
                  }
                }
              }
              const after = options.exploration?.afterExploration;
              if (after && explorationDone && !afterDone && outstandingOf(explorationIds) === 0 && outstandingOf(afterIds) === 0) {
                polled = true;
                const batch = after();
                if (batch.length === 0) afterDone = true;
                for (const task of batch) {
                  if (task.kind !== 'repair' || !task.execute || task.blackBox || taskById.has(task.id)) {
                    throw new Error('Invalid post-exploration task.');
                  }
                  afterIds.add(task.id);
                  await admitTask(task);
                }
              }
              if (options.adaptive && !adaptiveDone && (options.exploration === undefined ||
                  (explorationDone && (options.exploration.afterExploration === undefined || afterDone))) &&
                  outstandingOf(explorationIds) === 0 && outstandingOf(afterIds) === 0 && outstandingOf(adaptiveIds) === 0) {
                polled = true;
                const batch = options.adaptive.next();
                if (batch.length === 0) adaptiveDone = true;
                for (const task of batch) {
                  if (task.kind !== 'discovery' || task.requiresAi !== true || task.deterministic === true || !task.execute ||
                      task.blackBox || !task.reconcileIndeterminate || taskById.has(task.id)) {
                    throw new Error('Invalid adaptive task.');
                  }
                  adaptiveIds.add(task.id);
                  await admitTask(task);
                }
              }
              if (signal?.aborted) {
                scheduler.requestHumanStop();
              }
              const decision = scheduler.nextDispatch(nowMs(), options.resources());
              if (decision.action === 'finalize') {
                finalizeReason = decision.reason;
                break;
              }
              if (decision.action === 'defer') {
                const sourceOpen = (options.exploration !== undefined && !explorationDone) ||
                  (options.exploration?.afterExploration !== undefined && !afterDone) ||
                  (options.adaptive !== undefined && !adaptiveDone);
                if (decision.reason === 'queue-empty' && sourceOpen && polled) continue;
                deferReason = decision.reason === 'queue-empty' && sourceOpen ? 'source-open' : decision.reason;
                break;
              }
              const task = taskById.get(decision.task.id)!;
              const opId = task.operationId ?? task.id;
              const nextState = targetStateForTask(task.kind, scheduler.degraded);
              emitHeartbeat(nextState);

              let taskOutcome: ScheduledTaskOutcome;
              const runBlackBox = async (): Promise<{ finding: Finding; runOrigin: 'live' | 'simulated'; runs: [ExperimentResult, ExperimentResult] }> => {
                const { hypothesis, seed = 1, timeoutMs, simulatedFault } = task.blackBox!;
                const resolvedOracle = resolveOracle(task);
                const runOnce = async (runIndex: number): Promise<ExperimentResult> => {
                  if (origin === 'live') {
                    if (!options.blackRedIsolation) {
                      throw new Error('Live black-box discovery requires blackRedIsolation configuration.');
                    }
                    return runAuthorizedBlackBoxExperiment({
                      blackRedRoot: options.blackRedIsolation.blackRedRoot,
                      protectedPaths: options.blackRedIsolation.protectedPaths,
                      imageId: options.blackRedIsolation.imageId,
                      targetSha: baselineSha,
                      spec: hypothesis.experimentSpec,
                      seed: seed + runIndex,
                      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
                      ...(signal ? { signal } : {}),
                      ...(options.blackRedIsolation.docker ? { docker: options.blackRedIsolation.docker } : {}),
                    });
                  }
                  return runSimulatedBlackBoxExperiment(hypothesis.experimentSpec, {
                    targetSha: baselineSha,
                    seed: seed + runIndex,
                    runIndex,
                    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
                    ...(simulatedFault ? { fault: simulatedFault } : {}),
                  });
                };
                const run1 = await runOnce(0);
                const run2 = await runOnce(1);
                const finding = adjudicateHypothesis({
                  hypothesis,
                  oracle: resolvedOracle,
                  baselineSha,
                  runs: [run1, run2],
                });
                return { finding, runOrigin: run1.origin, runs: [run1, run2] };
              };
              if (options.taskJournal) {
                const attempt = (attempts.get(opId) ?? 0) + 1;
                attempts.set(opId, attempt);
                const epochId = `${opId}~${attempt}`;
                appendEvent('mission.task-attempt', { taskId: task.id, operationId: opId, attempt, epochId, origin });
                options.boundaryProbe?.('before-step', opId);
                let capturedOutcome: ScheduledTaskOutcome | undefined;
                let capturedFinding: { finding: Finding; runOrigin: 'live' | 'simulated'; runs: [ExperimentResult, ExperimentResult] } | undefined;
                const step = await runTaskStep({ journal: options.taskJournal, missionId: id, operationId: epochId,
                  takeOver: false, handler: async () => {
                    if (task.blackBox) {
                      capturedFinding = await runBlackBox();
                      return JSON.parse(JSON.stringify({ kind: 'black-box', finding: capturedFinding.finding, runs: capturedFinding.runs,
                        origin: capturedFinding.runOrigin })) as JsonValue;
                    }
                    if (task.execute) capturedOutcome = await task.execute({ mode: decision.mode, origin,
                      omegaRunId: omegaRunId!, activeInvariants: loadedMemory?.activeInvariants ?? Object.freeze([]),
                      ...(signal ? { signal } : {}) });
                    return { kind: 'execute', status: capturedOutcome?.status ?? 'completed' };
                  } });
                if (step.status === 'failed') taskOutcome = { status: 'uncertain', reason: 'omega-step-failed' };
                else {
                  options.boundaryProbe?.('after-step', opId);
                  if (task.blackBox) {
                    const replayed = capturedFinding ?? recoverDiscovery({ value: step.result, hypothesis: task.blackBox.hypothesis,
                      oracle: resolveOracle(task), baselineSha, origin, missionImageIds });
                    if (replayed) {
                      findingsEntries.push({ hypothesis: task.blackBox.hypothesis, finding: replayed.finding });
                      appendEvent('mission.discovery-adjudicated', { taskId: task.id, findingId: replayed.finding.id,
                        classification: replayed.finding.classification, outcome: discoveryOutcome(replayed.finding), utcMs: nowMs(),
                        origin: capturedFinding?.runOrigin ?? origin, finding: replayed.finding, runs: replayed.runs,
                        ...(options.isManualRestartDrill === true ? { isManualRestartDrill: true } : {}) });
                      options.boundaryProbe?.('after-adjudication', opId);
                      taskOutcome = { status: 'completed' };
                    } else taskOutcome = { status: 'uncertain', reason: 'omega-replayed-without-valid-evidence' };
                  } else taskOutcome = capturedOutcome ?? { status: 'uncertain', reason: 'omega-replayed-without-outcome' };
                }
              } else if (task.blackBox) {
                const { finding, runOrigin, runs } = await runBlackBox();
                const hypothesis = task.blackBox.hypothesis;
                findingsEntries.push({ hypothesis, finding });
                appendEvent('mission.discovery-adjudicated', { taskId: task.id, findingId: finding.id,
                  classification: finding.classification, outcome: discoveryOutcome(finding), utcMs: nowMs(), origin: runOrigin,
                  finding, runs, ...(options.isManualRestartDrill === true ? { isManualRestartDrill: true } : {}) });
                options.boundaryProbe?.('after-adjudication', opId);
                taskOutcome = { status: 'completed' };
              } else if (task.execute) {
                taskOutcome = await task.execute({
                  mode: decision.mode,
                  origin,
                  omegaRunId: omegaRunId!,
                  activeInvariants: loadedMemory?.activeInvariants ?? Object.freeze([]),
                  ...(signal ? { signal } : {}),
                });
              } else {
                taskOutcome = { status: 'completed' };
              }

              if (taskOutcome.status === 'completed') {
                // Only deterministic, tool-free black-box discovery may be added at run time.
                for (const next of taskOutcome.followUp ?? []) {
                  if (next.kind !== 'discovery' || !next.blackBox || next.execute || next.requiresAi || taskById.has(next.id)) {
                    throw new Error('Invalid scheduled follow-up task.');
                  }
                }
                for (const next of taskOutcome.followUp ?? []) {
                  taskById.set(next.id, next);
                  if (next.operationId && (scheduler.hasCompletedOperation(next.operationId) ||
                      scheduler.hasUncertainOperation(next.operationId))) continue;
                  scheduler.enqueue(next);
                }
                scheduler.markOperationCompleted(opId);
                appendEvent('mission.task-completed', {
                  taskId: task.id,
                  operationId: opId,
                  kind: task.kind,
                  mode: decision.mode,
                  utcMs: nowMs(),
                  origin,
                  ...(options.isManualRestartDrill === true ? { isManualRestartDrill: true } : {}),
                });
              } else if (taskOutcome.status === 'uncertain') {
                scheduler.markOperationUncertain(opId);
                appendEvent('mission.task-uncertain', {
                  taskId: task.id,
                  operationId: opId,
                  kind: task.kind,
                  reason: taskOutcome.reason,
                  origin,
                });
              } else {
                const used = transientAttempts.get(task.id) ?? 0;
                const role = task.role ?? task.kind;
                const affectedRoles = taskOutcome.affectedRoles ?? [role];
                const classified = classifyProviderFailure({
                  role,
                  ...(taskOutcome.httpStatus !== undefined ? { httpStatus: taskOutcome.httpStatus } : {}),
                  ...(taskOutcome.providerStatus !== undefined ? { providerStatus: taskOutcome.providerStatus } : {}),
                  ...(taskOutcome.timedOut !== undefined ? { timedOut: taskOutcome.timedOut } : {}),
                  ...(taskOutcome.retryAfterMs !== undefined ? { retryAfterMs: taskOutcome.retryAfterMs } : {}),
                  transientAttemptsUsed: used,
                  remainingBudgetMs: Date.parse(deadlineUtc) - nowMs(),
                  ...(scheduler.remainingRequests !== null ? { remainingRequests: scheduler.remainingRequests } : {}),
                  providerBudgetOverrun: scheduler.providerBudgetOverrun,
                  roleBlocked: scheduler.isRoleBlocked(role),
                  operationOutcome: taskOutcome.operationOutcome,
                });
                providerFailureDecisions.push(classified);

                if (taskOutcome.operationOutcome === 'uncertain') {
                  scheduler.markOperationUncertain(opId);
                  appendEvent('mission.task-uncertain', {
                    taskId: task.id,
                    operationId: opId,
                    kind: task.kind,
                    reason: classified.reason,
                    origin,
                  });
                } else if (taskOutcome.operationOutcome === 'completed') {
                  scheduler.markOperationCompleted(opId);
                  appendEvent('mission.task-completed', {
                    taskId: task.id,
                    operationId: opId,
                    kind: task.kind,
                    mode: decision.mode,
                    origin,
                  });
                }

                if (classified.enterDegraded) {
                  scheduler.enterDegraded(new Date(nowMs()).toISOString(), classified.reason, affectedRoles, classified.blockRole);
                  appendEvent('mission.degraded', {
                    reason: classified.reason,
                    affectedRoles,
                    blockRoles: classified.blockRole,
                    classification: classified.classification,
                    retryable: classified.retryable,
                    providerRetriesDisabled: classified.providerRetriesDisabled,
                    origin,
                  }, 'DEGRADED');
                }

                // Only re-enqueue definite transient failures when every budget/isolation guard still permits it.
                const canRequeue = classified.retryable &&
                  taskOutcome.operationOutcome === 'definite-transient-failure' &&
                  used < MAX_TRANSIENT_RETRIES &&
                  !scheduler.hasCompletedOperation(opId) &&
                  !scheduler.hasUncertainOperation(opId) &&
                  !scheduler.isRoleBlocked(role) &&
                  !scheduler.providerBudgetOverrun &&
                  (scheduler.remainingRequests === null || scheduler.remainingRequests >= (task.estimatedRequests ?? 1));
                if (canRequeue) {
                  transientAttempts.set(task.id, used + 1);
                  scheduler.enqueue(task);
                }
              }

              emitHeartbeat();
            }

            await releaseHeld();
            const investigationCleanExhaustion = finalizeReason === null &&
              (deferReason === null || deferReason === 'queue-empty') &&
              !scheduler.degraded &&
              !scheduler.providerBudgetOverrun &&
              scheduler.uncertainOperationIds.length === 0 &&
              scheduler.queueSize === 0 &&
              (options.adaptive === undefined ||
                (adaptiveDone && (options.adaptive.obligations?.() ?? []).length === 0));
            let watchObligations: readonly string[] = [];
            if (options.nightWatch && investigationCleanExhaustion) {
              const watch = await options.nightWatch({
                priorObligations: options.adaptive?.obligations?.() ?? [],
                investigationStopReason: deferReason ?? 'queue-empty',
              });
              watchObligations = watch.obligations;
            }
            const cleanCompletion = investigationCleanExhaustion && watchObligations.length === 0;
            const terminalState: MissionState = finalizeReason === 'human-stop'
              ? 'STOPPED'
              : (cleanCompletion ? 'COMPLETED' : 'PARTIAL');
            outcome = finalizeSafely(terminalState, finalizeReason, deferReason, watchObligations);
            return { ok: true };
          } catch (error) {
            failure = { error };
            throw error;
          }
        },
      }), { arguments: {}, failOnError: true }),
    ],
  });

  const result = await createOmega({ journal: OMEGA_TOOL_JOURNAL }).runWorkflow(workflow, id, {
    maxSupersteps: 4,
    nodeCache: false,
    onEvent: async event => {
      if (event.kind !== checkpointEvent) return;
      const runId = event.workflowRunId;
      if (!validRunId(runId) || (omegaRunId !== undefined && omegaRunId !== runId)) invalidRun = true;
      else omegaRunId = runId;
    },
  }).catch(() => { throw failure?.error ?? new Error('Omega scheduled mission workflow did not succeed.'); });

  if (failure) throw failure.error;
  if (invalidRun || !outcome || result.status !== 'succeeded' || result.id !== omegaRunId) {
    throw new Error('Omega scheduled mission workflow did not succeed.');
  }
  return outcome;
}

/** Execute local, trusted mission steps. Each invocation creates a fresh SDK app. */
export async function runMissionWorkflow(store: LedgerStore, expected: MissionPins, steps: MissionSteps,
  signal?: AbortSignal): Promise<void> {
  const { id, configSha256, baselineSha, deadlineUtc } = expected;
  const pins = { id, configSha256, baselineSha, deadlineUtc };
  function pinnedMission() {
    const mission = store.getMission(id);
    if (!mission || mission.configSha256 !== configSha256 || mission.baselineSha !== baselineSha ||
        mission.deadlineUtc !== deadlineUtc) throw new Error('Mission pins do not match the ledger.');
    if (!(Date.parse(deadlineUtc) > Date.now())) throw new Error('Mission deadline has expired.');
    return mission;
  }

  function guardedMission() {
    const mission = pinnedMission();
    if (store.listUnresolved(id, '', 1).length) throw new Error('Mission has unresolved operations.');
    return mission;
  }

  const mission = guardedMission();
  let seq = mission.seq;
  let stage = states.findIndex(state => state === mission.state);
  if (stage < 0) throw new Error('Mission is outside the Omega workflow.');
  if (mission.checkpoint === null && stage !== 0) invalidCheckpoint();
  const requireProductionProof = steps.requireProductionProof === true;
  const requireBaselineProof = steps.requireBaselineProof === true || requireProductionProof;
  const saved = mission.checkpoint === null ? undefined :
    restore(mission.checkpoint, pins, stage, requireBaselineProof, requireProductionProof);
  let baselineProof = saved?.baselineProof;
  // The SDK takes the previous ID on resume but emits checkpoints under a fresh ID.
  const resumedFromRunId = saved?.workflowRunId;
  let workflowRunId: string | undefined;
  let fingerprint = saved?.checkpoint.graphFingerprint;
  let completed = stage;
  let preflightHook: Promise<void> | undefined;
  let eventFailure: { error: unknown } | undefined;

  function guardCancellation(): void {
    // Once BASELINED is durable, allow the SDK to finish or resume its final checkpoint.
    if (stage !== 2) signal?.throwIfAborted();
  }

  function guard(): void {
    if (eventFailure) throw eventFailure.error;
    if (guardedMission().seq !== seq) throw new Error('Mission changed during the Omega workflow.');
    guardCancellation();
  }
  guardCancellation();

  async function runBaseline(): Promise<BaselineProof | void> {
    let active = true;
    function requireActive(): void {
      if (!active) throw new Error('Baseline journal is outside the active baseline callback.');
    }
    const journal = Object.freeze<BaselineJournal>({
      recordIntent(operation, descriptor) {
        requireActive();
        if (eventFailure) throw eventFailure.error;
        // Unlike the workflow guard, this permits outstanding intents from this callback.
        pinnedMission();
        guardCancellation();
        // This bridge is for descriptor-backed intents only, even for untyped callers.
        if (descriptor === undefined) throw new Error('Baseline journal intent requires a descriptor.');
        seq = store.recordIntent(id, seq, operation, descriptor);
      },
      recordResult(operationId, verifiedReference) {
        requireActive();
        // Cleanup may finish after cancellation or deadline; it still uses the same CAS.
        seq = store.recordResult(id, seq, operationId, verifiedReference);
      },
    });
    try {
      return await steps.baseline(journal);
    } finally {
      active = false;
    }
  }

  const workflow = defineWorkflow({
    name: 'Mission initialization', id: 'mission-initialization',
    steps: nodes.map((node, index) => toolStep(node, tool({
      name: node, description: `Run mission ${node} locally.`,
      execute: async () => {
        if (preflightHook) await preflightHook;
        guard();
        if (stage !== index || completed !== index) invalidCheckpoint();
        const output = await (node === 'baseline' ? runBaseline() : steps.preflight());
        const proof = node === 'baseline' && requireBaselineProof ?
          validateBaselineProof(pins, output, requireProductionProof) : undefined;
        guard();
        if (proof) baselineProof = proof;
        completed++;
        return { ok: true, ...(proof ? { baselineProof: proof } : {}) };
      },
    }), { arguments: {}, failOnError: true })),
  });
  const app = createOmega({ journal: OMEGA_TOOL_JOURNAL });
  const options: NonNullable<Parameters<typeof app.runWorkflow>[2]> = {
    maxSupersteps: 5, nodeCache: false,
    onEvent: async event => {
      if (event.kind !== checkpointEvent) return;
      try {
        guard();
        const checkpoint = event.checkpoint;
        const runId = event.workflowRunId;
        const next = checkpointStage(checkpoint);
        if (!checkpoint || !validRunId(runId) || runId === resumedFromRunId ||
            (workflowRunId !== undefined && runId !== workflowRunId) ||
            (fingerprint !== undefined && checkpoint.graphFingerprint !== fingerprint) ||
            next < stage || next > completed) invalidCheckpoint();
        const proof = next === 2 ? baselineProof : undefined;
        if (next === 2 && requireBaselineProof && !proof) invalidCheckpoint();
        const text = JSON.stringify({ workflowRunId: runId, resumedFromRunId, checkpoint, baselineProof: proof,
          checksum: digest(pins, runId, checkpoint, resumedFromRunId, proof) });
        // Serialization can invoke callbacks; check again immediately before the synchronous commit.
        guardCancellation();
        seq = store.appendEvent(id, seq, checkpointEvent, text, { state: states[next], checkpoint: text });
        const reachedPreflight = stage === 0 && next === 1;
        stage = next;
        workflowRunId = runId;
        fingerprint = checkpoint.graphFingerprint;
        if (reachedPreflight) {
          preflightHook = Promise.resolve(steps.afterPreflightCheckpoint?.());
          await preflightHook;
        }
      } catch (error) {
        // Fail closed even if the SDK reports observer failures without aborting the run.
        eventFailure ??= { error };
        throw error;
      }
    },
  };

  const result = await (saved
    ? app.resumeWorkflow(workflow, id, { ...options, checkpoint: saved.checkpoint, runId: saved.workflowRunId,
      allowGraphChange: false, allowUnfingerprintedCheckpoint: false })
    : app.runWorkflow(workflow, id, options)).finally(() => {
    guardCancellation();
    if (eventFailure) throw eventFailure.error;
  });
  if (result.status !== 'succeeded' || stage !== 2) throw new Error('Omega mission workflow did not succeed.');
  if (workflowRunId === undefined || result.id !== workflowRunId) invalidCheckpoint();
}
