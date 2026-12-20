import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInvestigationCli, type InvestigationDeps } from '../src/cli/run-investigation.js';
import { ContractBudgetExhausted } from '../src/investigation/contract-runner.js';
import { contractDigest, parseContractProposal, type ContractRunner } from '../src/investigation/contracts.js';
import { LedgerStore } from '../src/ledger/store.js';
import { PYTHON_SEMVER_PROFILE } from '../src/targets/investigation-profiles.js';

const proposal = parseContractProposal(JSON.stringify({ schemaVersion: 1, id: 'roundtrip-contract', statement: 'Roundtrip preserves strings.',
  citations: [{ path: 'src/example.py', line: 1, quote: 'def roundtrip(x):' }], modules: ['pkg'],
  steps: [{ call: 'pkg.roundtrip', args: [{ input: 'v' }] }], assertions: [{ kind: 'value-equals', step: 0, expected: { input: 'v' } }],
  examples: [{ inputs: { v: '1.2.3' }, cited: true }] }));
const reviewed = JSON.stringify({ schemaVersion: 1, kind: 'arima-reviewed-contracts',
  target: { profile: PYTHON_SEMVER_PROFILE.id, repository: PYTHON_SEMVER_PROFILE.repository,
    commitSha: PYTHON_SEMVER_PROFILE.commitSha, gitTree: PYTHON_SEMVER_PROFILE.gitTree,
    treeSha256: PYTHON_SEMVER_PROFILE.treeSha256, adapter: PYTHON_SEMVER_PROFILE.adapter }, reviewer: 'operator',
  reviewedUtc: '2025-01-02T03:04:05Z', contracts: [{ decision: 'approved', contractSha256: contractDigest(proposal), proposal, note: '' }] });
const LEDGER_KINDS = ['investigation-mission.configured', 'investigation-mission.image', 'investigation-mission.container-dispatched',
  'investigation-mission.container', 'investigation-mission.stopped', 'contract.experiment-planned'];

function fixture(maxContainers: number, missionId: string, options: { abortOnCall?: number; root?: string } = {}) {
  const controller = new AbortController();
  const root = options.root ?? mkdtempSync(join(tmpdir(), 'investigate-cli-'));
  chmodSync(root, 0o700);
  const operator = join(root, 'operator'); mkdirSync(operator, { recursive: true, mode: 0o700 });
  const reviewedPath = join(operator, 'reviewed.json');
  if (!existsSync(reviewedPath)) writeFileSync(reviewedPath, reviewed, { mode: 0o600 });
  const reportDir = join(root, 'reports');
  const ledger = join(root, 'ledger.sqlite');
  const args = ['--profile', 'python-semver', '--workspace', join(root, 'workspace'), '--ledger', ledger,
    '--mission-id', missionId, '--reviewed-contracts', reviewedPath, '--operator-root', operator, '--seed', '1',
    '--max-experiments', '6', '--max-containers', String(maxContainers), '--report-dir', reportDir];
  const state = { cleanups: 0, calls: 0, dispatches: 0 };
  const deps: InvestigationDeps = {
    captureSnapshot: () => undefined,
    buildImage: async () => ({ imageId: `sha256:${'a'.repeat(64)}`, cleanup: async () => { state.cleanups++; } }),
    // Mirrors the real runner: charge, record the dispatch synchronously, run, then report the execution.
    createRunner: async ({ budget, onDispatch, onExecution }): Promise<ContractRunner> => async (plan, runIndex) => {
      if (budget.used >= budget.maxContainers) throw new ContractBudgetExhausted();
      budget.used++; state.dispatches++;
      onDispatch({ runIndex });
      // An interruption while the container runs: the dispatch is recorded, the result never arrives.
      if (options.abortOnCall !== undefined && state.dispatches === options.abortOnCall) {
        controller.abort();
        throw new Error('container interrupted');
      }
      state.calls++;
      onExecution({ runIndex, status: 'pass', runnerVersion: 'fake' });
      const value = plan.steps[0]!.args[0] as string;
      return { status: 'pass', steps: [{ kind: 'value', type: 'builtins.str', value }] };
    },
  };
  return { root, ledger, args, deps, reportDir, operator, reviewedPath, state, signal: controller.signal };
}
function ledgerKinds(ledger: string, missionId: string): string[] {
  const store = new LedgerStore(ledger);
  try { return store.listEventsOfKinds(missionId, LEDGER_KINDS).map(event => event.kind); } finally { store.close(); }
}
function plannedIds(ledger: string, missionId: string): string[] {
  const store = new LedgerStore(ledger);
  try {
    return store.listEventsOfKinds(missionId, ['contract.experiment-planned'])
      .map(event => (JSON.parse(event.payload ?? '{}') as { experimentId?: string }).experimentId ?? '');
  } finally { store.close(); }
}
const count = (kinds: readonly string[], kind: string): number => kinds.filter(item => item === kind).length;

test('fresh investigation persists configuration, image, dispatch reservations, executions and a private leads report', async () => {
  const f = fixture(64, 'investigate-fresh');
  try {
    const result = await runInvestigationCli(f.args, { deps: f.deps });
    assert.ok(result.stopReason === 'max-experiments' || result.stopReason === 'saturated');
    assert.equal(result.resumed, false);
    assert.ok(f.state.calls > 0);
    const kinds = ledgerKinds(f.ledger, result.missionId);
    assert.equal(count(kinds, 'investigation-mission.configured'), 1);
    assert.equal(count(kinds, 'investigation-mission.image'), 1);
    assert.equal(count(kinds, 'investigation-mission.container-dispatched'), f.state.dispatches);
    assert.equal(count(kinds, 'investigation-mission.container'), f.state.calls);
    assert.equal(count(kinds, 'investigation-mission.stopped'), 1);
    assert.equal(result.containerExecutions, f.state.dispatches);
    const report = join(f.reportDir, 'investigation-leads.json');
    assert.equal(statSync(report).mode & 0o777, 0o600);
    const parsed = JSON.parse(readFileSync(report, 'utf8')) as { missionId: string; note: string };
    assert.equal(parsed.missionId, result.missionId);
    assert.match(parsed.note, /Not findings, not defects, never sent to repair/u);
    assert.equal(f.state.cleanups, 1);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('the durable budget stops exactly at the container cap and is not reset by resuming', async () => {
  const f = fixture(4, 'investigate-budget');
  try {
    const first = await runInvestigationCli(f.args, { deps: f.deps });
    assert.equal(first.stopReason, 'container-budget-exhausted');
    assert.equal(first.containerExecutions, 4);
    assert.equal(f.state.dispatches, 4);
    const again = fixture(4, 'investigate-budget', { root: f.root });
    const second = await runInvestigationCli(again.args, { deps: again.deps });
    assert.equal(second.resumed, true);
    assert.equal(second.stopReason, 'container-budget-exhausted');
    assert.equal(again.state.dispatches, 0, 'no container is dispatched once the recorded budget is spent');
    assert.equal(count(ledgerKinds(f.ledger, 'investigate-budget'), 'investigation-mission.container-dispatched'), 4);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('an interrupted container still counts against the cap on resume; its experiment is re-offered, never recorded or replanned', async () => {
  const f = fixture(8, 'investigate-interrupt', { abortOnCall: 3 });
  try {
    const first = await runInvestigationCli(f.args, { deps: f.deps, signal: f.signal });
    assert.equal(first.stopReason, 'aborted');
    assert.equal(f.state.cleanups, 1);
    let kinds = ledgerKinds(f.ledger, 'investigate-interrupt');
    assert.equal(count(kinds, 'investigation-mission.container-dispatched'), 3);
    assert.equal(count(kinds, 'investigation-mission.container'), 2);
    const store = new LedgerStore(f.ledger);
    let results: number;
    try { results = store.listEventsOfKinds('investigate-interrupt', ['contract.experiment-result']).length; } finally { store.close(); }
    assert.equal(results, 1, 'only the completed pair has a result; the interrupted experiment has none');
    const resumed = fixture(8, 'investigate-interrupt', { root: f.root });
    const second = await runInvestigationCli(resumed.args, { deps: resumed.deps });
    assert.equal(second.resumed, true);
    assert.equal(second.stopReason, 'container-budget-exhausted');
    assert.equal(resumed.state.dispatches, 4, 'the interrupted container is not refunded: 3 + 4 leaves one, too few for a pair');
    kinds = ledgerKinds(f.ledger, 'investigate-interrupt');
    assert.equal(count(kinds, 'investigation-mission.container-dispatched'), 7);
    const ids = plannedIds(f.ledger, 'investigate-interrupt');
    assert.equal(new Set(ids).size, ids.length);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('budget exhaustion between the two runs of a pair is not recorded as an experiment result', async () => {
  const f = fixture(4, 'investigate-split');
  try {
    // Pretend three containers were already spent, so the next pair cannot complete.
    const deps: InvestigationDeps = { ...f.deps, createRunner: async o => { o.budget.used = 3; return f.deps.createRunner(o); } };
    const result = await runInvestigationCli(f.args, { deps });
    assert.equal(result.stopReason, 'container-budget-exhausted');
    assert.equal(f.state.dispatches, 0, 'a pair the budget cannot finish is never started');
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('a changed reviewed-contracts file cannot continue an existing mission', async () => {
  const f = fixture(4, 'investigate-changed');
  try {
    await runInvestigationCli(f.args, { deps: f.deps });
    const changed = JSON.parse(reviewed) as { reviewer: string };
    changed.reviewer = 'another reviewer';
    writeFileSync(f.reviewedPath, JSON.stringify(changed), { mode: 0o600 });
    const again = fixture(4, 'investigate-changed', { root: f.root });
    await assert.rejects(runInvestigationCli(again.args, { deps: again.deps }), /differs/u);
    assert.equal(again.state.dispatches, 0);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('rejects unknown flags, out-of-range budgets and unknown profiles before touching the ledger', async () => {
  const f = fixture(4, 'investigate-invalid');
  try {
    await assert.rejects(runInvestigationCli([...f.args, '--unknown', 'x'], { deps: f.deps }), /Invalid investigate arguments/u);
    const tooMany = [...f.args]; tooMany[tooMany.indexOf('--max-containers') + 1] = '65';
    await assert.rejects(runInvestigationCli(tooMany, { deps: f.deps }), /Invalid investigate arguments/u);
    const unknown = [...f.args]; unknown[unknown.indexOf('--profile') + 1] = 'pytransitions';
    await assert.rejects(runInvestigationCli(unknown, { deps: f.deps }), /Invalid investigate arguments/u);
    assert.equal(existsSync(f.ledger), false);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});
