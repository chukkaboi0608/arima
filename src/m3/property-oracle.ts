import { createHash } from 'node:crypto';
import type { ExperimentSpec, TransitionRule } from './contracts.js';
import { PROPERTY_BASELINE_SHA, PROPERTY_CATALOGUE, PROPERTY_RUNNER_VERSION, UNIVERSAL_PRECONDITIONS, type PropertyDefinition } from './property-catalogue.js';
import type { InstanceCheck } from './property-generator.js';

/** JSON with object keys sorted at every depth; arrays keep their order. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).filter(key => record[key] !== undefined).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  throw new Error('Unsupported value in canonical JSON.');
}

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
export function propertyDefinitionDigest(definition: PropertyDefinition): string {
  return sha256(canonicalJson(definition));
}
export function catalogueDigest(catalogue: readonly PropertyDefinition[] = PROPERTY_CATALOGUE): string {
  return sha256(canonicalJson({
    baselineSha: PROPERTY_BASELINE_SHA,
    runnerVersion: PROPERTY_RUNNER_VERSION,
    universal: UNIVERSAL_PRECONDITIONS,
    properties: [...catalogue].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
      .map(d => ({ id: d.id, digest: propertyDefinitionDigest(d) })),
  }));
}
export function findProperty(id: string, catalogue: readonly PropertyDefinition[] = PROPERTY_CATALOGUE): PropertyDefinition | undefined {
  return catalogue.find(definition => definition.id === id);
}

export interface TargetContext {
  /** State of the target model just before the target operation. */
  readonly state: string;
  /** The single transition applied by each prefix trigger on the target model, in order. */
  readonly prefixRules: readonly TransitionRule[];
  readonly prefixTrace: readonly string[];
  readonly consumedToggleKeys: readonly string[];
  /** Transitions for the target trigger from `state`, in declaration order. */
  readonly rules: readonly TransitionRule[];
  readonly targetModel: string;
  readonly targetTrigger: string;
  readonly targetEnqueue: string | null;
}
/** The universal preconditions of the catalogue; null when any fails. */
export function replayToTarget(spec: ExperimentSpec, opIndex: number, options: { readonly toggleAware?: boolean; readonly allowTargetEnqueue?: boolean } = {}): TargetContext | null {
  if (spec.transitions.some(rule => rule.guard !== undefined && rule.guard !== 'allow' && rule.guard !== 'deny' &&
    !(options.toggleAware && rule.guard === 'toggle_once'))) return null;
  const triggers = [...spec.transitions.map(rule => rule.trigger), ...spec.operations.flatMap(op => op.op === 'trigger' ? [op.trigger] : [])];
  if (triggers.some(trigger => trigger.startsWith('to_') || trigger.startsWith('is_') || trigger.startsWith('may_') ||
    trigger === 'trigger' || trigger === 'may_trigger' || trigger === 'state')) return null;
  if (!Number.isInteger(opIndex) || opIndex < 0 || opIndex >= spec.operations.length) return null;
  const target = spec.operations[opIndex];
  if (target?.op !== 'trigger' || !spec.modelIds.includes(target.model) ||
    (target.enqueueTrigger !== undefined && !options.allowTargetEnqueue)) return null;
  let state = spec.initialState;
  const prefixRules: TransitionRule[] = [];
  const prefixTrace: string[] = [];
  const consumed = new Set<string>();
  for (let i = 0; i < opIndex; i++) {
    const op = spec.operations[i];
    if (op === undefined || op.op === 'add_model' || op.op === 'remove_model' || (op.op === 'trigger' && op.enqueueTrigger !== undefined)) return null;
    if (op.op !== 'trigger') continue;
    if (op.model !== target.model) return null;
    const matches = spec.transitions.filter(rule => rule.trigger === op.trigger && rule.source === state);
    if (matches.length !== 1) return null;
    const rule = matches[0];
    // Universal precondition: prefix destinations are non-null. Only P-N8's toggle-aware replay admits its internal first call.
    if (rule === undefined || (rule.callback !== undefined && rule.callback !== 'record') ||
      (rule.dest === null && !options.toggleAware)) return null;
    if (rule.guard === 'deny') return null;
    if (rule.guard === 'toggle_once') {
      if (!options.toggleAware) return null;
      const key = `${op.model}:${rule.trigger}:${rule.source}`;
      if (consumed.has(key)) return null;
      consumed.add(key);
    }
    prefixRules.push(rule);
    prefixTrace.push(`before:${op.trigger}`, `after:${op.trigger}`);
    if (rule.dest !== null) state = rule.dest;
  }
  const rules = spec.transitions.filter(rule => rule.trigger === target.trigger && rule.source === state);
  return Object.freeze({ state, prefixRules: Object.freeze(prefixRules), prefixTrace: Object.freeze(prefixTrace),
    consumedToggleKeys: Object.freeze([...consumed]), rules: Object.freeze(rules), targetModel: target.model, targetTrigger: target.trigger,
    targetEnqueue: target.enqueueTrigger ?? null });
}

export function deriveExpectedObservations(propertyId: string, spec: ExperimentSpec, opIndex: number): readonly InstanceCheck[] | null {
  const def = findProperty(propertyId);
  if (def === undefined || !def.executable ||
    (def.authority !== 'authoritative-candidate' && def.authority !== 'exploratory')) return null;
  const nested = propertyId === 'P-N4-unqueued-nested-trigger-immediate' || propertyId === 'P-N6-queued-exception-discards-queue';
  const context = replayToTarget(spec, opIndex, { toggleAware: propertyId === 'P-N8-condition-reevaluated-per-call', allowTargetEnqueue: nested });
  if (context === null) return null;
  const { state, rules } = context;
  const target = { trigger: context.targetTrigger };
  const ok = (rule: (typeof rules)[number]): boolean =>
    (rule.guard === undefined || rule.guard === 'allow') && (rule.callback === undefined || rule.callback === 'record');
  const check = (field: InstanceCheck['field'], expectedValue: string | boolean): InstanceCheck => Object.freeze({ field, expectedValue });
  const T = target.trigger;
  const passes = (rule: (typeof rules)[number]): boolean => rule.guard === undefined || rule.guard === 'allow';
  const quiet = (rule: (typeof rules)[number]): boolean => rule.callback === undefined || rule.callback === 'record';
  const exec = (trigger: string): string[] => [...context.prefixTrace, `before:${trigger}`, `after:${trigger}`];
  const one = rules.length === 1 ? rules[0] : undefined;
  const enter = one !== undefined && one.dest !== null && one.dest !== state && ok(one);
  let result: InstanceCheck[] | null = null;
  switch (propertyId) {
    case 'P-N1-first-match-wins':
      if (!spec.queued && rules.length >= 2 && rules[0] !== undefined && passes(rules[0]) && quiet(rules[0]))
        result = [check('returned', true), check('state', rules[0].dest ?? state), check('traceEquals', JSON.stringify(exec(T)))];
      break;
    case 'P-N2-failed-condition-falls-through': {
      const j = rules.findIndex(rule => rule.guard !== 'deny');
      const candidate = j >= 0 ? rules[j] : undefined;
      if (!spec.queued && j >= 1 && candidate !== undefined &&
        rules.slice(0, j).every(rule => rule.guard === 'deny' && quiet(rule)) && passes(candidate) && quiet(candidate))
        result = [check('returned', true), check('state', candidate.dest ?? state), check('traceEquals', JSON.stringify(exec(T)))];
      break;
    }
    case 'P-N4-unqueued-nested-trigger-immediate': {
      const T2 = context.targetEnqueue;
      const outer = rules.length === 1 ? rules[0] : undefined;
      const D = outer?.dest ?? state;
      const nestedRules = T2 === null ? [] : spec.transitions.filter(rule => rule.trigger === T2 && rule.source === D);
      const first = nestedRules[0];
      if (!spec.queued && T2 !== null && outer !== undefined && ok(outer) && first !== undefined && ok(first)) {
        const D2 = first.dest ?? D;
        result = [check('returned', true), check('state', D2),
          check('traceEquals', JSON.stringify([...context.prefixTrace, `before:${T}`, `after:${T}`, `before:${T2}`, `after:${T2}`]))];
      }
      break;
    }
    case 'P-N6-queued-exception-discards-queue': {
      const T2 = context.targetEnqueue;
      const outer = rules.length === 1 ? rules[0] : undefined;
      const defined = T2 !== null && spec.transitions.some(rule => rule.trigger === T2);
      if (spec.queued && T2 !== null && defined && outer !== undefined && passes(outer) && outer.callback === 'throw_after_change')
        result = [check('state', outer.dest ?? state), check('exceptionCategory', 'controlled_after_change'), check('returned', false),
          check('traceEquals', JSON.stringify([...context.prefixTrace, `before:${T}`, `after:${T}`]))];
      break;
    }
    case 'P-N8-condition-reevaluated-per-call': {
      const previous = spec.operations[opIndex - 1];
      const lastRule = context.prefixRules.at(-1);
      const key = `${context.targetModel}:${T}:${state}`;
      const noEarlierUse = context.prefixRules.slice(0, -1).every(rule => rule.trigger !== T || rule.source !== state);
      const noOtherToggle = spec.transitions.every(rule => rule === one || rule.guard !== 'toggle_once');
      if (!spec.queued && rules.length === 1 && one?.guard === 'toggle_once' && quiet(one) &&
        (one.dest === null || one.dest === state) && previous?.op === 'trigger' && previous.model === context.targetModel &&
        previous.trigger === T && context.consumedToggleKeys.includes(key) && lastRule?.trigger === T &&
        lastRule.source === state && noEarlierUse && noOtherToggle)
        result = [check('returned', false), check('state', state), check('traceEquals', JSON.stringify(context.prefixTrace))];
      break;
    }
    case 'P-I1-unconditional-enters-dest':
      if (!spec.queued && enter && one !== undefined) result = [check('returned', true), check('state', one.dest as string)];
      break;
    case 'P-I2-false-condition-halts':
      if (!spec.queued && rules.length >= 1 && rules.every(rule => rule.guard === 'deny' && (rule.callback === undefined || rule.callback === 'record')))
        result = [check('returned', false), check('state', state)];
      break;
    case 'P-I3-queued-returns-true':
      if (spec.queued && !spec.operations.some(op => op.op === 'trigger' && op.enqueueTrigger !== undefined) && rules.length >= 1 &&
        rules.every(rule => rule.guard === 'deny' && (rule.callback === undefined || rule.callback === 'record')))
        result = [check('returned', true), check('state', state)];
      break;
    case 'P-I4-internal-keeps-state':
      if (!spec.queued && one !== undefined && one.dest === null && ok(one))
        result = [check('state', state), check('traceIncludes', `before:${T}`), check('traceIncludes', `after:${T}`)];
      break;
    case 'P-I5-reflexive-same-state':
      if (!spec.queued && one !== undefined && one.dest === state && ok(one))
        result = [check('state', state), check('traceIncludes', `after:${T}`)];
      break;
    case 'P-I6-after-runs-on-success':
      if (!spec.queued && enter && one !== undefined)
        result = [check('state', one.dest as string), check('traceIncludes', `after:${T}`)];
      break;
    case 'P-I7-before-exception-halts':
      if (!spec.queued && one !== undefined && one.dest !== null && (one.guard === undefined || one.guard === 'allow') && one.callback === 'throw_before_change')
        result = [check('state', state), check('exceptionCategory', 'controlled_before_change')];
      break;
    case 'P-I8-after-exception-keeps-change':
      if (!spec.queued && one !== undefined && one.dest !== null && one.dest !== state &&
        (one.guard === undefined || one.guard === 'allow') && one.callback === 'throw_after_change')
        result = [check('state', one.dest), check('exceptionCategory', 'controlled_after_change')];
      break;
  }
  return result === null ? null : Object.freeze(result);
}
