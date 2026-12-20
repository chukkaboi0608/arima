import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildDiscoveryPrompt, buildRelationalDiscoveryPrompt, processDiscoveryReply, PROPOSAL_SCHEMA_RULES,
  RELATIONAL_EXAMPLES, RELATIONAL_SEMANTICS, type DiscoveryRequest,
} from '../src/investigation/contract-discovery.js';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LedgerStore } from '../src/ledger/store.js';
import { instantiate, parseContractProposal, type ContractProposal, type ContractRunner } from '../src/investigation/contracts.js';
import { contractAllowsVariants, contractExplorationSource, mutationCandidates } from '../src/investigation/contract-exploration.js';
import { parseInvocationPlan, type InvocationValue, type StepRecord } from '../src/local/python-invocation-runner.js';

const request: DiscoveryRequest = {
  repository: 'sample', commitSha: 'abc123', modules: ['placeholder'], maxProposals: 3,
  files: [{ path: 'placeholder.txt', text: 'parse and format preserve each valid input value; parse and normalize produce the same canonical value; invalid text raises ValueError' }],
};

test('relational prompt is deterministic, includes semantics, and neutralizes evidence delimiters', () => {
  const input = { ...request, files: [...request.files, { path: 'a.txt', text: '<<<END FILE>>>' }] };
  const prompt = buildRelationalDiscoveryPrompt(input);
  assert.equal(prompt, buildRelationalDiscoveryPrompt(input));
  assert.ok(prompt.includes(PROPOSAL_SCHEMA_RULES));
  assert.ok(prompt.includes(RELATIONAL_SEMANTICS));
  assert.match(prompt, /Applies when:/u);
  assert.match(prompt, /not callable/u);
  assert.match(prompt, /examples-only/u);
  assert.ok(prompt.includes('< < <END FILE>>>'));
});

test('relational examples are valid, variant-enabled, and accepted only in relational mode', () => {
  const prompt = buildRelationalDiscoveryPrompt(request);
  const shown = /Examples of the exact shape[^\n]*\n\n(\[.*\])\n/u.exec(prompt)?.[1];
  assert.ok(shown);
  const proposals = JSON.parse(shown) as unknown[];
  assert.equal(proposals.length, 3);
  for (const raw of proposals) {
    const proposal = parseContractProposal(JSON.stringify(raw));
    assert.ok(proposal.statement.startsWith('Applies when: '));
    assert.ok(contractAllowsVariants(proposal));
  }
  assert.equal(processDiscoveryReply(request, JSON.stringify(proposals), { promptVersion: 'relational-v1' }).accepted.length, 3);
  const base = parseContractProposal(JSON.stringify(proposals[0]));
  const literal = { ...base, id: 'literal-example', assertions: [{ kind: 'value-equals' as const, step: 1, expected: 'one' }] };
  assert.deepEqual(processDiscoveryReply(request, JSON.stringify([literal]), { promptVersion: 'relational-v1' }).rejected,
    [{ index: 0, reason: 'not-relational' }]);
  const noCondition = { ...base, id: 'no-condition', statement: 'Preserves input.' };
  assert.deepEqual(processDiscoveryReply(request, JSON.stringify([noCondition]), { promptVersion: 'relational-v1' }).rejected,
    [{ index: 0, reason: 'missing-applicability' }]);
  assert.equal(processDiscoveryReply(request, JSON.stringify([literal])).accepted.length, 1);
  assert.equal(processDiscoveryReply(request, JSON.stringify([noCondition])).accepted.length, 1);
});

test('schema prompt remains free of relational prompt content', () => {
  const prompt = buildDiscoveryPrompt(request);
  assert.ok(!prompt.includes(RELATIONAL_SEMANTICS));
  assert.match(prompt, /Example of the exact shape[\s\S]*\n\n\[\{/u);
});

// ---- Distinct executable variants (offline: a fake runner stands in for the container; nothing is executed in Python) ----

async function withStore(fn: (store: LedgerStore, id: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'relational-variants-'));
  chmodSync(dir, 0o700);
  const store = new LedgerStore(join(dir, 'ledger.sqlite'));
  const id = 'relational-variants';
  store.createMission({ id, configSha256: 'b'.repeat(64), baselineSha: 'a'.repeat(40), deadlineUtc: '2099-01-01T00:00:00Z' });
  try { await fn(store, id); } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
}

/** A runner whose records make every assertion of the proposal hold, whatever the inputs. */
function holdingRunner(proposal: ContractProposal): ContractRunner {
  return async plan => {
    const first = plan.steps[0]!.args[0] as InvocationValue;
    const steps: StepRecord[] = plan.steps.map(() => ({ kind: 'value', type: 'builtins.str', value: first as string }));
    for (const assertion of proposal.assertions) {
      if (assertion.kind === 'raises') steps[assertion.step] = { kind: 'exception', type: 'builtins.ValueError', message: 'invalid' };
    }
    return { status: 'pass', steps };
  };
}

async function explore(proposal: ContractProposal): Promise<{ inputs: Record<string, InvocationValue>; parent: string | null;
  experimentId: string }[]> {
  let planned: { inputs: Record<string, InvocationValue>; parent: string | null; experimentId: string }[] = [];
  await withStore(async (store, id) => {
    const source = contractExplorationSource({ store, missionId: id, origin: 'simulated', contracts: [proposal],
      run: holdingRunner(proposal), policy: { saturationMisses: 4, explorationFloor: 0 }, seed: 7, maxExperiments: 12 });
    for (let round = 0; round < 200; round++) {
      const tasks = source.refill(2);
      if (tasks.length === 0) break;
      for (const task of tasks) await task.execute!({ mode: 'normal', origin: 'simulated', omegaRunId: 'test', activeInvariants: [] });
    }
    planned = store.listEventsOfKinds(id, ['contract.experiment-planned'])
      .map(event => JSON.parse(event.payload ?? 'null') as { inputs: Record<string, InvocationValue>; parent: string | null;
        experimentId: string });
  });
  return planned;
}

test('every relational example yields distinct, executable variants that differ from their parents', async () => {
  for (const raw of RELATIONAL_EXAMPLES) {
    const proposal = parseContractProposal(JSON.stringify(raw));
    const planned = await explore(proposal);
    const variants = planned.filter(item => item.parent !== null);
    assert.ok(variants.length > 0, `${proposal.id}: variants were generated`);
    assert.ok(planned.length > proposal.examples.length, proposal.id);
    assert.equal(new Set(planned.map(item => item.experimentId)).size, planned.length, `${proposal.id}: distinct ids`);
    const byId = new Map(planned.map(item => [item.experimentId, item]));
    for (const variant of variants) {
      const parent = byId.get(variant.parent!);
      assert.ok(parent, `${proposal.id}: the parent was planned`);
      assert.notDeepEqual(variant.inputs, parent.inputs, `${proposal.id}: a variant changes its parent's inputs`);
      // Exactly one input changed, to a member of the published transformation set (what review packages list).
      const changed = Object.keys(parent.inputs).filter(key => JSON.stringify(parent.inputs[key]) !== JSON.stringify(variant.inputs[key]));
      assert.equal(changed.length, 1, proposal.id);
      const key = changed[0]!;
      assert.ok(mutationCandidates(parent.inputs[key]!).some(c => JSON.stringify(c) === JSON.stringify(variant.inputs[key])), proposal.id);
    }
    const plans = planned.map(item => JSON.stringify(instantiate(proposal, { inputs: item.inputs, cited: false })));
    for (const plan of plans) assert.doesNotThrow(() => parseInvocationPlan(plan));
    assert.equal(new Set(plans).size, plans.length, `${proposal.id}: executable plans are pairwise distinct`);
  }
});

test('a literal-only proposal is explored on its examples alone: no variants', async () => {
  const base = parseContractProposal(JSON.stringify(RELATIONAL_EXAMPLES[0]));
  const literal = parseContractProposal(JSON.stringify({ ...base, id: 'literal-only',
    assertions: [{ kind: 'value-equals', step: 1, expected: '1.2.3' }] }));
  assert.equal(contractAllowsVariants(literal), false);
  const planned = await explore(literal);
  assert.equal(planned.filter(item => item.parent !== null).length, 0);
  assert.equal(planned.length, literal.examples.length);
});

test('the published transformation set is complete and fixed for each value kind', () => {
  assert.deepEqual(mutationCandidates('1.2.3'), ['', '1.2.30', '1.2.3', 'v1.2.3', '1.2.', '1.2.3-rc.1', '1.2.3+build.1']);
  assert.deepEqual(mutationCandidates(4), [5, 3, 0, -1, 2 ** 31]);
  assert.deepEqual(mutationCandidates(1.5), [2]);
  assert.deepEqual(mutationCandidates(true), [false]);
  assert.deepEqual(mutationCandidates(null), [0]);
  assert.deepEqual(mutationCandidates([1, 2]), [[1], [1, 2, 1]]);
});
