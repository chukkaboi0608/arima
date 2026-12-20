import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LedgerStore } from '../src/ledger/store.js';
import { gatherRemoteGateEvidence } from '../src/local/repair-remote-evidence.js';
import { freezeFiles, manifest } from '../src/m2/candidate.js';
import { gateEvidence, withRun, withSonar } from './remote-gate-fixture.js';
import { LOCAL_PASS_REASON, REPAIR_VERDICT_EVENT } from '../src/m3/behavioral-repair.js';
import { recordRepairRemoteGate, RemoteGateError, REPAIR_REMOTE_GATE_EVENT, type RemoteGateEvidence, type RemoteGateProblem }
  from '../src/m3/repair-remote-gate.js';

const BASE_TREE = 'b'.repeat(64), CAND_TREE = 'c'.repeat(64), BASE_SHA = '1'.repeat(40), CAND_SHA = '2'.repeat(40);
const M = 'gate-mission', F = 'prop-find-0001';

function ledger(verdict: Record<string, unknown> | null = {}, seeded = true, seededTree = BASE_TREE) {
  const dir = mkdtempSync(join(tmpdir(), 'arima-gate-'));
  const store = new LedgerStore(join(dir, 'l.sqlite'));
  store.createMission({ id: M, configSha256: 'a'.repeat(64), baselineSha: 'a4f4d815ea3cc7715e73e15a26852c22a179794e',
    deadlineUtc: new Date(Date.now() + 3600_000).toISOString().replace(/\.\d{3}Z$/u, '.000Z') });
  const append = (kind: string, payload: unknown) => { const m = store.getMission(M)!;
    store.appendEvent(M, m.seq, kind, JSON.stringify(payload), { state: m.state, checkpoint: null }); };
  if (seeded) append('benchmark.seeded', { benchmark: 'sd-001', seededTree });
  if (verdict) append(REPAIR_VERDICT_EVENT, { findingId: F, attempt: 1, decision: 'blocked', reason: LOCAL_PASS_REASON,
    candidateTree: CAND_TREE, changedPaths: ['transitions/core.py'], ...verdict });
  return { store, dir, append, gates: () => [...store.listEventsOfKinds(M, [REPAIR_REMOTE_GATE_EVENT])].length,
    close: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

const evidence = (o: Record<string, unknown> = {}): RemoteGateEvidence =>
  gateEvidence({ findingId: F, baseSha: BASE_SHA, candidateSha: CAND_SHA, baseTree: BASE_TREE, candidateTree: CAND_TREE }, o);
const refused = (fn: () => unknown, problem: RemoteGateProblem) =>
  assert.throws(fn, (e: unknown) => e instanceof RemoteGateError && e.problem === problem, problem);

test('a verified exact-candidate gate is recorded once, bound to the local pass, and replays as a duplicate', () => {
  const l = ledger();
  try {
    const first = recordRepairRemoteGate(l.store, M, evidence());
    assert.deepEqual({ ...first, seq: 0 }, { decision: 'verified', reason: 'exact-candidate-gate-passed', seq: 0, duplicate: false });
    const again = recordRepairRemoteGate(l.store, M, evidence());
    assert.deepEqual(again, { ...first, duplicate: true });
    assert.equal(l.gates(), 1);
    const payload = JSON.parse([...l.store.listEventsOfKinds(M, [REPAIR_REMOTE_GATE_EVENT])][0]!.payload!) as Record<string, unknown>;
    assert.equal(payload.candidateSha, CAND_SHA); assert.equal(payload.pullRequest, 7); assert.match(String(payload.evidenceSha256), /^[0-9a-f]{64}$/u);
    refused(() => recordRepairRemoteGate(l.store, M, withRun(evidence(), { updatedAt: '2026-12-20T16:03:00Z' })), 'conflicting-record');
    assert.equal(l.gates(), 1);
  } finally { l.close(); }
});

test('a failed gate is recorded as rejected; inconsistent or missing gate results are refused', () => {
  const l = ledger();
  try {
    refused(() => recordRepairRemoteGate(l.store, M, evidence({ workflowRun: { ...evidence().workflowRun, conclusion: 'failure' } })), 'gate-inconclusive');
    refused(() => recordRepairRemoteGate(l.store, M, withSonar(evidence(), { gateStatus: 'NONE' }, { gate: 'NONE' })), 'gate-inconclusive');
    // NONE is never OK, even with a successful workflow conclusion.
    refused(() => recordRepairRemoteGate(l.store, M, withRun(withSonar(evidence(), { gateStatus: 'NONE' }, { gate: 'NONE' }), { conclusion: 'success' })), 'gate-inconclusive');
    assert.equal(l.gates(), 0);
    const r = recordRepairRemoteGate(l.store, M, withRun(withSonar(evidence(), { gateStatus: 'ERROR' }, { gate: 'ERROR' }), { conclusion: 'failure' }));
    assert.equal(r.decision, 'rejected'); assert.equal(r.reason, 'exact-candidate-gate-failed');
  } finally { l.close(); }
});

test('every identity binding is enforced and nothing is appended on refusal', () => {
  const pr = evidence().pullRequest, run = evidence().workflowRun, sonar = evidence().sonar;
  const cases: [string, Record<string, unknown>][] = [
    ['candidate tree differs from the frozen verdict', { candidateTree: 'd'.repeat(64) }],
    ['base tree is not the seeded tree', { baseTree: 'e'.repeat(64) }],
    ['changed paths differ', { pullRequest: { ...pr, changedPaths: ['transitions/core.py', 'setup.py'] } }],
    ['infrastructure path in the diff', { pullRequest: { ...pr, changedPaths: ['DISCLOSURE.md'] } }],
    ['workflow at another commit', { workflowRun: { ...run, headSha: '3'.repeat(40) } }],
    ['pull request head is not the candidate', { candidateSha: '3'.repeat(40) }],
    ['base commit differs', { baseSha: '4'.repeat(40) }],
    ['merged pull request', { pullRequest: { ...pr, merged: true } }],
    ['not a draft', { pullRequest: { ...pr, draft: false } }],
    ['closed', { pullRequest: { ...pr, state: 'closed' } }],
    ['fork head', { pullRequest: { ...pr, headRepository: 'other/bench' } }],
    ['workflow on another branch', { workflowRun: { ...run, headBranch: 'main' } }],
    ['workflow not dispatched', { workflowRun: { ...run, event: 'pull_request' } }],
    ['workflow still running', { workflowRun: { ...run, status: 'in_progress' } }],
  ];
  const l = ledger();
  try {
    for (const [name, o] of cases) refused(() => recordRepairRemoteGate(l.store, M, evidence(o)), 'identity-mismatch'), void name;
    for (const o of [{ candidateSha: 'A'.repeat(40) }, { extra: 1 }, { attempt: 0 }, { excludedPaths: ['b', 'a'] },
      { sonar: { ...sonar, conditions: [['x', 'OK']] } }, { sonar: { ...sonar, verifier: { ...sonar.verifier, v: 2 } } },
      { sonar: { ...sonar, analysisDate: 'not a date' } }]) refused(() => recordRepairRemoteGate(l.store, M, evidence(o)), 'invalid-evidence');
    assert.equal(l.gates(), 0);
  } finally { l.close(); }
  // Even if the verdict itself listed an infrastructure path, a gate whose diff touches it is refused.
  const infra = ledger({ changedPaths: ['DISCLOSURE.md', 'transitions/core.py'] });
  try {
    refused(() => recordRepairRemoteGate(infra.store, M, evidence({ pullRequest: { ...pr, changedPaths: ['DISCLOSURE.md', 'transitions/core.py'] } })), 'identity-mismatch');
  } finally { infra.close(); }
  const unchanged = ledger({}, false);
  try { refused(() => recordRepairRemoteGate(unchanged.store, M, evidence()), 'identity-mismatch'); } finally { unchanged.close(); }
});

test('only a latest local pass for the same attempt can be gated', () => {
  for (const verdict of [null, { reason: 'regression-failed', decision: 'rejected' }, { attempt: 2 }, { reason: 'blue-uncertain' }]) {
    const l = ledger(verdict);
    try { refused(() => recordRepairRemoteGate(l.store, M, evidence()), 'no-local-pass'); assert.equal(l.gates(), 0); } finally { l.close(); }
  }
  const l = ledger();
  try {
    l.append(REPAIR_VERDICT_EVENT, { findingId: F, attempt: 2, decision: 'rejected', reason: 'regression-failed', candidateTree: CAND_TREE, changedPaths: [] });
    refused(() => recordRepairRemoteGate(l.store, M, evidence()), 'no-local-pass');
  } finally { l.close(); }
});

test('the PR analysis is bound to one verified execution: wrong revision, stale analysis, other PR or project, unrelated gate are refused', () => {
  const e = evidence();
  const cases: [string, RemoteGateEvidence][] = [
    ['Sonar PR record at another revision', withSonar(e, { revision: '3'.repeat(40) })],
    ['verifier saw another revision', withSonar(e, {}, { sha: '3'.repeat(40) })],
    ['verifier PR record commit differs', withSonar(e, {}, { prCommit: '3'.repeat(40) })],
    ['stale: public PR record shows a different (newer) analysis', withSonar(e, { analysisDate: '2026-12-20T16:01:30+0000' })],
    ['stale: analysis before the run', withSonar(e, { analysisDate: '2026-12-20T15:59:00+0000' }, { prAnalysisDate: '2026-12-20T15:59:00+0000' })],
    ['CE task outside the run window', withSonar(e, {}, { taskSubmittedAt: '2026-12-20T15:00:00+0000' })],
    ['task executed before submission', withSonar(e, {}, { taskExecutedAt: '2026-12-20T16:00:40+0000', taskSubmittedAt: '2026-12-20T16:00:45+0000' })],
    ['verifier for another pull request', withSonar(e, {}, { pullRequest: '8' })],
    ['Sonar record for another pull request', withSonar(e, { pullRequest: '8' }, { pullRequest: '8' })],
    ['verifier for another project', withSonar(e, {}, { project: 'other_project' })],
    ['analysis id from another execution', withSonar(e, { analysisId: 'an-2' })],
    ['unrelated passing gate: verifier saw ERROR, public PR gate says OK', withSonar(e, {}, { gate: 'ERROR' })],
    ['unrelated gate conditions', withSonar(e, {}, { conditions: [['new_reliability_rating', 'OK', '1'], ['new_security_rating', 'OK', '2']] })],
    ['verifier output from another run', withSonar(e, {}, { runId: 98 })],
    ['verifier output from another attempt', withSonar(e, {}, { runAttempt: 2 })],
    ['Sonar branch differs', withSonar(e, { branch: 'other' }, { prBranch: 'other' })],
    ['Sonar base differs', withSonar(e, { base: 'dev' }, { prBase: 'dev' })],
    ['workflow not among the byte-identical infrastructure paths', withRun(e, { path: '.github/workflows/other.yml' })],
  ];
  const l = ledger();
  try {
    for (const [name, broken] of cases) assert.throws(() => recordRepairRemoteGate(l.store, M, broken),
      (x: unknown) => x instanceof RemoteGateError && x.problem === 'identity-mismatch', name);
    assert.equal(l.gates(), 0);
  } finally { l.close(); }
});

test('gathering binds the verifier annotation, Sonar PR record and PR gate, and never uses the analyses search', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'arima-gate-git-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  try {
    git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@example.invalid'); git('config', 'user.name', 't');
    mkdirSync(join(dir, 'pkg')); mkdirSync(join(dir, 'wf')); writeFileSync(join(dir, 'pkg/core.py'), 'seeded\n'); writeFileSync(join(dir, 'README'), 'r\n');
    writeFileSync(join(dir, 'DISCLOSURE.md'), 'planted\n'); writeFileSync(join(dir, 'wf/scan.yml'), 'verifier\n'); git('add', '-A'); git('commit', '-qm', 'base');
    const baseSha = git('rev-parse', 'HEAD');
    writeFileSync(join(dir, 'pkg/core.py'), 'fixed\n'); git('commit', '-qam', 'cand'); const candSha = git('rev-parse', 'HEAD');
    const blob = git('rev-parse', `${candSha}:wf/scan.yml`);
    const expect = (core: string) => manifest(freezeFiles([{ path: 'README', mode: 0o644, size: 2, readBytes: () => Buffer.from('r\n') },
      { path: 'pkg/core.py', mode: 0o644, size: Buffer.byteLength(core), readBytes: () => Buffer.from(core) }]));
    const conditions = [{ metricKey: 'new_security_rating', status: 'OK', actualValue: '1' }, { metricKey: 'new_reliability_rating', status: 'OK', actualValue: '1' }];
    const verifier = (o: Record<string, unknown> = {}) => JSON.stringify({ v: 1, project: 'owner_bench', pullRequest: '7', sha: candSha, runId: 99, runAttempt: 1,
      ceTaskId: 'task-1', analysisId: 'an-pr', taskSubmittedAt: '2026-12-20T16:00:41+0000', taskExecutedAt: '2026-12-20T16:00:50+0000', gate: 'OK',
      conditions: [['new_reliability_rating', 'OK', '1'], ['new_security_rating', 'OK', '1']], prAnalysisDate: '2026-12-20T16:00:40+0000',
      prBranch: 'cand', prBase: 'main', prCommit: candSha, ...o });
    let annotations: unknown[] = [{ title: 'arima-sonar-verifier', message: verifier() }, { title: null, message: 'Process completed with exit code 0' }];
    let sonarPrs: unknown[] = [{ key: '7', branch: 'cand', base: 'main', commit: { sha: candSha }, analysisDate: '2026-12-20T16:00:40+0000' }];
    let runPath = 'wf/scan.yml', checkUrl = 'https://api.github.com/repos/owner/bench/check-runs/555';
    const fetched: string[] = [];
    const fetchJson = async (url: string): Promise<unknown> => {
      fetched.push(url);
      if (url.includes('project_analyses/search')) throw new Error('the analyses search endpoint must never be used for PR evidence');
      if (url.endsWith('/pulls/7')) return { number: 7, state: 'open', draft: true, merged_at: null,
        head: { ref: 'cand', sha: candSha, repo: { full_name: 'owner/bench' } }, base: { ref: 'main', sha: baseSha } };
      if (url.includes('/pulls/7/files')) return [{ filename: 'pkg/core.py' }];
      if (url.includes('/actions/runs/99/jobs')) return { jobs: [{ name: 'sonar', check_run_url: checkUrl }] };
      if (url.includes('/actions/runs/99')) return { id: 99, event: 'workflow_dispatch', head_branch: 'cand', head_sha: candSha, status: 'completed',
        conclusion: 'success', path: runPath, run_attempt: 1, created_at: '2026-12-20T16:00:00Z', updated_at: '2026-12-20T16:02:00Z' };
      if (url.startsWith(`${checkUrl}/annotations`)) return annotations;
      if (url.includes('qualitygates/project_status')) {
        assert.match(url, /projectKey=owner_bench&pullRequest=7/u);
        return { projectStatus: { status: 'OK', conditions } };
      }
      if (url.includes('project_pull_requests/list')) return { pullRequests: sonarPrs };
      throw new Error(`unexpected ${url}`);
    };
    const options = { repository: 'owner/bench', pullRequest: 7, workflowRunId: 99, workflowPath: 'wf/scan.yml', workflowBlob: blob,
      sonarProjectKey: 'owner_bench', candidateRepo: dir, excludedPaths: ['DISCLOSURE.md', 'wf/scan.yml'], findingId: F, attempt: 1, fetchJson };
    const e = await gatherRemoteGateEvidence(options);
    assert.equal(e.baseTree, expect('seeded\n')); assert.equal(e.candidateTree, expect('fixed\n'));
    assert.equal(e.sonar.revision, candSha); assert.equal(e.sonar.analysisId, 'an-pr'); assert.equal(e.sonar.verifier.ceTaskId, 'task-1');
    assert.deepEqual(e.sonar.conditions, [['new_reliability_rating', 'OK', '1'], ['new_security_rating', 'OK', '1']]);
    assert.equal(e.workflowRun.workflowBlob, blob);
    assert.ok(fetched.every(url => url.startsWith('https://api.github.com/repos/owner/bench/') || url.startsWith('https://sonarqube.us/api/')));
    // The genuine chain records a verified gate against a matching local pass.
    const l = ledger({ candidateTree: e.candidateTree, changedPaths: ['pkg/core.py'] }, true, e.baseTree);
    try {
      assert.equal(recordRepairRemoteGate(l.store, M, e).decision, 'verified');
    } finally { l.close(); }

    const failures: [string, () => void, RegExp][] = [
      ['no verifier annotation', () => { annotations = [{ title: null, message: 'x' }]; }, /Verifier annotation/u],
      ['two verifier annotations', () => { annotations = [{ title: 'arima-sonar-verifier', message: verifier() }, { title: 'arima-sonar-verifier', message: verifier() }]; }, /Verifier annotation/u],
      ['annotation not JSON', () => { annotations = [{ title: 'arima-sonar-verifier', message: 'not json' }]; }, /./u],
      ['another workflow', () => { runPath = 'wf/other.yml'; }, /Workflow path mismatch/u],
      ['foreign check run', () => { checkUrl = 'https://api.github.com/repos/other/repo/check-runs/555'; }, /check run URL/u],
      ['Sonar PR record without commit', () => { sonarPrs = [{ key: '7', branch: 'cand', base: 'main', analysisDate: '2026-12-20T16:00:40+0000' }]; }, /./u],
      ['Sonar PR record missing', () => { sonarPrs = []; }, /Sonar pull request not found/u],
    ];
    for (const [name, mutate, pattern] of failures) {
      annotations = [{ title: 'arima-sonar-verifier', message: verifier() }];
      sonarPrs = [{ key: '7', branch: 'cand', base: 'main', commit: { sha: candSha }, analysisDate: '2026-12-20T16:00:40+0000' }];
      runPath = 'wf/scan.yml'; checkUrl = 'https://api.github.com/repos/owner/bench/check-runs/555';
      mutate();
      await assert.rejects(gatherRemoteGateEvidence(options), pattern, name);
    }
    annotations = [{ title: 'arima-sonar-verifier', message: verifier() }];
    sonarPrs = [{ key: '7', branch: 'cand', base: 'main', commit: { sha: candSha }, analysisDate: '2026-12-20T16:00:40+0000' }];
    runPath = 'wf/scan.yml'; checkUrl = 'https://api.github.com/repos/owner/bench/check-runs/555';
    await assert.rejects(gatherRemoteGateEvidence({ ...options, workflowBlob: 'f'.repeat(40) }), /Workflow blob mismatch/u);
    writeFileSync(join(dir, 'DISCLOSURE.md'), 'changed\n'); git('commit', '-qam', 'infra change'); const sneaky = git('rev-parse', 'HEAD');
    const sneakyFetch = async (url: string) => url.endsWith('/pulls/7') ? { number: 7, state: 'open', draft: true, merged_at: null,
      head: { ref: 'cand', sha: sneaky, repo: { full_name: 'owner/bench' } }, base: { ref: 'main', sha: baseSha } } : fetchJson(url);
    await assert.rejects(gatherRemoteGateEvidence({ ...options, fetchJson: sneakyFetch }), /Excluded path changed/u);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
