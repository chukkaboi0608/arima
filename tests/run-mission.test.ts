import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { assertM1WorkerMission, hashBaselineEvidence } from '../src/adapters/omega.js';
import { baselinePins, scannerBaselineSha } from '../src/contracts/baseline-pins.js';
import { effectiveMissionIdentity } from '../src/contracts/mission-identity.js';
import type { MissionConfig } from '../src/contracts/mission.js';
import { acquireBaselineBrokerLease, LedgerStore, type MissionPins } from '../src/ledger/store.js';
import { runReportCli } from '../src/cli/report.js';
import { closeAll } from '../src/cli/run-mission.js';
import { openMissionTaskJournal } from '../src/adapters/omega-durable.js';
import { verdict } from '../src/m2/judge.js';
import { countDiscoveryOutcomes, type DiscoveryOutcome } from '../src/m3/adjudication.js';
import { enumerateInstances, INSTANCE_PROPERTY_IDS } from '../src/m3/property-generator.js';
import { catalogueDigest, findProperty, propertyDefinitionDigest } from '../src/m3/property-oracle.js';
import { parsePropertyApproval } from '../src/m3/property-adjudication.js';
import type { Hypothesis, Invariant } from '../src/m3/contracts.js';
import { runMissionBaseline } from '../src/mission-baseline.js';
import { CLEAN_SUITE } from './behavioral-repair-fixture.js';

const outcomes = (counts: Partial<Record<DiscoveryOutcome, number>>) =>
  countDiscoveryOutcomes(Object.entries(counts).flatMap(([k, n]) => Array<DiscoveryOutcome>(n!).fill(k as DiscoveryOutcome)));

// Production baseline (Docker) and M2 (Tirion) are replaced at module resolution only;
// the real CLI parsing, preflight, worker gate, scheduler, ledger, adjudication and report run.
type Globals = typeof globalThis & {
  __arimaRunMissionBaseline?: (...args: unknown[]) => Promise<unknown>;
  __arimaRunMissionM2?: (...args: unknown[]) => Promise<unknown>;
  __arimaRunMissionModels?: (...args: unknown[]) => unknown;
  __arimaRunMissionSnapshot?: (...args: unknown[]) => unknown;
  __arimaRunMissionRepairContext?: (...args: unknown[]) => Promise<unknown>;
  __arimaRunMissionFault?: string;
};
const g = globalThis as Globals;

async function loadCli() {
  const cli = new URL('../src/cli/run-mission.js?run-mission-test', import.meta.url).href;
  const stub = (body: string) => ({ url: `data:text/javascript,${encodeURIComponent(body)}`, shortCircuit: true });
  const hook = registerHooks({ resolve(specifier, context, nextResolve) {
    if (context.parentURL === cli) {
      if (specifier === '../local/git-baseline.js') return stub('export const verifyPinnedCommit = () => {};');
      // Deterministic free-disk reading (fixtures live on a small tmpfs); every other fs export is real.
      if (specifier === 'node:fs') {
        return stub("export * from 'node:fs'; export const statfsSync = () => ({ bavail: 64n * 1024n ** 3n, bsize: 1n });");
      }
      if (specifier === '../local/production-baseline.js') {
        return stub('export const runProductionBaseline = (...a) => globalThis.__arimaRunMissionBaseline(...a);');
      }
      if (specifier === '../local/snapshot-baseline.js') {
        return stub('export const captureApprovedSnapshot = (...a) => globalThis.__arimaRunMissionSnapshot(...a);');
      }
      if (specifier === '../local/production-m2-models.js') {
        return stub('export const productionM2Models = (...a) => globalThis.__arimaRunMissionModels("live", ...a);'
          + ' export const simulatedM2ModelLaunch = (...a) => globalThis.__arimaRunMissionModels("simulated", ...a);');
      }
      if (specifier === '../local/production-m2.js') {
        return stub('export const runProductionM2 = (...a) => globalThis.__arimaRunMissionM2(...a);');
      }
      if (specifier === './mission-stage-ports.js') {
        return stub('export const behavioralRepairContext = (...a) => globalThis.__arimaRunMissionRepairContext'
          + ' ? globalThis.__arimaRunMissionRepairContext(...a) : Promise.resolve(null);'
          + ' export const simulatedMissionFault = () => globalThis.__arimaRunMissionFault;');
      }
    }
    return nextResolve(specifier, context);
  } });
  const loaded = await import(cli) as typeof import('../src/cli/run-mission.js');
  return { ...loaded, close: () => hook.deregister() };
}

const baselineSha = scannerBaselineSha;
const deadlineUtc = new Date(Date.now() + 6.5 * 3_600_000).toISOString().replace(/\.\d{3}Z$/u, '.000Z');
const oracle: Invariant = { id: 'inv-start-dest', statement: 'start from idle must enter active', component: 'transitions.core',
  sourceType: 'contract', sourceRef: 'README.md#states', applicableSha: baselineSha, status: 'approved',
  rationale: 'Authoritative contract for transition destination.' };
const hypothesis: Hypothesis = { id: 'hyp-start-dest', role: 'black-red', sessionId: 'operator-guided-1',
  component: 'transitions.core', expected: 'state becomes active', oracleInvariantId: oracle.id,
  experimentSpec: { schemaVersion: 1, states: ['idle', 'active'], initialState: 'idle',
    transitions: [{ trigger: 'start', source: 'idle', dest: 'active' }], queued: false, modelIds: ['m1'],
    operations: [{ op: 'trigger', model: 'm1', trigger: 'start' }] },
  failurePredicate: { opIndex: 0, field: 'state', expectedValue: 'active' }, estimatedEffort: 1, novelty: 2,
  rationale: 'Verify deterministic transition reaches expected destination state.' };

function fixture(t: import('node:test').TestContext, missionId: string, requestLimit = 10) {
  const root = mkdtempSync('/tmp/arima-run-mission-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dirs = Object.fromEntries(['target', 'operator', 'workspace', 'report', 'state', 'roles', 'scratch', 'black-red']
    .map(name => { const path = join(root, name); mkdirSync(path, { mode: 0o700 }); return [name, path]; }));
  const config: MissionConfig = { schemaVersion: 1, repository: baselinePins[baselineSha].repository, baselineSha,
    targetRoot: dirs.target, publicContractPaths: ['README.md'], allowedPaths: ['transitions/core.py'], testProfile: 'pytest',
    deadlineUtc, requestLimit, concurrency: 1, paidInr: 0, publish: false, sonarRegion: 'US',
    sonarProjectKey: baselinePins[baselineSha].sonar.project, sonarOrganization: baselinePins[baselineSha].sonar.organization,
    dataClassification: 'synthetic' };
  const configPath = join(dirs.operator, 'mission.json'), approvalPath = join(dirs.operator, 'approval.json');
  const raw = JSON.stringify(config);
  const configSha256 = createHash('sha256').update(raw).digest('hex');
  writeFileSync(configPath, raw, { mode: 0o600 });
  writeFileSync(approvalPath, JSON.stringify({ schemaVersion: 1, configSha256, baselineSha, authorized: true }), { mode: 0o600 });
  const ledger = join(dirs.state, 'mission.sqlite');
  const pins: MissionPins = { id: missionId, configSha256: effectiveMissionIdentity(configSha256, config).configSha256,
    baselineSha, deadlineUtc };
  const hypotheses = join(dirs.operator, 'hypotheses.json');
  writeFileSync(hypotheses, JSON.stringify({ schemaVersion: 1, invariants: [oracle], hypotheses: [hypothesis] }), { mode: 0o600 });
  const args = ['--config', configPath, '--approval', approvalPath, '--ledger', ledger, '--mission-id', missionId,
    '--baseline-workspace', dirs.workspace, '--report-dir', dirs.report];
  const guidedArgs = [...args, '--hypotheses', hypotheses, '--black-red-root', dirs['black-red']];
  return { root, dirs, ledger, pins, args, guidedArgs, hypotheses, configPath, approvalPath };
}

/** Same production proof shape the broker produces, recorded through the real Omega baseline workflow. */
async function baseline(ledger: string, pins: MissionPins) {
  const store = new LedgerStore(ledger);
  try {
    if (!store.getMission(pins.id)) store.createMission(pins);
    const proof = { baselineSha, brokerSucceeded: true, exitCode: 0, testsPassed: 3, testsFailed: 0, timedOut: false, oom: false,
      stdoutTruncated: false, stderrTruncated: false, provenance: { imageId: `sha256:${'a'.repeat(64)}`,
        baseImageId: `sha256:${'b'.repeat(64)}`, sourceTreeDigest: baselinePins[baselineSha].tree,
        sourceArchiveSha256: 'c'.repeat(64), wheelManifestDigest: 'd'.repeat(64), wheelArchiveSha256: 'e'.repeat(64),
        containerId: 'f'.repeat(64), testsSkipped: 1 } };
    await runMissionBaseline(store, pins, { requireProductionProof: true, preflight: () => pins,
      baseline: async () => ({ ...proof, evidenceSha256: hashBaselineEvidence(pins, proof) }) });
  } finally { store.close(); }
}

function events(ledger: string, id: string) {
  const store = new LedgerStore(ledger);
  try {
    const all = [];
    for (let page = store.listEvents(id, 0, 100); page.length; page = store.listEvents(id, page.at(-1)!.seq, 100)) all.push(...page);
    return all;
  } finally { store.close(); }
}

test('run-mission rejects missing, partial, duplicate, relative and mismatched arguments before any effect', async t => {
  const { runMissionCli, close } = await loadCli();
  t.after(close);
  const f = fixture(t, 'run-mission-args');
  let calls = 0;
  g.__arimaRunMissionBaseline = async () => { calls++; return {}; };
  g.__arimaRunMissionM2 = async () => { calls++; return {}; };
  for (const args of [
    [],
    f.args.slice(0, -2),
    [...f.args, '--role-root', f.dirs.roles],
    [...f.args, '--hypotheses', f.hypotheses],
    [...f.args, '--config', f.configPath],
    f.args.map(value => value === f.ledger ? 'relative/ledger.sqlite' : value),
    f.args.map(value => value === 'run-mission-args' ? '../escape' : value),
    [...f.args, '--unknown', '/tmp/x'],
    [...f.args, '--red-rounds', '2'], // rounds need the model roles
    ...['0', '21', '02', '1.5', '/tmp/x'].map(n => [...f.args, '--role-root', f.dirs.roles, '--omega', '/o', '--tirion', '/t',
      '--model-auth-root', '/m', '--scratch', f.dirs.scratch, '--red-rounds', n]),
    ...['', '/abs/path', 'a;b', '../x'].map(source => [...f.args, '--g2-profile', '/p', '--g2-approval', '/a', '--g2-operator-root', '/o',
      '--g2-repo', '/r', '--g2-tirion-installation', '/i', '--g2-auth-source', source, '--g2-limits', '/l']),
  ]) await assert.rejects(runMissionCli(args), /Invalid run-mission arguments/);
  await assert.rejects(runMissionCli(f.args.map(value => value === f.dirs.report ? join(f.dirs.target, 'r') : value)),
    /overlap protected mission paths/);
  assert.equal(calls, 0);
  assert.equal(existsSync(f.ledger), false);
  // A Tirion auth-source label is not a path: the full G2 flag set with `oauth` passes argument parsing (it then fails
  // later, for another reason, because these G2 inputs do not exist).
  const f2 = fixture(t, 'run-mission-g2-auth');
  await assert.rejects(runMissionCli([...f2.args, '--g2-profile', '/p', '--g2-approval', '/a', '--g2-operator-root', '/o',
    '--g2-repo', '/r', '--g2-tirion-installation', '/i', '--g2-auth-source', 'oauth', '--g2-limits', '/l']),
  (e: Error) => !/Invalid run-mission arguments/u.test(e.message));
});

test('fresh mission: baseline, guided discovery, repair/Judge dispatch in REPAIRING, report, then no replay', async t => {
  const { runMissionCli, close } = await loadCli();
  t.after(close);
  const f = fixture(t, 'run-mission-fresh');
  const baselineCalls: unknown[][] = [];
  const m2States: string[] = [];
  g.__arimaRunMissionBaseline = async (...a) => {
    baselineCalls.push(a);
    await baseline(f.ledger, f.pins);
    return { missionId: f.pins.id, state: 'BASELINED' };
  };
  g.__arimaRunMissionM2 = async (configPath, approvalPath, scout) => {
    assert.equal(configPath, f.configPath);
    assert.equal(approvalPath, f.approvalPath);
    assert.equal(scout, undefined); // synthetic: no role installation supplied
    const store = new LedgerStore(f.ledger);
    try {
      m2States.push(store.getMission(f.pins.id)!.state);
      assertM1WorkerMission(store, f.pins); // the real repair/Judge gate in the scheduled state
    } finally { store.close(); }
    return verdict('blocked', true, 'synthetic-config-not-dispatched');
  };
  const first = await runMissionCli(f.guidedArgs);
  assert.equal(baselineCalls.length, 1);
  assert.equal(baselineCalls[0][8], false); // fresh, not a PREFLIGHT resume
  assert.deepEqual(m2States, ['REPAIRING']);
  assert.equal(first.phase, 'scheduled');
  assert.equal(first.origin, 'simulated');
  assert.equal(first.state, 'COMPLETED');
  const journalFile = f.ledger.replace(/\.sqlite$/u, '') + '.omega-journal.sqlite';
  assert.equal(statSync(journalFile).mode & 0o777, 0o600);
  assert.ok(events(f.ledger, f.pins.id).some(e => e.kind === 'mission.task-attempt'));
  assert.deepEqual(first.repairVerdict, verdict('blocked', true, 'synthetic-config-not-dispatched'));
  assert.deepEqual([...first.scheduled!.completedOperationIds].sort(),
    ['discovery-hyp-start-dest', 'm2-repair-run-mission-fresh']);
  assert.equal(first.scheduled!.adjudications, 1);
  assert.deepEqual(first.scheduled!.discoveryOutcomes, outcomes({ 'hypothesis-rejected': 1 }));
  const kinds = events(f.ledger, f.pins.id).map(e => e.kind);
  const guided = kinds.indexOf('mission.guided-investigation');
  const adjudicated = kinds.indexOf('mission.discovery-adjudicated');
  const completed = events(f.ledger, f.pins.id).filter(e => e.kind === 'mission.task-completed')
    .map(e => JSON.parse(e.payload!).operationId);
  assert.ok(guided > 0 && adjudicated > guided);
  assert.deepEqual(completed, ['discovery-hyp-start-dest', 'm2-repair-run-mission-fresh']); // discovery precedes repair
  assert.equal(kinds.at(-1), 'mission.finalized');
  const summary = readFileSync(join(f.dirs.report, 'mission-summary.json'), 'utf8');
  assert.equal(first.report.hashes['mission-summary.json'], createHash('sha256').update(summary).digest('hex'));

  // A simulated mission is labelled as a fixture report and verifies only in that mode.
  const verifyArgs = ['verify', '--ledger', f.ledger, '--mission-id', f.pins.id, '--dir', f.dirs.report];
  assert.equal(runReportCli([...verifyArgs, '--report-mode', 'fixture', '--repository', 'chukkaboi0608/transitions']).ok, true);
  assert.equal(runReportCli([...verifyArgs, '--repository', 'chukkaboi0608/transitions']).ok, false);
  assert.throws(() => runReportCli([...verifyArgs, '--report-mode', 'other']), /Invalid report arguments/);

  // Restart with identical arguments: terminal mission is only re-rendered, nothing is dispatched again.
  const seq = events(f.ledger, f.pins.id).length;
  const second = await runMissionCli(f.guidedArgs);
  assert.equal(second.phase, 'already-terminal');
  assert.equal(baselineCalls.length, 1);
  assert.equal(m2States.length, 1);
  assert.equal(events(f.ledger, f.pins.id).length, seq);
  assert.deepEqual(second.report.hashes, first.report.hashes);
});

test('a request limit below the repair reserve defers repair explicitly and never dispatches it', async t => {
  const { runMissionCli, close } = await loadCli();
  t.after(close);
  const f = fixture(t, 'run-mission-small-budget', 4);
  g.__arimaRunMissionBaseline = async () => {
    await baseline(f.ledger, f.pins);
    return { missionId: f.pins.id, state: 'BASELINED' };
  };
  g.__arimaRunMissionM2 = () => assert.fail('repair must not be dispatched');
  const result = await runMissionCli(f.guidedArgs);
  assert.equal(result.repairVerdict, null);
  const deferred = events(f.ledger, f.pins.id).filter(e => e.kind === 'mission.stage-deferred');
  assert.equal(deferred.length, 1);
  assert.deepEqual(JSON.parse(deferred[0].payload!),
    { stage: 'repair', reason: 'request-budget', required: 6, available: 4, origin: 'simulated' });
});

test('restart after a crash skips completed discovery and resumes PREFLIGHT on the same mission', async t => {
  const { runMissionCli, close } = await loadCli();
  t.after(close);
  const f = fixture(t, 'run-mission-resume');
  const store = new LedgerStore(f.ledger);
  store.createMission(f.pins);
  const m = store.getMission(f.pins.id)!;
  store.appendEvent(f.pins.id, m.seq, 'test.preflight', null, { state: 'PREFLIGHT', checkpoint: null });
  store.close();
  const resumeFlags: unknown[] = [];
  g.__arimaRunMissionBaseline = async (...a) => {
    resumeFlags.push(a[8]);
    const s = new LedgerStore(f.ledger);
    try { // same-mission continuation: the broker reaches BASELINED, then a prior run completed discovery
      const cur = s.getMission(f.pins.id)!;
      s.appendEvent(f.pins.id, cur.seq, 'test.created', null, { state: 'CREATED', checkpoint: null });
    } finally { s.close(); }
    await baseline(f.ledger, f.pins);
    const s2 = new LedgerStore(f.ledger);
    try {
      const cur = s2.getMission(f.pins.id)!;
      s2.appendEvent(f.pins.id, cur.seq, 'mission.task-completed', JSON.stringify({ operationId: 'discovery-hyp-start-dest' }),
        { state: cur.state, checkpoint: cur.checkpoint });
    } finally { s2.close(); }
    return { missionId: f.pins.id, state: 'BASELINED' };
  };
  let m2Calls = 0;
  g.__arimaRunMissionM2 = async () => { m2Calls++; return verdict('blocked', true, 'synthetic-config-not-dispatched'); };
  const result = await runMissionCli(f.guidedArgs);
  assert.deepEqual(resumeFlags, [true]);
  assert.deepEqual(result.scheduled!.skippedCompletedTaskIds, ['discovery-hyp-start-dest']);
  assert.equal(events(f.ledger, f.pins.id).filter(e => e.kind === 'mission.discovery-adjudicated').length, 0);
  assert.equal(m2Calls, 1);
  assert.equal(result.state, 'COMPLETED');
});

test('safe stop before dispatch finalizes STOPPED without repair; readiness blockers fail closed', async t => {
  const { runMissionCli, close } = await loadCli();
  t.after(close);
  let m2Calls = 0;
  g.__arimaRunMissionM2 = async () => { m2Calls++; return verdict('blocked', true, 'x'); };

  const stopped = fixture(t, 'run-mission-stop');
  await baseline(stopped.ledger, stopped.pins);
  g.__arimaRunMissionBaseline = async () => assert.fail('baseline must not rerun');
  const controller = new AbortController();
  controller.abort();
  const result = await runMissionCli(stopped.guidedArgs, controller.signal);
  assert.equal(result.state, 'STOPPED');
  assert.equal(result.scheduled!.finalizeReason, 'human-stop');
  assert.equal(m2Calls, 0);

  const blocked = fixture(t, 'run-mission-readiness');
  await baseline(blocked.ledger, blocked.pins);
  const readiness = join(blocked.dirs.operator, 'readiness.json');
  writeFileSync(readiness, JSON.stringify({ scoutMcpVerified: true, providerAvailable: false, roleIsolationVerified: true,
    judgeGateVerified: true, restartDrillPassedSeparately: true, morningVerdictVerified: true }), { mode: 0o600 });
  const gated = await runMissionCli([...blocked.args, '--readiness', readiness]);
  assert.equal(gated.state, 'FAILED');
  assert.ok(gated.scheduled!.readinessBlockers.includes('provider-unavailable'));
  assert.equal(m2Calls, 0);
});

test('guided hypotheses must declare operator provenance and baseline-pinned invariants', async t => {
  const { parseGuidedInvestigation, close } = await loadCli();
  t.after(close);
  const sha = 'a'.repeat(64);
  assert.equal(parseGuidedInvestigation({ schemaVersion: 1, invariants: [oracle], hypotheses: [hypothesis] }, sha, baselineSha)
    .hypotheses.length, 1);
  assert.throws(() => parseGuidedInvestigation({ schemaVersion: 1, invariants: [oracle],
    hypotheses: [{ ...hypothesis, sessionId: 'br-sess-001' }] }, sha, baselineSha), /provenance/);
  assert.throws(() => parseGuidedInvestigation({ schemaVersion: 1, invariants: [{ ...oracle, applicableSha: 'b'.repeat(40) }],
    hypotheses: [hypothesis] }, sha, baselineSha), /pinned/);
  assert.throws(() => parseGuidedInvestigation({ schemaVersion: 1, invariants: [], hypotheses: [hypothesis, hypothesis] },
    sha, baselineSha), /provenance/);
  assert.throws(() => parseGuidedInvestigation({ schemaVersion: 1, invariants: [], hypotheses: [], extra: 1 }, sha, baselineSha));
});

test('Red roles run as budgeted scheduler tasks before discovery and repair; their hypotheses are adjudicated', async t => {
  const { runMissionCli, close } = await loadCli();
  t.after(close);
  const f = fixture(t, 'run-mission-red');
  await baseline(f.ledger, f.pins);
  const investigation = join(f.dirs.operator, 'invariants.json');
  writeFileSync(investigation, JSON.stringify({ schemaVersion: 1, invariants: [oracle], hypotheses: [] }), { mode: 0o600 });
  const order: string[] = [];
  const flat = { component: 'transitions.core', expected: 'state becomes active', oracleInvariantId: oracle.id,
    rationale: 'destination contract', estimatedEffort: 1, novelty: 2, states: ['idle', 'active'], initialState: 'idle',
    queued: false, modelIds: ['m1', 'm2'], transitions: [{ trigger: 'start', source: 'idle', dest: 'active', guard: 'allow', callback: 'none' }],
    operations: [{ op: 'trigger', model: 'm1', trigger: 'start', enqueueTrigger: '' }, { op: 'trigger', model: 'm2', trigger: 'start', enqueueTrigger: '' }],
    failurePredicate: { opIndex: 0, field: 'state', expectedValue: 'active' } };
  // Black Red repeats White Red's experiment and adds one of its own. Whichever role runs second does not
  // re-run the repeat: it is recorded as an independent corroboration, so two distinct experiments run.
  const queuedPair = { ...flat, queued: true, modelIds: ['m1'],
    operations: [{ op: 'trigger', model: 'm1', trigger: 'start', enqueueTrigger: '' }, { op: 'get_state', model: 'm1', trigger: '', enqueueTrigger: '' },
      { op: 'trigger', model: 'm1', trigger: 'start', enqueueTrigger: '' }] };
  const turns = new Map<string, number>();
  const turn = (role: string, base: string) => async (input: Record<string, unknown>,
    run: (stage: 'initial', dispatch: () => Promise<unknown>) => Promise<{ text: string; session: string; evidenceSha256: string }>) => {
    order.push(role);
    if (role === 'white-red' && turns.get(role) === undefined) assert.equal((input.exploration as { experiments: number }).experiments, 0); // White Red never sees Black Red's experiments
    turns.set(role, (turns.get(role) ?? 0) + 1);
    const session = `${base.slice(0, -1)}${turns.get(role)}`; // a fresh session per round
    if (role === 'black-red') assert.ok(!('sourceOutline' in input) && !('testNames' in input));
    const r = await run('initial', async () => ({ session, text: JSON.stringify({ hypotheses: role === 'white-red' ? [flat] : [flat, queuedPair] }),
      evidenceSha256: 'a'.repeat(64), modelSteps: 1, usage: { providerAttempts: 1, inputTokens: 50, cachedInputTokens: 0, outputTokens: 10 } }));
    return { text: r.text, session: r.session, evidenceSha256: r.evidenceSha256 };
  };
  g.__arimaRunMissionModels = (origin, install, config, scratch) => {
    assert.equal(origin, 'simulated');
    assert.deepEqual(Object.keys(install as object).sort(), ['omega', 'roleRoot', 'tirion']);
    assert.equal(scratch, f.dirs.scratch);
    void config;
    return { whiteRed: turn('white-red', 'sess_1111111111111111'), blackRed: turn('black-red', 'sess_2222222222222222') };
  };
  g.__arimaRunMissionBaseline = async () => assert.fail('baseline must not rerun');
  g.__arimaRunMissionM2 = async (_c, _a, scout) => {
    order.push('repair');
    assert.equal((scout as { missionId: string }).missionId, f.pins.id);
    return verdict('blocked', true, 'synthetic-config-not-dispatched');
  };
  const roleArgs = ['--role-root', f.dirs.roles, '--omega', join(f.root, 'omega'), '--tirion', join(f.root, 'tirion'),
    '--model-auth-root', join(f.root, 'model-role'), '--scratch', f.dirs.scratch];
  let captures = 0;
  g.__arimaRunMissionSnapshot = (_workspace, sha) => {
    captures++;
    assert.equal(sha, f.pins.baselineSha);
    const file = (path: string, text: string) => ({ path, mode: 0o644, size: text.length, readBytes: () => Buffer.from(text) });
    return { treeDigest: 'x', files: [file('README.md', '# States\npublic contract\n'), file('transitions/core.py', 'class Machine:\n')] };
  };
  const result = await runMissionCli([...f.args, ...roleArgs, '--hypotheses', investigation, '--black-red-root', f.dirs['black-red'],
    '--red-rounds', '3']);
  assert.equal(result.state, 'COMPLETED');
  assert.deepEqual(order.slice(0, 2).sort(), ['black-red', 'white-red']);
  // Black Red's two structures are independently accepted; White Red corroborates one and therefore
  // gets another round. Both roles' later repeats are duplicates before repair.
  assert.deepEqual(order, ['black-red', 'white-red', 'black-red', 'white-red', 'repair']);
  assert.equal(order.at(-1), 'repair');
  const all = events(f.ledger, f.pins.id);
  const submitted = all.filter(e => e.kind === 'm3.hypotheses-submitted').map(e => JSON.parse(e.payload!));
  const counts = submitted.map(x => x.accepted.length + x.rejectedReasons.duplicate * 10 + x.rejectedReasons.trivial * 100);
  // Two accepted structures; duplicates are Black Red round 2 (two) and White Red round 2 (one).
  assert.equal(counts.reduce((a, b) => a + b, 0), 2 + 30);
  assert.deepEqual(submitted.map(x => x.corroborated), [0, 1, 0, 0]);
  // Corroborations are persisted atomically inside their submission event (no separate event to lose in a crash).
  assert.equal(all.filter(e => e.kind === 'm3.corroboration').length, 0);
  const corroborations = submitted.flatMap(x => (x.corroborations as { corroborates: { source: string; hypothesisId: string }; hypothesis: { role: string } }[])
    .map(c => ({ ...c, role: x.role, round: x.round })));
  assert.deepEqual(corroborations.map(c => [c.role, c.round, c.corroborates.source]), [['white-red', 1, 'black-red']]);
  assert.ok(submitted[0].accepted.some((h: { id: string }) => h.id === corroborations[0].corroborates.hypothesisId));
  assert.equal(corroborations[0].hypothesis.role, 'white-red');
  assert.deepEqual(submitted.map(x => [x.round, x.role]), [[1, 'black-red'], [1, 'white-red'], [2, 'black-red'], [2, 'white-red']]);
  assert.deepEqual(all.filter(e => e.kind === 'm3.red-round-stopped').map(e => JSON.parse(e.payload!)), []);
  assert.deepEqual(all.filter(e => e.kind === 'mission.budget-allocation').map(e => JSON.parse(e.payload!)),
    [{ requestLimit: 10, repairReserve: 6, redRoundsRequested: 3, redRoundsPerRole: 2, origin: 'simulated' }]);
  assert.equal(all.filter(e => e.kind === 'mission.discovery-adjudicated').length, 2);
  assert.equal(result.scheduled!.adjudications, 2);
  assert.deepEqual(result.scheduled!.discoveryOutcomes, outcomes({ 'hypothesis-rejected': 2 }));
  assert.equal(captures, 1);
  const store = new LedgerStore(f.ledger);
  try { assert.equal(store.listInferenceAttempts(f.pins.id).length, 4); } finally { store.close(); }
});

test('a journal-enabled mission whose Omega journal is missing or unopenable fails closed and releases the ledger and lease', async t => {
  const { runMissionCli, close } = await loadCli();
  t.after(close);
  for (const damage of ['missing', 'unopenable'] as const) {
    const f = fixture(t, `run-mission-journal-${damage}`);
    const store = new LedgerStore(f.ledger);
    store.createMission(f.pins);
    const m = store.getMission(f.pins.id)!;
    store.appendEvent(f.pins.id, m.seq, 'test.preflight', null, { state: 'PREFLIGHT', checkpoint: null });
    store.close();
    g.__arimaRunMissionBaseline = async () => {
      const c = new LedgerStore(f.ledger);
      try { // same-mission continuation, as in the restart test above
        const cur = c.getMission(f.pins.id)!;
        c.appendEvent(f.pins.id, cur.seq, 'test.created', null, { state: 'CREATED', checkpoint: null });
      } finally { c.close(); }
      await baseline(f.ledger, f.pins);
      const s = new LedgerStore(f.ledger);
      try { // an earlier run journaled a step, so this mission is journal-enabled
        const cur = s.getMission(f.pins.id)!;
        s.appendEvent(f.pins.id, cur.seq, 'mission.task-attempt', JSON.stringify({ taskId: 't', operationId: 't', attempt: 1,
          epochId: 't~1', origin: 'simulated' }), { state: cur.state, checkpoint: cur.checkpoint });
      } finally { s.close(); }
      return { missionId: f.pins.id, state: 'BASELINED' };
    };
    let m2Calls = 0;
    g.__arimaRunMissionM2 = async () => { m2Calls++; return verdict('blocked', true, 'synthetic-config-not-dispatched'); };
    const journalFile = f.ledger.replace(/\.sqlite$/u, '') + '.omega-journal.sqlite';
    // A directory at the journal path exists but cannot be opened as a journal.
    if (damage === 'unopenable') mkdirSync(journalFile);
    await assert.rejects(runMissionCli(f.guidedArgs),
      damage === 'missing' ? /Omega task journal is missing for a journal-enabled mission/u : /unable to open database file/u);
    if (damage === 'missing') assert.equal(existsSync(journalFile), false); // never silently recreated empty
    assert.equal(m2Calls, 0);
    const after = events(f.ledger, f.pins.id);
    assert.equal(after.some(e => e.kind === 'mission.task-recovery' || e.kind === 'mission.discovery-adjudicated'), false);
    const release = acquireBaselineBrokerLease(f.ledger); // the lease was released
    release();
  }
});

test('closeAll runs every cleanup step and rethrows the first failure', () => {
  const ran: string[] = [];
  assert.throws(() => closeAll([
    () => { ran.push('journal'); throw new Error('journal close failed'); },
    () => { ran.push('store'); throw new Error('store close failed'); },
    () => { ran.push('lease'); },
  ]), /journal close failed/u);
  assert.deepEqual(ran, ['journal', 'store', 'lease']);
  closeAll([]);
});

test('opt-in deterministic exploration runs through the production scheduler to saturation, durably and without replay', async t => {
  const { runMissionCli, close } = await loadCli();
  t.after(close);
  const f = fixture(t, 'run-mission-explore');
  g.__arimaRunMissionBaseline = async () => { await baseline(f.ledger, f.pins); return { missionId: f.pins.id, state: 'BASELINED' }; };
  let m2Calls = 0;
  let adjudicatedWhenM2Started = -1;
  g.__arimaRunMissionM2 = async () => {
    m2Calls++;
    adjudicatedWhenM2Started = events(f.ledger, f.pins.id).filter(e => e.kind === 'm3.property-adjudicated').length;
    return verdict('blocked', true, 'synthetic-config-not-dispatched');
  };
  await assert.rejects(runMissionCli([...f.args, '--explore-seed', '-1']), Error);
  await assert.rejects(runMissionCli([...f.args, '--explore-seed', '4294967296']), Error);
  const started = Date.now();
  const result = await runMissionCli([...f.args, '--explore-seed', '3']);
  const elapsedMs = Date.now() - started;
  assert.equal(result.state, 'COMPLETED');
  const all = events(f.ledger, f.pins.id);
  const configured = all.filter(e => e.kind === 'mission.exploration-configured').map(e => JSON.parse(e.payload!));
  assert.equal(configured.length, 1);
  assert.equal(configured[0].seed, 3);
  assert.equal(configured[0].approval, 'none');
  const planned = all.filter(e => e.kind === 'm3.exploration-planned').map(e => JSON.parse(e.payload!))
    .filter((r: { kind: string }) => r.kind === 'planned');
  const adjudicated = all.filter(e => e.kind === 'm3.property-adjudicated').map(e => JSON.parse(e.payload!));
  // Every executable property saturates; the whole observed inventory is planned, executed and adjudicated exactly once.
  assert.equal(new Set(all.filter(e => e.kind === 'm3.exploration-planned').map(e => JSON.parse(e.payload!))
    .filter((r: { kind: string }) => r.kind === 'exhausted').map((r: { propertyId: string }) => r.propertyId)).size, INSTANCE_PROPERTY_IDS.length);
  assert.ok(planned.length > 100);
  assert.equal(adjudicated.length, planned.length);
  assert.equal(new Set(adjudicated.map((a: { semanticKey: string }) => a.semanticKey)).size, planned.length);
  // Unapproved catalogue: measurement only, never a finding or a repair trigger.
  assert.ok(adjudicated.every((a: { classification: string }) => a.classification === 'ambiguity'));
  assert.equal(result.scheduled!.adjudications, 0); // exploration contributes no discovery finding
  assert.equal(m2Calls, 1); // the funded repair stage still runs once, as in every mission, and is blocked here
  // Strict stage order: M2 (which removes the discovery image) starts only after exploration has finished.
  assert.equal(adjudicatedWhenM2Started, adjudicated.length);
  t.diagnostic(`simulated exploration: ${planned.length} behaviours adjudicated in ${elapsedMs} ms`);
  // A terminal mission never re-plans or re-executes.
  const again = await runMissionCli([...f.args, '--explore-seed', '3']);
  assert.equal(again.phase, 'already-terminal');
  assert.equal(events(f.ledger, f.pins.id).filter(e => e.kind === 'm3.property-adjudicated').length, adjudicated.length);
});

test('mission recovery rejects changed, omitted or newly added exploration configuration', async t => {
  const { runMissionCli, close } = await loadCli();
  t.after(close);
  g.__arimaRunMissionM2 = async () => verdict('blocked', true, 'synthetic-config-not-dispatched');
  const cases = [
    { name: 'changed', prior: { seed: 3 }, args: ['--explore-seed', '4'] },
    { name: 'omitted', prior: { seed: 3 }, args: [] },
    { name: 'added', prior: null, args: ['--explore-seed', '3'] },
    { name: 'same', prior: { seed: 3 }, args: ['--explore-seed', '3'] },
  ] as const;
  for (const c of cases) {
    const f = fixture(t, `run-mission-explore-${c.name}`);
    g.__arimaRunMissionBaseline = async () => {
      await baseline(f.ledger, f.pins);
      const s = new LedgerStore(f.ledger);
      try { // what an interrupted earlier run of this mission recorded
        const cur = s.getMission(f.pins.id)!;
        const [kind, payload] = c.prior
          ? ['mission.exploration-configured', { seed: c.prior.seed, saturationAttempts: 2000, origin: 'simulated' }]
          : ['mission.task-attempt', { taskId: 't', operationId: 't', attempt: 1, epochId: 't~1', origin: 'simulated' }];
        s.appendEvent(f.pins.id, cur.seq, kind, JSON.stringify(payload), { state: cur.state, checkpoint: cur.checkpoint });
      } finally { s.close(); }
      if (!c.prior) (await openMissionTaskJournal(f.ledger.replace(/\.sqlite$/u, '') + '.omega-journal.sqlite')).close();
      return { missionId: f.pins.id, state: 'BASELINED' };
    };
    const run = runMissionCli([...f.args, ...c.args]);
    if (c.name === 'same') {
      const result = await run;
      assert.equal(result.state, 'COMPLETED');
      const all = events(f.ledger, f.pins.id);
      assert.equal(all.filter(e => e.kind === 'mission.exploration-configured').length, 1); // recorded once, never re-recorded
      assert.ok(all.some(e => e.kind === 'm3.property-adjudicated'));
    } else {
      await assert.rejects(run, /Exploration configuration differs from the mission's recorded exploration/u);
      assert.equal(events(f.ledger, f.pins.id).some(e => e.kind === 'm3.exploration-planned'), false);
    }
  }
});

test('property approval flag requires exploration', async t => {
  const { runMissionCli, close } = await loadCli();
  t.after(close);
  const f = fixture(t, 'run-mission-property-approval-args');
  await assert.rejects(runMissionCli([...f.args, '--property-approval', join(f.dirs.operator, 'property.json')]),
    /Invalid run-mission arguments/u);
});

test('property approval is loaded from the operator root, bound to the mission and required on recovery', async t => {
  const { runMissionCli, close } = await loadCli();
  t.after(close);
  g.__arimaRunMissionM2 = async () => verdict('blocked', true, 'synthetic-config-not-dispatched');
  const approvalJson = JSON.stringify({ schemaVersion: 2, baselineSha, catalogueSha256: catalogueDigest(), approvedBy: 'operator',
    approvedUtc: '2026-12-19T20:00:00Z', approvedProperties: [{ id: 'P-I1-unconditional-enters-dest',
      definitionSha256: propertyDefinitionDigest(findProperty('P-I1-unconditional-enters-dest')!) }] });
  const setup = (name: string) => {
    const f = fixture(t, `run-mission-property-approval-${name}`);
    g.__arimaRunMissionBaseline = async () => { await baseline(f.ledger, f.pins); return { missionId: f.pins.id, state: 'BASELINED' }; };
    return f;
  };
  // A file outside the operator root (the directory of the mission approval) is untrusted, wherever it is.
  const outside = setup('outside');
  const stray = join(outside.dirs.scratch, 'property-approval.json');
  writeFileSync(stray, approvalJson, { mode: 0o600 });
  await assert.rejects(runMissionCli([...outside.args, '--explore-seed', '3', '--property-approval', stray]),
    /Untrusted property approval storage/u);
  // A valid operator approval makes its property authoritative; every other property stays measurement only.
  const f = setup('valid');
  const path = join(f.dirs.operator, 'property-approval.json');
  writeFileSync(path, approvalJson, { mode: 0o600 });
  const result = await runMissionCli([...f.args, '--explore-seed', '3', '--property-approval', path]);
  assert.equal(result.state, 'COMPLETED');
  const all = events(f.ledger, f.pins.id);
  const bound = all.filter(e => e.kind === 'mission.property-approval').map(e => JSON.parse(e.payload!));
  assert.equal(bound.length, 1);
  assert.equal(bound[0].fileSha256, createHash('sha256').update(approvalJson).digest('hex'));
  assert.equal(all.filter(e => e.kind === 'mission.exploration-configured').map(e => JSON.parse(e.payload!))[0].approval, bound[0].fileSha256);
  const adjudicated = all.filter(e => e.kind === 'm3.property-adjudicated').map(e => JSON.parse(e.payload!) as
    { propertyId: string; classification: string });
  const approved = adjudicated.filter(a => a.propertyId === 'P-I1-unconditional-enters-dest');
  assert.ok(approved.length > 0);
  assert.ok(approved.every(a => a.classification === 'rejected'), 'the approved invariant held on every instance');
  assert.ok(adjudicated.filter(a => a.propertyId !== 'P-I1-unconditional-enters-dest').every(a => a.classification === 'ambiguity'));
});

test('mission recovery rejects a changed, omitted or newly added property approval', async t => {
  const { runMissionCli, close } = await loadCli();
  t.after(close);
  g.__arimaRunMissionM2 = async () => verdict('blocked', true, 'synthetic-config-not-dispatched');
  const approvalFor = (utc: string) => JSON.stringify({ schemaVersion: 2, baselineSha, catalogueSha256: catalogueDigest(),
    approvedBy: 'operator', approvedUtc: utc, approvedProperties: [{ id: 'P-I1-unconditional-enters-dest',
      definitionSha256: propertyDefinitionDigest(findProperty('P-I1-unconditional-enters-dest')!) }] });
  const recorded = approvalFor('2026-12-19T20:00:00Z');
  const cases = [
    { name: 'changed', prior: true, file: approvalFor('2026-12-19T21:00:00Z') },
    { name: 'omitted', prior: true, file: null },
    { name: 'added', prior: false, file: recorded },
  ] as const;
  for (const c of cases) {
    const f = fixture(t, `run-mission-property-approval-recovery-${c.name}`);
    g.__arimaRunMissionBaseline = async () => {
      await baseline(f.ledger, f.pins);
      const s = new LedgerStore(f.ledger);
      try { // what an interrupted earlier run of this mission recorded
        const cur = s.getMission(f.pins.id)!;
        const [kind, payload] = c.prior
          ? ['mission.property-approval', { fileSha256: createHash('sha256').update(recorded).digest('hex'), origin: 'simulated' }]
          : ['mission.task-attempt', { taskId: 't', operationId: 't', attempt: 1, epochId: 't~1', origin: 'simulated' }];
        s.appendEvent(f.pins.id, cur.seq, kind, JSON.stringify(payload), { state: cur.state, checkpoint: cur.checkpoint });
      } finally { s.close(); }
      if (!c.prior) (await openMissionTaskJournal(f.ledger.replace(/\.sqlite$/u, '') + '.omega-journal.sqlite')).close();
      return { missionId: f.pins.id, state: 'BASELINED' };
    };
    const path = join(f.dirs.operator, 'property-approval.json');
    if (c.file !== null) writeFileSync(path, c.file, { mode: 0o600 });
    await assert.rejects(runMissionCli([...f.args, '--explore-seed', '3', ...(c.file === null ? [] : ['--property-approval', path])]),
      /Property approval differs from the mission's recorded approval/u, c.name);
    assert.equal(events(f.ledger, f.pins.id).some(e => e.kind === 'm3.exploration-planned'), false, c.name);
  }
});

test('confirmed findings enter behavioural repair after exploration and before M2; without a Blue they are deferred', async t => {
  const { runMissionCli, close } = await loadCli();
  t.after(() => { close(); g.__arimaRunMissionFault = undefined; g.__arimaRunMissionRepairContext = undefined; });
  const property = 'P-N2-failed-condition-falls-through';
  const approvalJson = JSON.stringify({ schemaVersion: 2, baselineSha, catalogueSha256: catalogueDigest(), approvedBy: 'operator',
    approvedUtc: '2026-12-19T20:00:00Z', approvedProperties: [{ id: property,
      definitionSha256: propertyDefinitionDigest(findProperty(property)!) }] });
  g.__arimaRunMissionFault = 'guard-inversion'; // fixture defect: the simulator inverts every condition
  for (const blue of [false, true]) {
    const f = fixture(t, `run-mission-repair-${blue ? 'blue' : 'deferred'}`);
    g.__arimaRunMissionBaseline = async () => { await baseline(f.ledger, f.pins); return { missionId: f.pins.id, state: 'BASELINED' }; };
    let stagesWhenM2Started: string[] = [];
    g.__arimaRunMissionM2 = async () => {
      stagesWhenM2Started = events(f.ledger, f.pins.id).map(e => e.kind);
      return verdict('blocked', true, 'synthetic-config-not-dispatched');
    };
    const repairCalls: number[] = [];
    g.__arimaRunMissionRepairContext = blue ? async () => {
      repairCalls.push(1);
      // A fixture Blue context: the "baseline image" carries the injected defect, the candidate does not.
      const file = (path: string, text: string) => ({ path, mode: 0o644, size: Buffer.byteLength(text), readBytes: () => Buffer.from(text) });
      const { runSimulatedBlackBoxExperiment, productionTraceView } = await import('../src/m3/black-box-runner.js');
      const scratch = join(f.dirs.scratch, `repair-${repairCalls.length}`);
      mkdirSync(scratch, { mode: 0o700 });
      return { approval: parsePropertyApproval(approvalJson), baselineSha, baselineImageId: 'img-BUG', scratch,
        baseline: { treeDigest: 'b'.repeat(64), files: [file('tests/test_core.py', 'T'), file('transitions/core.py', 'BUG')] },
        baselinePytest: CLEAN_SUITE, editable: ['transitions/core.py'], contractPaths: ['README.md'],
        regression: [...enumerateInstances('P-N2-failed-condition-falls-through', 7, 300)].slice(0, 9), seeds: [5, 6],
        ports: {
          blue: async ({ worktree }: { worktree: string }) => {
            writeFileSync(join(worktree, 'transitions/core.py'), 'FIXED');
            return { author: 'fixture-blue' };
          },
          buildImage: async (snapshot: { files: readonly { path: string; readBytes(): Buffer }[] }) => ({
            imageId: `img-${snapshot.files.find(x => x.path === 'transitions/core.py')!.readBytes().toString('utf8')}`,
            cleanup: async () => {} }),
          runPair: async (imageId: string, instance: { spec: Parameters<typeof runSimulatedBlackBoxExperiment>[0] }, seeds: number[]) =>
            [0, 1].map(i => productionTraceView(runSimulatedBlackBoxExperiment(instance.spec, { targetSha: baselineSha, seed: seeds[i]!,
              runIndex: i, ...(imageId.includes('BUG') ? { fault: 'guard-inversion' as const } : {}) }))),
          pytest: async () => CLEAN_SUITE,
        } };
    } : undefined;
    const path = join(f.dirs.operator, 'property-approval.json');
    writeFileSync(path, approvalJson, { mode: 0o600 });
    const result = await runMissionCli([...f.args, '--explore-seed', '3', '--property-approval', path]);
    assert.equal(result.state, 'COMPLETED');
    const all = events(f.ledger, f.pins.id);
    const verified = new Set(all.filter(e => e.kind === 'm3.property-adjudicated').map(e => JSON.parse(e.payload!))
      .filter((a: { classification: string }) => a.classification === 'verified').map((a: { findingId: string }) => a.findingId));
    assert.ok(verified.size > 0, 'the injected defect must produce verified findings');
    const outcomes = all.filter(e => e.kind === 'm3.repair-deferred' || e.kind === 'm3.repair-verdict').map(e => JSON.parse(e.payload!));
    // Every confirmed finding reaches the repair stage exactly once.
    assert.deepEqual(new Set(outcomes.map((o: { findingId: string }) => o.findingId)), verified);
    assert.equal(outcomes.length, verified.size);
    if (blue) {
      assert.equal(repairCalls.length, verified.size);
      assert.ok(outcomes.every((o: { reason: string; decision: string }) => o.decision === 'blocked' && o.reason === 'remote-gate-not-run'));
    } else {
      assert.ok(outcomes.every((o: { reason: string }) => o.reason === 'behavioural-blue-not-authorized'));
    }
    // Strict stage order: all exploration, then all repairs, then M2.
    const lastAdjudication = all.map(e => e.kind).lastIndexOf('m3.property-adjudicated');
    const firstRepair = all.findIndex(e => e.kind === 'm3.repair-deferred' || e.kind === 'm3.repair-planned');
    assert.ok(firstRepair > lastAdjudication);
    assert.equal(stagesWhenM2Started.filter(k => k === 'm3.repair-deferred' || k === 'm3.repair-verdict').length, verified.size);
  }
});

test('an upstream mission refuses a seeded-benchmark property approval', async t => {
  const { runMissionCli, close } = await loadCli();
  t.after(close);
  g.__arimaRunMissionM2 = async () => verdict('blocked', true, 'synthetic-config-not-dispatched');
  const f = fixture(t, 'run-mission-property-approval-benchmark');
  g.__arimaRunMissionBaseline = async () => { await baseline(f.ledger, f.pins); return { missionId: f.pins.id, state: 'BASELINED' }; };
  const path = join(f.dirs.operator, 'property-approval.json');
  writeFileSync(path, JSON.stringify({ schemaVersion: 3, baselineSha, catalogueSha256: catalogueDigest(), approvedBy: 'operator',
    approvedUtc: '2026-12-19T20:00:00Z', approvedProperties: [{ id: 'P-N1-first-match-wins',
      definitionSha256: propertyDefinitionDigest(findProperty('P-N1-first-match-wins')!) }],
    target: { kind: 'seeded-benchmark', benchmarkId: 'sd-001', derivedFromSha: baselineSha, treeSha256: 'd'.repeat(64),
      seedSha256: 'e'.repeat(64) } }), { mode: 0o600 });
  await assert.rejects(runMissionCli([...f.args, '--explore-seed', '3', '--property-approval', path]), /does not bind this target/u);
  assert.equal(events(f.ledger, f.pins.id).some(e => e.kind === 'm3.exploration-planned' || e.kind === 'mission.property-approval'), false);
});
