import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LedgerStore } from '../src/ledger/store.js';
import { gatherRemoteGateEvidence } from '../src/local/repair-remote-evidence.js';
import { freezeFiles, manifest } from '../src/m2/candidate.js';
import { LOCAL_PASS_REASON, REPAIR_VERDICT_EVENT } from '../src/m3/behavioral-repair.js';
import { recordRepairRemoteGate, RemoteGateError, REPAIR_REMOTE_GATE_EVENT, type RemoteGateEvidence, type RemoteGateProblem }
  from '../src/m3/repair-remote-gate.js';

const BASE_TREE = 'b'.repeat(64), CAND_TREE = 'c'.repeat(64), BASE_SHA = '1'.repeat(40), CAND_SHA = '2'.repeat(40);
const M = 'gate-mission', F = 'prop-find-0001';

function ledger(verdict: Record<string, unknown> | null = {}, seeded = true) {
  const dir = mkdtempSync(join(tmpdir(), 'arima-gate-'));
  const store = new LedgerStore(join(dir, 'l.sqlite'));
  store.createMission({ id: M, configSha256: 'a'.repeat(64), baselineSha: 'a4f4d815ea3cc7715e73e15a26852c22a179794e',
    deadlineUtc: new Date(Date.now() + 3600_000).toISOString().replace(/\.\d{3}Z$/u, '.000Z') });
  const append = (kind: string, payload: unknown) => { const m = store.getMission(M)!;
    store.appendEvent(M, m.seq, kind, JSON.stringify(payload), { state: m.state, checkpoint: null }); };
  if (seeded) append('benchmark.seeded', { benchmark: 'sd-001', seededTree: BASE_TREE });
  if (verdict) append(REPAIR_VERDICT_EVENT, { findingId: F, attempt: 1, decision: 'blocked', reason: LOCAL_PASS_REASON,
    candidateTree: CAND_TREE, changedPaths: ['transitions/core.py'], ...verdict });
  return { store, dir, append, gates: () => [...store.listEventsOfKinds(M, [REPAIR_REMOTE_GATE_EVENT])].length,
    close: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

const evidence = (o: Record<string, unknown> = {}): RemoteGateEvidence => ({
  findingId: F, attempt: 1, repository: 'owner/bench', baseSha: BASE_SHA, baseTree: BASE_TREE, candidateSha: CAND_SHA,
  candidateTree: CAND_TREE, excludedPaths: ['.github/workflows/scan.yml', 'DISCLOSURE.md'],
  pullRequest: { number: 7, state: 'open', draft: true, merged: false, headRef: 'cand', headSha: CAND_SHA, headRepository: 'owner/bench',
    baseRef: 'main', baseSha: BASE_SHA, changedPaths: ['transitions/core.py'] },
  workflowRun: { id: 99, event: 'workflow_dispatch', headBranch: 'cand', headSha: CAND_SHA, status: 'completed', conclusion: 'success' },
  sonar: { projectKey: 'owner_bench', pullRequest: '7', analysisId: 'an-1', revision: CAND_SHA, gateStatus: 'OK',
    conditions: [['new_coverage', 'OK', '100.0']] },
  ...o,
} as RemoteGateEvidence);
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
    refused(() => recordRepairRemoteGate(l.store, M, evidence({ sonar: { ...evidence().sonar, analysisId: 'an-2' } })), 'conflicting-record');
    assert.equal(l.gates(), 1);
  } finally { l.close(); }
});

test('a failed gate is recorded as rejected; inconsistent or missing gate results are refused', () => {
  const l = ledger();
  try {
    refused(() => recordRepairRemoteGate(l.store, M, evidence({ workflowRun: { ...evidence().workflowRun, conclusion: 'failure' } })), 'gate-inconclusive');
    refused(() => recordRepairRemoteGate(l.store, M, evidence({ sonar: { ...evidence().sonar, gateStatus: 'NONE' } })), 'gate-inconclusive');
    assert.equal(l.gates(), 0);
    const r = recordRepairRemoteGate(l.store, M, evidence({ sonar: { ...evidence().sonar, gateStatus: 'ERROR' },
      workflowRun: { ...evidence().workflowRun, conclusion: 'failure' } }));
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
    ['analysis of another revision', { sonar: { ...sonar, revision: '3'.repeat(40) } }],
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
    ['analysis of another pull request', { sonar: { ...sonar, pullRequest: '8' } }],
  ];
  const l = ledger();
  try {
    for (const [name, o] of cases) refused(() => recordRepairRemoteGate(l.store, M, evidence(o)), 'identity-mismatch'), void name;
    for (const o of [{ candidateSha: 'A'.repeat(40) }, { extra: 1 }, { attempt: 0 }, { excludedPaths: ['b', 'a'] },
      { sonar: { ...sonar, conditions: [['x', 'OK']] } }]) refused(() => recordRepairRemoteGate(l.store, M, evidence(o)), 'invalid-evidence');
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

test('gathering computes both tree manifests from git, keeps infrastructure identical and observes the Sonar binding', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'arima-gate-git-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  try {
    git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@example.invalid'); git('config', 'user.name', 't');
    mkdirSync(join(dir, 'pkg')); writeFileSync(join(dir, 'pkg/core.py'), 'seeded\n'); writeFileSync(join(dir, 'README'), 'r\n');
    writeFileSync(join(dir, 'DISCLOSURE.md'), 'planted\n'); git('add', '-A'); git('commit', '-qm', 'base');
    const baseSha = git('rev-parse', 'HEAD');
    writeFileSync(join(dir, 'pkg/core.py'), 'fixed\n'); git('commit', '-qam', 'cand'); const candSha = git('rev-parse', 'HEAD');
    const expect = (core: string) => manifest(freezeFiles([{ path: 'README', mode: 0o644, size: 2, readBytes: () => Buffer.from('r\n') },
      { path: 'pkg/core.py', mode: 0o644, size: Buffer.byteLength(core), readBytes: () => Buffer.from(core) }]));
    let sonarPrs: unknown[] = [{ key: '7', branch: 'cand', base: 'main', commit: { sha: candSha } }];
    const fetched: string[] = [];
    const fetchJson = async (url: string): Promise<unknown> => {
      fetched.push(url);
      if (url.endsWith('/pulls/7')) return { number: 7, state: 'open', draft: true, merged_at: null,
        head: { ref: 'cand', sha: candSha, repo: { full_name: 'owner/bench' } }, base: { ref: 'main', sha: baseSha } };
      if (url.includes('/pulls/7/files')) return [{ filename: 'pkg/core.py' }];
      if (url.includes('/actions/runs/99')) return { id: 99, event: 'workflow_dispatch', head_branch: 'cand', head_sha: candSha, status: 'completed', conclusion: 'success' };
      if (url.includes('project_analyses/search')) return { analyses: [{ key: 'an-1', revision: candSha }] };
      if (url.includes('qualitygates/project_status')) return { projectStatus: { status: 'OK', conditions: [{ metricKey: 'new_coverage', status: 'OK', actualValue: '100.0' }] } };
      if (url.includes('project_pull_requests/list')) return { pullRequests: sonarPrs };
      throw new Error(`unexpected ${url}`);
    };
    const options = { repository: 'owner/bench', pullRequest: 7, workflowRunId: 99, sonarProjectKey: 'owner_bench', candidateRepo: dir,
      excludedPaths: ['DISCLOSURE.md'], findingId: F, attempt: 1, fetchJson };
    const e = await gatherRemoteGateEvidence(options);
    assert.equal(e.baseTree, expect('seeded\n')); assert.equal(e.candidateTree, expect('fixed\n'));
    assert.equal(e.candidateSha, candSha); assert.equal(e.sonar.pullRequest, '7'); assert.deepEqual(e.pullRequest.changedPaths, ['pkg/core.py']);
    assert.ok(fetched.every(url => url.startsWith('https://api.github.com/repos/owner/bench/') || url.startsWith('https://sonarqube.us/api/')));
    sonarPrs = [];
    await assert.rejects(gatherRemoteGateEvidence(options), /Sonar pull request not found/u);
    sonarPrs = [{ key: '7', branch: 'other', base: 'main' }];
    await assert.rejects(gatherRemoteGateEvidence(options), /identity mismatch/u);
    sonarPrs = [{ key: '7', branch: 'cand', base: 'main', commit: { sha: baseSha } }];
    await assert.rejects(gatherRemoteGateEvidence(options), /commit mismatch/u);
    sonarPrs = [{ key: '7', branch: 'cand', base: 'main' }];
    writeFileSync(join(dir, 'DISCLOSURE.md'), 'changed\n'); git('commit', '-qam', 'infra change'); const sneaky = git('rev-parse', 'HEAD');
    const sneakyFetch = async (url: string) => url.endsWith('/pulls/7') ? { number: 7, state: 'open', draft: true, merged_at: null,
      head: { ref: 'cand', sha: sneaky, repo: { full_name: 'owner/bench' } }, base: { ref: 'main', sha: baseSha } } : fetchJson(url);
    await assert.rejects(gatherRemoteGateEvidence({ ...options, fetchJson: sneakyFetch }), /Excluded path changed/u);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
