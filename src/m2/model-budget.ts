import { inferenceBudgetLimits, runBudgetedTirionAttempt } from '../adapters/inference.js';
import type { MissionConfig } from '../contracts/mission.js';
import type { InferenceUsage, LedgerStore } from '../ledger/store.js';
import { digest, exact, invalid, type Origin } from './contracts.js';

type Stage = 'investigation' | 'challenge';
export type ModelReply<T> = Readonly<{ origin: 'live'; value: T; usage: Readonly<InferenceUsage> }> |
  Readonly<{ origin: 'simulated'; value: T; usage?: never }>;

// Trusted launchers enforce these ceilings before/during the turn. Also check
// reported usage after settling it, so an observed overrun is never discarded.
export const m2ModelLimits = Object.freeze({ requests: 1, inputTokens: 32_768, outputTokens: 4_096 });

/** Budget only reasoning ports. Scout already accounts for its MCP-backed
 * Tirion turn in M1. An attempt ID is stable across process restarts and does
 * not depend on mutable/failing worker output. A reservation is not a retry permit. */
export async function runM2Model<T>(store: LedgerStore, missionId: string, config: MissionConfig,
  origin: Origin, stage: Stage, signal: AbortSignal, dispatch: () => Promise<ModelReply<T>>): Promise<T> {
  signal.throwIfAborted();
  if (origin === 'simulated') {
    const reply = await dispatch();
    signal.throwIfAborted();
    if (exact(reply, 'origin', 'value').origin !== 'simulated') invalid();
    return reply.value;
  }
  if (origin !== 'live') invalid();
  const id = digest(['m2-model-v1', missionId, stage]);
  const { requests, inputTokens, outputTokens } = m2ModelLimits;
  const reply = await runBudgetedTirionAttempt(store, missionId, id, `M2 ${stage}`, outputTokens, requests,
    inferenceBudgetLimits(config), async () => {
      signal.throwIfAborted();
      const result = await dispatch();
      if (exact(result, 'origin', 'value', 'usage').origin !== 'live' || result.origin !== 'live') invalid();
      // The M1 helper validates the receipt's numeric fields in the ledger and
      // leaves the reservation counted if they are missing or malformed.
      const usage = result.usage;
      exact(usage, 'providerAttempts', 'inputTokens', 'cachedInputTokens', 'outputTokens');
      return { value: { payload: result.value, input: usage.inputTokens, output: usage.outputTokens }, usage };
    }, inputTokens);
  signal.throwIfAborted();
  if (reply.input > inputTokens * requests || reply.output > outputTokens * requests) invalid();
  return reply.payload;
}
