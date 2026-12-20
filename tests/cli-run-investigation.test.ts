import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { waitUntil } from './wait-until.js';
import { removeOwnedContainer, runInvestigationCli, type InvestigationDeps } from '../src/cli/run-investigation.js';
import { ContractBudgetExhausted } from '../src/investigation/contract-runner.js';
import { contractDigest, parseContractProposal, type ContractRunner } from '../src/investigation/contracts.js';
import { LedgerStore } from '../src/ledger/store.js';
import { PYTHON_SEMVER_PROFILE, INVESTIGATION_PROFILES } from '../src/targets/investigation-profiles.js';
import { baselinePins } from '../src/contracts/baseline-pins.js';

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
  'investigation-mission.container', 'investigation-mission.stopped', 'contract.experiment-planned', 'mission.task-completed',
  'mission.heartbeat', 'mission.task-recovery', 'investigation-mission.container-reconciled', 'investigation-mission.contracts'];

// The workflow's real resource gate needs 20 GiB free; test ledgers live in a small tmpfs, so tests supply the snapshot.
const HEALTHY = { activeExperimentContainers: 0, activeRepairWorkers: 0, missionStorageBytes: 1024, freeDiskBytes: 64 * 1024 ** 3 };

function fixture(maxContainers: number, missionId: string, options: { abortOnCall?: number; root?: string; reviewed?: string } = {}) {
  const controller = new AbortController();
  const root = options.root ?? mkdtempSync(join(tmpdir(), 'investigate-cli-'));
  chmodSync(root, 0o700);
  const operator = join(root, 'operator'); mkdirSync(operator, { recursive: true, mode: 0o700 });
  const reviewedPath = join(operator, 'reviewed.json');
  if (!existsSync(reviewedPath)) writeFileSync(reviewedPath, options.reviewed ?? reviewed, { mode: 0o600 });
  const reportDir = join(root, 'reports');
  const ledger = join(root, 'ledger.sqlite');
  const args = ['--profile', 'python-semver', '--workspace', join(root, 'workspace'), '--ledger', ledger,
    '--mission-id', missionId, '--reviewed-contracts', reviewedPath, '--operator-root', operator, '--seed', '1',
    '--max-experiments', '6', '--max-containers', String(maxContainers), '--report-dir', reportDir];
  const state = { cleanups: 0, calls: 0, dispatches: 0 };
  const deps: InvestigationDeps = {
    origin: 'simulated',
    resources: () => HEALTHY,
    captureSnapshot: () => undefined,
    buildImage: async () => ({ imageId: `sha256:${'a'.repeat(64)}`, cleanup: async () => { state.cleanups++; } }),
    // Mirrors the real runner: charge, record the dispatch synchronously, run, then report the execution.
    createRunner: async ({ budget, onDispatch, onExecution }): Promise<ContractRunner> => async (plan, runIndex) => {
      if (budget.used >= budget.maxContainers) throw new ContractBudgetExhausted();
      budget.used++; state.dispatches++;
      const owner = randomBytes(16).toString('hex');
      onDispatch({ runIndex, owner });
      // An interruption while the container runs: the dispatch is recorded, the result never arrives.
      if (options.abortOnCall !== undefined && state.dispatches === options.abortOnCall) {
        controller.abort();
        throw new Error('container interrupted');
      }
      state.calls++;
      onExecution({ runIndex, owner, status: 'pass', runnerVersion: 'fake' });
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
    assert.equal(count(kinds, 'investigation-mission.contracts'), 1);
    const ledger = new LedgerStore(f.ledger);
    try {
      const contractEvents = ledger.listEventsOfKinds(result.missionId, ['investigation-mission.contracts']);
      const configured = ledger.listEventsOfKinds(result.missionId, ['investigation-mission.configured']);
      assert.ok(contractEvents[0]!.seq > configured[0]!.seq);
      assert.deepEqual((JSON.parse(contractEvents[0]!.payload ?? '{}') as { approved: unknown[] }).approved,
        [{ id: proposal.id, contractSha256: contractDigest(proposal), examples: proposal.examples.length }]);
      const stopped = ledger.listEventsOfKinds(result.missionId, ['investigation-mission.stopped']).at(-1)!;
      assert.equal((JSON.parse(stopped.payload ?? '{}') as { containersRemaining: number }).containersRemaining,
        Number(f.args[f.args.indexOf('--max-containers') + 1]) - result.containerExecutions);
    } finally { ledger.close(); }
    assert.equal(count(kinds, 'investigation-mission.image'), 1);
    assert.equal(count(kinds, 'investigation-mission.container-dispatched'), f.state.dispatches);
    assert.equal(count(kinds, 'investigation-mission.container'), f.state.calls);
    assert.equal(count(kinds, 'investigation-mission.stopped'), 1);
    assert.equal(count(kinds, 'mission.task-completed'), result.executed);
    assert.ok(count(kinds, 'mission.heartbeat') > 0);
    assert.equal(result.terminalState, 'COMPLETED');
    assert.equal(result.containerExecutions, f.state.dispatches);
    const report = join(f.reportDir, 'investigation-leads.json');
    assert.equal(statSync(report).mode & 0o777, 0o600);
    const parsed = JSON.parse(readFileSync(report, 'utf8')) as { missionId: string; note: string };
    assert.equal(parsed.missionId, result.missionId);
    assert.match(parsed.note, /Not findings, not defects, never sent to repair/u);
    assert.equal(f.state.cleanups, 1);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('the durable budget stops exactly at the container cap; the finished mission is final and nothing more is dispatched', async () => {
  const f = fixture(4, 'investigate-budget');
  try {
    const first = await runInvestigationCli(f.args, { deps: f.deps });
    assert.equal(first.stopReason, 'container-budget-exhausted');
    assert.equal(first.containerExecutions, 4);
    assert.equal(f.state.dispatches, 4);
    const again = fixture(4, 'investigate-budget', { root: f.root });
    const second = await runInvestigationCli(again.args, { deps: again.deps });
    assert.equal(second.resumed, true);
    assert.equal(second.alreadyTerminal, true);
    assert.equal(second.stopReason, 'container-budget-exhausted');
    assert.equal(again.state.dispatches, 0, 'no container is dispatched once the mission has ended');
    assert.equal(again.state.cleanups, 0, 'no image is built for a finished mission');
    assert.equal(count(ledgerKinds(f.ledger, 'investigate-budget'), 'investigation-mission.container-dispatched'), 4);
    assert.equal(count(ledgerKinds(f.ledger, 'investigate-budget'), 'investigation-mission.contracts'), 1);
    const store = new LedgerStore(f.ledger);
    try {
      const stopped = store.listEventsOfKinds('investigate-budget', ['investigation-mission.stopped']).at(-1)!;
      assert.ok((JSON.parse(stopped.payload ?? '{}') as { containersRemaining: number }).containersRemaining < 2);
      assert.equal(store.listEventsOfKinds('investigate-budget', ['investigation-mission.contracts']).length, 1);
    } finally { store.close(); }
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('container exhaustion wins while experiments remain queued', async () => {
  const f = fixture(10, 'investigate-queued');
  try {
    const args = [...f.args];
    args[args.indexOf('--max-experiments') + 1] = '20';
    const result = await runInvestigationCli(args, { deps: f.deps });
    assert.equal(result.stopReason, 'container-budget-exhausted');
    assert.ok(result.planned < 20);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('max experiments determines the stop reason when containers remain', async () => {
  const f = fixture(64, 'investigate-max');
  try {
    const args = [...f.args];
    args[args.indexOf('--max-experiments') + 1] = '3';
    const result = await runInvestigationCli(args, { deps: f.deps });
    assert.equal(result.stopReason, 'max-experiments');
    assert.equal(result.planned, 3);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('an operator abort stops the mission (terminal in the Omega model) without recording the interrupted experiment', async () => {
  const f = fixture(8, 'investigate-abort', { abortOnCall: 3 });
  try {
    const first = await runInvestigationCli(f.args, { deps: f.deps, signal: f.signal });
    assert.equal(first.stopReason, 'aborted');
    assert.equal(first.terminalState, 'STOPPED');
    assert.equal(f.state.cleanups, 1);
    const kinds = ledgerKinds(f.ledger, 'investigate-abort');
    assert.equal(count(kinds, 'investigation-mission.container-dispatched'), 3);
    const store = new LedgerStore(f.ledger);
    let results: number;
    try { results = store.listEventsOfKinds('investigate-abort', ['contract.experiment-result']).length; } finally { store.close(); }
    assert.equal(results, 1, 'only the completed pair has a result; the interrupted experiment has none');
    const again = fixture(8, 'investigate-abort', { root: f.root });
    const second = await runInvestigationCli(again.args, { deps: again.deps });
    assert.equal(second.alreadyTerminal, true);
    assert.equal(again.state.dispatches, 0);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

// A real crash: a child process runs the investigation and is killed (SIGKILL) while its third container is running.
const CHILD = String.raw`
const { runInvestigationCli } = await import(process.env.ARIMA_RUN_INVESTIGATION);
const { renameSync, writeFileSync } = await import('node:fs');
const { randomBytes } = await import('node:crypto');
const args = JSON.parse(process.env.ARIMA_ARGS);
let dispatches = 0;
const deps = {
  origin: 'simulated',
  resources: () => ({ activeExperimentContainers: 0, activeRepairWorkers: 0, missionStorageBytes: 1024, freeDiskBytes: 64 * 1024 ** 3 }),
  captureSnapshot: () => undefined,
  buildImage: async () => ({ imageId: 'sha256:' + 'a'.repeat(64), cleanup: async () => {} }),
  createRunner: async ({ budget, onDispatch, onExecution }) => async (plan, runIndex) => {
    budget.used++; dispatches++;
    const owner = randomBytes(16).toString('hex');
    onDispatch({ runIndex, owner });
    if (dispatches === 3) {
      // Atomic: the parent never sees a partially written marker. Then block in the running container until killed.
      writeFileSync(process.env.ARIMA_MARKER + '.tmp', owner); renameSync(process.env.ARIMA_MARKER + '.tmp', process.env.ARIMA_MARKER);
      // A referenced timer keeps the event loop alive: without it Node ends the process itself (exit 13, unsettled
      // top-level await) instead of the process being killed inside the running container.
      setInterval(() => {}, 60_000);
      await new Promise(() => {});
    }
    onExecution({ runIndex, owner, status: 'pass', runnerVersion: 'fake' });
    return { status: 'pass', steps: [{ kind: 'value', type: 'builtins.str', value: plan.steps[0].args[0] }] };
  },
};
await runInvestigationCli(args, { deps });
`;

test('a process killed while a container runs resumes through the Omega journal: the container stays counted, the experiment reruns once', async () => {
  const f = fixture(16, 'investigate-kill');
  const marker = join(f.root, 'marker');
  try {
    const child = spawn(process.execPath, ['--input-type=module', '-e', CHILD], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env,
      ARIMA_RUN_INVESTIGATION: new URL('../src/cli/run-investigation.js', import.meta.url).href,
      ARIMA_ARGS: JSON.stringify(f.args), ARIMA_MARKER: marker } });
    let stderr = '', exit: string | null = null;
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    const exited = new Promise<void>(done => child.on('exit', (code, signal) => { exit = `${code ?? signal}`; done(); }));
    // Condition-based: wait until the child is blocked inside its third container, however slowly it starts under load.
    // A child that exits first fails the test at once; the bound only guards against a hang.
    await waitUntil(() => existsSync(marker), { timeoutMs: 120_000, what: 'the child reaching its third container',
      failed: () => exit === null ? null : `child exited (${exit}) first: ${stderr.slice(-2000)}` });
    child.kill('SIGKILL');
    await exited;
    assert.equal(exit, 'SIGKILL', 'the child was killed inside the running container, not finished');
    let kinds = ledgerKinds(f.ledger, 'investigate-kill');
    assert.equal(count(kinds, 'investigation-mission.container-dispatched'), 3, 'the killed container was reserved before it ran');
    const killedOwner = readFileSync(marker, 'utf8');
    const resumed = fixture(16, 'investigate-kill', { root: f.root });
    const removed: string[] = [];
    const result = await runInvestigationCli(resumed.args, { deps: { ...resumed.deps,
      removeOwnedContainer: async name => { removed.push(name); return 'removed'; } } });
    // Exactly the killed container is reconciled (the two completed ones were cleaned up by their own process).
    assert.deepEqual(removed, [`arima-invoke-${killedOwner}`]);
    assert.equal(count(ledgerKinds(f.ledger, 'investigate-kill'), 'investigation-mission.container-reconciled'), 1);
    assert.equal(result.resumed, true);
    assert.ok(result.terminalState === 'COMPLETED' || result.terminalState === 'PARTIAL');
    kinds = ledgerKinds(f.ledger, 'investigate-kill');
    assert.equal(count(kinds, 'investigation-mission.container-dispatched'), 3 + resumed.state.dispatches, 'nothing is refunded');
    const store = new LedgerStore(f.ledger);
    try {
      const results = store.listEventsOfKinds('investigate-kill', ['contract.experiment-result'])
        .map(event => (JSON.parse(event.payload ?? '{}') as { experimentId: string }).experimentId);
      assert.equal(new Set(results).size, results.length, 'one result per experiment');
      const attempts = store.listEventsOfKinds('investigate-kill', ['mission.task-attempt'])
        .map(event => JSON.parse(event.payload ?? '{}') as { operationId: string; attempt: number });
      assert.ok(attempts.some(a => a.attempt === 2), 'the interrupted step runs again under a new attempt epoch');
    } finally { store.close(); }
    const ids = plannedIds(f.ledger, 'investigate-kill');
    assert.equal(new Set(ids).size, ids.length, 'nothing is planned twice');
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('a crash after an experiment result is durable does not rerun that experiment or duplicate its result', async () => {
  const f = fixture(16, 'investigate-journal-crash');
  let seen = 0;
  try {
    const crashing: InvestigationDeps = { ...f.deps, boundaryProbe: boundary => {
      if (boundary === 'after-step' && ++seen === 2) throw new Error('simulated crash');
    } };
    await assert.rejects(runInvestigationCli(f.args, { deps: crashing }), /simulated crash/u);
    const before = f.state.dispatches;
    const resumed = fixture(16, 'investigate-journal-crash', { root: f.root });
    const result = await runInvestigationCli(resumed.args, { deps: resumed.deps });
    assert.equal(result.resumed, true);
    assert.ok(result.terminalState === 'COMPLETED' || result.terminalState === 'PARTIAL');
    const store = new LedgerStore(f.ledger);
    try {
      const results = store.listEventsOfKinds('investigate-journal-crash', ['contract.experiment-result'])
        .map(event => (JSON.parse(event.payload ?? '{}') as { experimentId: string }).experimentId);
      assert.equal(new Set(results).size, results.length);
      assert.equal(count(ledgerKinds(f.ledger, 'investigate-journal-crash'), 'investigation-mission.container-dispatched'),
        before + resumed.state.dispatches);
      assert.equal(before, 4, 'two experiments ran before the crash; neither is rerun (their results were durable)');
    } finally { store.close(); }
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

test('investigation profiles remain outside baseline approval keys and pin their profile commit', async () => {
  // Investigation targets never reuse a PyTransitions approval: no shared commit, git tree or ARIMA tree digest, and the
  // PyTransitions pin set is exactly the two approved commits.
  const pinned = Object.entries(baselinePins);
  assert.equal(pinned.length, 2);
  for (const profile of INVESTIGATION_PROFILES) {
    assert.ok(pinned.every(([sha, pin]) => sha !== profile.commitSha && pin.tree !== profile.gitTree && pin.treeSha256 !== profile.treeSha256));
  }
  const f = fixture(4, 'investigate-baseline-pin');
  try {
    await runInvestigationCli(f.args, { deps: f.deps });
    const store = new LedgerStore(f.ledger);
    try { assert.equal(store.getMission('investigate-baseline-pin')?.baselineSha, PYTHON_SEMVER_PROFILE.commitSha); }
    finally { store.close(); }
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

test('the production resource gate applies: too little free disk ends the mission before any container runs', async () => {
  const f = fixture(8, 'investigate-disk');
  try {
    const result = await runInvestigationCli(f.args, { deps: { ...f.deps, resources: () => ({ ...HEALTHY, freeDiskBytes: 1024 }) } });
    assert.equal(result.finalizeReason, 'disk-limit');
    assert.equal(f.state.dispatches, 0);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('a resume whose leftover-container cleanup fails stops before dispatching anything', async () => {
  const g = fixture(16, 'investigate-cleanup-fail2');
  try {
    let seen = 0;
    const crashing: InvestigationDeps = { ...g.deps, boundaryProbe: boundary => {
      if (boundary === 'before-step' && ++seen === 2) throw new Error('simulated crash');
    } };
    await assert.rejects(runInvestigationCli(g.args, { deps: crashing }), /simulated crash/u);
    // Fabricate the only state a SIGKILL leaves: a reservation whose execution was never reported.
    const store = new LedgerStore(g.ledger);
    try {
      const mission = store.getMission('investigate-cleanup-fail2')!;
      store.appendEvent(mission.id, mission.seq, 'investigation-mission.container-dispatched',
        JSON.stringify({ runIndex: 0, owner: 'f'.repeat(32) }), { state: mission.state, checkpoint: mission.checkpoint });
    } finally { store.close(); }
    const resumed = fixture(16, 'investigate-cleanup-fail2', { root: g.root });
    await assert.rejects(runInvestigationCli(resumed.args, { deps: { ...resumed.deps,
      removeOwnedContainer: async () => { throw new Error('Owned container cleanup failed.'); } } }), /cleanup failed/u);
    assert.equal(resumed.state.dispatches, 0, 'nothing is dispatched while a mission-owned container may remain');
  } finally { rmSync(g.root, { recursive: true, force: true }); }
});

test('owned-container cleanup: removed, absent, failed removal and an unreadable inspect are each handled fail-closed', async () => {
  const name = `arima-invoke-${'a'.repeat(32)}`;
  const result = (ok: boolean, exitCode: number, stdout: string, stderr = '', truncated = false) =>
    ({ ok, exitCode, stdout: { bytes: Buffer.from(stdout), truncated }, stderr: { bytes: Buffer.from(stderr) } });
  const gone = result(false, 1, '', `Error response from daemon: No such container: ${name}`);
  const script = (responses: ReturnType<typeof result>[]) => {
    const calls: { command: string; args: readonly string[] }[] = [];
    return { calls, docker: async (command: 'inspect' | 'rm', args: readonly string[]) => { calls.push({ command, args });
      return responses.shift() ?? result(true, 0, ''); } };
  };
  const removed = script([result(true, 0, 'exited\n'), result(true, 0, name), gone]);
  assert.equal(await removeOwnedContainer(name, removed.docker), 'removed');
  assert.deepEqual(removed.calls.map(call => call.command), ['inspect', 'rm', 'inspect']);
  assert.ok(removed.calls.filter(call => call.command === 'inspect').every(call => call.args.includes('--format')),
    'inspect prints only the state, never the full document');
  assert.equal(await removeOwnedContainer(name, script([gone]).docker), 'absent');
  await assert.rejects(removeOwnedContainer(name, script([result(true, 0, 'running\n'), result(true, 0, ''),
    result(true, 0, 'running\n')]).docker), /cleanup failed/u);
  // The failure seen in the first acceptance resume: inspect output truncated at the limit (ok false, exit 0).
  await assert.rejects(removeOwnedContainer(name, script([result(false, 0, '[{', '', true)]).docker), /cleanup failed/u);
  await assert.rejects(removeOwnedContainer('not-an-owned-name', script([]).docker), /cleanup failed/u);
});

test('a new mission binds selection policy 2 into its durable configuration identity', async () => {
  const f = fixture(64, 'investigate-policy2');
  try {
    const result = await runInvestigationCli(f.args, { deps: f.deps });
    assert.equal(result.selectionPolicy, 2);
    const store = new LedgerStore(f.ledger);
    try {
      const configured = store.listEventsOfKinds('investigate-policy2', ['investigation-mission.configured'])[0]!.payload!;
      assert.equal((JSON.parse(configured) as { selectionPolicy: number }).selectionPolicy, 2);
      assert.equal(store.getMission('investigate-policy2')!.configSha256, createHash('sha256').update(configured).digest('hex'));
      const results = store.listEventsOfKinds('investigate-policy2', ['contract.experiment-result']).map(e => JSON.parse(e.payload!) as object);
      assert.ok(results.length > 0 && results.every(r => 'behaviourClass' in r));
      const stopped = JSON.parse(store.listEventsOfKinds('investigate-policy2', ['investigation-mission.stopped']).at(-1)!.payload!) as
        { selectionPolicy: number };
      assert.equal(stopped.selectionPolicy, 2);
    } finally { store.close(); }
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('an existing policy-1 mission keeps its original rules on resume and is never migrated', async () => {
  // Learn the exact configuration of this fixture from a fresh mission, then create a legacy mission bound to the policy-1
  // identity (the configuration without selectionPolicy), as missions created before policy 2 are.
  const probe = fixture(64, 'investigate-probe');
  let legacy: Record<string, unknown>;
  try {
    await runInvestigationCli(probe.args, { deps: probe.deps });
    const store = new LedgerStore(probe.ledger);
    try {
      legacy = JSON.parse(store.listEventsOfKinds('investigate-probe', ['investigation-mission.configured'])[0]!.payload!) as Record<string, unknown>;
    } finally { store.close(); }
  } finally { rmSync(probe.root, { recursive: true, force: true }); }
  delete legacy.selectionPolicy;
  const f = fixture(64, 'investigate-legacy');
  try {
    const store = new LedgerStore(f.ledger);
    try {
      const text = JSON.stringify(legacy);
      store.createMission({ id: 'investigate-legacy', configSha256: createHash('sha256').update(text).digest('hex'),
        baselineSha: String(legacy.commitSha), deadlineUtc: '2099-01-01T00:00:00Z' });
      store.appendEvent('investigate-legacy', store.getMission('investigate-legacy')!.seq, 'investigation-mission.configured', text,
        { state: 'BASELINED', checkpoint: null });
    } finally { store.close(); }
    const result = await runInvestigationCli(f.args, { deps: f.deps });
    assert.equal(result.selectionPolicy, 1); assert.equal(result.resumed, true);
    const after = new LedgerStore(f.ledger);
    try {
      const payloads = after.listEventsOfKinds('investigate-legacy', ['contract.experiment-result', 'contract.selection'])
        .map(e => JSON.parse(e.payload!) as object);
      assert.ok(payloads.length > 0);
      assert.ok(payloads.every(p => !('behaviourClass' in p) && !('selectionPolicy' in p)), 'policy-1 events, never migrated');
      assert.equal(after.listEventsOfKinds('investigate-legacy', ['investigation-mission.configured']).length, 1);
    } finally { after.close(); }
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

// g1-acceptance-r2 shape: one relational contract with two examples and three examples-only contracts, under policy 2.
// The r2 mission ended at 8 of 20 experiments (stop reason 'stopped', nothing saturated) because an empty refill while an
// example was still queued closed exploration permanently. A legitimate stop is saturation or a budget/experiment cap.
function r2Contracts(): string {
  const make = (id: string, expected: unknown, examples: readonly string[]) => parseContractProposal(JSON.stringify({ schemaVersion: 1, id,
    statement: 'Roundtrip preserves strings.', citations: [{ path: 'src/example.py', line: 1, quote: 'def roundtrip(x):' }],
    modules: ['pkg'], steps: [{ call: `pkg.${id.replace(/-/gu, '_')}`, args: [{ input: 'v' }] }],
    assertions: [{ kind: 'value-equals', step: 0, expected }], examples: examples.map(v => ({ inputs: { v }, cited: true })) }));
  const proposals = [make('relational-contract', { input: 'v' }, ['1.2.3', '4.5.6']), make('fixed-one', '1.2.3', ['1.2.3']),
    make('fixed-two', '1.2.3', ['1.2.3']), make('fixed-three', '1.2.3', ['1.2.3'])];
  return JSON.stringify({ ...JSON.parse(reviewed) as object, contracts: proposals.map(p =>
    ({ decision: 'approved', contractSha256: contractDigest(p), proposal: p, note: '' })) });
}
test('r2 shape: exploration continues past the initial examples and stops only for a legitimate reason', async () => {
  const f = fixture(40, 'investigate-r2-shape', { reviewed: r2Contracts() });
  try {
    const args = [...f.args];
    args[args.indexOf('--max-experiments') + 1] = '20';
    const result = await runInvestigationCli(args, { deps: f.deps });
    assert.equal(result.selectionPolicy, 2);
    assert.ok(['saturated', 'max-experiments', 'container-budget-exhausted'].includes(result.stopReason), result.stopReason);
    const store = new LedgerStore(f.ledger);
    try {
      const events = store.listEventsOfKinds('investigate-r2-shape', ['contract.experiment-planned', 'contract.experiment-result'])
        .map(e => ({ kind: e.kind, p: JSON.parse(e.payload!) as { experimentId: string; parent?: string | null } }));
      const examples = events.filter(e => e.kind === 'contract.experiment-planned' && e.p.parent === null).map(e => e.p.experimentId);
      const firstVariant = events.findIndex(e => e.kind === 'contract.experiment-planned' && e.p.parent !== null);
      assert.ok(firstVariant > 0, 'variants were explored');
      const resultsBefore = new Set(events.slice(0, firstVariant).filter(e => e.kind === 'contract.experiment-result').map(e => e.p.experimentId));
      assert.equal(examples.length, 5);
      assert.ok(examples.every(id => resultsBefore.has(id)), 'every example result is durable before the first variant is planned');
    } finally { store.close(); }
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});
