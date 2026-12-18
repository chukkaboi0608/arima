import { inferenceBudgetLimits, runBudgetedTirionAttempt } from '../adapters/inference.js';
import type { MissionConfig } from '../contracts/mission.js';
import type { InferenceUsage, LedgerStore, MissionPins } from '../ledger/store.js';
import { digest, invalid } from './contracts.js';
import { m2ModelLimits } from './model-budget.js';

export type M2Role = 'investigation' | 'blue' | 'challenge';
export type StageReceipt = Readonly<{ session: string; text: string; evidenceSha256: string; usage: InferenceUsage }>;
export type RunStage = (stage: 'initial' | 'resume', dispatch: () => Promise<StageReceipt>) => Promise<StageReceipt>;

/** Production only. Reserve each possible provider effect separately and never replay a stage. */
export function m2StageJournal(store: LedgerStore, pins: MissionPins, config: MissionConfig, role: M2Role,
  signal: AbortSignal): RunStage {
  const { inputTokens, outputTokens } = m2ModelLimits;
  return async (stage, dispatch) => {
    const guard = () => {
      signal.throwIfAborted();
      const m = store.getMission(pins.id);
      if (!m || m.state !== 'BASELINED' || m.configSha256 !== pins.configSha256 || m.baselineSha !== pins.baselineSha ||
          m.deadlineUtc !== pins.deadlineUtc || Date.now() >= Date.parse(pins.deadlineUtc)) invalid();
      return m;
    };
    guard();
    const id = digest(['m2-production-turn-v1', pins.id, role, stage]);
    const reply = await runBudgetedTirionAttempt(store, pins.id, id, `M2 ${role} ${stage}`, outputTokens, 1,
      inferenceBudgetLimits(config), async () => {
        guard();
        const receipt = await dispatch();
        return { value: receipt, usage: receipt.usage };
      }, inputTokens);
    const mission = guard();
    store.appendEvent(pins.id, mission.seq, 'm2.model-receipt', JSON.stringify({ role, stage, id,
      sha256: reply.evidenceSha256 }), mission);
    guard();
    if (reply.usage.inputTokens > inputTokens || reply.usage.outputTokens > outputTokens) invalid();
    return reply;
  };
}
