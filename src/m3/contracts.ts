import { createHash } from 'node:crypto';
import { count, exact, identifier, matches, sha } from '../m2/contracts.js';

export const MAX_EXPERIMENT_BYTES = 16 * 1024;
export const MAX_EXPERIMENT_OPS = 20;
export const MAX_STRUCTURED_OUTPUT_BYTES = 64 * 1024;

export const INVARIANT_SOURCE_TYPES = ['human', 'contract', 'test', 'doc', 'inferred', 'observed'] as const;
export type InvariantSourceType = typeof INVARIANT_SOURCE_TYPES[number];
export const INVARIANT_STATUSES = ['approved', 'supported', 'candidate', 'conflicted', 'stale'] as const;
export type InvariantStatus = typeof INVARIANT_STATUSES[number];

export const FINDING_CLASSIFICATIONS = [
  'verified', 'suspected', 'ambiguity', 'design_concern', 'duplicate', 'rejected',
] as const;
export type FindingClassification = typeof FINDING_CLASSIFICATIONS[number];

export const GUARD_NAMES = ['allow', 'deny', 'toggle_once'] as const;
export type GuardName = typeof GUARD_NAMES[number];

export const CALLBACK_BEHAVIORS = ['none', 'record', 'throw_before_change', 'throw_after_change'] as const;
export type CallbackBehavior = typeof CALLBACK_BEHAVIORS[number];

export const EXCEPTION_CATEGORIES = ['none', 'controlled_before_change', 'controlled_after_change', 'invalid_operation', 'infra_error'] as const;
export type ExceptionCategory = typeof EXCEPTION_CATEGORIES[number];

const NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,31}$/u;
const COMPONENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const CODE_OR_PATH_TOKEN = /(?:import\s|__import__|eval\s*\(|exec\s*\(|open\s*\(|subprocess|os\.|sys\.|\/|\\|\.\.)/iu;

function reject(msg = 'Invalid M3 discovery contract.'): never {
  throw new Error(msg);
}

function safeText(v: unknown, max: number): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= max && Buffer.byteLength(v, 'utf8') <= max && !v.includes('\0');
}

function parseStrictJsonObject(raw: string, maxBytes: number): Record<string, unknown> {
  if (typeof raw !== 'string' || Buffer.byteLength(raw, 'utf8') > maxBytes) reject('Payload exceeds size limit.');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    reject('Malformed JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) reject('Expected JSON object.');
  // Reject duplicate keys at every nesting depth (including escaped names).
  let tokenKeys = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] !== '"') continue;
    while (raw[++i] !== '"') if (raw[i] === '\\') i++;
    let next = i + 1;
    while (/[ \t\r\n]/u.test(raw[next] ?? '')) next++;
    if (raw[next] === ':') tokenKeys++;
  }
  function countKeys(node: unknown): number {
    if (Array.isArray(node)) return node.reduce<number>((sum, item) => sum + countKeys(item), 0);
    if (!node || typeof node !== 'object') return 0;
    return Object.values(node).reduce<number>((sum, val) => sum + 1 + countKeys(val), 0);
  }
  if (tokenKeys !== countKeys(parsed)) reject('Duplicate JSON keys rejected.');
  return parsed as Record<string, unknown>;
}

export interface Invariant {
  readonly id: string;
  readonly statement: string;
  readonly component: string;
  readonly sourceType: InvariantSourceType;
  readonly sourceRef: string;
  readonly applicableSha: string;
  readonly status: InvariantStatus;
  readonly rationale: string;
}

export function validateInvariant(value: unknown): Invariant {
  const r = exact(value, 'id', 'statement', 'component', 'sourceType', 'sourceRef', 'applicableSha', 'status', 'rationale');
  if (!matches(r.id, identifier) || !safeText(r.statement, 512) || !matches(r.component, COMPONENT_RE) ||
      !INVARIANT_SOURCE_TYPES.includes(r.sourceType as InvariantSourceType) ||
      !safeText(r.sourceRef, 256) || !matches(r.applicableSha, sha) ||
      !INVARIANT_STATUSES.includes(r.status as InvariantStatus) || !safeText(r.rationale, 512)) {
    reject('Invalid invariant schema.');
  }
  return Object.freeze({
    id: r.id,
    statement: r.statement,
    component: r.component,
    sourceType: r.sourceType as InvariantSourceType,
    sourceRef: r.sourceRef,
    applicableSha: r.applicableSha,
    status: r.status as InvariantStatus,
    rationale: r.rationale,
  });
}

/** Only an approved invariant (or explicit contract) can establish a behavioral violation. */
export function isAuthoritativeOracle(invariant: Invariant, baselineSha: string): boolean {
  return invariant.applicableSha === baselineSha &&
    invariant.status === 'approved' &&
    (invariant.sourceType === 'human' || invariant.sourceType === 'contract' || invariant.sourceType === 'test' || invariant.sourceType === 'doc');
}

export interface TransitionRule {
  readonly trigger: string;
  readonly source: string;
  readonly dest: string | null; // null represents an internal transition (no exit/enter)
  readonly guard?: GuardName;
  readonly callback?: CallbackBehavior;
}

export type BlackBoxOperation =
  | { readonly op: 'trigger'; readonly model: string; readonly trigger: string; readonly enqueueTrigger?: string }
  | { readonly op: 'get_state'; readonly model: string }
  | { readonly op: 'read_trace'; readonly model: string }
  | { readonly op: 'add_model'; readonly model: string }
  | { readonly op: 'remove_model'; readonly model: string };

export interface ExperimentSpec {
  readonly schemaVersion: 1;
  readonly states: readonly string[];
  readonly initialState: string;
  readonly transitions: readonly TransitionRule[];
  readonly queued: boolean;
  readonly modelIds: readonly string[];
  readonly operations: readonly BlackBoxOperation[];
}

function assertNoCodeOrPath(value: string): void {
  if (CODE_OR_PATH_TOKEN.test(value)) reject('Forbidden path or code token in black-box experiment.');
}

/** Validate untrusted JSON for the black-box structured PyTransitions P0 runner. */
export function parseBlackBoxExperimentJson(raw: string): ExperimentSpec {
  const obj = parseStrictJsonObject(raw, MAX_EXPERIMENT_BYTES);
  const r = exact(obj, 'schemaVersion', 'states', 'initialState', 'transitions', 'queued', 'modelIds', 'operations');
  if (r.schemaVersion !== 1 || typeof r.queued !== 'boolean') reject('Invalid experiment header.');
  if (!Array.isArray(r.states) || r.states.length < 1 || r.states.length > 16) reject('Invalid states list.');
  const states: string[] = [];
  for (const s of r.states) {
    if (typeof s !== 'string' || !NAME_RE.test(s) || states.includes(s)) reject('Invalid or duplicate state name.');
    assertNoCodeOrPath(s);
    states.push(s);
  }
  if (typeof r.initialState !== 'string' || !states.includes(r.initialState)) reject('Initial state not in allowlisted states.');

  if (!Array.isArray(r.modelIds) || r.modelIds.length < 1 || r.modelIds.length > 8) reject('Invalid modelIds.');
  const modelIds: string[] = [];
  for (const m of r.modelIds) {
    if (typeof m !== 'string' || !NAME_RE.test(m) || modelIds.includes(m)) reject('Invalid or duplicate model ID.');
    assertNoCodeOrPath(m);
    modelIds.push(m);
  }

  if (!Array.isArray(r.transitions) || r.transitions.length < 1 || r.transitions.length > 32) reject('Invalid transitions list.');
  const transitions: TransitionRule[] = [];
  const triggerNames = new Set<string>();
  for (const entry of r.transitions) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) reject('Invalid transition entry.');
    const t = entry as Record<string, unknown>;
    const allowedKeys = ['trigger', 'source', 'dest', 'guard', 'callback'];
    if (!Object.keys(t).every(k => allowedKeys.includes(k))) reject('Unexpected transition key.');
    if (typeof t.trigger !== 'string' || !NAME_RE.test(t.trigger)) reject('Invalid trigger name.');
    if (typeof t.source !== 'string' || !states.includes(t.source)) reject('Transition source not allowlisted.');
    if (t.dest !== null && (typeof t.dest !== 'string' || !states.includes(t.dest))) reject('Transition dest not allowlisted.');
    if (t.guard !== undefined && !GUARD_NAMES.includes(t.guard as GuardName)) reject('Unknown guard name.');
    if (t.callback !== undefined && !CALLBACK_BEHAVIORS.includes(t.callback as CallbackBehavior)) reject('Unknown callback behavior.');
    assertNoCodeOrPath(t.trigger);
    triggerNames.add(t.trigger);
    transitions.push(Object.freeze({
      trigger: t.trigger,
      source: t.source,
      dest: t.dest === null ? null : t.dest,
      ...(t.guard !== undefined ? { guard: t.guard as GuardName } : {}),
      ...(t.callback !== undefined ? { callback: t.callback as CallbackBehavior } : {}),
    }));
  }

  if (!Array.isArray(r.operations) || r.operations.length < 1 || r.operations.length > MAX_EXPERIMENT_OPS) {
    reject('Invalid operations count.');
  }
  const operations: BlackBoxOperation[] = [];
  for (const opRaw of r.operations) {
    if (!opRaw || typeof opRaw !== 'object' || Array.isArray(opRaw)) reject('Invalid operation entry.');
    const op = opRaw as Record<string, unknown>;
    if (typeof op.model !== 'string' || !modelIds.includes(op.model)) reject('Operation model not declared.');
    if (op.op === 'trigger') {
      const hasEnqueue = Object.hasOwn(op, 'enqueueTrigger');
      if (Object.keys(op).length !== 3 + Number(hasEnqueue) || typeof op.trigger !== 'string' || !triggerNames.has(op.trigger)) {
        reject('Invalid trigger operation.');
      }
      if (hasEnqueue && (typeof op.enqueueTrigger !== 'string' || !triggerNames.has(op.enqueueTrigger))) {
        reject('Invalid enqueueTrigger name.');
      }
      operations.push(Object.freeze({
        op: 'trigger',
        model: op.model,
        trigger: op.trigger,
        ...(hasEnqueue ? { enqueueTrigger: op.enqueueTrigger as string } : {}),
      }));
    } else if (op.op === 'get_state' || op.op === 'read_trace' || op.op === 'add_model' || op.op === 'remove_model') {
      if (Object.keys(op).length !== 2) reject('Unexpected keys in operation.');
      operations.push(Object.freeze({ op: op.op, model: op.model }));
    } else {
      reject('Unsupported black-box operation.');
    }
  }

  return Object.freeze({
    schemaVersion: 1,
    states: Object.freeze(states),
    initialState: r.initialState,
    transitions: Object.freeze(transitions),
    queued: r.queued,
    modelIds: Object.freeze(modelIds),
    operations: Object.freeze(operations),
  });
}

export interface NormalizedOperationObservation {
  readonly index: number;
  readonly op: BlackBoxOperation['op'];
  readonly model: string;
  readonly returned: boolean | string | readonly string[] | null;
  readonly state: string | null;
  readonly trace: readonly string[];
  readonly exceptionCategory: ExceptionCategory;
}

export interface ExperimentResult {
  readonly id: string;
  readonly origin: 'live' | 'simulated';
  readonly targetSha: string;
  readonly runnerVersion: string;
  readonly imageDigest: string;
  readonly seed: number;
  readonly timeoutMs: number;
  readonly status: 'pass' | 'assertion_failure' | 'infra_error' | 'timeout' | 'rejected';
  readonly observations: readonly NormalizedOperationObservation[];
  readonly exitCode: number;
  readonly artifactIds: readonly string[];
}

export interface Hypothesis {
  readonly id: string;
  readonly role: 'white-red' | 'black-red';
  readonly sessionId: string;
  readonly component: string;
  readonly expected: string;
  readonly oracleInvariantId: string;
  readonly experimentSpec: ExperimentSpec;
  readonly failurePredicate: {
    readonly opIndex: number;
    readonly field: 'state' | 'returned' | 'exceptionCategory' | 'traceIncludes';
    readonly expectedValue: string | boolean;
  };
  readonly estimatedEffort: 0 | 1 | 2 | 3;
  readonly novelty: 0 | 1 | 2 | 3;
  readonly rationale: string;
}

export interface Finding {
  readonly id: string;
  readonly hypothesisIds: readonly string[];
  readonly component: string;
  readonly baselineSha: string;
  readonly classification: FindingClassification;
  readonly expected: string;
  readonly observed: string;
  readonly oracleRef: string;
  readonly reproductionArtifacts: readonly string[];
  readonly frequency: number;
  readonly severity: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
  readonly rootCause: string | null;
  readonly uncertainty: string;
  readonly duplicateOf: string | null;
}

export function hypothesisFingerprint(hypothesis: Pick<Hypothesis, 'component' | 'oracleInvariantId' | 'experimentSpec'>, failureSignature: string): string {
  const ops = hypothesis.experimentSpec.operations.map(op =>
    op.op === 'trigger'
      ? `trigger:${op.model}:${op.trigger}${op.enqueueTrigger ? `+${op.enqueueTrigger}` : ''}`
      : `${op.op}:${op.model}`);
  return createHash('sha256')
    .update(JSON.stringify([hypothesis.component, hypothesis.oracleInvariantId, ops, failureSignature]))
    .digest('hex');
}

export function validateHypothesis(value: unknown): Hypothesis {
  if (!value || typeof value !== 'object' || Array.isArray(value)) reject('Invalid hypothesis.');
  const r = exact(value,
    'id', 'role', 'sessionId', 'component', 'expected', 'oracleInvariantId',
    'experimentSpec', 'failurePredicate', 'estimatedEffort', 'novelty', 'rationale',
  );
  if (!matches(r.id, identifier) ||
      (r.role !== 'white-red' && r.role !== 'black-red') ||
      !matches(r.sessionId, identifier) ||
      !matches(r.component, COMPONENT_RE) ||
      !safeText(r.expected, 256) ||
      !matches(r.oracleInvariantId, identifier) ||
      !count(r.estimatedEffort, 3) || !count(r.novelty, 3) ||
      !safeText(r.rationale, 512)) {
    reject('Invalid hypothesis fields.');
  }
  const spec = parseBlackBoxExperimentJson(JSON.stringify(r.experimentSpec));
  const pred = exact(r.failurePredicate, 'opIndex', 'field', 'expectedValue');
  if (!count(pred.opIndex, spec.operations.length - 1) ||
      !['state', 'returned', 'exceptionCategory', 'traceIncludes'].includes(String(pred.field)) ||
      (typeof pred.expectedValue !== 'string' && typeof pred.expectedValue !== 'boolean')) {
    reject('Invalid failure predicate.');
  }
  return Object.freeze({
    id: r.id,
    role: r.role,
    sessionId: r.sessionId,
    component: r.component,
    expected: r.expected,
    oracleInvariantId: r.oracleInvariantId,
    experimentSpec: spec,
    failurePredicate: Object.freeze({
      opIndex: pred.opIndex,
      field: pred.field as Hypothesis['failurePredicate']['field'],
      expectedValue: pred.expectedValue,
    }),
    estimatedEffort: r.estimatedEffort as 0 | 1 | 2 | 3,
    novelty: r.novelty as 0 | 1 | 2 | 3,
    rationale: r.rationale,
  });
}
