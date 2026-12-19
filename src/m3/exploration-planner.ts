import { createHash } from 'node:crypto';
import type { TransitionRule } from './contracts.js';
import { generateInstance, createRng, instancePreconditionsHold, type InstancePropertyId, type PropertyInstance } from './property-generator.js';
import { replayToTarget } from './property-oracle.js';

const hash = (value: string): string => createHash('sha256').update(value).digest('hex');

/** Behaviourally meaningful identity of an instance; null when the instance fails the universal preconditions. */
export function semanticKey(instance: PropertyInstance): string | null {
  const ctx = replayToTarget(instance.spec, instance.opIndex);
  if (ctx === null) return null;
  const shape = (rule: TransitionRule, from: string): readonly string[] => [rule.guard ?? 'none', rule.callback ?? 'none',
    rule.dest === null ? 'internal' : rule.dest === from ? 'same' : 'other'];
  let from = instance.spec.initialState;
  const prefixShapes = ctx.prefixRules.map(rule => {
    const result = shape(rule, from);
    if (rule.dest !== null) from = rule.dest;
    return result;
  });
  const targetShapes = ctx.rules.map(rule => shape(rule, ctx.state));
  return hash(JSON.stringify(['semantic-v1', instance.propertyId, instance.spec.queued, prefixShapes, targetShapes]));
}

export interface PlannedInstance {
  readonly propertyId: InstancePropertyId;
  readonly attempt: number;
  readonly semanticKey: string;
  readonly instance: PropertyInstance;
}
export interface PlannerRecord { readonly propertyId: string; readonly attempt: number; readonly semanticKey: string }

/** Deterministic, restart-safe exploration cursor over the approved, executable properties. */
export class ExplorationPlanner {
  private readonly rngs = new Map<InstancePropertyId, ReturnType<typeof createRng>>();
  private readonly attempts = new Map<InstancePropertyId, number>();
  private readonly skips = new Map<InstancePropertyId, number>();
  private readonly exhaustedIds = new Set<InstancePropertyId>();
  private readonly keys = new Set<string>();
  private readonly counts = new Map<InstancePropertyId, number>();
  private started = false;
  private hydrated = false;

  constructor(private readonly options: { readonly propertyIds: readonly InstancePropertyId[]; readonly seed: number; readonly exhaustAfter: number }) {
    const { propertyIds, seed, exhaustAfter } = options;
    if (propertyIds.length === 0 || new Set(propertyIds).size !== propertyIds.length || !Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff ||
      !Number.isInteger(exhaustAfter) || exhaustAfter < 1 || exhaustAfter > 1_000_000) throw new Error('Invalid exploration planner options.');
    for (const id of propertyIds) {
      const n = Number.parseInt(hash(id).slice(0, 8), 16);
      this.rngs.set(id, createRng((seed ^ n) >>> 0));
      this.attempts.set(id, 0); this.skips.set(id, 0); this.counts.set(id, 0);
    }
  }

  hydrate(records: readonly PlannerRecord[]): void {
    if (this.started || this.hydrated) throw new Error('Exploration planner already started.');
    const maxima = new Map<InstancePropertyId, number>();
    for (const record of records) {
      if (!this.options.propertyIds.includes(record.propertyId as InstancePropertyId) || !Number.isSafeInteger(record.attempt) || record.attempt < 0 ||
        !/^[0-9a-f]{64}$/i.test(record.semanticKey)) throw new Error('Invalid exploration record.');
      const id = record.propertyId as InstancePropertyId;
      this.keys.add(record.semanticKey);
      maxima.set(id, Math.max(maxima.get(id) ?? -1, record.attempt));
      this.counts.set(id, (this.counts.get(id) ?? 0) + 1);
    }
    for (const id of this.options.propertyIds) {
      const target = (maxima.get(id) ?? -1) + 1;
      const rng = this.rngs.get(id);
      if (rng === undefined) continue;
      while ((this.attempts.get(id) ?? 0) < target) { generateInstance(id, rng); this.attempts.set(id, (this.attempts.get(id) ?? 0) + 1); }
    }
    this.hydrated = true;
  }

  /** Each turn of the round-robin yields exactly one novel instance or exhausts the property, so a stream's position is determined by its last recorded attempt and a hydrated planner resumes exactly. */
  next(limit: number): readonly PlannedInstance[] {
    this.started = true;
    const result: PlannedInstance[] = [];
    while (result.length < limit && this.exhaustedIds.size < this.options.propertyIds.length) {
      let progressed = false;
      for (const id of this.options.propertyIds) {
        if (result.length >= limit) break;
        if (this.exhaustedIds.has(id)) continue;
        const rng = this.rngs.get(id);
        if (rng === undefined) continue;
        progressed = true;
        while (!this.exhaustedIds.has(id)) {
          const attempt = this.attempts.get(id) ?? 0;
          const instance = generateInstance(id, rng);
          this.attempts.set(id, attempt + 1);
          const key = semanticKey(instance);
          if (key === null || this.keys.has(key) || !instancePreconditionsHold(instance)) {
            const skips = (this.skips.get(id) ?? 0) + 1; this.skips.set(id, skips);
            if (skips >= this.options.exhaustAfter) this.exhaustedIds.add(id);
            continue;
          }
          this.skips.set(id, 0); this.keys.add(key); this.counts.set(id, (this.counts.get(id) ?? 0) + 1);
          result.push({ propertyId: id, attempt, semanticKey: key, instance });
          break;
        }
      }
      if (!progressed) break;
    }
    return Object.freeze(result);
  }

  exhausted(propertyId: InstancePropertyId): boolean { return this.exhaustedIds.has(propertyId); }

  summary(): { readonly planned: number; readonly byProperty: Readonly<Record<string, { readonly planned: number; readonly attempts: number; readonly exhausted: boolean }>> } {
    const byProperty: Record<string, { planned: number; attempts: number; exhausted: boolean }> = {};
    let planned = 0;
    for (const id of this.options.propertyIds) { const count = this.counts.get(id) ?? 0; planned += count;
      byProperty[id] = { planned: count, attempts: this.attempts.get(id) ?? 0, exhausted: this.exhaustedIds.has(id) }; }
    return { planned, byProperty };
  }
}

/** Measured semantic inventory: unique semantic keys each property yields before `exhaustAfter` consecutive non-novel attempts. */
export function measureSemanticInventory(propertyIds: readonly InstancePropertyId[], seed: number, exhaustAfter: number): Readonly<Record<string, number>> {
  const planner = new ExplorationPlanner({ propertyIds, seed, exhaustAfter });
  while (planner.next(1000).length > 0) { /* continue until exhausted */ }
  const summary = planner.summary();
  return Object.fromEntries(propertyIds.map(id => [id, summary.byProperty[id]?.planned ?? 0]));
}
