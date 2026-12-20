import { createHash } from 'node:crypto';
import {
  parseInvocationPlan,
  type CanonicalValue,
  type InvocationPlan,
  type InvocationValue,
  type StepRecord,
} from '../local/python-invocation-runner.js';

export interface Citation { readonly path: string; readonly line: number; readonly quote: string }
export type ContractValue = InvocationValue | { readonly input: string };
export interface ContractStep {
  readonly call: string;
  readonly target?: { readonly ref: number };
  readonly args: readonly ContractValue[];
  readonly kwargs?: Readonly<Record<string, ContractValue>>;
}
export type Assertion =
  | { readonly kind: 'value-equals'; readonly step: number; readonly expected: { readonly input: string } | CanonicalValue }
  | { readonly kind: 'same-value'; readonly steps: readonly [number, number] }
  | { readonly kind: 'raises'; readonly step: number; readonly typeSuffix: string };
export interface ContractExample { readonly inputs: Readonly<Record<string, InvocationValue>>; readonly cited: boolean }
export interface ContractProposal {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly statement: string;
  readonly citations: readonly Citation[];
  readonly modules: readonly string[];
  readonly steps: readonly ContractStep[];
  readonly assertions: readonly Assertion[];
  readonly examples: readonly ContractExample[];
}
export type ContractClass = 'supported' | 'unsupported' | 'incorrect-oracle' | 'ambiguous-behaviour' | 'potential-baseline-defect';
export interface ExampleOutcome {
  readonly index: number;
  readonly cited: boolean;
  readonly status: 'held' | 'violated' | 'unsupported' | 'nondeterministic' | 'infra';
  readonly detail: string;
}
export const CONTRACT_VALIDATOR_VERSION = 'contract-validator-v2';
export interface ContractValidation {
  readonly validatorVersion: string;
  readonly contractId: string;
  readonly contractSha256: string;
  readonly classification: ContractClass;
  readonly reasons: readonly string[];
  readonly outcomes: readonly ExampleOutcome[];
  readonly authoritative: false;
}
export type ContractRunner = (plan: InvocationPlan, runIndex: 0 | 1) => Promise<{
  readonly status: 'pass' | 'timeout' | 'infra_error';
  readonly steps: readonly StepRecord[];
}>;

function fail(): never { throw new Error('Invalid contract proposal.'); }
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const keys = (value: Record<string, unknown>, allowed: readonly string[]): boolean => Object.keys(value).every(key => allowed.includes(key));
const inputRef = (v: unknown): v is { readonly input: string } => object(v) && Object.keys(v).length === 1 && typeof v.input === 'string';
const validValue = (v: unknown): v is ContractValue => inputRef(v) || v === null || typeof v === 'boolean' ||
  typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)) ||
  (Array.isArray(v) && v.every(validValue)) ||
  (object(v) && Object.keys(v).length === 1 && Number.isInteger(v.ref) && (v.ref as number) >= 0);
const canonical = (v: unknown): v is CanonicalValue => v === null || typeof v === 'boolean' || typeof v === 'string' ||
  (typeof v === 'number' && Number.isFinite(v)) || (Array.isArray(v) && v.every(canonical)) ||
  (object(v) && keys(v, ['repr', 'str']) && Object.keys(v).length === 2 && typeof v.repr === 'string' && typeof v.str === 'string');

const BUILTIN_CALLS = ['builtins.str', 'builtins.repr', 'builtins.int', 'builtins.bool', 'builtins.len', 'builtins.sorted',
  'builtins.list', 'builtins.tuple'];
const inRange = (n: unknown, count: number): boolean => Number.isInteger(n) && (n as number) >= 0 && (n as number) < count;
function validStep(s: unknown, index: number, modules: readonly string[]): boolean {
  if (!object(s) || !keys(s, ['call', 'target', 'args', 'kwargs']) || typeof s.call !== 'string' || !Array.isArray(s.args) ||
      !s.args.every(validValue)) return false;
  const call = s.call;
  if (s.target !== undefined && !(object(s.target) && Object.keys(s.target).length === 1 && inRange(s.target.ref, index))) return false;
  if (s.kwargs !== undefined && !(object(s.kwargs) && Object.values(s.kwargs).every(validValue))) return false;
  return s.target !== undefined || modules.some(m => call.split('.')[0] === m.split('.')[0]) || BUILTIN_CALLS.includes(call);
}

export function parseContractProposal(raw: string): ContractProposal {
  try {
    const p: unknown = JSON.parse(raw);
    if (!object(p) || !keys(p, ['schemaVersion', 'id', 'statement', 'citations', 'modules', 'steps', 'assertions', 'examples']) ||
      Object.keys(p).length !== 8 || p.schemaVersion !== 1 || typeof p.id !== 'string' || !/^[a-z0-9][a-z0-9-]{2,63}$/u.test(p.id) ||
      typeof p.statement !== 'string' || p.statement.length < 1 || p.statement.length > 500 || !Array.isArray(p.citations) ||
      p.citations.length < 1 || p.citations.length > 8 || !Array.isArray(p.modules) || p.modules.length < 1 || p.modules.length > 4 ||
      !p.modules.every(m => typeof m === 'string') || !Array.isArray(p.steps) || p.steps.length < 1 || p.steps.length > 16 ||
      !Array.isArray(p.assertions) || p.assertions.length < 1 || p.assertions.length > 8 || !Array.isArray(p.examples) ||
      p.examples.length < 1 || p.examples.length > 32) fail();
    for (const c of p.citations) if (!object(c) || !keys(c, ['path', 'line', 'quote']) || Object.keys(c).length !== 3 ||
      typeof c.path !== 'string' || c.path.length > 200 || c.path.startsWith('/') || c.path.split('/').includes('..') ||
      !Number.isInteger(c.line) || (c.line as number) < 1 || (c.line as number) > 100000 || typeof c.quote !== 'string' ||
      c.quote.length < 1 || c.quote.length > 300) fail();
    const modules = p.modules as string[];
    for (const [i, s] of p.steps.entries()) if (!validStep(s, i, modules)) fail();
    const stepCount = p.steps.length;
    for (const a of p.assertions) {
      if (!object(a) || typeof a.kind !== 'string') fail();
      if (a.kind === 'value-equals' && keys(a, ['kind', 'step', 'expected']) && Object.keys(a).length === 3 &&
        inRange(a.step, stepCount) &&
        (inputRef(a.expected) || canonical(a.expected))) continue;
      if (a.kind === 'same-value' && keys(a, ['kind', 'steps']) && Object.keys(a).length === 2 && Array.isArray(a.steps) &&
        a.steps.length === 2 && a.steps.every((n: unknown) => inRange(n, stepCount))) continue;
      if (a.kind === 'raises' && keys(a, ['kind', 'step', 'typeSuffix']) && Object.keys(a).length === 3 &&
        inRange(a.step, stepCount) && typeof a.typeSuffix === 'string' &&
        /^[A-Za-z_][A-Za-z0-9_.]{0,127}$/u.test(a.typeSuffix)) continue;
      fail();
    }
    const placeholders = new Set<string>();
    const walk = (v: unknown): void => { if (inputRef(v)) placeholders.add(v.input); else if (Array.isArray(v)) v.forEach(walk); else if (object(v)) Object.values(v).forEach(walk); };
    p.steps.forEach(walk); p.assertions.forEach(walk);
    for (const e of p.examples) if (!object(e) || !keys(e, ['inputs', 'cited']) || Object.keys(e).length !== 2 ||
      !object(e.inputs) || typeof e.cited !== 'boolean' || !Object.values(e.inputs).every(v => !inputRef(v))) fail();
    for (const e of p.examples) for (const name of placeholders) if (!(name in (e.inputs as object))) fail();
    return p as unknown as ContractProposal;
  } catch { return fail(); }
}

function replaceInputs(value: ContractValue, inputs: Readonly<Record<string, InvocationValue>>): InvocationValue {
  if (inputRef(value)) { if (!(value.input in inputs)) return fail(); return inputs[value.input]!; }
  if (Array.isArray(value)) return value.map(v => replaceInputs(v, inputs));
  return value as InvocationValue;
}
export function instantiate(proposal: ContractProposal, example: ContractExample): InvocationPlan {
  try {
    const steps = proposal.steps.map(s => ({ call: s.call, ...(s.target ? { target: s.target } : {}),
      args: s.args.map(v => replaceInputs(v, example.inputs)),
      ...(s.kwargs ? { kwargs: Object.fromEntries(Object.entries(s.kwargs).map(([k, v]) => [k, replaceInputs(v, example.inputs)])) } : {}) }));
    return parseInvocationPlan(JSON.stringify({ schemaVersion: 1, modules: proposal.modules, steps }));
  } catch { return fail(); }
}
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (!object(value)) return value;
  return Object.fromEntries(Object.keys(value).sort((a, b) => a < b ? -1 : a > b ? 1 : 0).map(k => [k, sorted(value[k])]));
}
export function contractDigest(proposal: ContractProposal): string {
  return createHash('sha256').update(JSON.stringify(sorted(proposal))).digest('hex');
}
const equal = (a: unknown, b: unknown): boolean => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
const invocationFailed = (r: StepRecord | undefined): boolean => r?.kind === 'invocation-error';
function valueOf(records: readonly StepRecord[], step: number): { readonly value: unknown } | null {
  const record = records[step];
  return record?.kind === 'value' ? { value: record.value } : null;
}
function assertionHolds(a: Assertion, records: readonly StepRecord[], example: ContractExample): boolean {
  if (a.kind === 'value-equals') {
    const got = valueOf(records, a.step);
    return got !== null && equal(got.value, inputRef(a.expected) ? example.inputs[a.expected.input] : a.expected);
  }
  if (a.kind === 'same-value') {
    const left = valueOf(records, a.steps[0]), right = valueOf(records, a.steps[1]);
    return left !== null && right !== null && equal(left.value, right.value);
  }
  const record = records[a.step];
  return record?.kind === 'exception' && record.type.endsWith(a.typeSuffix);
}
export async function evaluateExample(proposal: ContractProposal, example: ContractExample, index: number, run: ContractRunner): Promise<ExampleOutcome & { readonly steps: readonly StepRecord[] }> {
  let first: Awaited<ReturnType<ContractRunner>>; let second: Awaited<ReturnType<ContractRunner>>;
  try { const plan = instantiate(proposal, example); first = await run(plan, 0); second = await run(plan, 1); }
  catch { return { index, cited: example.cited, status: 'infra', detail: 'Runner infrastructure failure.', steps: [] }; }
  if (first.status !== 'pass' || second.status !== 'pass') return { index, cited: example.cited, status: 'infra', detail: 'Runner did not pass.', steps: first.steps };
  if (!equal(first.steps, second.steps)) return { index, cited: example.cited, status: 'nondeterministic', detail: 'Runs differed.', steps: first.steps };
  const failedInvocation = proposal.assertions.flatMap(a => {
    const steps = a.kind === 'same-value' ? a.steps : [a.step];
    return steps.map(step => first.steps[step]).filter(invocationFailed);
  })[0];
  if (failedInvocation?.kind === 'invocation-error') {
    return { index, cited: example.cited, status: 'unsupported', detail: `Invocation operation not supported: ${failedInvocation.reason}.`, steps: first.steps };
  }
  let failed = -1;
  for (let i = 0; i < proposal.assertions.length; i++) {
    if (!assertionHolds(proposal.assertions[i]!, first.steps, example)) { failed = i; break; }
  }
  return { index, cited: example.cited, status: failed < 0 ? 'held' : 'violated',
    detail: failed < 0 ? 'All assertions held.' : `First failing assertion index: ${failed}.`, steps: first.steps };
}

export function contractContradictions(proposal: ContractProposal): readonly string[] {
  const groups = new Map<string, { example: ContractExample; plan: InvocationPlan }[]>();
  for (const example of proposal.examples) {
    try {
      const plan = instantiate(proposal, example);
      const key = JSON.stringify(sorted(plan));
      groups.set(key, [...(groups.get(key) ?? []), { example, plan }]);
    } catch { continue; }
  }
  const conflicts = new Set<string>();
  for (const entries of groups.values()) {
    const count = entries[0]?.plan.steps.length ?? 0;
    const parent = Array.from({ length: count }, (_, index) => index);
    const root = (step: number): number => {
      if (parent[step] === step) return step;
      parent[step] = root(parent[step]!);
      return parent[step]!;
    };
    for (const assertion of proposal.assertions) if (assertion.kind === 'same-value') {
      const left = root(assertion.steps[0]), right = root(assertion.steps[1]);
      parent[Math.max(left, right)] = Math.min(left, right);
    }
    const values = new Map<number, unknown[]>();
    const valueSteps = new Set<number>();
    const raises = new Map<number, string[]>();
    for (const { example } of entries) for (const assertion of proposal.assertions) {
      if (assertion.kind === 'value-equals') {
        const expected = inputRef(assertion.expected) ? example.inputs[assertion.expected.input] : assertion.expected;
        const group = root(assertion.step);
        values.set(group, [...(values.get(group) ?? []), expected]); valueSteps.add(group);
      } else if (assertion.kind === 'same-value') {
        valueSteps.add(root(assertion.steps[0])); valueSteps.add(root(assertion.steps[1]));
      } else {
        const list = raises.get(assertion.step) ?? []; list.push(assertion.typeSuffix); raises.set(assertion.step, list);
      }
    }
    for (const [group, expected] of values) if (expected.some(value => !equal(value, expected[0]))) conflicts.add(`value-conflict:step-${group}`);
    for (const [step, suffixes] of raises) {
      if (valueSteps.has(root(step))) conflicts.add(`value-raises-conflict:step-${root(step)}`);
      if (suffixes.some((a, i) => suffixes.slice(i + 1).some(b => !a.endsWith(b) && !b.endsWith(a)))) {
        conflicts.add(`raises-conflict:step-${step}`);
      }
    }
  }
  return [...conflicts].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
}
export async function validateContract(proposal: ContractProposal, run: ContractRunner): Promise<ContractValidation> {
  const base = { validatorVersion: CONTRACT_VALIDATOR_VERSION, contractId: proposal.id, contractSha256: contractDigest(proposal), authoritative: false as const };
  const conflicts = contractContradictions(proposal);
  if (conflicts.length > 0) return { ...base, classification: 'incorrect-oracle', reasons: ['self-inconsistent', ...conflicts], outcomes: [] };
  const outcomes: ExampleOutcome[] = [];
  for (let index = 0; index < proposal.examples.length; index++) {
    const result = await evaluateExample(proposal, proposal.examples[index]!, index, run);
    const { steps: _steps, ...outcome } = result;
    outcomes.push(outcome);
  }
  let classification: ContractClass = 'supported'; let reasons: string[] = [];
  if (outcomes.some(o => o.status === 'infra')) { classification = 'ambiguous-behaviour'; reasons = ['infrastructure']; }
  else if (outcomes.every(o => o.status === 'unsupported')) classification = 'unsupported';
  else if (outcomes.some(o => o.status === 'nondeterministic')) classification = 'ambiguous-behaviour';
  else if (outcomes.some(o => o.status === 'violated' && o.cited)) classification = 'potential-baseline-defect';
  else if (outcomes.some(o => o.status === 'violated')) { classification = 'ambiguous-behaviour'; reasons = ['over-generalized-or-undocumented']; }
  else if (outcomes.some(o => o.status === 'unsupported')) { classification = 'ambiguous-behaviour'; reasons = ['partially-supported']; }
  return { ...base, classification, reasons, outcomes };
}
export function reviewPackage(proposal: ContractProposal, validation: ContractValidation): string {
  const citations = proposal.citations.map(c => `- ${c.path}:${c.line}\n\n\`\`\`\n${c.quote.replace(/```/gu, "'''")}\n\`\`\``).join('\n');
  const outcomes = validation.outcomes.map(o => `- Example ${o.index}: ${o.status} (${o.detail})`).join('\n');
  return `# ${proposal.id}\n\n${proposal.statement}\n\nDigest: ${contractDigest(proposal)}\n\nClassification: ${validation.classification}\nReasons: ${validation.reasons.join(', ') || 'none'}\n\n${citations}\n\n${outcomes}\n\nNot authoritative. Requires independent evidence and operator approval before any classification is used.`;
}
