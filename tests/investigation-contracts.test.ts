import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contractDigest, parseContractProposal, reviewPackage, validateContract, type ContractProposal } from '../src/investigation/contracts.js';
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
  const missing: readonly StepRecord[] = [{ kind: 'exception', type: 'builtins.AttributeError', message: '' }];
  assert.equal((await validateContract(p, scripted(() => ({ status: 'pass', steps: missing })))).classification, 'unsupported');
});
test('detects inconsistent oracle without invoking runner', async () => {
  const p = proposal(); const bad = { ...p, assertions: [{ kind: 'value-equals' as const, step: 0, expected: 'x' }, { kind: 'value-equals' as const, step: 0, expected: 'y' }] };
  const run = scripted(() => ({ status: 'pass', steps: records('x') }));
  assert.equal((await validateContract(bad, run)).classification, 'incorrect-oracle'); assert.equal(run.calls, 0);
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
