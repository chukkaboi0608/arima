import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LedgerStore } from '../src/ledger/store.js';
import { LOCAL_PASS_REASON, REPAIR_VERDICT_EVENT } from '../src/m3/behavioral-repair.js';
import { recordRepairRemoteGate, remoteGateRecordConsistent, REPAIR_REMOTE_GATE_EVENT, type RemoteGateEvidence } from '../src/m3/repair-remote-gate.js';
import { readMorningVerdict, renderMorningVerdict } from '../src/report/morning-verdict.js';
import { readInvestigationSections } from '../src/report/investigation-sections.js';
import { renderInvestigationSectionsHtml } from '../src/report/investigation-html.js';

const SEEDED = 'b'.repeat(64), PINNED = 'f268a7cd476d331a26114dec716cce5d4bda95e33bbfe5ab1f7c90d33c2ad5d2';
const BASE_SHA = '1'.repeat(40), CAND_SHA = '2'.repeat(40), M = 'gate-report', F = 'prop-find-0001';
const VERDICT = { findingId: F, attempt: 1, decision: 'blocked', reason: LOCAL_PASS_REASON, author: 'tirion-runtime-blue',
  candidateTree: PINNED, changedPaths: ['transitions/core.py'], reproductionKey: 'a'.repeat(64), planDigest: 'c'.repeat(64),
  evidenceProblem: null, evidence: [],
  checks: { baselineReproduced: true, candidateFixed: true, scope: true, integrity: true, pytest: true,
    regression: { total: 8, held: 8 }, challenge: { total: 12, held: 12 } } };

function ledger() {
  const dir = mkdtempSync(join(tmpdir(), 'arima-gate-report-'));
  const path = join(dir, 'l.sqlite');
  const store = new LedgerStore(path);
  store.createMission({ id: M, configSha256: 'a'.repeat(64), baselineSha: 'a4f4d815ea3cc7715e73e15a26852c22a179794e',
    deadlineUtc: new Date(Date.now() + 3600_000).toISOString().replace(/\.\d{3}Z$/u, '.000Z') });
  const append = (kind: string, payload: unknown) => { const m = store.getMission(M)!;
    store.appendEvent(M, m.seq, kind, JSON.stringify(payload), { state: m.state, checkpoint: null }); };
  append('benchmark.seeded', { benchmark: 'sd-001', seededDefect: true, upstream: false, seedSha256: 'f'.repeat(64), seededTree: SEEDED });
  append(REPAIR_VERDICT_EVENT, VERDICT);
  return { store, path, append, close: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}
const evidence = (o: Record<string, unknown> = {}): RemoteGateEvidence => ({
  findingId: F, attempt: 1, repository: 'owner/bench', baseSha: BASE_SHA, baseTree: SEEDED, candidateSha: CAND_SHA, candidateTree: PINNED,
  excludedPaths: ['BENCHMARK-DISCLOSURE.md'],
  pullRequest: { number: 1, state: 'open', draft: true, merged: false, headRef: 'cand', headSha: CAND_SHA, headRepository: 'owner/bench',
    baseRef: 'main', baseSha: BASE_SHA, changedPaths: ['transitions/core.py'] },
  workflowRun: { id: 5, event: 'workflow_dispatch', headBranch: 'cand', headSha: CAND_SHA, status: 'completed', conclusion: 'success' },
  sonar: { projectKey: 'owner_bench', pullRequest: '1', analysisId: 'an-1', revision: CAND_SHA, gateStatus: 'OK', conditions: [] }, ...o,
} as RemoteGateEvidence);
const md = (l: ReturnType<typeof ledger>) => renderMorningVerdict(readMorningVerdict(l.path, M)).markdown;
const edition = (l: ReturnType<typeof ledger>) => readInvestigationSections(l.path, M, 1_000_000);

test('Morning Verdict: a local pass is a blocked behavioural repair awaiting the exact-candidate gate, with disclosures', () => {
  const l = ledger();
  try {
    const text = md(l);
    assert.match(text, /accepted=0, rejected=0, blocked=1\. Verified repairs: 0\./u);
    assert.match(text, /Behavioural repair verdict: blocked \(remote-gate-not-run\)\./u);
    assert.doesNotMatch(text, /Verdict pending|Mission has no terminal verdict yet|Unexplored: Candidate repair and sealing/u);
    assert.match(text, /Unexplored: Exact candidate SHA Sonar quality gate and draft PR/u);
    assert.match(text, /Explored: Behavioural repair: local Judge \(regression 8\/8, challenge 12\/12\)/u);
    assert.match(text, /Planted behavioural defect \(seeded benchmark sd-001\): not an upstream discovery\./u);
    assert.match(text, /byte-identical to the pinned pre-seed baseline/u);
    const html = renderInvestigationSectionsHtml(edition(l));
    assert.match(html, /the exact-candidate remote gate has not run, so this candidate is not verified/u);
  } finally { l.close(); }
});

test('Morning Verdict and edition: a recorded passing gate makes the repair an accepted draft, never merged', () => {
  const l = ledger();
  try {
    recordRepairRemoteGate(l.store, M, evidence());
    const snapshot = readMorningVerdict(l.path, M);
    const text = renderMorningVerdict(snapshot).markdown;
    assert.match(text, /accepted=1, rejected=0, blocked=0\. Verified repairs: 1\./u);
    assert.match(text, /Behavioural repair verdict: accepted \(exact-candidate gate passed\)\./u);
    assert.match(text, /\[P2 verified-draft\] Review verified draft PR #1/u);
    assert.match(text, /Explored: Exact candidate SHA Sonar quality gate and draft PR #1/u);
    const caseFile = snapshot.caseFiles.find(c => c.id === `behavioural-repair-${F}`)!;
    assert.equal(caseFile.headSha, CAND_SHA);
    assert.deepEqual(caseFile.evidenceChain.map(e => e.stage), ['Local Judge', 'Repair author', 'Exact-candidate remote gate']);
    assert.match(caseFile.evidenceChain[1]!.detail, /runtime Tirion Blue; Judge verified independently/u);
    assert.match(caseFile.evidenceChain[2]!.detail, /draft PR #1 on owner\/bench, candidate 2{40}, Sonar analysis an-1, gate OK/u);
    const s = edition(l);
    assert.equal(s.repairs.verdicts[0]!.remoteGate?.decision, 'verified');
    const html = renderInvestigationSectionsHtml(s);
    assert.doesNotMatch(html, /remote gate has not run/u);
    assert.match(html, /Exact-candidate remote gate: verified/u);
  } finally { l.close(); }
});

test('a gate record that does not re-verify fails the reports closed', () => {
  const l = ledger();
  try {
    recordRepairRemoteGate(l.store, M, evidence());
    const genuine = JSON.parse([...l.store.listEventsOfKinds(M, [REPAIR_REMOTE_GATE_EVENT])][0]!.payload!) as Record<string, unknown>;
    assert.equal(remoteGateRecordConsistent(genuine, VERDICT, SEEDED), true);
    const forged = [
      { ...genuine, decision: 'verified', evidence: { ...(genuine.evidence as object), sonar: { ...evidence().sonar, gateStatus: 'ERROR' } } },
      { ...genuine, candidateSha: '3'.repeat(40) },
      { ...genuine, evidenceSha256: '0'.repeat(64) },
      { ...genuine, reason: 'exact-candidate-gate-failed' },
    ];
    for (const payload of forged) assert.equal(remoteGateRecordConsistent(payload, VERDICT, SEEDED), false);
    assert.equal(remoteGateRecordConsistent(genuine, { ...VERDICT, candidateTree: 'd'.repeat(64) }, SEEDED), false);
    assert.equal(remoteGateRecordConsistent(genuine, VERDICT, 'e'.repeat(64)), false);
    l.append(REPAIR_REMOTE_GATE_EVENT, forged[1]);
    // The edition never projects a record that does not re-verify: the genuine gate stays the one shown.
    assert.equal(edition(l).repairs.verdicts[0]!.remoteGate?.candidateSha, CAND_SHA);
    assert.throws(() => readMorningVerdict(l.path, M), /Invalid Morning Verdict evidence/u);
  } finally { l.close(); }
  const unsupported = ledger();
  try {
    // A success event inserted without the supported recorder (no evidence) is never accepted.
    unsupported.append(REPAIR_REMOTE_GATE_EVENT, { findingId: F, attempt: 1, decision: 'verified', reason: 'exact-candidate-gate-passed' });
    assert.throws(() => readMorningVerdict(unsupported.path, M), /Invalid Morning Verdict evidence/u);
    assert.notEqual(edition(unsupported).repairs.verdicts[0]?.remoteGate?.decision, 'verified');
  } finally { unsupported.close(); }
});
