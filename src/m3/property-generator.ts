import { createHash } from 'node:crypto';
import { parseBlackBoxExperimentJson, type ExperimentSpec, type Hypothesis } from './contracts.js';
import { experimentSignature } from './interaction.js';

export const INSTANCE_PROPERTIES = {
  'P-I1-unconditional-enters-dest': 'inv-unconditional-trigger-enters-dest',
  'P-I2-false-condition-halts': 'inv-false-condition-halts-unqueued',
  'P-I3-queued-returns-true': 'inv-queued-trigger-returns-true',
  'P-I4-internal-keeps-state': 'inv-internal-transition-keeps-state',
  'P-I5-reflexive-same-state': 'inv-reflexive-transition-same-state',
  'P-I6-after-runs-on-success': 'inv-after-callback-runs-on-success',
  'P-I7-before-exception-halts': 'inv-before-exception-halts-transition',
  'P-I8-after-exception-keeps-change': 'inv-after-exception-keeps-state-change',
} as const;
export type InstancePropertyId = keyof typeof INSTANCE_PROPERTIES;
export const INSTANCE_PROPERTY_IDS = Object.freeze(Object.keys(INSTANCE_PROPERTIES) as InstancePropertyId[]);

export interface InstanceCheck {
  readonly field: 'state' | 'returned' | 'exceptionCategory' | 'traceIncludes';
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
  const queued = propertyId === 'P-I3-queued-returns-true';
  const other = (): string => {
    const value = pick(n - 1);
    return `q${value >= k ? value + 1 : value}`;
  };
  const any = (): string => `q${pick(n)}`;
  const okGuard = (): 'allow' | undefined => pick(2) === 0 ? undefined : 'allow';
  const okCallback = (): 'record' | undefined => pick(2) === 0 ? undefined : 'record';
  const target: Array<Record<string, string | null | undefined>> = [];
  const add = (dest: string | null, guard: string | undefined, callback: string | undefined): void => {
    target.push({ trigger: 'ev', source, dest, ...(guard === undefined ? {} : { guard }),
      ...(callback === undefined ? {} : { callback }) });
  };
  let count = 1;
  if (propertyId === 'P-I2-false-condition-halts' || queued) count = 1 + pick(2);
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
    }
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
  const operations = [
    ...Array.from({ length: k }, (_, i) => ({ op: 'trigger' as const, model: 'm0', trigger: `adv${i + 1}` })),
    { op: 'trigger' as const, model: 'm0', trigger: 'ev' },
    ...(pick(2) === 0 ? [{ op: 'get_state' as const, model: 'm0' }] : []),
  ];
  const spec = parseBlackBoxExperimentJson(JSON.stringify({ schemaVersion: 1, states, initialState: 'q0',
    transitions: [...prefix, ...target, ...distractors], queued, modelIds, operations }));
  const dest = target[0]?.dest;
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
    }
  })();
  const first = checks[0] as InstanceCheck;
  const predicate: Hypothesis['failurePredicate'] = { opIndex: k, field: first.field, expectedValue: first.expectedValue };
  const signature = createHash('sha256').update(JSON.stringify([propertyId, experimentSignature(spec, predicate)])).digest('hex');
  return freeze({ propertyId, oracleInvariantId: INSTANCE_PROPERTIES[propertyId], spec, opIndex: k,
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

export function instancePreconditionsHold(instance: PropertyInstance): boolean {
  const { spec, propertyId, opIndex } = instance;
  if (spec.queued !== (propertyId === 'P-I3-queued-returns-true')) return false;
  const target = spec.operations[opIndex];
  if (target?.op !== 'trigger' || !spec.modelIds.includes(target.model) || target.enqueueTrigger !== undefined) return false;
  let state = spec.initialState;
  for (let i = 0; i < opIndex; i++) {
    const op = spec.operations[i];
    if (op === undefined) return false;
    if (op.op === 'trigger' && op.model !== target.model) return false;
    if (op.op === 'add_model' || op.op === 'remove_model') return false;
    if (op.op !== 'trigger') continue;
    const matches = spec.transitions.filter(rule => rule.trigger === op.trigger && rule.source === state);
    if (matches.length !== 1) return false;
    const rule = matches[0];
    if (rule === undefined || (rule.guard !== undefined && rule.guard !== 'allow') ||
      (rule.callback !== undefined && rule.callback !== 'record') || rule.dest === null) return false;
    state = rule.dest;
  }
  const rules = spec.transitions.filter(rule => rule.trigger === target.trigger && rule.source === state);
  const simple = (rule: (typeof rules)[number]): boolean =>
    (rule.guard === undefined || rule.guard === 'allow') && (rule.callback === undefined || rule.callback === 'record');
  switch (propertyId) {
    case 'P-I1-unconditional-enters-dest':
    case 'P-I6-after-runs-on-success':
      return rules.length === 1 && rules[0]?.dest !== null && rules[0]?.dest !== state && simple(rules[0]);
    case 'P-I2-false-condition-halts':
    case 'P-I3-queued-returns-true': return rules.length > 0 && rules.every(rule => rule.guard === 'deny' &&
      (rule.callback === undefined || rule.callback === 'record'));
    case 'P-I4-internal-keeps-state': return rules.length === 1 && rules[0]?.dest === null && simple(rules[0]);
    case 'P-I5-reflexive-same-state': return rules.length === 1 && rules[0]?.dest === state && simple(rules[0]);
    case 'P-I7-before-exception-halts':
      return rules.length === 1 && rules[0]?.dest !== null &&
        simpleCallback(rules[0], 'throw_before_change') &&
        (rules[0]?.guard === undefined || rules[0]?.guard === 'allow');
    case 'P-I8-after-exception-keeps-change':
      return rules.length === 1 && rules[0]?.dest !== null && rules[0]?.dest !== state &&
        simpleCallback(rules[0], 'throw_after_change') &&
        (rules[0]?.guard === undefined || rules[0]?.guard === 'allow');
  }
}

function simpleCallback(rule: { readonly callback?: string }, expected: string): boolean {
  return rule.callback === expected;
}
