/**
 * Recovery decision table:
 * - Completed Omega step: skip when ARIMA completed; otherwise settle from its journaled result.
 * - Started step: restart deterministic-local work; fail closed for external effects.
 * - Failed step: terminal for its epoch; deterministic-local work retries in a new attempt epoch (`<operationId>~<attempt>`); external effects fail closed.
 * - No Omega records: run unless ARIMA already completed, preserving legacy ledger-first work.
 * - Other journal/ledger disagreement: uncertain.
 *
 * No external effect is ever replayed, and a completed step is never re-executed.
 * Indeterminate external effects fail closed and are reconciled from ARIMA's ledger evidence by the caller.
 */
import {
  planOmegaDurableTaskRecovery,
  runOmegaDurableTaskEpoch,
  SqliteOmegaDurableTaskJournalStore,
  type JsonValue,
  type OmegaDurableTaskJournalStore,
} from '@future-agi/omega-core';

export const TASK_STEP_ID = 'execute';

/** deterministic-local: a step whose only effects are local, owned and deterministic (e.g. a black-box Docker experiment
 * that cleans up its own named container); external: anything that may consume model requests or touch an external
 * system (provider calls, git push, PR, scanner). */
export type TaskEffectClass = 'deterministic-local' | 'external';
export type TaskRecoveryDecision =
  | { readonly action: 'run' }
  | { readonly action: 'skip-completed' }
  | { readonly action: 'settle-from-journal'; readonly result: JsonValue }
  | { readonly action: 'restart-deterministic' }
  | { readonly action: 'retry-new-attempt' }
  | { readonly action: 'uncertain'; readonly reason: 'indeterminate-external-effect' | 'omega-arima-disagreement' | 'failed-external-step' };

function validateIdentity(missionId: string, operationId: string): void {
  if (!missionId || missionId.length > 128 || !operationId || operationId.length > 128) {
    throw new Error('Invalid durable task identity.');
  }
}

export async function openMissionTaskJournal(path: string): Promise<SqliteOmegaDurableTaskJournalStore> {
  if (!path.startsWith('/') || !path.endsWith('.omega-journal.sqlite')) {
    throw new Error('Invalid Omega journal path.');
  }
  return SqliteOmegaDurableTaskJournalStore.open(path);
}

export async function runTaskStep(input: {
  readonly journal: OmegaDurableTaskJournalStore;
  readonly missionId: string;
  readonly operationId: string;
  readonly takeOver: boolean;
  readonly handler: () => Promise<JsonValue>;
}): Promise<
  | { readonly status: 'succeeded'; readonly result: JsonValue; readonly replayed: boolean }
  | { readonly status: 'failed'; readonly reason: string }
> {
  validateIdentity(input.missionId, input.operationId);
  let receipt;
  try {
    receipt = await runOmegaDurableTaskEpoch({
      taskId: input.missionId,
      epochId: input.operationId,
      journal: input.journal,
      steps: [{ stepId: TASK_STEP_ID, stepKind: 'activity', handler: async () => ({ result: await input.handler() }) }],
      ...(input.takeOver ? { takeOverStepIds: [TASK_STEP_ID] } : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unknown';
    return { status: 'failed', reason: `omega-journal: ${message}`.slice(0, 200) };
  }
  const step = receipt.steps.find((item) => item.stepId === TASK_STEP_ID);
  if (step?.status === 'succeeded') {
    return { status: 'succeeded', result: step.result ?? null, replayed: step.replayed === true };
  }
  const error = step && 'error' in step ? step.error : undefined;
  const reason = typeof error === 'string' ? error.slice(0, 200) : 'omega-step-failed';
  return { status: 'failed', reason };
}

export async function decideTaskRecovery(input: {
  readonly journal: OmegaDurableTaskJournalStore;
  readonly missionId: string;
  readonly operationId: string;
  readonly arimaCompleted: boolean;
  readonly effect: TaskEffectClass;
}): Promise<TaskRecoveryDecision> {
  validateIdentity(input.missionId, input.operationId);
  const recovery = await planOmegaDurableTaskRecovery({
    taskId: input.missionId,
    epochId: input.operationId,
    journal: input.journal,
    expectedStepIds: [TASK_STEP_ID],
  });
  if (recovery.completedStepIds.includes(TASK_STEP_ID)) {
    if (input.arimaCompleted) return { action: 'skip-completed' };
    const replay = await runTaskStep({
      journal: input.journal,
      missionId: input.missionId,
      operationId: input.operationId,
      takeOver: false,
      handler: async () => { throw new Error('replay must not execute'); },
    });
    if (replay.status === 'succeeded' && replay.replayed) {
      return { action: 'settle-from-journal', result: replay.result };
    }
    return { action: 'uncertain', reason: 'omega-arima-disagreement' };
  }
  if (recovery.startedStepIds.includes(TASK_STEP_ID)) {
    if (input.arimaCompleted) return { action: 'uncertain', reason: 'omega-arima-disagreement' };
    return input.effect === 'deterministic-local'
      ? { action: 'restart-deterministic' }
      : { action: 'uncertain', reason: 'indeterminate-external-effect' };
  }
  if (recovery.counts.failed > 0) {
    if (input.arimaCompleted) return { action: 'uncertain', reason: 'omega-arima-disagreement' };
    return input.effect === 'deterministic-local'
      ? { action: 'retry-new-attempt' }
      : { action: 'uncertain', reason: 'failed-external-step' };
  }
  if (recovery.counts.totalRecords === 0) {
    return input.arimaCompleted ? { action: 'skip-completed' } : { action: 'run' };
  }
  return { action: 'uncertain', reason: 'omega-arima-disagreement' };
}
