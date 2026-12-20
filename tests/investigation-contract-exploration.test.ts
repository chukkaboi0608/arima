import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LedgerStore } from '../src/ledger/store.js';
import { contractExplorationSource } from '../src/investigation/contract-exploration.js';
import {
  parseContractProposal,
  validateContract,
  type ContractProposal,
  type ContractRunner,
} from '../src/investigation/contracts.js';

const policy = { saturationMisses: 4, explorationFloor: 0 };
const proposal = (expected: unknown = { input: 'v' }): ContractProposal => parseContractProposal(JSON.stringify({
  schemaVersion: 1,
  id: 'roundtrip-contract',
  statement: 'Roundtrip preserves strings.',
  citations: [{ path: 'src/example.py', line: 1, quote: 'def roundtrip(x):' }],
  modules: ['pkg'],
  steps: [{ call: 'pkg.roundtrip', args: [{ input: 'v' }] }],
  assertions: [{ kind: 'value-equals', step: 0, expected }],
  examples: [
    { inputs: { v: '1.2.3' }, cited: true },
    { inputs: { v: '2.0.0' }, cited: true },
  ],
}));

// Awaits the body before closing the ledger: an un-awaited async body would run against a closed store and pass vacuously.
async function setup(fn: (store: LedgerStore, id: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'contract-exploration-'));
  chmodSync(dir, 0o700);
  const store = new LedgerStore(join(dir, 'ledger.sqlite'));
  const id = 'contract-exploration-test';
  store.createMission({
    id,
    configSha256: 'b'.repeat(64),
    baselineSha: 'a'.repeat(40),
    deadlineUtc: '2099-01-01T00:00:00Z',
  });
  try {
    await fn(store, id);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeRunner(fail = false): { run: ContractRunner; calls: () => number } {
  let count = 0;
  return {
    calls: () => count,
    run: async plan => {
      count++;
      const input = plan.steps[0]!.args[0] as string;
      if (fail) throw new Error('runner failed');
      const value = input.endsWith('+build.1') ? input.slice(0, -8) : input;
      return { status: 'pass', steps: [{ kind: 'value', type: 'builtins.str', value }] };
    },
  };
}

function source(store: LedgerStore, id: string, contracts: readonly ContractProposal[], run: ContractRunner) {
  return contractExplorationSource({
    store, missionId: id, origin: 'simulated', contracts, run, policy, seed: 7, maxExperiments: 60,
  });
}

async function drain(current: ReturnType<typeof source>, max = 500): Promise<number> {
  let executed = 0;
  for (let i = 0; i < max; i++) {
    const tasks = current.refill(2);
    if (tasks.length === 0) return executed;
    for (const task of tasks) {
      await task.execute!({ mode: 'normal', origin: 'simulated', omegaRunId: 'test', activeInvariants: [] });
      executed++;
    }
  }
  assert.fail('Exploration did not terminate.');
}

test('explores examples and variants, recording the build-suffix violation as a lead', () => setup(async (store, id) => {
  const runner = makeRunner();
  const current = source(store, id, [proposal()], runner.run);
  const executed = await drain(current);
  const summary = current.summary();
  assert.ok(summary.planned <= 60);
  assert.equal(summary.executed, executed);
  assert.ok(summary.saturated || summary.planned === 60);
  assert.ok(executed >= 2);
  assert.equal(runner.calls(), 2 * executed);
  assert.ok(current.leads().some(lead => lead.contractId === 'roundtrip-contract' && !lead.cited &&
    lead.status === 'violated' && lead.outcome === 'violated' && typeof lead.inputs.v === 'string' && lead.inputs.v.endsWith('+build.1')));
  const selections = store.listEventsOfKinds(id, ['contract.selection']).map(event =>
    JSON.parse(event.payload ?? 'null') as { scores: unknown[]; outcome: string; experimentIds: string[] });
  assert.ok(selections.length > 0);
  assert.ok(selections.every(item => item.scores.length === 1 &&
    item.outcome === (item.experimentIds.length > 0 ? 'planned' : 'exhausted')));
}));

test('selection records are deterministic across fresh sources and ledgers', async () => {
  const sequences: unknown[][] = [];
  for (let i = 0; i < 2; i++) await setup(async (store, id) => {
    const current = source(store, id, [proposal()], makeRunner().run);
    await drain(current);
    sequences.push(store.listEventsOfKinds(id, ['contract.selection']).map(event => JSON.parse(event.payload ?? 'null')));
  });
  assert.deepEqual(sequences[0], sequences[1]);
});

test('reoffers planned work on replay and never reruns an experiment with a result', () => setup(async (store, id) => {
  const runner = makeRunner();
  const first = source(store, id, [proposal()], runner.run);
  const planned = first.refill(2);
  assert.ok(planned.length > 0);
  await planned[0]!.execute!({ mode: 'normal', origin: 'simulated', omegaRunId: 'test', activeInvariants: [] });
  const calls = runner.calls();
  const replay = source(store, id, [proposal()], runner.run);
  const recovered = replay.refill(2);
  assert.ok(recovered.some(task => planned.slice(1).some(item => item.id === task.id)));
  const completed = recovered.find(task => task.id === planned[0]!.id);
  if (completed) await completed.execute!({ mode: 'normal', origin: 'simulated', omegaRunId: 'test', activeInvariants: [] });
  assert.equal(runner.calls(), calls);

}));

test('reconciles one result appended without its memory attempt; refuses two', () => setup(async (store, id) => {
  const runner = makeRunner();
  const current = source(store, id, [proposal()], runner.run);
  const tasks = current.refill(2);
  assert.equal(tasks.length, 2);
  await tasks[0]!.execute!({ mode: 'normal', origin: 'simulated', omegaRunId: 'test', activeInvariants: [] });
  const planned = [...store.listEventsOfKinds(id, ['contract.experiment-planned'])]
    .map(event => JSON.parse(event.payload ?? 'null') as { experimentId: string });
  const appendResult = (experimentId: string) => {
    const m = store.getMission(id)!;
    store.appendEvent(id, m.seq, 'contract.experiment-result', JSON.stringify({
      experimentId, status: 'held', detail: 'All assertions held.', behaviourKey: 'c'.repeat(64), outcome: 'held',
    }), { state: m.state, checkpoint: m.checkpoint });
  };
  // Interrupted between the result append and the memory attempt append: reconciled on reopen.
  appendResult(planned[1]!.experimentId);
  const reopened = source(store, id, [proposal()], runner.run);
  assert.equal(reopened.summary().executed, 2);
  const attempts = [...store.listEventsOfKinds(id, ['investigation.attempt'])].length;
  assert.equal(attempts, 2);
  // Reopening again is stable (the reconciled attempt is now durable).
  assert.equal(source(store, id, [proposal()], runner.run).summary().executed, 2);
  // A second unmatched result cannot be an interruption: refuse.
  reopened.refill(1); // plans one more experiment
  const latest = [...store.listEventsOfKinds(id, ['contract.experiment-planned'])]
    .map(event => (JSON.parse(event.payload ?? 'null') as { experimentId: string }).experimentId).at(-1)!;
  appendResult(latest);
  const m = store.getMission(id)!;
  store.appendEvent(id, m.seq, 'contract.experiment-exhausted', JSON.stringify({ contractId: 'roundtrip-contract',
    behaviourKey: 'c'.repeat(64) }), { state: m.state, checkpoint: m.checkpoint });
  assert.throws(() => source(store, id, [proposal()], runner.run), /Invalid contract exploration state\./u);
}));

test('contracts with literal expected values do not plan variants', () => setup(async (store, id) => {
  const literal = proposal('1.2.3');
  const current = source(store, id, [literal], makeRunner().run);
  await drain(current);
  assert.equal(current.summary().planned, literal.examples.length);
}));

test('domain exceptions become ambiguous rather than violated outcomes', () => setup(async (store, id) => {
  const run: ContractRunner = async () => ({
    status: 'pass', steps: [{ kind: 'exception', type: 'builtins.ValueError', message: 'bad' }],
  });
  const current = source(store, id, [proposal()], run);
  await drain(current);
  const leads = current.leads();
  assert.ok(leads.length > 0);
  assert.ok(leads.every(lead => lead.outcome === 'ambiguous'));
}));

test('infra results do not lead and are not rerun', () => setup(async (store, id) => {
  const runner = makeRunner(true);
  const current = source(store, id, [proposal()], runner.run);
  const task = current.refill(1)[0]!;
  await task.execute!({ mode: 'normal', origin: 'simulated', omegaRunId: 'test', activeInvariants: [] });
  const calls = runner.calls();
  const replay = source(store, id, [proposal()], runner.run);
  const again = replay.refill(1).find(item => item.id === task.id);
  if (again) await again.execute!({ mode: 'normal', origin: 'simulated', omegaRunId: 'test', activeInvariants: [] });
  assert.equal(runner.calls(), calls);
  assert.deepEqual(replay.leads(), []);
}));

test('validateContract preserves literal outcomes', async () => {
  const result = await validateContract(proposal(), makeRunner().run);
  assert.deepEqual(result.outcomes, [
    { index: 0, cited: true, status: 'held', detail: 'All assertions held.' },
    { index: 1, cited: true, status: 'held', detail: 'All assertions held.' },
  ]);
});


test('outstanding experiments are never offered twice: recovery re-offers only what was pending at open', () => setup(async (store, id) => {
  const runner = makeRunner();
  const current = source(store, id, [proposal()], runner.run);
  const first = current.refill(1).map(task => task.id);
  const second = current.refill(1).map(task => task.id);
  assert.equal(first.filter(item => second.includes(item)).length, 0);
  const reopened = source(store, id, [proposal()], runner.run);
  const recovered = reopened.refill(4).map(task => task.id);
  assert.ok([...first, ...second].every(item => recovered.includes(item)));
  assert.equal(reopened.refill(4).filter(task => [...first, ...second].includes(task.id)).length, 0);
}));

test('a refused second run (spent budget) or an abort records no result; the experiment is re-offered on resume', async () => {
  const { ContractBudgetExhausted } = await import('../src/investigation/contract-runner.js');
  await setup(async (store, id) => {
    const base = makeRunner();
    let calls = 0;
    const refusing: ContractRunner = async (plan, runIndex) => {
      calls++;
      if (calls === 2) throw new ContractBudgetExhausted();
      return base.run(plan, runIndex);
    };
    const first = source(store, id, [proposal()], refusing);
    const [task] = first.refill(1);
    assert.ok(task?.execute);
    await assert.rejects(task.execute({ mode: 'normal', origin: 'simulated', omegaRunId: 'r', activeInvariants: [] }),
      ContractBudgetExhausted);
    assert.equal(store.listEventsOfKinds(id, ['contract.experiment-result']).length, 0);

    const controller = new AbortController();
    const aborting: ContractRunner = async () => { controller.abort(); throw new Error('interrupted'); };
    const second = source(store, id, [proposal()], aborting);
    const [again] = second.refill(1);
    assert.ok(again?.execute);
    await assert.rejects(again.execute({ mode: 'normal', origin: 'simulated', omegaRunId: 'r', activeInvariants: [],
      signal: controller.signal }));
    assert.equal(store.listEventsOfKinds(id, ['contract.experiment-result']).length, 0);
    assert.equal(again.id, task.id, 'the same unresolved experiment is offered again');

    // An ordinary runner failure is still an infrastructure OUTCOME, recorded once.
    const third = source(store, id, [proposal()], makeRunner(true).run);
    const [last] = third.refill(1);
    assert.equal(last?.id, task.id);
    await last!.execute!({ mode: 'normal', origin: 'simulated', omegaRunId: 'r', activeInvariants: [] });
    const recorded = store.listEventsOfKinds(id, ['contract.experiment-result']);
    assert.equal(recorded.length, 1);
    assert.equal((JSON.parse(recorded[0]!.payload ?? '{}') as { status?: string }).status, 'infra');
  });
});

// Two contracts, so ranking, the exploration floor and leads all matter. A crash is simulated by reopening the source on
// the same ledger mid-run; the reference run performs the identical execution order without reopening. Durable replay must
// reproduce the in-memory state exactly, so every later selection must be identical.
const second = (): ContractProposal => parseContractProposal(JSON.stringify({ ...JSON.parse(JSON.stringify(proposal())),
  id: 'second-contract', examples: [{ inputs: { v: '3.0.0' }, cited: true }] }));
async function runWithOptionalReopen(reopenAfter: number | null): Promise<string[]> {
  let payloads: string[] = [];
  await setup(async (store, id) => {
    const contracts = [proposal(), second()];
    let current = source(store, id, contracts, makeRunner().run);
    let executed = 0;
    let reopened = false;
    for (let round = 0; round < 500; round++) {
      const tasks = current.refill(1);
      if (tasks.length === 0) break;
      // Every returned task runs (a lead can plan several at once); the reopen happens only between refills.
      for (const task of tasks) {
        await task.execute!({ mode: 'normal', origin: 'simulated', omegaRunId: 'test', activeInvariants: [] });
        executed++;
      }
      if (reopenAfter !== null && executed >= reopenAfter && !reopened) {
        reopened = true;
        current = source(store, id, contracts, makeRunner().run);
      }
    }
    payloads = store.listEventsOfKinds(id, ['contract.selection']).map(event => event.payload ?? '');
  });
  return payloads;
}
test('selection decisions are identical whether or not the source is reopened from the ledger mid-run', async () => {
  const reference = await runWithOptionalReopen(null);
  assert.ok(reference.length > 4);
  const strategies = new Set(reference.map(p => (JSON.parse(p) as { strategy: string }).strategy));
  assert.equal(strategies.size, 2, 'both contracts are selected at some point');
  for (const point of [1, 3, 6]) assert.deepEqual(await runWithOptionalReopen(point), reference, `reopened after ${point}`);
});
