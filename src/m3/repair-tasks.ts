import { eventsOfKinds, type LedgerStore } from '../ledger/store.js';
import type { ScheduledMissionTask } from '../adapters/omega.js';
import type { Finding, Invariant } from './contracts.js';
import type { EvidenceMode, PropertyApproval } from './property-adjudication.js';
import type { PropertyInstance } from './property-generator.js';
import {
  DURABLE_BLUE_MODE, LOCAL_PASS_REASON, MAX_REPAIR_ATTEMPTS, REPAIR_PLANNED_EVENT, REPAIR_VERDICT_EVENT, repairBehavioralFinding,
  type BehavioralRepairInput, type BehavioralRepairPorts,
} from './behavioral-repair.js';

export const REPAIR_DEFERRED_EVENT = 'm3.repair-deferred';
export interface ConfirmedFinding {
  readonly propertyId: string;
  readonly semanticKey: string;
  readonly finding: Finding;
  readonly instance: PropertyInstance;
}
export type RepairContext = Omit<BehavioralRepairInput, 'store' | 'missionId' | 'finding' | 'instance' | 'oracle' | 'evidenceMode'> &
  { readonly ports: BehavioralRepairPorts };
export interface RepairSourceOptions {
  readonly store: LedgerStore;
  readonly missionId: string;
  readonly approval: PropertyApproval | null;
  readonly oracles: readonly Invariant[];
  /** The mission's evidence mode, exactly as exploration used it: never chosen by the repair context. */
  readonly evidenceMode: EvidenceMode;
  readonly confirmed: () => readonly ConfirmedFinding[];
  readonly context: (signal: AbortSignal) => Promise<RepairContext | null>;
}

export function repairSource(options: RepairSourceOptions): { refill(limit: number): readonly ScheduledMissionTask[] } {
  const offered = new Set<string>();
  const append = (findingId: string, reason: string): void => {
    const mission = options.store.getMission(options.missionId)!;
    options.store.appendEvent(options.missionId, mission.seq, REPAIR_DEFERRED_EVENT,
      JSON.stringify({ findingId, reason }), { state: mission.state, checkpoint: mission.checkpoint });
  };
  const verdicts = (findingId: string) => [...eventsOfKinds(options.store, options.missionId, [REPAIR_VERDICT_EVENT])]
    .filter(event => {
      try { return (JSON.parse(event.payload ?? 'null') as { findingId?: unknown } | null)?.findingId === findingId; }
      catch { return false; }
    });
  const terminal = (findingId: string): boolean => {
    const outcomes = verdicts(findingId);
    return outcomes.some(event => {
      try { return (JSON.parse(event.payload ?? 'null') as { reason?: unknown } | null)?.reason === LOCAL_PASS_REASON; }
      catch { return false; }
    }) || outcomes.length >= MAX_REPAIR_ATTEMPTS ||
      [...eventsOfKinds(options.store, options.missionId, [REPAIR_DEFERRED_EVENT])].some(event => {
        try { return (JSON.parse(event.payload ?? 'null') as { findingId?: unknown } | null)?.findingId === findingId; }
        catch { return false; }
      });
  };
  return {
    refill(limit) {
      const tasks: ScheduledMissionTask[] = [];
      for (const item of options.confirmed()) {
        const { finding, instance, propertyId } = item;
        if (tasks.length >= limit) break;
        if (finding.classification !== 'verified' || !options.approval?.approved.has(propertyId) ||
            offered.has(finding.id) || terminal(finding.id)) continue;
        offered.add(finding.id);
        const reconcileIndeterminate = (): 'not-started' | 'completed' | 'uncertain' => {
          if (terminal(finding.id)) return 'completed';
          const plans = [...eventsOfKinds(options.store, options.missionId, [REPAIR_PLANNED_EVENT])].filter(event => {
            try { return (JSON.parse(event.payload ?? 'null') as { findingId?: unknown } | null)?.findingId === finding.id; }
            catch { return false; }
          });
          if (plans.length === verdicts(finding.id).length) return 'not-started';
          // A durable-Blue attempt is safe to re-execute: the Judge resumes from its frozen candidate, or records
          // blue-uncertain for an unresolved dispatch, and never calls Blue twice. Legacy attempts stay uncertain.
          let latest: { blue?: unknown } | null = null;
          try { latest = JSON.parse(plans.at(-1)?.payload ?? 'null') as { blue?: unknown } | null; } catch { latest = null; }
          return latest?.blue === DURABLE_BLUE_MODE ? 'not-started' : 'uncertain';
        };
        const execute: NonNullable<ScheduledMissionTask['execute']> = async ({ signal }) => {
          const activeSignal = signal ?? new AbortController().signal;
          const context = await options.context(activeSignal);
          if (!context) { append(finding.id, 'behavioural-blue-not-authorized'); return { status: 'completed' }; }
          const oracle = options.oracles.find(candidate => candidate.id === instance.oracleInvariantId);
          if (!oracle) { append(finding.id, 'oracle-missing'); return { status: 'completed' }; }
          const result = await repairBehavioralFinding({ ...context, store: options.store, missionId: options.missionId, finding,
            instance, oracle, evidenceMode: options.evidenceMode }, context.ports, activeSignal);
          // Refused before any plan (not repairable, unclean baseline suite, insufficient verification): a terminal deferral,
          // so the finding is not re-offered on every restart.
          if (result.attempt === 0) append(finding.id, result.reason);
          return { status: 'completed' };
        };
        tasks.push({ id: `repair-${finding.id}`, operationId: `repair-${finding.id}`, kind: 'repair', role: 'blue',
          findingId: finding.id, requiresAi: false, novel: false, estimatedDurationMs: 15 * 60_000, estimatedRequests: 0,
          priority: { impact: 3, evidenceConfidence: 3, novelty: 0, riskRelevance: 3, estimatedEffort: 2, repeatPenalty: 0,
            rationale: `behavioural repair ${propertyId}` }, reconcileIndeterminate, execute });
      }
      return Object.freeze(tasks);
    },
  };
}
