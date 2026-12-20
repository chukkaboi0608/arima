import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { LedgerStore } from '../src/ledger/store.js';
import { contractExplorationSource } from '../src/investigation/contract-exploration.js';
import { parseContractProposal, type ContractProposal, type ContractRunner } from '../src/investigation/contracts.js';
import type { StepRecord } from '../src/local/python-invocation-runner.js';

// Offline, simulated runners only. Selection policy 2 versus policy 1 on identical scripted behaviour.
// The saturation threshold used by `arima investigate`.
const policy = { saturationMisses: 8, explorationFloor: 0 };
const VERSIONS = ['1.2.3', '2.0.0', '3.1.4', '0.9.0', '4.4.4', '5.0.1'];
function relational(id: string, examples: number): ContractProposal {
  return parseContractProposal(JSON.stringify({ schemaVersion: 1, id, statement: 'Roundtrip preserves strings.',
    citations: [{ path: 'src/example.py', line: 1, quote: 'def roundtrip(x):' }], modules: ['pkg'],
    steps: [{ call: `pkg.${id.replace(/-/gu, '_')}`, args: [{ input: 'v' }] }],
    assertions: [{ kind: 'value-equals', step: 0, expected: { input: 'v' } }],
    examples: VERSIONS.slice(0, examples).map(v => ({ inputs: { v }, cited: true })) }));
}
function fixedExamples(id: string): ContractProposal {
  return parseContractProposal(JSON.stringify({ schemaVersion: 1, id, statement: 'A literal result.',
    citations: [{ path: 'src/example.py', line: 1, quote: 'def roundtrip(x):' }], modules: ['pkg'],
    steps: [{ call: `pkg.${id.replace(/-/gu, '_')}`, args: [{ input: 'v' }] }],
    assertions: [{ kind: 'value-equals', step: 0, expected: '1.2.3' }],
    examples: [{ inputs: { v: '1.2.3' }, cited: true }] }));
}
type Behaviour = (input: string) => StepRecord[];
const echo: Behaviour = input => [{ kind: 'value', type: 'builtins.str', value: input }];
/** Valid versions echo (held); anything else raises, with the input in the message (values differ, exception type fixed). */
const strict: Behaviour = input => /^\d+\.\d+\.\d+$/u.test(input) ? echo(input)
  : [{ kind: 'exception', type: input === '' ? 'builtins.ValueError' : /^v/u.test(input) ? 'builtins.TypeError'
    : /[A-Z]/u.test(input) ? 'builtins.KeyError' : 'builtins.IndexError', message: `bad version ${input}` }];
/** A genuine behaviour change: build metadata is dropped, so the roundtrip assertion fails (violated, a new class). */
const dropsBuild: Behaviour = input => echo(input.endsWith('+build.1') ? input.slice(0, -8) : input);
function runner(behaviours: Readonly<Record<string, Behaviour>>): { run: ContractRunner; calls: () => number } {
  let calls = 0;
  return { calls: () => calls, run: async plan => {
    calls++;
    const step = plan.steps[0]!;
    const behaviour = behaviours[step.call.slice(4)] ?? echo;
    return { status: 'pass', steps: behaviour(step.args[0] as string) };
  } };
}
async function withLedger<T>(fn: (store: LedgerStore, id: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'selection-policy-')); chmodSync(dir, 0o700);
  const store = new LedgerStore(join(dir, 'ledger.sqlite')); const id = 'selection-policy';
  store.createMission({ id, configSha256: 'b'.repeat(64), baselineSha: 'a'.repeat(40), deadlineUtc: '2099-01-01T00:00:00Z' });
  try { return await fn(store, id); } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
}
interface Run { contracts: readonly ContractProposal[]; behaviours: Readonly<Record<string, Behaviour>>; selectionPolicy?: 1 | 2;
  maxExperiments?: number; limit?: number; refills?: number; reopenAfter?: readonly number[] }
interface Observed { events: { kind: string; payload: Record<string, unknown> }[]; summary: ReturnType<ReturnType<typeof contractExplorationSource>['summary']> }
async function explore(r: Run): Promise<Observed> {
  return withLedger(async (store, missionId) => {
    const open = () => contractExplorationSource({ store, missionId, origin: 'simulated', contracts: r.contracts,
      run: runner(r.behaviours).run, policy, seed: 11, maxExperiments: r.maxExperiments ?? 80,
      ...(r.selectionPolicy ? { selectionPolicy: r.selectionPolicy } : {}) });
    let current = open(); let executed = 0; const reopen = new Set(r.reopenAfter ?? []);
    for (let i = 0; i < (r.refills ?? 1000); i++) {
      const tasks = current.refill(r.limit ?? 2);
      if (tasks.length === 0) break;
      let reopenNow = false;
      for (const task of tasks) {
        await task.execute!({ mode: 'normal', origin: 'simulated', omegaRunId: 'test', activeInvariants: [] });
        if (reopen.has(++executed)) reopenNow = true;
      }
      // A crash ends every task of the old process, so the source is reopened only between refills.
      if (reopenNow) current = open();
    }
    const events = store.listEventsOfKinds(missionId, ['contract.*', 'investigation.*']).map(e =>
      ({ kind: e.kind, payload: JSON.parse(e.payload ?? '{}') as Record<string, unknown> }));
    return { events, summary: current.summary() };
  });
}
const of = (o: Observed, kind: string) => o.events.filter(e => e.kind === kind).map(e => e.payload);
const planned = (o: Observed) => of(o, 'contract.experiment-planned') as { experimentId: string; contractId: string; parent: string | null }[];
const results = (o: Observed) => new Map((of(o, 'contract.experiment-result') as { experimentId: string; outcome: string }[]).map(r => [r.experimentId, r.outcome]));

const THREE = [relational('alpha', 3), relational('beta', 2), relational('gamma', 1)];

test('policy 2: documented examples run round-robin across approved contracts before any variant', async () => {
  const o = await explore({ contracts: THREE, behaviours: {}, selectionPolicy: 2 });
  const order = planned(o).map(p => [p.contractId, p.parent === null]);
  assert.deepEqual(order.slice(0, 6), [['alpha', true], ['beta', true], ['gamma', true], ['alpha', true], ['beta', true], ['alpha', true]]);
  assert.ok(order.slice(6).every(([, example]) => example === false), 'no example after the first variant');
  assert.ok(order.length > 6, 'variants follow once every example is planned');
  const modes = of(o, 'contract.selection').slice(0, 6).map(s => [s.mode, s.selectionPolicy]);
  assert.ok(modes.every(([mode, version]) => mode === 'example-round-robin' && version === 2));
});

test('policy 2: an insufficient budget spreads examples fairly and reports the examples that could not run', async () => {
  const o = await explore({ contracts: THREE, behaviours: {}, selectionPolicy: 2, maxExperiments: 4 });
  assert.deepEqual(planned(o).map(p => p.contractId), ['alpha', 'beta', 'gamma', 'alpha']);
  const by = o.summary.byContract;
  assert.deepEqual(Object.fromEntries(Object.entries(by).map(([id, c]) => [id, [c.examples, c.examplesPlanned, c.examplesExecuted]])),
    { alpha: [3, 2, 2], beta: [2, 1, 1], gamma: [1, 1, 1] });
  // A container budget that stops refills early (two refills of two) gives the same fair prefix.
  const short = await explore({ contracts: THREE, behaviours: {}, selectionPolicy: 2, refills: 2 });
  assert.deepEqual(planned(short).map(p => p.contractId), ['alpha', 'beta', 'gamma', 'alpha']);
  // Policy 1 lets the first-ranked contract take the budget: the unfairness policy 2 corrects.
  const legacy = await explore({ contracts: THREE, behaviours: {}, maxExperiments: 4 });
  assert.notDeepEqual(planned(legacy).map(p => p.contractId), ['alpha', 'beta', 'gamma', 'alpha']);
});

test('policy 2: differing values of the same outcome class are not behavioural novelty; exact identities are kept', async () => {
  const contracts = [relational('alpha', 2)];
  const attempts = (o: Observed) => of(o, 'investigation.attempt') as { novel: boolean }[];
  const v2 = await explore({ contracts, behaviours: {}, selectionPolicy: 2 });
  const v1 = await explore({ contracts, behaviours: {} });
  assert.equal(attempts(v2).filter(a => a.novel).length, 1, 'every echoed value is one class: held, str');
  assert.ok(attempts(v1).filter(a => a.novel).length > 4, 'policy 1 rewarded every new value');
  const exact = of(v2, 'contract.experiment-result') as { behaviourKey: string; behaviourClass: string }[];
  assert.ok(new Set(exact.map(r => r.behaviourKey)).size > 1, 'exact behaviour keys still distinguish values');
  assert.equal(new Set(exact.map(r => r.behaviourClass)).size, 1);
  const ids = planned(v2).map(p => p.experimentId);
  assert.equal(new Set(ids).size, ids.length, 'experiment identities stay exact and deduplicated');
  assert.ok(v2.summary.saturated, 'repeated equivalent outcomes saturate the contract');
});

test('policy 2: a genuine outcome difference is novel and still drives selection through a violation lead', async () => {
  const o = await explore({ contracts: [relational('alpha', 2)], behaviours: { alpha: dropsBuild }, selectionPolicy: 2 });
  const novel = (of(o, 'investigation.attempt') as { novel: boolean; outcome: string }[]).filter(a => a.novel).map(a => a.outcome);
  assert.deepEqual(novel, ['held', 'violated']);
  assert.ok(of(o, 'investigation.lead').some(l => l.reason === 'neighbourhood-of-violation'));
  assert.ok(of(o, 'contract.selection').some(s => s.mode === 'lead' && s.leadReason === 'neighbourhood-of-violation'));
});

test('policy 2: ambiguous outcomes earn no novelty, never parent a variant and open at most two diagnostic leads', async () => {
  const contracts = [relational('alpha', 2), relational('beta', 1)];
  const o = await explore({ contracts, behaviours: { alpha: strict, beta: strict }, selectionPolicy: 2 });
  const attempts = of(o, 'investigation.attempt') as { novel: boolean; outcome: string; strategy: string }[];
  assert.ok(attempts.some(a => a.outcome === 'ambiguous'), 'the scenario produces ambiguity');
  assert.ok(attempts.filter(a => a.outcome === 'ambiguous').every(a => !a.novel));
  const outcome = results(o);
  for (const p of planned(o)) if (p.parent !== null) assert.notEqual(outcome.get(p.parent), 'ambiguous', 'no ambiguous parent');
  for (const strategy of ['alpha', 'beta']) {
    assert.ok(of(o, 'investigation.lead').filter(l => l.strategy === strategy && l.reason === 'resolve-ambiguity').length <= 2);
  }
  const diagnostic = of(o, 'contract.selection').filter(s => s.leadReason === 'resolve-ambiguity');
  assert.ok(diagnostic.length > 0 && diagnostic.every(s => (s.experimentIds as string[]).length <= 1), 'one diagnostic variant per lead');
  const legacy = await explore({ contracts, behaviours: { alpha: strict, beta: strict } });
  assert.ok(of(legacy, 'investigation.lead').filter(l => l.reason === 'resolve-ambiguity').length > 4,
    'policy 1 opened a lead per distinct exception message');
  const ambiguousShare = (x: Observed) => [...results(x).values()].filter(v => v === 'ambiguous').length / results(x).size;
  assert.ok(ambiguousShare(o) < ambiguousShare(legacy), 'ambiguity no longer dominates the experiments');
});

test('policy 2: an examples-only contract saturates after its examples without variants', async () => {
  const o = await explore({ contracts: [fixedExamples('fixed'), relational('alpha', 1)], behaviours: {}, selectionPolicy: 2 });
  assert.equal(planned(o).filter(p => p.contractId === 'fixed').length, 1);
  assert.ok(o.summary.saturated);
});

test('policy 2: selection, novelty and the ambiguity allowance are identical across recovery at any point', async () => {
  const contracts = [relational('alpha', 2), relational('beta', 1)];
  const behaviours = { alpha: strict, beta: dropsBuild };
  const reference = await explore({ contracts, behaviours, selectionPolicy: 2 });
  assert.ok(reference.events.length > 20);
  for (const reopenAfter of [[1], [3], [5, 9], [2, 4, 6, 8, 10]]) {
    const resumed = await explore({ contracts, behaviours, selectionPolicy: 2, reopenAfter });
    assert.deepEqual(resumed.events, reference.events, `reopened after ${reopenAfter.join(',')}`);
  }
});

test('policy 1 (absent or explicit) keeps the original selection behaviour exactly', async () => {
  const contracts = [relational('alpha', 2), relational('beta', 1)];
  const behaviours = { alpha: strict, beta: dropsBuild };
  const absent = await explore({ contracts, behaviours });
  const explicit = await explore({ contracts, behaviours, selectionPolicy: 1 });
  assert.deepEqual(explicit.events, absent.events);
  assert.ok(absent.events.every(e => !('selectionPolicy' in e.payload) && !('behaviourClass' in e.payload)));
  // Golden digest of the full event sequence, recorded from the pre-policy implementation (78e4593) on this scenario.
  const digest = createHash('sha256').update(JSON.stringify(absent.events)).digest('hex');
  assert.equal(digest, POLICY1_GOLDEN);
});
const POLICY1_GOLDEN = 'c14ba4927040b9ea443cb53ed5ed60cd1074b13f5ef8e09ee329974fa9408656';

test('a ledger written under one policy cannot be replayed under the other (no silent migration)', async () => {
  await withLedger(async (store, missionId) => {
    const contracts = [relational('alpha', 1)];
    const make = (selectionPolicy: 1 | 2) => contractExplorationSource({ store, missionId, origin: 'simulated', contracts,
      run: runner({}).run, policy, seed: 11, maxExperiments: 10, selectionPolicy });
    const first = make(1);
    for (const task of first.refill(1)) await task.execute!({ mode: 'normal', origin: 'simulated', omegaRunId: 't', activeInvariants: [] });
    assert.throws(() => make(2), /Invalid contract exploration state/u);
    assert.doesNotThrow(() => make(1));
  });
});

// ---- Initial coverage barrier (policy 2): every documented example reaches a durable result before any variant. ----
// Reproduces g1-acceptance-r2, where two variants were planned (and ran) while two examples were still pending.
function barrierSource(store: LedgerStore, missionId: string, contracts: readonly ContractProposal[], maxExperiments = 80) {
  return contractExplorationSource({ store, missionId, origin: 'simulated', contracts, run: runner({}).run, policy, seed: 11,
    maxExperiments, selectionPolicy: 2 });
}
const ctx = { mode: 'normal' as const, origin: 'simulated' as const, omegaRunId: 'test', activeInvariants: [] };
const kindsOf = (store: LedgerStore, id: string) => store.listEventsOfKinds(id, ['contract.experiment-planned'])
  .map(e => JSON.parse(e.payload ?? '{}') as { parent: string | null; experimentId: string });

test('policy 2 barrier: no variant is planned while any documented example lacks a durable result (delayed examples)', async () => {
  await withLedger(async (store, id) => {
    const current = barrierSource(store, id, [relational('alpha', 2), fixedExamples('fixed'), relational('beta', 1)]);
    const first = current.refill(8);
    assert.equal(first.length, 4, 'the four documented examples, round-robin');
    // Two examples complete; two are delayed (still pending). Refill must wait rather than plan variants.
    await first[0]!.execute!(ctx); await first[1]!.execute!(ctx);
    assert.deepEqual(current.refill(8).map(t => t.id), []);
    assert.ok(kindsOf(store, id).every(p => p.parent === null), 'no variant planned before the barrier');
    await first[3]!.execute!(ctx);
    assert.deepEqual(current.refill(8).map(t => t.id), []);
    await first[2]!.execute!(ctx);
    const after = current.refill(8);
    assert.ok(after.length > 0, 'variants follow once every example has a durable result');
    assert.ok(kindsOf(store, id).slice(4).every(p => p.parent !== null));
  });
});

test('policy 2 barrier: a budget too small for every example never plans a variant and reports the shortfall', async () => {
  await withLedger(async (store, id) => {
    const current = barrierSource(store, id, [relational('alpha', 3), relational('beta', 2)], 3);
    for (let i = 0; i < 10; i++) for (const t of current.refill(2)) await t.execute!(ctx);
    assert.equal(kindsOf(store, id).length, 3); assert.ok(kindsOf(store, id).every(p => p.parent === null));
    const by = current.summary().byContract;
    assert.deepEqual([by.alpha!.examplesExecuted, by.beta!.examplesExecuted], [2, 1]);
  });
});

test('policy 2 barrier: a restart during initial coverage keeps the barrier (derived from the ledger)', async () => {
  await withLedger(async (store, id) => {
    const contracts = [relational('alpha', 2), relational('beta', 2)];
    const first = barrierSource(store, id, contracts).refill(8);
    await first[0]!.execute!(ctx);
    const reopened = barrierSource(store, id, contracts);
    const recovered = reopened.refill(8);
    assert.deepEqual(recovered.map(t => t.id).sort(), first.slice(1).map(t => t.id).sort(), 'only the pending examples are offered');
    await recovered[0]!.execute!(ctx);
    assert.deepEqual(reopened.refill(8).map(t => t.id), [], 'still waiting on the remaining examples');
    assert.ok(kindsOf(store, id).every(p => p.parent === null));
  });
});
