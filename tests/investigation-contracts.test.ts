import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contractContradictions, contractDigest, parseContractProposal, reviewPackage, validateContract, type ContractProposal } from '../src/investigation/contracts.js';
import type { InvocationPlan, StepRecord } from '../src/local/python-invocation-runner.js';

const proposal = (): ContractProposal => ({
  schemaVersion: 1, id: 'test-contract', statement: 'The function returns its input.',
  citations: [{ path: 'src/example.py', line: 1, quote: 'returns input' }], modules: ['example'],
  steps: [{ call: 'example.echo', args: [{ input: 'value' }] }],
  assertions: [{ kind: 'value-equals', step: 0, expected: { input: 'value' } }],
  examples: [{ inputs: { value: 'x' }, cited: true }, { inputs: { value: 'y' }, cited: true }],
});
const records = (value: string): readonly StepRecord[] => [{ kind: 'value', type: 'builtins.str', value }];
type Script = (plan: InvocationPlan, run: 0 | 1) => { status: 'pass' | 'timeout' | 'infra_error'; steps: readonly StepRecord[] };
/** A scripted runner that counts its calls (no test framework mocks). */
function scripted(script: Script) {
  const runner = Object.assign(async (plan: InvocationPlan, index: 0 | 1) => { runner.calls++; return script(plan, index); }, { calls: 0 });
  return runner;
}

test('rejects malformed proposals', () => {
  const p = proposal();
  const rejected = (change: (raw: Record<string, unknown>) => void) => {
    const raw = JSON.parse(JSON.stringify(p)) as Record<string, unknown>; change(raw);
    assert.throws(() => parseContractProposal(JSON.stringify(raw)), /Invalid contract proposal/u);
  };
  rejected(r => { (r.citations as { path: string }[])[0]!.path = '../x'; });
  rejected(r => { (r.steps as { args: unknown[] }[])[0]!.args[0] = { input: 'missing' }; });
  rejected(r => { (r.assertions as { step: number }[])[0]!.step = 8; });
  rejected(r => { r.citations = []; });
  rejected(r => { r.extra = true; });
  rejected(r => { r.id = 'Bad-id'; });
  rejected(r => { (r.steps as { call: string }[])[0]!.call = 'other.run'; });
});
test('supports cited held examples', async () => {
  const p = proposal();
  const run = scripted(plan => ({ status: 'pass', steps: records(String(plan.steps[0]!.args[0])) }));
  const result = await validateContract(p, run);
  assert.equal(result.classification, 'supported'); assert.equal(result.authoritative, false);
  assert.equal(result.validatorVersion, 'contract-validator-v2');
});
test('retains a cited violation for review', async () => {
  const p = proposal(); const result = await validateContract(p, scripted(() => ({ status: 'pass', steps: records('wrong') })));
  assert.equal(result.classification, 'potential-baseline-defect');
  assert.ok(reviewPackage(p, result).includes('Not authoritative. Requires independent evidence and operator approval before any classification is used.'));
});
test('marks uncited overgeneralization ambiguous', async () => {
  const p = { ...proposal(), examples: [...proposal().examples.slice(0, 1), { inputs: { value: 'z' }, cited: false }] };
  const result = await validateContract(p, scripted(plan => {
    const arg = String(plan.steps[0]!.args[0]);
    return { status: 'pass', steps: records(arg === 'z' ? 'not-z' : arg) }; // only the uncited example violates
  }));
  assert.equal(result.classification, 'ambiguous-behaviour'); assert.ok(result.reasons.includes('over-generalized-or-undocumented'));
});
test('detects nondeterminism and unsupported callables', async () => {
  const p = proposal();
  assert.equal((await validateContract(p, scripted((_plan, n) => ({ status: 'pass', steps: records(String(n)) })))).classification, 'ambiguous-behaviour');
  const missing: readonly StepRecord[] = [{ kind: 'invocation-error', reason: 'resolution', type: 'builtins.int', message: 'missing' }];
  assert.equal((await validateContract(p, scripted(() => ({ status: 'pass', steps: missing })))).classification, 'unsupported');
});
test('detects inconsistent oracle without invoking runner', async () => {
  const p = proposal(); const bad = { ...p, assertions: [{ kind: 'value-equals' as const, step: 0, expected: 'x' }, { kind: 'value-equals' as const, step: 0, expected: 'y' }] };
  const run = scripted(() => ({ status: 'pass', steps: records('x') }));
  assert.equal((await validateContract(bad, run)).classification, 'incorrect-oracle'); assert.equal(run.calls, 0);
});
test('detects plan-aware contradictions and preserves target exceptions', async () => {
  const parse = (steps: readonly unknown[], assertions: readonly unknown[], examples: readonly { inputs: Readonly<Record<string, unknown>>; cited: boolean }[] = [{ inputs: { value: 1 }, cited: true }]) => parseContractProposal(JSON.stringify({
    schemaVersion: 1, id: 'test-contract', statement: 'test', citations: [{ path: 'a.py', line: 1, quote: 'x' }], modules: ['a'], steps, assertions, examples,
  }));
  const basic = [{ call: 'a.one', args: [] }, { call: 'a.two', args: [] }];
  const independent = parse(basic, [{ kind: 'value-equals', step: 0, expected: 1 }, { kind: 'value-equals', step: 1, expected: 2 }]);
  assert.deepEqual(contractContradictions(independent), []);
  assert.equal((await validateContract(independent, scripted(() => ({ status: 'pass', steps: [
    { kind: 'value', type: 'builtins.int', value: 1 }, { kind: 'value', type: 'builtins.int', value: 2 },
  ] })))).classification, 'supported');
  const repeated = parse([basic[0]!], [{ kind: 'value-equals', step: 0, expected: 1 }, { kind: 'value-equals', step: 0, expected: 2 }]);
  assert.deepEqual(contractContradictions(repeated), ['value-conflict:step-0']);
  assert.deepEqual((await validateContract(repeated, scripted(() => ({ status: 'pass', steps: records('1') })))).reasons,
    ['self-inconsistent', 'value-conflict:step-0']);
  const linked = parse(basic, [{ kind: 'same-value', steps: [0, 1] }, { kind: 'value-equals', step: 0, expected: 1 }, { kind: 'value-equals', step: 1, expected: 2 }]);
  assert.deepEqual(contractContradictions(linked), ['value-conflict:step-0']);
  const samePlan = parse([basic[0]!], [{ kind: 'value-equals', step: 0, expected: 1 }], [
    { inputs: { value: 1, unused: 4 }, cited: true }, { inputs: { value: 1, unused: 5 }, cited: true },
  ]);
  const twoExpectations = parse(samePlan.steps, [{ kind: 'value-equals', step: 0, expected: 1 }, { kind: 'value-equals', step: 0, expected: 2 }], samePlan.examples);
  assert.deepEqual(contractContradictions(twoExpectations), ['value-conflict:step-0']);
  assert.deepEqual(contractContradictions(parse(basic, [{ kind: 'value-equals', step: 0, expected: 1 },
    { kind: 'raises', step: 1, typeSuffix: 'ValueError' }])), []);
  // Different invocation plans with identical inputs are independent: the same expectation slot, different calls.
  const planOne = parse([{ call: 'a.one', args: [{ input: 'value' }] }], [{ kind: 'value-equals', step: 0, expected: 1 }]);
  const planTwo = parse([{ call: 'a.two', args: [{ input: 'value' }] }], [{ kind: 'value-equals', step: 0, expected: 2 }]);
  assert.deepEqual(planOne.examples, planTwo.examples);
  assert.deepEqual([contractContradictions(planOne), contractContradictions(planTwo)], [[], []]);
  // Input-derived expectations with different inputs produce different plans: no contradiction across them.
  const relational = parse([{ call: 'a.echo', args: [{ input: 'value' }] }], [{ kind: 'value-equals', step: 0, expected: { input: 'value' } }],
    [{ inputs: { value: 1 }, cited: true }, { inputs: { value: 2 }, cited: false }]);
  assert.deepEqual(contractContradictions(relational), []);
  // A contradiction that exists only ACROSS examples: an input used only by the expectation leaves the plan identical,
  // so the two examples run the same invocation yet expect different values.
  const acrossExamples = parse([{ call: 'a.one', args: [] }], [{ kind: 'value-equals', step: 0, expected: { input: 'want' } }],
    [{ inputs: { want: 1 }, cited: true }, { inputs: { want: 2 }, cited: true }]);
  assert.deepEqual(contractContradictions(acrossExamples), ['value-conflict:step-0']);
  assert.deepEqual(contractContradictions(parse([basic[0]!], [{ kind: 'raises', step: 0, typeSuffix: 'ValueError' },
    { kind: 'raises', step: 0, typeSuffix: 'builtins.ValueError' }])), []);
  assert.deepEqual(contractContradictions(parse([basic[0]!], [{ kind: 'raises', step: 0, typeSuffix: 'ValueError' },
    { kind: 'raises', step: 0, typeSuffix: 'KeyError' }])), ['raises-conflict:step-0']);
  const incompatible = parse([basic[0]!], [{ kind: 'raises', step: 0, typeSuffix: 'ValueError' }, { kind: 'value-equals', step: 0, expected: 1 }]);
  assert.deepEqual(contractContradictions(incompatible), ['value-raises-conflict:step-0']);
  const invocationError: readonly StepRecord[] = [{ kind: 'invocation-error', reason: 'not-callable', type: 'builtins.int', message: 'major' }];
  assert.equal((await validateContract(proposal(), scripted(() => ({ status: 'pass', steps: invocationError })))).classification, 'unsupported');
  const targetError: readonly StepRecord[] = [{ kind: 'exception', type: 'builtins.AttributeError', message: 'x' }];
  assert.equal((await validateContract(proposal(), scripted(() => ({ status: 'pass', steps: targetError })))).classification, 'potential-baseline-defect');
  const validate = () => validateContract(independent, scripted(() => ({ status: 'pass', steps: [
    { kind: 'value', type: 'builtins.int', value: 1 }, { kind: 'value', type: 'builtins.int', value: 2 },
  ] })));
  assert.deepEqual(await validate(), await validate());
  assert.deepEqual(contractContradictions(independent), contractContradictions(independent));
});

test('classifies infrastructure failure and digests deterministically, escaping fences', async () => {
  const p = proposal();
  const infra = await validateContract(p, scripted(() => ({ status: 'infra_error', steps: [] })));
  assert.equal(infra.classification, 'ambiguous-behaviour'); assert.ok(infra.reasons.includes('infrastructure'));
  assert.equal(contractDigest(p), contractDigest(JSON.parse(JSON.stringify(p)) as ContractProposal));
  const quoted = { ...p, citations: [{ ...p.citations[0]!, quote: '```' }] };
  const review = reviewPackage(quoted, infra);
  assert.ok(review.includes("'''"));
  // One opening and one closing fence per citation: the quoted fence cannot terminate the block early.
  assert.equal((review.match(/```/gu) ?? []).length, 2 * quoted.citations.length);
});
