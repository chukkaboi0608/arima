import { createHash } from 'node:crypto';
import { createOmega, defineWorkflow, tool, toolStep, type AgentWorkflowCheckpoint } from '@future-agi/omega-core';
import { type LedgerStore, type MissionPins } from '../ledger/store.js';

const states = ['CREATED', 'PREFLIGHT', 'BASELINED'] as const;
const nodes = ['preflight', 'baseline'] as const;
// The SDK wraps the mission steps in input and final nodes that do not advance ledger state.
const checkpointNodes = ['input', ...nodes, 'final'] as const;
const checkpointStages = [0, 0, 1, 2, 2] as const;
const checkpointEvent = 'workflow.checkpointed';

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
};

type MissionSteps = {
  preflight: () => Promise<void>;
  afterPreflightCheckpoint?: () => void | Promise<void>;
} & (
  { requireBaselineProof: true; baseline: () => Promise<BaselineProof> } |
  { requireBaselineProof?: false; baseline: () => Promise<void> }
);

interface SavedCheckpoint {
  workflowRunId: string;
  checkpoint: AgentWorkflowCheckpoint;
  baselineProof?: BaselineProof;
}

function validateBaselineProof(pins: MissionPins, value: unknown): BaselineProof {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Missing baseline broker evidence.');
  const { baselineSha, evidenceSha256, brokerSucceeded, exitCode, testsPassed, testsFailed,
    timedOut, oom, stdoutTruncated, stderrTruncated } = value as Record<string, unknown>;
  if (baselineSha !== pins.baselineSha || brokerSucceeded !== true || exitCode !== 0 ||
      typeof testsPassed !== 'number' || !Number.isSafeInteger(testsPassed) || testsPassed <= 0 || testsFailed !== 0 ||
      timedOut !== false || oom !== false || stdoutTruncated !== false || stderrTruncated !== false) {
    throw new Error('Unsuccessful or incomplete baseline broker evidence.');
  }
  // Hash the mission-bound report in a fixed order. Provenance comes from the trusted adapter.
  const digest = createHash('sha256').update(JSON.stringify([
    'm1-baseline-evidence-v1', pins.id, pins.configSha256, baselineSha, pins.deadlineUtc,
    brokerSucceeded, exitCode, testsPassed, testsFailed, timedOut, oom, stdoutTruncated, stderrTruncated,
  ])).digest('hex');
  if (evidenceSha256 !== digest) throw new Error('Invalid baseline evidence digest.');
  // Project only validated, bounded scalars. Nothing else from the callback reaches the SDK or ledger.
  return Object.freeze({ baselineSha, evidenceSha256, brokerSucceeded, exitCode: 0, testsPassed,
    testsFailed: 0, timedOut, oom, stdoutTruncated, stderrTruncated });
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

function restore(text: string, pins: MissionPins, stage: number, requireBaselineProof: boolean): SavedCheckpoint {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    invalidCheckpoint();
  }
  const { workflowRunId, resumedFromRunId, checkpoint, checksum, baselineProof: storedProof } = record(value);
  let baselineProof: BaselineProof | undefined;
  if (storedProof !== undefined) {
    if (stage !== 2) invalidCheckpoint();
    try {
      baselineProof = validateBaselineProof(pins, storedProof);
    } catch {
      invalidCheckpoint();
    }
    if (JSON.stringify(storedProof) !== JSON.stringify(baselineProof)) invalidCheckpoint();
  } else if (stage === 2 && requireBaselineProof) {
    invalidCheckpoint();
  }
  if (!validRunId(workflowRunId) ||
      (resumedFromRunId !== undefined && (!validRunId(resumedFromRunId) || resumedFromRunId === workflowRunId)) ||
      checkpointStage(checkpoint) !== stage ||
      checksum !== digest(pins, workflowRunId, checkpoint, resumedFromRunId, baselineProof)) invalidCheckpoint();
  // The SDK validates the graph against its own fingerprint when resuming.
  return { workflowRunId, checkpoint: checkpoint as AgentWorkflowCheckpoint, baselineProof };
}

/** Execute local, trusted mission steps. Each invocation creates a fresh SDK app. */
export async function runMissionWorkflow(store: LedgerStore, expected: MissionPins, steps: MissionSteps): Promise<void> {
  const { id, configSha256, baselineSha, deadlineUtc } = expected;
  const pins = { id, configSha256, baselineSha, deadlineUtc };
  function guardedMission() {
    const mission = store.getMission(id);
    if (!mission || mission.configSha256 !== configSha256 || mission.baselineSha !== baselineSha ||
        mission.deadlineUtc !== deadlineUtc) throw new Error('Mission pins do not match the ledger.');
    if (!(Date.parse(deadlineUtc) > Date.now())) throw new Error('Mission deadline has expired.');
    if (store.listUnresolved(id, '', 1).length) throw new Error('Mission has unresolved operations.');
    return mission;
  }

  const mission = guardedMission();
  let seq = mission.seq;
  let stage = states.findIndex(state => state === mission.state);
  if (stage < 0) throw new Error('Mission is outside the Omega workflow.');
  if (mission.checkpoint === null && stage !== 0) invalidCheckpoint();
  const requireBaselineProof = steps.requireBaselineProof === true;
  const saved = mission.checkpoint === null ? undefined : restore(mission.checkpoint, pins, stage, requireBaselineProof);
  let baselineProof = saved?.baselineProof;
  // The SDK takes the previous ID on resume but emits checkpoints under a fresh ID.
  const resumedFromRunId = saved?.workflowRunId;
  let workflowRunId: string | undefined;
  let fingerprint = saved?.checkpoint.graphFingerprint;
  let completed = stage;
  let preflightHook: Promise<void> | undefined;
  let eventFailure: { error: unknown } | undefined;

  function guard(): void {
    if (eventFailure) throw eventFailure.error;
    if (guardedMission().seq !== seq) throw new Error('Mission changed during the Omega workflow.');
  }

  const workflow = defineWorkflow({
    name: 'Mission initialization', id: 'mission-initialization',
    steps: nodes.map((node, index) => toolStep(node, tool({
      name: node, description: `Run mission ${node} locally.`,
      execute: async () => {
        if (preflightHook) await preflightHook;
        guard();
        if (stage !== index || completed !== index) invalidCheckpoint();
        const output = await steps[node]();
        const proof = node === 'baseline' && requireBaselineProof ? validateBaselineProof(pins, output) : undefined;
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
    if (eventFailure) throw eventFailure.error;
  });
  if (result.status !== 'succeeded' || stage !== 2) throw new Error('Omega mission workflow did not succeed.');
  if (workflowRunId === undefined || result.id !== workflowRunId) invalidCheckpoint();
}
