import { createHash } from 'node:crypto';
import { createOmega, defineWorkflow, tool, toolStep, type AgentWorkflowCheckpoint } from '@future-agi/omega-core';
import type { LedgerStore, Mission, MissionPins, OperationIntent, OperationIntentDescriptor } from '../ledger/store.js';
import { baselinePins, isBaselineSha } from '../contracts/baseline-pins.js';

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
  if (mission.state !== 'BASELINED' || !mission.checkpoint || store.listUnresolved(pins.id, '', 1).length) {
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
  const result = await createOmega().runWorkflow(workflow, 'm1-sonar-worker', {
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
  const app = createOmega();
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
