import { inferenceBudgetLimits, ProviderAttemptBudgetExceeded, runBudgetedTirionAttempt } from '../adapters/inference.js';
import type { MissionConfig } from '../contracts/mission.js';
import type { InferenceUsage, LedgerStore, MissionPins } from '../ledger/store.js';
import { digest, invalid } from './contracts.js';
import { m2ModelLimits } from './model-budget.js';
import { M1_WORKER_STATES } from '../m4/scheduler.js';

export type M2Role = 'investigation' | 'blue' | 'challenge' | 'white-red' | 'black-red';
export interface ProviderAttemptEvidence {
  readonly logicalRequest: number;
  readonly attempt: number;
  readonly accepted: boolean;
  readonly failureStatus: number | null;
  readonly failureKind: 'transport' | 'server' | 'other' | null;
}
export type StageReceipt = Readonly<{ session: string; text: string; evidenceSha256: string; usage: InferenceUsage;
  modelSteps?: number; providerRequests?: readonly ProviderAttemptEvidence[] }>;
export type RunStage = (stage: 'initial' | 'resume', dispatch: () => Promise<StageReceipt>) => Promise<StageReceipt>;

export function m2TurnAttemptId(missionId: string, role: string, stage: string, round = 1): string {
  return digest(round === 1 ? ['m2-production-turn-v1', missionId, role, stage] : ['m2-production-turn-v1', missionId, role, stage, round]);
}

export function hasProviderAttemptOverrun(store: LedgerStore, missionId: string): boolean {
  return store.listInferenceAttempts(missionId)
    .some(attempt => attempt.reportedRequests !== null && attempt.reportedRequests > attempt.reservedRequests);
}

/** Production only. Reserve each possible provider effect separately and never replay a stage. */
export function m2StageJournal(store: LedgerStore, pins: MissionPins, config: MissionConfig, role: M2Role,
  signal: AbortSignal, round = 1): RunStage {
  if (!Number.isSafeInteger(round) || round < 1) invalid();
  const { inputTokens, outputTokens } = m2ModelLimits;
  return async (stage, dispatch) => {
    const guard = () => {
      signal.throwIfAborted();
      const m = store.getMission(pins.id);
      if (!m || !M1_WORKER_STATES.has(m.state) || m.configSha256 !== pins.configSha256 || m.baselineSha !== pins.baselineSha ||
          m.deadlineUtc !== pins.deadlineUtc || Date.now() >= Date.parse(pins.deadlineUtc)) invalid();
      return m;
    };
    guard();
    if (hasProviderAttemptOverrun(store, pins.id)) throw new ProviderAttemptBudgetExceeded();
    // Round 1 keeps the original identity, so ledgers written before Red rounds existed still reconcile.
    const id = m2TurnAttemptId(pins.id, role, stage, round);
    let observed: StageReceipt | undefined;
    const reply = await runBudgetedTirionAttempt(store, pins.id, id, `M2 ${role} ${stage}`, outputTokens, 1,
      inferenceBudgetLimits(config), async () => {
        guard();
        const receipt = observed = await dispatch();
        return { value: receipt, usage: receipt.usage };
      }, inputTokens).catch((error: unknown) => {
        if (error instanceof ProviderAttemptBudgetExceeded && observed) {
          const mission = store.getMission(pins.id)!;
          store.appendEvent(pins.id, mission.seq, 'm2.model-budget-blocked', JSON.stringify({
            role, stage, id, sha256: observed.evidenceSha256, modelSteps: observed.modelSteps,
            providerRequests: observed.providerRequests,
          }), mission);
        }
        throw error;
      });
    const mission = guard();
    if (reply.modelSteps !== 1 || reply.usage.inputTokens > inputTokens || reply.usage.outputTokens > outputTokens) invalid();
    store.appendEvent(pins.id, mission.seq, 'm2.model-receipt', JSON.stringify({ role, stage, id,
      sha256: reply.evidenceSha256 }), mission);
    guard();
    return reply;
  };
}
