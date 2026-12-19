import { createHash } from 'node:crypto';
import type { ExperimentSpec, Hypothesis } from './contracts.js';

/** Behavioral interaction features an experiment exercises. A feature counts only when a trigger
 * operation (or a queued enqueueTrigger) actually names the transitions involved. */
export const INTERACTION_FEATURES = [
  'queued',
  'nested-trigger',
  'callback-raise-before',
  'callback-raise-after',
  'guard-toggle',
  'guard-fallthrough',
  'internal-transition',
  'reflexive-transition',
  'trigger-sequence',
  'undefined-trigger',
  'multi-model',
  'model-lifecycle',
] as const;
export type InteractionFeature = typeof INTERACTION_FEATURES[number];

/** Minimum features a Red hypothesis must combine; one feature alone restates a basic invariant. */
export const MIN_INTERACTION_FEATURES = 2;

const FEATURE_HINTS: Readonly<Record<InteractionFeature, string>> = {
  queued: 'queued machine (queued=true)',
  'nested-trigger': 'a trigger enqueued from inside another trigger (enqueueTrigger)',
  'callback-raise-before': 'a callback that raises before the state changes',
  'callback-raise-after': 'a callback that raises after the state changes',
  'guard-toggle': 'a toggle_once guard exercised more than once',
  'guard-fallthrough': 'two or more transitions sharing a trigger and source (first passing one wins)',
  'internal-transition': 'an internal transition (dest "")',
  'reflexive-transition': 'a reflexive transition (dest equals source)',
  'trigger-sequence': 'two or more trigger operations in one experiment',
  'undefined-trigger': 'a trigger name with no transition at all',
  'multi-model': 'two or more models on one machine',
  'model-lifecycle': 'add_model or remove_model during the experiment',
};

export const featureCatalogue = (): string[] => INTERACTION_FEATURES.map(feature => `${feature}: ${FEATURE_HINTS[feature]}`);

export function experimentFeatures(spec: ExperimentSpec): InteractionFeature[] {
  const fired = new Set<string>();
  let triggerOps = 0;
  let nested = false;
  let lifecycle = false;
  const perTrigger = new Map<string, number>();
  for (const op of spec.operations) {
    if (op.op === 'trigger') {
      triggerOps++;
      fired.add(op.trigger);
      perTrigger.set(op.trigger, (perTrigger.get(op.trigger) ?? 0) + 1);
      if (op.enqueueTrigger !== undefined) { nested = true; fired.add(op.enqueueTrigger); }
    } else if (op.op === 'add_model' || op.op === 'remove_model') {
      lifecycle = true;
    }
  }
  const used = spec.transitions.filter(t => fired.has(t.trigger));
  const features = new Set<InteractionFeature>();
  if (spec.queued && triggerOps > 0) features.add('queued');
  if (nested) features.add('nested-trigger');
  if (used.some(t => t.callback === 'throw_before_change')) features.add('callback-raise-before');
  if (used.some(t => t.callback === 'throw_after_change')) features.add('callback-raise-after');
  if (used.some(t => t.guard === 'toggle_once' && (perTrigger.get(t.trigger) ?? 0) + (nested ? 1 : 0) >= 2)) features.add('guard-toggle');
  const sharing = new Map<string, number>();
  for (const t of used) sharing.set(`${t.trigger}\u0000${t.source}`, (sharing.get(`${t.trigger}\u0000${t.source}`) ?? 0) + 1);
  if ([...sharing.values()].some(n => n >= 2)) features.add('guard-fallthrough');
  if (used.some(t => t.dest === null)) features.add('internal-transition');
  if (used.some(t => t.dest === t.source)) features.add('reflexive-transition');
  if (triggerOps >= 2) features.add('trigger-sequence');
  const defined = new Set(spec.transitions.map(t => t.trigger));
  if ([...fired].some(trigger => !defined.has(trigger))) features.add('undefined-trigger');
  if (spec.modelIds.length >= 2 && new Set(spec.operations.map(op => op.model)).size >= 2) features.add('multi-model');
  if (lifecycle) features.add('model-lifecycle');
  return INTERACTION_FEATURES.filter(feature => features.has(feature));
}

// "after:go" names its trigger after the last colon; only that part is renamed.
const canonTrace = (entry: string, rename: (trigger: string) => string) => {
  const cut = entry.lastIndexOf(':') + 1;
  return cut > 0 && cut < entry.length ? entry.slice(0, cut) + rename(entry.slice(cut)) : entry;
};
const byCodePoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Structural signature: the same experiment with renamed states, triggers or models matches. */
export function experimentSignature(spec: ExperimentSpec, predicate: Hypothesis['failurePredicate']): string {
  const names = new Map<string, string>();
  const canon = (kind: string, name: string | null) => {
    if (name === null) return null;
    const key = `${kind}\u0000${name}`;
    if (!names.has(key)) names.set(key, `${kind}${[...names.keys()].filter(k => k.startsWith(`${kind}\u0000`)).length}`);
    return names.get(key)!;
  };
  canon('s', spec.initialState);
  const transitions = spec.transitions.map(t => [canon('t', t.trigger), canon('s', t.source), canon('s', t.dest), t.guard ?? 'allow', t.callback ?? 'none']);
  const operations = spec.operations.map(op => op.op === 'trigger'
    ? [op.op, canon('m', op.model), canon('t', op.trigger), op.enqueueTrigger === undefined ? null : canon('t', op.enqueueTrigger)]
    : [op.op, canon('m', op.model)]);
  const expected = predicate.field === 'state' && typeof predicate.expectedValue === 'string'
    ? canon('s', predicate.expectedValue)
    : predicate.field === 'traceIncludes' && typeof predicate.expectedValue === 'string'
      ? canonTrace(predicate.expectedValue, trigger => canon('t', trigger)!)
      : predicate.expectedValue;
  return createHash('sha256').update(JSON.stringify([spec.queued, spec.modelIds.length, transitions, operations,
    [predicate.opIndex, predicate.field, expected]])).digest('hex');
}

/** Who proposed an explored experiment: a Red role or the operator's guided-investigation file. */
export type CoverageSource = 'white-red' | 'black-red' | 'operator';
export interface CoverageOrigin { readonly source: CoverageSource; readonly hypothesisId: string }

export type CoverageVerdict =
  | { readonly accepted: true; readonly features: readonly InteractionFeature[]; readonly newPairs: number; readonly signature: string }
  | { readonly accepted: false; readonly reason: 'trivial-restatement' | 'duplicate-experiment';
    readonly features: readonly InteractionFeature[] }
  | { readonly accepted: false; readonly reason: 'corroboration'; readonly features: readonly InteractionFeature[];
    readonly signature: string; readonly corroborates: CoverageOrigin };

const pairsOf = (features: readonly InteractionFeature[]) =>
  features.flatMap((a, i) => features.slice(i + 1).map(b => `${a}+${b}`));

/** Mission-wide exploration coverage: structural signatures already run and feature pairs already covered. */
export class ExplorationCoverage {
  /** Explored structural signatures, with the first source that proposed each (null when not attributed). */
  readonly #signatures = new Map<string, CoverageOrigin | null>();
  readonly #pairs = new Set<string>();
  readonly #features = new Map<InteractionFeature, number>();
  readonly #bySource = new Map<CoverageSource, { readonly signatures: Set<string>; readonly pairs: Set<string>;
    readonly features: Map<InteractionFeature, number> }>();

  #own(source: CoverageSource) {
    let own = this.#bySource.get(source);
    if (!own) {
      own = { signatures: new Set(), pairs: new Set(), features: new Map() };
      this.#bySource.set(source, own);
    }
    return own;
  }

  /** A structural repeat is never run again. A repeat proposed independently by a different source is a corroboration
   * of the first proposal (recorded, not executed); a repeat from the same source is a duplicate. */
  assess(hypothesis: Pick<Hypothesis, 'experimentSpec' | 'failurePredicate'>, source?: CoverageSource): CoverageVerdict {
    const features = experimentFeatures(hypothesis.experimentSpec);
    if (features.length < MIN_INTERACTION_FEATURES) return { accepted: false, reason: 'trivial-restatement', features };
    const signature = experimentSignature(hypothesis.experimentSpec, hypothesis.failurePredicate);
    if (this.#signatures.has(signature)) {
      if (source !== undefined && this.#bySource.get(source)?.signatures.has(signature)) {
        return { accepted: false, reason: 'duplicate-experiment', features };
      }
      const first = this.#signatures.get(signature) ?? null;
      return first !== null && source !== undefined && first.source !== source
        ? { accepted: false, reason: 'corroboration', features, signature, corroborates: first }
        : { accepted: false, reason: 'duplicate-experiment', features };
    }
    return { accepted: true, features, signature, newPairs: pairsOf(features).filter(pair => !this.#pairs.has(pair)).length };
  }

  /** Record an experiment that will run, whatever its source (Red role, operator guided or hydrated). */
  record(hypothesis: Pick<Hypothesis, 'experimentSpec' | 'failurePredicate'>, origin: CoverageOrigin | null = null): void {
    const features = experimentFeatures(hypothesis.experimentSpec);
    const signature = experimentSignature(hypothesis.experimentSpec, hypothesis.failurePredicate);
    if (!this.#signatures.has(signature)) this.#signatures.set(signature, origin === null ? null : Object.freeze({ ...origin }));
    for (const pair of pairsOf(features)) this.#pairs.add(pair);
    for (const feature of features) this.#features.set(feature, (this.#features.get(feature) ?? 0) + 1);
    if (origin !== null) {
      const own = this.#own(origin.source);
      own.signatures.add(signature);
      for (const pair of pairsOf(features)) own.pairs.add(pair);
      for (const feature of features) own.features.set(feature, (own.features.get(feature) ?? 0) + 1);
    }
  }

  /** A source independently proposed an explored structure: remembered as its own, so its repeat is a duplicate. */
  noteCorroboration(signature: string, source: CoverageSource): void {
    this.#own(source).signatures.add(signature);
  }

  /** Prompt-safe deterministic summary; the per-source form is what a Red role may see. */
  summary(source?: CoverageSource): { readonly experiments: number; readonly coveredFeaturePairs: readonly string[]; readonly uncoveredFeatures: readonly string[] } {
    const signatures = source === undefined ? this.#signatures : this.#own(source).signatures;
    const pairs = source === undefined ? this.#pairs : this.#own(source).pairs;
    const features = source === undefined ? this.#features : this.#own(source).features;
    return {
      experiments: signatures.size,
      coveredFeaturePairs: [...pairs].sort(byCodePoint).slice(0, 40),
      uncoveredFeatures: INTERACTION_FEATURES.filter(feature => !features.has(feature)),
    };
  }
}
