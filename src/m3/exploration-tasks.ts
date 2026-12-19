import { eventsOfKinds, type LedgerStore } from '../ledger/store.js';
import type { ScheduledMissionTask, ScheduledTaskOutcome } from '../adapters/omega.js';
import { ExplorationPlanner, type PlannedInstance, type PlannerOptions, type PlannerRecord } from './exploration-planner.js';
import { adjudicatePropertyInstance, evaluateDerivedChecks, type EvidenceMode, type PropertyApproval } from './property-adjudication.js';
import { canonicalJson, deriveExpectedObservations } from './property-oracle.js';
import type { ExperimentResult, Finding, Invariant } from './contracts.js';
import { INSTANCE_PROPERTY_IDS, type InstancePropertyId, type PropertyInstance } from './property-generator.js';

export const EXPLORATION_PLANNED_EVENT = 'm3.exploration-planned';
export const EXPLORATION_ADJUDICATED_EVENT = 'm3.property-adjudicated';
const RECORD_FIELDS: ReadonlySet<string> = new Set(['attempt', 'kind', 'plannerDigest', 'propertyId', 'semanticKey', 'turn']);
export type RunPair = (instance: PropertyInstance, seeds: readonly [number, number], signal?: AbortSignal) =>
  Promise<readonly [ExperimentResult, ExperimentResult]>;
export interface ExplorationSourceOptions {
  readonly store: LedgerStore; readonly missionId: string; readonly baselineSha: string; readonly origin: 'live' | 'simulated';
  readonly planner: PlannerOptions; readonly runPair: RunPair; readonly approval: PropertyApproval | null;
  readonly oracles: readonly Invariant[]; readonly evidenceMode: EvidenceMode; readonly component?: string;
  readonly nowMs?: () => number;
  /** Test probe, called right after the adjudication event is persisted. */
  readonly onAdjudicated?: (semanticKey: string) => void;
  /** Image IDs recorded by mission.discovery-image; persisted authoritative live evidence must name one of them. */
  readonly missionImageIds?: ReadonlySet<string>;
}
export interface ExplorationSource {
  authoritativeFindings(): readonly { readonly propertyId: string; readonly semanticKey: string; readonly finding: Finding; readonly instance: PropertyInstance }[];
  refill(limit: number): readonly ScheduledMissionTask[];
  summary(): { readonly planned: number; readonly adjudicated: number; readonly recovered: number; readonly plannerDigest: string;
    readonly turns: number; readonly byProperty: Readonly<Record<string, { readonly planned: number; readonly attempts: number; readonly exhausted: boolean }>> };
}

export const operationIdFor = (semanticKey: string): string => `explore-${semanticKey.slice(0, 32)}`;

export function explorationSource(options: ExplorationSourceOptions): ExplorationSource {
  const planner = new ExplorationPlanner(options.planner);
  const append = (kind: string, payload: unknown): void => {
    const mission = options.store.getMission(options.missionId)!;
    options.store.appendEvent(options.missionId, mission.seq, kind, JSON.stringify(payload),
      { state: mission.state, checkpoint: mission.checkpoint });
  };
  const plannedEvents = [...eventsOfKinds(options.store, options.missionId, [EXPLORATION_PLANNED_EVENT])];
  const records = plannedEvents.map(event => {
    const value: unknown = JSON.parse(event.payload ?? 'null');
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid persisted exploration record.');
    const row = value as Record<string, unknown>;
    const keys = Object.keys(row);
    if (keys.length !== RECORD_FIELDS.size || !keys.every(key => RECORD_FIELDS.has(key)) || typeof row.plannerDigest !== 'string' ||
      !Number.isInteger(row.turn) || !INSTANCE_PROPERTY_IDS.includes(row.propertyId as InstancePropertyId) ||
      (row.kind !== 'planned' && row.kind !== 'exhausted') || !Number.isInteger(row.attempt) ||
      !(row.semanticKey === null || typeof row.semanticKey === 'string')) throw new Error('Invalid persisted exploration record.');
    return row as unknown as PlannerRecord;
  });
  const replayed = planner.hydrate(records);
  const adjudicated = new Set<string>();
  const authoritative: { readonly propertyId: string; readonly semanticKey: string; readonly finding: Finding; readonly instance: PropertyInstance }[] = [];
  for (const event of eventsOfKinds(options.store, options.missionId, [EXPLORATION_ADJUDICATED_EVENT])) {
    let payload: Record<string, unknown> | null;
    try {
      const value: unknown = JSON.parse(event.payload ?? 'null');
      payload = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
    } catch { payload = null; }
    const key = payload?.semanticKey;
    if (payload === null || typeof key !== 'string' || !/^[0-9a-f]{64}$/u.test(key) || adjudicated.has(key)) {
      throw new Error('Invalid persisted exploration adjudication.');
    }
    // Every persisted key must name an instance this mission planned; its property (and therefore its approval status) comes
    // from the planned inventory, never from the payload. Every adjudication that could carry authority is re-derived: an
    // authoritative outcome, and ANY outcome of an approved property (a forged "rejected" or "ambiguity", even one that also
    // rewrites the property ID, could otherwise hide a violation). Unapproved, non-authoritative adjudications are measurement.
    const planned = replayed.find(item => item.semanticKey === key);
    if (!planned || payload.propertyId !== planned.propertyId) throw new Error('Invalid persisted exploration adjudication.');
    const approvedProperty = options.approval?.approved.has(planned.propertyId) === true;
    if (payload.classification === 'verified' || payload.classification === 'suspected' || approvedProperty) {
      const runs = payload.runs;
      const finding = payload.finding;
      if (!Array.isArray(runs) || runs.length !== 2 || !finding || typeof finding !== 'object' || Array.isArray(finding)) {
        throw new Error('Invalid persisted exploration adjudication.');
      }
      try {
        // Persisted evidence must come from this mission's origin and, when live, from its recorded pinned image.
        for (const run of runs as readonly Partial<ExperimentResult>[]) {
          if (!run || run.origin !== options.origin) throw new Error('invalid');
          if (run.origin === 'live' && !(typeof run.imageDigest === 'string' && options.missionImageIds?.has(run.imageDigest))) {
            throw new Error('invalid');
          }
        }
        const recomputed = adjudicatePropertyInstance({ instance: planned.instance, component: options.component ?? 'transitions.core',
          oracle: options.oracles.find(o => o.id === planned.instance.oracleInvariantId), approval: options.approval,
          baselineSha: options.baselineSha, evidenceMode: options.evidenceMode,
          runs: runs as unknown as readonly [ExperimentResult, ExperimentResult] });
        if (canonicalJson(recomputed) !== canonicalJson(finding) || payload.classification !== (finding as Finding).classification ||
            payload.findingId !== recomputed.id) {
          throw new Error('invalid');
        }
        if (recomputed.classification === 'verified' || recomputed.classification === 'suspected') {
          authoritative.push(Object.freeze({ propertyId: planned.propertyId, semanticKey: key, finding: recomputed,
            instance: planned.instance }));
        }
      } catch { throw new Error('Invalid persisted exploration adjudication.'); }
    }
    adjudicated.add(key);
  }
  // Settled operations are finished. An adjudicated but unsettled instance (interrupted between its adjudication and its
  // settlement) is offered again so it passes through scheduler recovery and is settled; its execute never re-runs it.
  const settled = new Set<string>();
  for (const event of eventsOfKinds(options.store, options.missionId, ['mission.task-completed'])) {
    let operationId: unknown;
    try { operationId = (JSON.parse(event.payload ?? 'null') as Record<string, unknown> | null)?.operationId; } catch { operationId = undefined; }
    if (typeof operationId === 'string') settled.add(operationId);
  }
  const pending = replayed.filter(item => !settled.has(operationIdFor(item.semanticKey)));
  const recovered = pending.length;
  const task = (p: PlannedInstance): ScheduledMissionTask => {
    const op = operationIdFor(p.semanticKey);
    const execute: NonNullable<ScheduledMissionTask['execute']> = async ({ signal }) => {
      // The mission's ledger lease makes this source its only writer, so the set hydrated from the ledger stays exact:
      // an instance adjudicated before an interruption is never executed or recorded twice.
      if (adjudicated.has(p.semanticKey)) return { status: 'completed' };
      const seeds = [p.record.turn * 2 + 1, p.record.turn * 2 + 2] as const;
      const runs = await options.runPair(p.instance, seeds, signal);
      const finding = adjudicatePropertyInstance({ instance: p.instance, component: options.component ?? 'transitions.core',
        oracle: options.oracles.find(o => o.id === p.instance.oracleInvariantId), approval: options.approval,
        baselineSha: options.baselineSha, evidenceMode: options.evidenceMode, runs });
      const derived = deriveExpectedObservations(p.propertyId, p.instance.spec, p.instance.opIndex);
      const model = (p.instance.spec.operations[p.instance.opIndex] as { model?: string } | undefined)?.model;
      const exploratory = derived === null || model === undefined ? 'not-derivable' :
        `${evaluateDerivedChecks(derived, p.instance.opIndex, model, runs[0]).status},${evaluateDerivedChecks(derived, p.instance.opIndex, model, runs[1]).status}`;
      append(EXPLORATION_ADJUDICATED_EVENT, { semanticKey: p.semanticKey, propertyId: p.propertyId, turn: p.record.turn,
        attempt: p.attempt, findingId: finding.id, classification: finding.classification, exploratory, observed: finding.observed,
        finding, runs, runIds: [runs[0].id, runs[1].id], origin: options.origin, utcMs: (options.nowMs ?? Date.now)() });
      if (finding.classification === 'verified' || finding.classification === 'suspected') {
        authoritative.push(Object.freeze({ propertyId: p.propertyId, semanticKey: p.semanticKey, finding, instance: p.instance }));
      }
      options.onAdjudicated?.(p.semanticKey);
      adjudicated.add(p.semanticKey);
      return { status: 'completed' };
    };
    return { id: op, operationId: op, kind: 'discovery', requiresAi: false, deterministic: true, novel: true,
      estimatedDurationMs: 10_000, priority: { impact: 1, evidenceConfidence: 2, novelty: 2, riskRelevance: 1,
        estimatedEffort: 1, repeatPenalty: 0, rationale: `deterministic exploration ${p.propertyId}` }, execute };
  };
  return {
    authoritativeFindings() { return Object.freeze([...authoritative]); },
    refill(limit) {
      const taken = pending.splice(0, limit);
      const fresh = taken.length < limit ? planner.next(limit - taken.length) : [];
      for (const record of planner.drainRecords()) append(EXPLORATION_PLANNED_EVENT, record);
      return Object.freeze([...taken, ...fresh].map(task));
    },
    summary() {
      const value = planner.summary();
      return { planned: value.planned, adjudicated: adjudicated.size, recovered, plannerDigest: value.plannerDigest,
        turns: value.turns, byProperty: value.byProperty };
    }
  };
}
