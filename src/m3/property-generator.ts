import { createHash } from 'node:crypto';
import { parseBlackBoxExperimentJson, type ExperimentSpec, type Hypothesis } from './contracts.js';
import { experimentSignature } from './interaction.js';
import { deriveExpectedObservations } from './property-oracle.js';

export const INSTANCE_PROPERTIES = {
  'P-I1-unconditional-enters-dest': 'inv-unconditional-trigger-enters-dest',
  'P-I2-false-condition-halts': 'inv-false-condition-halts-unqueued',
  'P-I3-queued-returns-true': 'inv-queued-trigger-returns-true',
  'P-I4-internal-keeps-state': 'inv-internal-transition-keeps-state',
  'P-I5-reflexive-same-state': 'inv-reflexive-transition-same-state',
  'P-I6-after-runs-on-success': 'inv-after-callback-runs-on-success',
  'P-I7-before-exception-halts': 'inv-before-exception-halts-transition',
  'P-I8-after-exception-keeps-change': 'inv-after-exception-keeps-state-change',
  'P-N1-first-match-wins': 'inv-first-match-wins',
  'P-N2-failed-condition-falls-through': 'inv-failed-condition-falls-through',
  'P-N8-condition-reevaluated-per-call': 'inv-condition-reevaluated-per-call',
  'P-N4-unqueued-nested-trigger-immediate': 'inv-unqueued-nested-trigger-immediate',
  'P-N6-queued-exception-discards-queue': 'inv-queued-exception-discards-queue',
} as const;
export type InstancePropertyId = keyof typeof INSTANCE_PROPERTIES;
export const INSTANCE_PROPERTY_IDS = Object.freeze(Object.keys(INSTANCE_PROPERTIES) as InstancePropertyId[]);

export interface InstanceCheck {
  readonly field: 'state' | 'returned' | 'exceptionCategory' | 'traceIncludes' | 'traceEquals';
  readonly expectedValue: string | boolean;
}
export interface PropertyInstance {
  readonly propertyId: InstancePropertyId;
  readonly oracleInvariantId: string;
  readonly spec: ExperimentSpec;
  readonly opIndex: number;
  readonly checks: readonly InstanceCheck[];
  readonly signature: string;
}

const freeze = <T extends object>(value: T): Readonly<T> => Object.freeze(value);

export function createRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
}

export function generateInstance(propertyId: InstancePropertyId, rng: () => number): PropertyInstance {
  const pick = (n: number): number => rng() % n;
  const n = 2 + pick(4);
  const states = Array.from({ length: n }, (_, i) => `q${i}`);
  const k = pick(n);
  const source = `q${k}`;
  const queued = propertyId === 'P-I3-queued-returns-true' || propertyId === 'P-N6-queued-exception-discards-queue';
  const other = (): string => {
    const value = pick(n - 1);
    return `q${value >= k ? value + 1 : value}`;
  };
  const any = (): string => `q${pick(n)}`;
  const okGuard = (): 'allow' | undefined => pick(2) === 0 ? undefined : 'allow';
  const okCallback = (): 'record' | undefined => pick(2) === 0 ? undefined : 'record';
  const passDest = (): string | null => [other, () => source, () => null][pick(3)]!();
  const anyGuard = (): string | undefined => [undefined, 'allow', 'deny'][pick(3)];
  const anyCallback = (): string | undefined => [undefined, 'record', 'throw_before_change', 'throw_after_change'][pick(4)];
  const anyDest = (): string | null => pick(4) === 0 ? null : any();
  const target: Array<Record<string, string | null | undefined>> = [];
  const add = (dest: string | null, guard: string | undefined, callback: string | undefined): void => {
    target.push({ trigger: 'ev', source, dest, ...(guard === undefined ? {} : { guard }),
      ...(callback === undefined ? {} : { callback }) });
  };
  let count = 1;
  if (propertyId === 'P-I2-false-condition-halts' || propertyId === 'P-I3-queued-returns-true') count = 1 + pick(2);
  for (let i = 0; i < count; i++) {
    switch (propertyId) {
      case 'P-I1-unconditional-enters-dest':
      case 'P-I6-after-runs-on-success': add(other(), okGuard(), okCallback()); break;
      case 'P-I2-false-condition-halts':
      case 'P-I3-queued-returns-true': add(any(), 'deny', okCallback()); break;
      case 'P-I4-internal-keeps-state': add(null, okGuard(), okCallback()); break;
      case 'P-I5-reflexive-same-state': add(source, okGuard(), okCallback()); break;
      case 'P-I7-before-exception-halts': add(any(), okGuard(), 'throw_before_change'); break;
      case 'P-I8-after-exception-keeps-change': add(other(), okGuard(), 'throw_after_change'); break;
      case 'P-N1-first-match-wins': {
        add(passDest(), okGuard(), okCallback());
        const later = 1 + pick(3);
        for (let j = 0; j < later; j++) add(anyDest(), anyGuard(), anyCallback());
        break;
      }
      case 'P-N2-failed-condition-falls-through': {
        const denied = 1 + pick(3);
        for (let j = 0; j < denied; j++) add(anyDest(), 'deny', okCallback());
        add(passDest(), okGuard(), okCallback());
        const later = pick(3);
        for (let j = 0; j < later; j++) add(anyDest(), anyGuard(), anyCallback());
        break;
      }
      case 'P-N8-condition-reevaluated-per-call':
        add(pick(2) === 0 ? source : null, 'toggle_once', okCallback());
        break;
      case 'P-N4-unqueued-nested-trigger-immediate':
        add(passDest(), okGuard(), okCallback());
        break;
      case 'P-N6-queued-exception-discards-queue':
        add(passDest(), okGuard(), 'throw_after_change');
        break;
    }
  }
  const outerDest = target[0]?.dest ?? source;
  if (propertyId === 'P-N4-unqueued-nested-trigger-immediate') {
    target.push({ trigger: 'nx', source: outerDest, dest: [other, () => outerDest, () => null][pick(3)]!(), guard: okGuard(), callback: okCallback() });
  } else if (propertyId === 'P-N6-queued-exception-discards-queue') {
    target.push({ trigger: 'nx', source: any(), dest: anyDest(), guard: okGuard(), callback: okCallback() });
  }
  const prefix = Array.from({ length: k }, (_, i) => ({ trigger: `adv${i + 1}`, source: `q${i}`,
    dest: `q${i + 1}` }));
  const distractors = Array.from({ length: pick(4) }, (_, i) => {
    const guard = [undefined, 'allow', 'deny'][pick(3)];
    const callback = [undefined, 'record', 'throw_before_change', 'throw_after_change'][pick(4)];
    const dest = pick(4) === 0 ? null : any();
    return { trigger: `dx${i}`, source: any(), dest, ...(guard === undefined ? {} : { guard }),
      ...(callback === undefined ? {} : { callback }) };
  });
  const modelIds = pick(2) === 0 ? ['m0'] : ['m0', 'm1'];
  const ev = { op: 'trigger' as const, model: 'm0', trigger: 'ev' };
  const operations = [
    ...Array.from({ length: k }, (_, i) => ({ op: 'trigger' as const, model: 'm0', trigger: `adv${i + 1}` })),
    ...(propertyId === 'P-N8-condition-reevaluated-per-call' ? [ev, ev] : [propertyId === 'P-N4-unqueued-nested-trigger-immediate' || propertyId === 'P-N6-queued-exception-discards-queue' ? { ...ev, enqueueTrigger: 'nx' } : ev]),
    ...(pick(2) === 0 ? [{ op: 'get_state' as const, model: 'm0' }] : []),
  ];
  const spec = parseBlackBoxExperimentJson(JSON.stringify({ schemaVersion: 1, states, initialState: 'q0',
    transitions: [...prefix, ...target, ...distractors], queued, modelIds, operations }));
  const dest = target[0]?.dest;
  const prefixTrace = Array.from({ length: k }, (_, i) => [`before:adv${i + 1}`, `after:adv${i + 1}`]).flat();
  const ran = JSON.stringify([...prefixTrace, 'before:ev', 'after:ev']);
  const landed = (rule: Record<string, string | null | undefined> | undefined) => (rule?.dest ?? source) as string;
  const checks: InstanceCheck[] = (() => {
    switch (propertyId) {
      case 'P-I1-unconditional-enters-dest':
        return [{ field: 'returned', expectedValue: true }, { field: 'state', expectedValue: dest as string }];
      case 'P-I2-false-condition-halts':
        return [{ field: 'returned', expectedValue: false }, { field: 'state', expectedValue: source }];
      case 'P-I3-queued-returns-true':
        return [{ field: 'returned', expectedValue: true }, { field: 'state', expectedValue: source }];
      case 'P-I4-internal-keeps-state':
        return [{ field: 'state', expectedValue: source }, { field: 'traceIncludes', expectedValue: 'before:ev' },
          { field: 'traceIncludes', expectedValue: 'after:ev' }];
      case 'P-I5-reflexive-same-state':
        return [{ field: 'state', expectedValue: source }, { field: 'traceIncludes', expectedValue: 'after:ev' }];
      case 'P-I6-after-runs-on-success':
        return [{ field: 'state', expectedValue: dest as string }, { field: 'traceIncludes', expectedValue: 'after:ev' }];
      case 'P-I7-before-exception-halts':
        return [{ field: 'state', expectedValue: source },
          { field: 'exceptionCategory', expectedValue: 'controlled_before_change' }];
      case 'P-I8-after-exception-keeps-change':
        return [{ field: 'state', expectedValue: dest as string },
          { field: 'exceptionCategory', expectedValue: 'controlled_after_change' }];
      case 'P-N1-first-match-wins':
        return [{ field: 'returned', expectedValue: true }, { field: 'state', expectedValue: landed(target[0]) },
          { field: 'traceEquals', expectedValue: ran }];
      case 'P-N2-failed-condition-falls-through':
        return [{ field: 'returned', expectedValue: true }, { field: 'state', expectedValue: landed(target.find(r => r.guard !== 'deny')) },
          { field: 'traceEquals', expectedValue: ran }];
      case 'P-N8-condition-reevaluated-per-call':
        return [{ field: 'returned', expectedValue: false }, { field: 'state', expectedValue: source },
          { field: 'traceEquals', expectedValue: ran }];
      case 'P-N4-unqueued-nested-trigger-immediate': {
        const nested = target.find(rule => rule.trigger === 'nx');
        return [{ field: 'returned', expectedValue: true }, { field: 'state', expectedValue: nested?.dest ?? outerDest },
          { field: 'traceEquals', expectedValue: JSON.stringify([...prefixTrace, 'before:ev', 'after:ev', 'before:nx', 'after:nx']) }];
      }
      case 'P-N6-queued-exception-discards-queue':
        return [{ field: 'state', expectedValue: landed(target[0]) },
          { field: 'exceptionCategory', expectedValue: 'controlled_after_change' }, { field: 'returned', expectedValue: false },
          { field: 'traceEquals', expectedValue: ran }];
    }
  })();
  // The signature's predicate names the first single-field check; an exact-trace check is never the first one.
  const first = checks.find((check): check is InstanceCheck & { field: Hypothesis['failurePredicate']['field'] } =>
    check.field !== 'traceEquals');
  if (first === undefined) throw new Error('Property instance has no single-field check.');
  const opIndex = propertyId === 'P-N8-condition-reevaluated-per-call' ? k + 1 : k;
  const predicate: Hypothesis['failurePredicate'] = { opIndex, field: first.field, expectedValue: first.expectedValue };
  const signature = createHash('sha256').update(JSON.stringify([propertyId, experimentSignature(spec, predicate)])).digest('hex');
  return freeze({ propertyId, oracleInvariantId: INSTANCE_PROPERTIES[propertyId], spec, opIndex,
    checks: Object.freeze(checks.map(check => freeze(check))), signature });
}

export function* enumerateInstances(propertyId: InstancePropertyId, seed: number, maxAttempts: number): Generator<PropertyInstance> {
  const rng = createRng(seed);
  const seen = new Set<string>();
  for (let i = 0; i < maxAttempts; i++) {
    const instance = generateInstance(propertyId, rng);
    if (!seen.has(instance.signature)) {
      seen.add(instance.signature);
      yield instance;
    }
  }
}

/** Preconditions are checked by the independent oracle: an instance qualifies only if the oracle derives the same checks. */
export function instancePreconditionsHold(instance: PropertyInstance): boolean {
  const derived = deriveExpectedObservations(instance.propertyId, instance.spec, instance.opIndex);
  return derived !== null && derived.length === instance.checks.length &&
    derived.every((check, i) => check.field === instance.checks[i]?.field && check.expectedValue === instance.checks[i]?.expectedValue);
}
