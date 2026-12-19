import type { MissionConfig } from '../contracts/mission.js';
import type { LedgerStore } from '../ledger/store.js';
import { hasProviderAttemptOverrun } from '../m2/stage-journal.js';
import { MissionScheduler, type ResourceLimits } from './scheduler.js';

/** Hydrate a MissionScheduler from the durable ledger so restart/recovery never replays
 * unresolved/uncertain operations, never exceeds config.requestLimit, and stays blocked
 * if any provider attempt overrun was recorded. */
export function hydrateSchedulerFromLedger(
  store: LedgerStore,
  missionId: string,
  config: MissionConfig,
  options?: { readonly novelReserveRatio?: number; readonly limits?: ResourceLimits },
): MissionScheduler {
  const mission = store.getMission(missionId);
  if (!mission) {
    throw new Error(`Mission ${missionId} not found in ledger.`);
  }
  const attempts = store.listInferenceAttempts(missionId);
  const usedRequests = attempts.reduce((sum, a) => {
    const counted = a.reportedRequests !== null && a.reportedRequests > a.reservedRequests
      ? a.reportedRequests
      : a.reservedRequests;
    return sum + counted;
  }, 0);
  const remainingRequests = Math.max(0, config.requestLimit - usedRequests);
  const scheduler = new MissionScheduler({
    deadlineMs: Date.parse(config.deadlineUtc),
    remainingRequests,
    ...(options?.novelReserveRatio !== undefined ? { novelReserveRatio: options.novelReserveRatio } : {}),
    ...(options?.limits ? { limits: options.limits } : {}),
  });

  if (hasProviderAttemptOverrun(store, missionId)) {
    scheduler.recordProviderOverrun();
    scheduler.enterDegraded(new Date().toISOString(), 'provider-attempt-overrun', ['scout', 'blue', 'challenge', 'white-red'], true);
  }
  for (const op of store.listUnresolved(missionId, '', 100)) {
    scheduler.markOperationUncertain(op.id);
  }
  return scheduler;
}
