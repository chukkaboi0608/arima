import { createHash } from 'node:crypto';
import { generateInstance, createRng, instancePreconditionsHold, type InstancePropertyId, type PropertyInstance } from './property-generator.js';
import { catalogueDigest, replayToTarget } from './property-oracle.js';

const hash = (value: string): string => createHash('sha256').update(value).digest('hex');

export function semanticKey(instance: PropertyInstance): string | null {
  const nested = instance.propertyId === 'P-N4-unqueued-nested-trigger-immediate' || instance.propertyId === 'P-N6-queued-exception-discards-queue';
  const ctx = replayToTarget(instance.spec, instance.opIndex, { toggleAware: instance.propertyId === 'P-N8-condition-reevaluated-per-call',
    allowTargetEnqueue: nested });
  if (ctx === null) return null;
  const states = new Map<string, number>([[instance.spec.initialState, 0]]);
  const label = (state: string): number => {
    let value = states.get(state);
    if (value === undefined) { value = states.size; states.set(state, value); }
    return value;
  };
  const prefixShapes = ctx.prefixRules.map(rule => [
    nested && (rule.guard === undefined || rule.guard === 'allow') ? 'pass' : rule.guard ?? 'none',
    nested && (rule.callback === undefined || rule.callback === 'record') ? 'quiet' : rule.callback ?? 'none',
    rule.dest === null ? 'internal' : label(rule.dest)] as const);
  const fresh = new Map<string, string>();
  let nextFresh = 0;
  const targetShapes = ctx.rules.map(rule => {
    if (rule.dest === null) return [rule.guard ?? 'none', rule.callback ?? 'none', 'internal'] as const;
    const known = states.get(rule.dest);
    if (known !== undefined) return [rule.guard ?? 'none', rule.callback ?? 'none', known] as const;
    let labelValue = fresh.get(rule.dest);
    if (labelValue === undefined) { labelValue = `n${nextFresh++}`; fresh.set(rule.dest, labelValue); }
    return [rule.guard ?? 'none', rule.callback ?? 'none', labelValue] as const;
  });
  if (instance.propertyId === 'P-N1-first-match-wins' || instance.propertyId === 'P-N2-failed-condition-falls-through') {
    // Multi-rule behaviour: only the executing rule is observable. Rules after it never run, so their destinations, guards
    // and callbacks are not distinct behaviours; the one structural fact that matters is whether a later rule would also
    // have passed (a competitor, the case first-match-wins exists for). Denied rules before it count only as one or
    // several. This keeps the inventory to behaviourally distinct structures instead of cosmetic variants.
    const executing = ctx.rules.findIndex(rule => rule.guard !== 'deny');
    if (executing < 0) return null;
    const later = ctx.rules.slice(executing + 1).some(rule => rule.guard !== 'deny') ? 'competitor' : 'no-competitor';
    return hash(JSON.stringify(['semantic-multirule-v1', instance.propertyId, instance.spec.queued, prefixShapes,
      executing === 0 ? 'none' : executing === 1 ? 'one' : 'several', targetShapes[executing], later]));
  }
  if (nested) {
    const normalGuard = (guard: string | undefined): string => guard === undefined || guard === 'allow' ? 'pass' : guard;
    const normalCallback = (callback: string | undefined): string => callback === undefined || callback === 'record' ? 'quiet' : callback;
    const outer = ctx.rules[0];
    if (outer === undefined || ctx.targetEnqueue === null) return null;
    const outerDest = outer.dest ?? ctx.state;
    const nestedRule = instance.propertyId === 'P-N4-unqueued-nested-trigger-immediate'
      ? instance.spec.transitions.find(rule => rule.trigger === ctx.targetEnqueue && rule.source === outerDest) : undefined;
    const outerLanding = outer.dest ?? ctx.state;
    const outerShape = [normalGuard(outer.guard), normalCallback(outer.callback),
      outer.dest === null ? 'internal' : label(outer.dest)] as const;
    const nestedShape = instance.propertyId === 'P-N6-queued-exception-discards-queue' ? 'unobservable'
      : nestedRule === undefined ? null : [normalGuard(nestedRule.guard), normalCallback(nestedRule.callback),
        nestedRule.dest === null ? 'internal' : nestedRule.dest === outerLanding ? 'same-as-outer' : states.has(nestedRule.dest) ? label(nestedRule.dest) : (() => {
          let value = fresh.get(nestedRule.dest);
          if (value === undefined) { value = `n${nextFresh++}`; fresh.set(nestedRule.dest, value); }
          return value;
        })()];
    return hash(JSON.stringify(['semantic-nested-v1', instance.propertyId, instance.spec.queued, prefixShapes,
      outerShape, nestedShape]));
  }
  return hash(JSON.stringify(['semantic-v2', instance.propertyId, instance.spec.queued, prefixShapes, targetShapes]));
}

export const PLANNER_VERSION = 'exploration-planner-v2';
/** Generator semantics this planner was validated against; bump when property-generator changes its streams. */
/** v3 adds P-N4 and P-N6. */
export const GENERATOR_VERSION = 'property-generator-v3';
export interface PlannerOptions {
  readonly propertyIds: readonly InstancePropertyId[];
  readonly seed: number;
  readonly exhaustAfter: number;
}
export function plannerDigest(options: PlannerOptions): string {
  return hash(JSON.stringify([PLANNER_VERSION, GENERATOR_VERSION, catalogueDigest(), options.seed,
    options.exhaustAfter, [...options.propertyIds]]));
}

export interface PlannerRecord {
  readonly plannerDigest: string;
  readonly turn: number;
  readonly propertyId: InstancePropertyId;
  readonly kind: 'planned' | 'exhausted';
  readonly attempt: number;
  readonly semanticKey: string | null;
}
export interface PlannedInstance {
  readonly propertyId: InstancePropertyId;
  readonly attempt: number;
  readonly semanticKey: string;
  readonly instance: PropertyInstance;
  readonly record: PlannerRecord;
}

/** Deterministic, restart-safe exploration cursor over the approved, executable properties. */
export class ExplorationPlanner {
  private readonly rngs = new Map<InstancePropertyId, ReturnType<typeof createRng>>();
  private readonly attempts = new Map<InstancePropertyId, number>();
  private readonly skips = new Map<InstancePropertyId, number>();
  private readonly exhaustedIds = new Set<InstancePropertyId>();
  private readonly keys = new Set<string>();
  private readonly counts = new Map<InstancePropertyId, number>();
  private readonly pending: PlannerRecord[] = [];
  private position = 0;
  private turn = 0;
  private started = false;
  private readonly digest: string;

  constructor(private readonly options: PlannerOptions) {
    const { propertyIds, seed, exhaustAfter } = options;
    if (propertyIds.length === 0 || new Set(propertyIds).size !== propertyIds.length || !Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff ||
      !Number.isInteger(exhaustAfter) || exhaustAfter < 1 || exhaustAfter > 1_000_000) throw new Error('Invalid exploration planner options.');
    for (const id of propertyIds) {
      const n = Number.parseInt(hash(id).slice(0, 8), 16);
      this.rngs.set(id, createRng((seed ^ n) >>> 0));
      this.attempts.set(id, 0); this.skips.set(id, 0); this.counts.set(id, 0);
    }
    this.digest = plannerDigest(options);
  }

  private oneTurn(): { readonly record: PlannerRecord; readonly instance: PropertyInstance | null } {
    const ids = this.options.propertyIds;
    if (this.exhaustedIds.size === ids.length) throw new Error('Invalid exploration record.');
    while (this.exhaustedIds.has(ids[this.position] as InstancePropertyId)) this.position = (this.position + 1) % ids.length;
    const id = ids[this.position] as InstancePropertyId;
    const rng = this.rngs.get(id);
    if (rng === undefined) throw new Error('Invalid exploration planner state.');
    while (true) {
      const attempt = this.attempts.get(id) ?? 0;
      const instance = generateInstance(id, rng);
      this.attempts.set(id, attempt + 1);
      const key = semanticKey(instance);
      if (key === null || this.keys.has(key) || !instancePreconditionsHold(instance)) {
        const skips = (this.skips.get(id) ?? 0) + 1;
        this.skips.set(id, skips);
        if (skips < this.options.exhaustAfter) continue;
        this.exhaustedIds.add(id);
        const record: PlannerRecord = { plannerDigest: this.digest, turn: this.turn, propertyId: id,
          kind: 'exhausted', attempt, semanticKey: null };
        this.pending.push(record);
        this.position = (this.position + 1) % ids.length; this.turn++;
        return { record, instance: null };
      }
      this.skips.set(id, 0); this.keys.add(key);
      this.counts.set(id, (this.counts.get(id) ?? 0) + 1);
      const record: PlannerRecord = { plannerDigest: this.digest, turn: this.turn, propertyId: id,
        kind: 'planned', attempt, semanticKey: key };
      this.pending.push(record);
      this.position = (this.position + 1) % ids.length; this.turn++;
      return { record, instance };
    }
  }

  hydrate(records: readonly PlannerRecord[]): readonly PlannedInstance[] {
    if (this.started) throw new Error('Exploration planner already started.');
    this.started = true;
    const before = this.pending.length;
    const result: PlannedInstance[] = [];
    for (let i = 0; i < records.length; i++) {
      const stored = records[i];
      if (stored === undefined || stored.plannerDigest !== this.digest || stored.turn !== i ||
        (stored.kind !== 'planned' && stored.kind !== 'exhausted') || (stored.kind === 'planned' &&
          (stored.semanticKey === null || !/^[0-9a-f]{64}$/.test(stored.semanticKey))) ||
        (stored.kind === 'exhausted' && stored.semanticKey !== null)) throw new Error('Invalid exploration record.');
      const produced = this.oneTurn();
      if (produced.record.plannerDigest !== stored.plannerDigest || produced.record.turn !== stored.turn || produced.record.propertyId !== stored.propertyId ||
        produced.record.kind !== stored.kind || produced.record.attempt !== stored.attempt || produced.record.semanticKey !== stored.semanticKey) {
        throw new Error('Invalid exploration record.');
      }
      if (produced.instance !== null) result.push({ propertyId: produced.record.propertyId, attempt: produced.record.attempt,
        semanticKey: produced.record.semanticKey as string, instance: produced.instance, record: produced.record });
    }
    this.pending.splice(before);
    return Object.freeze(result);
  }

  next(limit: number): readonly PlannedInstance[] {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid planner limit.');
    this.started = true;
    const result: PlannedInstance[] = [];
    while (result.length < limit && this.exhaustedIds.size < this.options.propertyIds.length) {
      const outcome = this.oneTurn();
      if (outcome.instance !== null) result.push({ propertyId: outcome.record.propertyId, attempt: outcome.record.attempt,
        semanticKey: outcome.record.semanticKey as string, instance: outcome.instance, record: outcome.record });
    }
    return Object.freeze(result);
  }

  drainRecords(): readonly PlannerRecord[] {
    const records = this.pending.splice(0);
    return Object.freeze(records);
  }

  exhausted(propertyId: InstancePropertyId): boolean { return this.exhaustedIds.has(propertyId); }

  summary(): { readonly planned: number; readonly turns: number; readonly position: number; readonly plannerDigest: string;
    readonly byProperty: Readonly<Record<string, { readonly planned: number; readonly attempts: number; readonly exhausted: boolean }>> } {
    const byProperty: Record<string, { planned: number; attempts: number; exhausted: boolean }> = {};
    let planned = 0;
    for (const id of this.options.propertyIds) {
      const count = this.counts.get(id) ?? 0; planned += count;
      byProperty[id] = { planned: count, attempts: this.attempts.get(id) ?? 0, exhausted: this.exhaustedIds.has(id) };
    }
    return { planned, turns: this.turn, position: this.position, plannerDigest: this.digest, byProperty };
  }
}

/** Observed semantic inventory under the current semantic representation: distinct keys each property yielded before `exhaustAfter` consecutive non-novel attempts (observed saturation, not proven exhaustion). */
export function measureSemanticInventory(propertyIds: readonly InstancePropertyId[], seed: number, exhaustAfter: number): Readonly<Record<string, number>> {
  const planner = new ExplorationPlanner({ propertyIds, seed, exhaustAfter });
  while (planner.next(1000).length > 0) { /* continue until exhausted */ }
  const summary = planner.summary();
  return Object.fromEntries(propertyIds.map(id => [id, summary.byProperty[id]?.planned ?? 0]));
}
