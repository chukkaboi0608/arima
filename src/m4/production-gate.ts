import type { MissionConfig } from '../contracts/mission.js';
import type { LedgerStore } from '../ledger/store.js';
import { hasProviderAttemptOverrun } from '../m2/stage-journal.js';
import { MissionScheduler, type ResourceLimits } from './scheduler.js';

function readAllEvents(store: LedgerStore, missionId: string) {
  const events = [];
  for (let cursor = 0, pageCount = 0; pageCount < 50; pageCount++) {
    const page = store.listEvents(missionId, cursor, 100);
    events.push(...page);
    if (page.length < 100) return events;
    cursor = page[page.length - 1].seq;
  }
  throw new Error('Mission event history exceeded scheduler hydration bound.');
}

function parseJsonObject(payload: string | null): Record<string, unknown> | undefined {
  if (!payload) return undefined;
  try {
    const parsed: unknown = JSON.parse(payload);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

/** Hydrate a MissionScheduler from the durable ledger so restart/recovery never replays
 * unresolved/uncertain or completed operations, never bypasses blocked roles, never exceeds
 * config.requestLimit, and stays blocked if any provider attempt overrun was recorded. */
export type SchedulerMissionConfig = Pick<MissionConfig, 'requestLimit' | 'deadlineUtc' | 'dataClassification'>;

export function hydrateSchedulerFromLedger(
  store: LedgerStore,
  missionId: string,
  config: SchedulerMissionConfig,
  options?: { readonly novelReserveRatio?: number; readonly limits?: ResourceLimits;
    /** Caller-held resource lifetimes (verified by the caller), not uncertain work. */
    readonly heldOperationIds?: readonly string[] },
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

  // Hydrate blocked roles, completed operations, and uncertain operations from durable events.
  const events = readAllEvents(store, missionId);
  const completedOps = new Set<string>();
  const uncertainOps = new Set<string>();
  for (const event of events) {
    const data = parseJsonObject(event.payload);
    if (!data) continue;
    if (event.kind === 'operation-result' && typeof data.id === 'string' && data.id.length > 0) {
      completedOps.add(data.id);
      uncertainOps.delete(data.id);
    } else if (event.kind === 'mission.task-completed' && typeof data.operationId === 'string' && data.operationId.length > 0) {
      completedOps.add(data.operationId);
      uncertainOps.delete(data.operationId);
    } else if (event.kind === 'mission.task-uncertain' && typeof data.operationId === 'string' && data.operationId.length > 0) {
      if (!completedOps.has(data.operationId)) uncertainOps.add(data.operationId);
    } else if (event.kind === 'mission.degraded' && data.blockRoles === true && Array.isArray(data.affectedRoles)) {
      const roles = data.affectedRoles.filter((r): r is string => typeof r === 'string' && r.length > 0);
      const reason = typeof data.reason === 'string' && data.reason.length > 0 ? data.reason : 'mission.degraded';
      if (roles.length > 0) {
        scheduler.enterDegraded(event.timestampUtc, reason, roles, true);
      }
    }
  }
  for (const opId of completedOps) {
    scheduler.markOperationCompleted(opId);
  }
  for (const opId of uncertainOps) {
    scheduler.markOperationUncertain(opId);
  }
  for (const op of store.listUnresolved(missionId, '', 100)) {
    if (options?.heldOperationIds?.includes(op.id)) continue;
    scheduler.markOperationUncertain(op.id);
  }
  return scheduler;
}
