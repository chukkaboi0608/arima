import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { BaselineDockerExecResult } from '../src/adapters/baseline-docker-exec.js';
import type { DiscoveryInvoker, DiscoveryReceipt } from '../src/investigation/discovery-stage.js';
import { LedgerStore } from '../src/ledger/store.js';
import { manifestDigest } from '../src/g2/archive.js';
import { canonicalJson } from '../src/g2/canonical.js';
import { loadApprovedProfile, type ProfileApproval } from '../src/g2/approval.js';
import { runG2Mission, type G2MissionOptions } from '../src/g2/mission.js';
import { executionProfileDigest, parseExecutionProfile } from '../src/g2/profile.js';
import { readG2Report, renderG2Markdown } from '../src/g2/report.js';
import type { G2Docker } from '../src/g2/sandbox.js';
import { profileJson, sha } from './g2-fixture.js';
import { waitUntil } from './wait-until.js';

// G2 mission: AI proposes, the deterministic executor runs, an independent Judge decides; durable, resumable and
// never replaying an uncertain model call or an interrupted experiment.
import { BASE, BUILT, FAIL_TAP, HOLD_TAP, README, SRC, artifact, batch, daemon, fail, ok, options, proposal, receipt, scripted, setup, signal, verdict } from './g2-mission-fixture.js';

test('held, suspected-and-confirmed, Judge-rejected and nondeterministic experiments are classified from durable evidence', async () => {
  const s = setup(); const store = new LedgerStore(s.ledger); const d = daemon();
  const inv = scripted([batch(proposal('exp-held', 'HOLD'), proposal('exp-confirmed', 'FAIL'), proposal('exp-rejected', 'FAIL'),
    proposal('exp-flaky', 'FLAKY'))]);
  const judge = scripted([verdict('confirmed'), verdict('rejected')]);
  try {
    const r = await runG2Mission({ docker: d.docker, investigator: inv.invoke, judge: judge.invoke, signal }, options(s, store));
    const by = Object.fromEntries(r.findings.map(f => [f.experimentId, f.classification]));
    assert.deepEqual(by, { 'exp-confirmed': 'confirmed-defect', 'exp-flaky': 'nondeterministic', 'exp-held': 'held', 'exp-rejected': 'rejected-unsupported' });
    assert.equal(r.terminalState, 'PARTIAL', 'a nondeterministic experiment keeps the mission from COMPLETED');
    assert.equal(judge.prompts.length, 2, 'only suspected experiments reach the Judge');
    for (const p of judge.prompts) { assert.ok(!p.includes('H exp-') && !p.includes('R exp-'), 'the Judge never sees the hypothesis or rationale'); }
    assert.ok(!inv.prompts[0]!.includes('Judge'), 'the investigator prompt is separate');
    assert.equal(d.containers.size, 0); assert.equal(d.images.size, 0, 'the environment image is removed at the end');
    assert.deepEqual(store.listUnresolved('g2-m'), []);
    assert.equal(store.getMission('g2-m')?.state, 'PARTIAL');
    const report = readG2Report(store, 'g2-m'); const md = renderG2Markdown(report);
    // 1 stage (runs `node --version` when the profile has no build) + 1 baseline + 4 experiments x 2 runs.
    assert.equal(report.resourceUsage.containersReserved, 10); assert.ok(report.resourceUsage.dockerMs >= 0);
    assert.ok(md.indexOf('exp-confirmed') < md.indexOf('exp-held'), 'confirmed findings are listed first');
    assert.match(md, /not operator-signed/u); assert.match(md, /No defect was planted/u);
    assert.match(md, /AI-generated experiments are not authoritative/u);
  } finally { store.close(); s.close(); }
});

test('a failing AI test alone never certifies a defect: no verdict, ambiguous and unverifiable Judge evidence stay unconfirmed', async () => {
  for (const [name, reply] of [
    ['ambiguous', verdict('ambiguous')],
    ['no-evidence', verdict('confirmed', [])],
    ['fabricated-quote', verdict('confirmed', [{ path: 'README.md', startLine: 3, endLine: 3, quote: 'events may be rewritten' }])],
    ['outside-roots', verdict('confirmed', [{ path: 'package.json', startLine: 1, endLine: 1, quote: '{' }])],
    ['unparseable', 'I think it is a bug.'],
  ] as const) {
    const s = setup(); const store = new LedgerStore(s.ledger); const d = daemon();
    try {
      const r = await runG2Mission({ docker: d.docker, investigator: scripted([batch(proposal('exp-a', 'FAIL'))]).invoke,
        judge: scripted([reply]).invoke, signal }, options(s, store));
      assert.equal(r.findings[0]?.classification, 'suspected-unconfirmed', name);
    } finally { store.close(); s.close(); }
  }
});

test('invalid proposals are rejected before execution: digest, forbidden import, fabricated citation, oversized timeout', async () => {
  const s = setup(); const store = new LedgerStore(s.ledger); const d = daemon();
  const bad = artifact('HOLD');
  const forbidden = `import { exec } from 'node:child_process';\n${artifact('HOLD').content}`;
  try {
    const r = await runG2Mission({ docker: d.docker, investigator: scripted([batch(
      proposal('exp-digest', 'HOLD', { artifact: { ...bad, sha256: 'a'.repeat(64) } }),
      proposal('exp-import', 'HOLD', { artifact: { language: 'typescript', content: forbidden, sha256: sha(forbidden) } }),
      proposal('exp-cite', 'HOLD', { expected: { behaviour: 'b', evidence: [{ path: 'README.md', startLine: 3, endLine: 3, quote: 'events may be deleted' }] } }),
      proposal('exp-timeout', 'HOLD', { resources: { timeoutMs: 120000 } }),
      )]).invoke, judge: scripted([]).invoke, signal }, options(s, store));
    assert.deepEqual(r.findings, []);
    assert.equal(d.experimentStarts(), 0, 'nothing proposed was executed');
    const proposed = store.listEventsOfKinds('g2-m', ['g2.experiments-proposed']);
    assert.equal(proposed.length, 1);
    assert.equal((JSON.parse(proposed[0]!.payload ?? "{}") as { rejected: unknown[] }).rejected.length, 4);
  } finally { store.close(); s.close(); }
});

test('a thrown investigator call fails the mission durably and is never replayed', async () => {
  const s = setup(); const store = new LedgerStore(s.ledger); const d = daemon();
  try {
    await assert.rejects(runG2Mission({ docker: d.docker, investigator: scripted([new Error('connection reset')]).invoke,
      judge: scripted([]).invoke, signal }, options(s, store)));
    assert.equal(store.getMission('g2-m')?.state, 'FAILED');
    const again = scripted([batch(proposal('exp-held', 'HOLD'))]);
    const r = await runG2Mission({ docker: d.docker, investigator: again.invoke, judge: scripted([]).invoke, signal }, options(s, store));
    assert.equal(r.resumed, true); assert.equal(again.prompts.length, 0, 'no second call');
    assert.ok(store.listInferenceAttempts('g2-m').every(a => a.status !== 'reserved'), 'the attempt is settled, not left reserved');
    assert.equal(d.images.size, 0, 'the environment image is removed on failure'); assert.equal(d.containers.size, 0);
  } finally { store.close(); s.close(); }
});

// Process death: the first run is abandoned mid-operation (its promise never settles), exactly like a killed process;
// a second connection to the same ledger resumes the mission.
const hang = <T>(): Promise<T> => new Promise<T>(() => undefined);

test('a crash during the investigator call is uncertain on resume: settled unknown, never called again, mission PARTIAL', async () => {
  const s = setup(); const first = new LedgerStore(s.ledger); const d = daemon();
  const crashed: DiscoveryInvoker = () => hang();
  void runG2Mission({ docker: d.docker, investigator: crashed, judge: scripted([]).invoke, signal }, options(s, first));
  await waitUntil(() => first.listInferenceAttempts('g2-m').length === 1, { timeoutMs: 20_000, what: 'investigator call in flight' });
  const store = new LedgerStore(s.ledger);
  try {
    const again = scripted([batch(proposal('exp-held', 'HOLD'))]);
    const r = await runG2Mission({ docker: d.docker, investigator: again.invoke, judge: scripted([]).invoke, signal }, options(s, store));
    assert.equal(again.prompts.length, 0, 'no second investigator call after an uncertain outcome');
    assert.equal(r.terminalState, 'PARTIAL');
    assert.equal(store.listEventsOfKinds('g2-m', ['g2.investigator-uncertain']).length, 1);
    assert.deepEqual(store.listInferenceAttempts('g2-m').map(a => a.status), ['unknown']);
    assert.equal(d.images.size, 0); assert.deepEqual(store.listUnresolved('g2-m'), []);
  } finally { store.close(); s.close(); }
});

test('an experiment interrupted by a crash is classified infrastructure on resume, never re-executed; its container is reconciled', async () => {
  const s = setup(); const first = new LedgerStore(s.ledger);
  const d = daemon({ hangOnExperimentStart: 2 });
  void runG2Mission({ docker: d.docker, investigator: scripted([batch(proposal('exp-a', 'HOLD'))]).invoke,
    judge: scripted([]).invoke, signal }, options(s, first));
  await waitUntil(() => d.experimentStarts() === 2, { timeoutMs: 20_000, what: 'second run in flight' });
  const store = new LedgerStore(s.ledger);
  try {
    const r = await runG2Mission({ docker: d.docker, investigator: scripted([]).invoke, judge: scripted([]).invoke, signal }, options(s, store));
    assert.equal(d.experimentStarts(), 2, 'the interrupted experiment is not replayed');
    assert.deepEqual(r.findings.map(f => [f.experimentId, f.classification]), [['exp-a', 'infrastructure']]);
    assert.equal(r.terminalState, 'PARTIAL');
    assert.ok(store.listEventsOfKinds('g2-m', ['g2.container-reconciled']).length >= 1, 'the orphaned container is reconciled');
    assert.equal(d.containers.size, 0); assert.equal(d.images.size, 0); assert.deepEqual(store.listUnresolved('g2-m'), []);
  } finally { store.close(); s.close(); }
});

test('a crash during the first run of an experiment is never replayed either', async () => {
  const s = setup(); const first = new LedgerStore(s.ledger);
  const d = daemon({ hangOnExperimentStart: 1 });
  void runG2Mission({ docker: d.docker, investigator: scripted([batch(proposal('exp-a', 'HOLD'))]).invoke,
    judge: scripted([]).invoke, signal }, options(s, first));
  await waitUntil(() => d.experimentStarts() === 1, { timeoutMs: 20_000, what: 'first run in flight' });
  const store = new LedgerStore(s.ledger);
  try {
    const r = await runG2Mission({ docker: d.docker, investigator: scripted([]).invoke, judge: scripted([]).invoke, signal }, options(s, store));
    assert.equal(d.experimentStarts(), 1);
    assert.deepEqual(r.findings.map(f => [f.experimentId, f.classification, f.reason]), [['exp-a', 'infrastructure', 'interrupted']]);
    assert.equal(d.containers.size, 0); assert.deepEqual(store.listUnresolved('g2-m'), []);
  } finally { store.close(); s.close(); }
});

test('a terminal mission is not re-run; a changed configuration or a scope beyond the approval is refused before anything runs', async () => {
  const s = setup(); let store = new LedgerStore(s.ledger); const d = daemon();
  try {
    const first = await runG2Mission({ docker: d.docker, investigator: scripted([batch(proposal('exp-held', 'HOLD'))]).invoke,
      judge: scripted([]).invoke, signal }, options(s, store));
    assert.equal(first.terminalState, 'COMPLETED');
    const created = d.log.filter(l => l.startsWith('create')).length;
    const again = await runG2Mission({ docker: d.docker, investigator: scripted([]).invoke, judge: scripted([]).invoke, signal }, options(s, store));
    assert.equal(again.resumed, true); assert.deepEqual(again.findings, first.findings);
    assert.equal(d.log.filter(l => l.startsWith('create')).length, created);
    await assert.rejects(runG2Mission({ docker: d.docker, investigator: scripted([]).invoke, judge: scripted([]).invoke, signal },
      options(s, store, { focus: 'something else' })));
    store.close(); store = new LedgerStore(join(s.dir, 'other.sqlite'));
    for (const o of [{ maxContainers: 33 }, { maxExperiments: 5 }, { requestsPerCall: 4 }]) {
      await assert.rejects(runG2Mission({ docker: d.docker, investigator: scripted([]).invoke, judge: scripted([]).invoke, signal },
        options(s, store, { missionId: 'g2-scope', ...o })), JSON.stringify(o));
    }
    assert.equal(store.getMission('g2-scope'), undefined, 'nothing is created for an out-of-scope request');
  } finally { store.close(); s.close(); }
});

test('the profile is trusted only through a bound approval in the operator root', () => {
  const s = setup();
  try {
    const root = join(s.dir, 'operator'); mkdirSync(root, { mode: 0o700 });
    const profilePath = join(root, 'p.json'), approvalPath = join(root, 'a.json');
    writeFileSync(profilePath, JSON.stringify(s.raw), { mode: 0o600 });
    const approval = { schemaVersion: 1, kind: 'arima-execution-profile-approval', profileSha256: executionProfileDigest(s.profile),
      approvedBy: 'claude-code (test)', basis: 'test', approvedUtc: '2026-12-20T00:00:00Z', scope: { maxContainers: 8, maxRequests: 8, maxExperiments: 2 } };
    writeFileSync(approvalPath, JSON.stringify(approval), { mode: 0o600 });
    const loaded = loadApprovedProfile(profilePath, approvalPath, root);
    assert.equal(loaded.approval.profileSha256, executionProfileDigest(loaded.profile));
    assert.equal(loaded.approval.fileSha256, sha(JSON.stringify(approval)));
    // Binding: a changed profile no longer matches the approval.
    writeFileSync(profilePath, JSON.stringify({ ...s.raw, id: 'other' }), { mode: 0o600 });
    assert.throws(() => loadApprovedProfile(profilePath, approvalPath, root), /binding/u);
    writeFileSync(profilePath, JSON.stringify(s.raw), { mode: 0o600 });
    // Storage: group-writable or outside the operator root.
    chmodSync(approvalPath, 0o620); assert.throws(() => loadApprovedProfile(profilePath, approvalPath, root), /storage/u); chmodSync(approvalPath, 0o600);
    const outside = join(s.dir, 'a.json'); writeFileSync(outside, JSON.stringify(approval), { mode: 0o600 });
    assert.throws(() => loadApprovedProfile(profilePath, outside, root), /storage/u);
    // Content: unknown key or scope out of range.
    for (const bad of [{ ...approval, extra: 1 }, { ...approval, scope: { ...approval.scope, maxExperiments: 17 } }, { ...approval, approvedUtc: 'today' }]) {
      writeFileSync(approvalPath, JSON.stringify(bad), { mode: 0o600 });
      assert.throws(() => loadApprovedProfile(profilePath, approvalPath, root), /content/u);
    }
    void canonicalJson; void manifestDigest;
  } finally { s.close(); }
});

test('rejected proposals are diagnosable without storing model text; zero accepted experiments is PARTIAL, never COMPLETED', async () => {
  const s = setup(); const store = new LedgerStore(s.ledger); const d = daemon();
  const badQuote = proposal('exp-long', 'HOLD', { expected: { behaviour: 'b', evidence: [{ path: 'README.md', startLine: 3, endLine: 3, quote: 'q'.repeat(501) }] } });
  const badId = proposal('Experiment 1', 'HOLD');
  try {
    const r = await runG2Mission({ docker: d.docker, investigator: scripted([batch(badQuote, badId)]).invoke, judge: scripted([]).invoke, signal },
      options(s, store));
    assert.equal(r.terminalState, 'PARTIAL');
    assert.equal(d.experimentStarts(), 0);
    const finalized = JSON.parse(store.listEventsOfKinds('g2-m', ['g2.finalized'])[0]!.payload ?? '{}') as { reason: string };
    assert.equal(finalized.reason, 'no-accepted-experiments');
    const rejected = store.listEventsOfKinds('g2-m', ['g2.experiment-rejected']).map(e => JSON.parse(e.payload ?? '{}') as { index: number; problems: string[]; proposal: string });
    assert.deepEqual(rejected.map(x => x.index), [0, 1]);
    assert.ok(rejected[0]!.problems.includes('expected.evidence[0].quote:length'), JSON.stringify(rejected[0]!.problems));
    assert.ok(rejected[1]!.problems.includes('id:pattern'), JSON.stringify(rejected[1]!.problems));
    assert.ok(rejected.every(x => typeof x.proposal === 'string' && x.proposal.length <= 4000));
    const md = renderG2Markdown(readG2Report(store, 'g2-m'));
    assert.match(md, /## Rejected proposals/u); assert.match(md, /id:pattern/u); assert.match(md, /no-accepted-experiments/u);
    assert.ok(!md.includes("from 'node:test'"), 'artifact content is never rendered');
  } finally { store.close(); s.close(); }
});
