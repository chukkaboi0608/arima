import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { LedgerStore } from '../src/ledger/store.js';
import { contractDigest, parseContractProposal } from '../src/investigation/contracts.js';
import { PYTHON_SEMVER_PROFILE } from '../src/targets/investigation-profiles.js';
import { readInvestigationSections } from '../src/report/investigation-sections.js';
import { renderInvestigationSectionsHtml } from '../src/report/investigation-html.js';
import { readMorningVerdict } from '../src/report/morning-verdict.js';
import { verifyInvestigatorEdition, writeInvestigatorEdition } from '../src/report/edition.js';

// A synthetic ledger with the shape of the G1 acceptance mission: 40 containers, 20 experiments, three process starts of
// which the second made no durable progress, 39 dispatched and 38 executed containers, 19 experiments (4 examples), 13 held
// and 6 ambiguous results sharing one behaviour key, one automated reconciliation and a recorded 'max-experiments' label.
const MISSION = 'g1-shape';
function proposal(id: string) {
  return parseContractProposal(JSON.stringify({ schemaVersion: 1, id, statement: 'Roundtrip preserves strings.',
    citations: [{ path: 'src/example.py', line: 1, quote: 'def roundtrip(x):' }], modules: ['pkg'],
    steps: [{ call: 'pkg.roundtrip', args: [{ input: 'v' }] }], assertions: [{ kind: 'value-equals', step: 0, expected: { input: 'v' } }],
    examples: [{ inputs: { v: '1.2.3' }, cited: true }] }));
}
function reviewedFile(ids: readonly string[]): string {
  return JSON.stringify({ schemaVersion: 1, kind: 'arima-reviewed-contracts',
    target: { profile: PYTHON_SEMVER_PROFILE.id, repository: PYTHON_SEMVER_PROFILE.repository,
      commitSha: PYTHON_SEMVER_PROFILE.commitSha, gitTree: PYTHON_SEMVER_PROFILE.gitTree,
      treeSha256: PYTHON_SEMVER_PROFILE.treeSha256, adapter: PYTHON_SEMVER_PROFILE.adapter }, reviewer: 'operator',
    reviewedUtc: '2025-01-02T03:04:05Z', contracts: ids.map(id => ({ decision: 'approved', contractSha256: contractDigest(proposal(id)),
      proposal: proposal(id), note: '' })) });
}
const APPROVED = ['alpha-contract', 'beta-contract', 'gamma-contract'];
function fixture(t: TestContext, options: { readonly contractsEvent?: boolean; readonly selection?: boolean; readonly maxContainers?: number;
  readonly policy2?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'arima-ce-')); chmodSync(root, 0o700);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const raw = reviewedFile(APPROVED);
  const reviewedPath = join(root, 'reviewed.json'); writeFileSync(reviewedPath, raw, { mode: 0o600 });
  const sha = createHash('sha256').update(raw).digest('hex');
  const ledger = join(root, 'ledger.sqlite'); const store = new LedgerStore(ledger);
  store.createMission({ id: MISSION, configSha256: 'a'.repeat(64), baselineSha: PYTHON_SEMVER_PROFILE.commitSha, deadlineUtc: '2099-01-01T00:00:00Z' });
  const append = (kind: string, payload: unknown, state: 'BASELINED' | 'COMPLETED' = 'BASELINED'): void => {
    const mission = store.getMission(MISSION)!;
    store.appendEvent(MISSION, mission.seq, kind, JSON.stringify(payload), { state, checkpoint: null });
  };
  append('investigation-mission.configured', { schemaVersion: 1, profile: PYTHON_SEMVER_PROFILE.id, commitSha: PYTHON_SEMVER_PROFILE.commitSha,
    treeSha256: PYTHON_SEMVER_PROFILE.treeSha256, reviewedContractsSha256: sha, seed: 1, maxExperiments: 20, maxContainers: options.maxContainers ?? 40, ...(options.policy2 ? { selectionPolicy: 2 } : {}) });
  if (options.contractsEvent) append('investigation-mission.contracts', { reviewedContractsSha256: sha,
    approved: APPROVED.map((id, i) => ({ id, contractSha256: contractDigest(proposal(id)),
      ...(options.policy2 ? { examples: [4, 1, 2][i] } : {}) })), rejected: 0 });
  append('investigation-mission.image', { imageId: 'sha256:' + '1'.repeat(64) });
  let run = 0;
  const experiment = (n: number): string => n.toString(16).padStart(64, '0');
  const plan = (n: number, parent: string | null): void => append('contract.experiment-planned',
    { experimentId: experiment(n), contractId: 'alpha-contract', inputs: { v: String(n) }, cited: parent === null, parent });
  const result = (n: number, outcome: string, key: string): void => {
    for (let k = 0; k < 2; k++) {
      append('investigation-mission.container-dispatched', { runIndex: run, owner: 'f'.repeat(32) });
      append('investigation-mission.container', { runIndex: run, owner: 'f'.repeat(32), status: 'ok', runnerVersion: 1 }); run++;
    }
    append('contract.experiment-result', { experimentId: experiment(n), status: outcome === 'held' ? 'held' : 'violated', detail: 'd',
      behaviourKey: key, outcome });
    if (options.selection) append('contract.selection', { selectionSeed: n, strategy: 'alpha-contract', leadId: null, mode: 'ranked',
      leadReason: null, scores: [], outcome: 'planned', experimentIds: [experiment(n)] });
  };
  for (let n = 0; n < 4; n++) { plan(n, null); result(n, 'held', `held-${n}`); }
  // An interrupted dispatch (reserved, never executed), then a start that made no progress, then a start that reconciled.
  append('investigation-mission.container-dispatched', { runIndex: run++, owner: 'e'.repeat(32) });
  append('investigation-mission.image', { imageId: 'sha256:' + '1'.repeat(64) });
  append('investigation-mission.image', { imageId: 'sha256:' + '1'.repeat(64) });
  append('investigation-mission.container-reconciled', { owner: 'e'.repeat(32), result: 'removed' });
  for (let n = 4; n < 19; n++) { plan(n, experiment(0)); result(n, n < 10 ? 'ambiguous' : 'held', n < 10 ? 'shared-exception' : `held-${n}`); }
  append('investigation-mission.stopped', { stopReason: 'max-experiments', terminalState: 'COMPLETED', finalizeReason: null, summary: {}, leads: 1 });
  append('mission.task-completed', { taskId: `contract-${'a'.repeat(32)}`, kind: 'discovery' }, 'COMPLETED');
  store.close();
  return { root, ledger, reviewedPath, raw };
}

test('acceptance-shaped ledger: stop label corrected from durable counts, outcomes, keys and limitations', t => {
  const f = fixture(t);
  const s = readInvestigationSections(f.ledger, MISSION, Number.MAX_SAFE_INTEGER).contractExploration;
  assert.deepEqual(s.stop, { recordedLabel: 'max-experiments', derivedReason: 'container-budget-exhausted', labelCorrected: true,
    containersReserved: 39, containersExecuted: 38, containerCap: 40, experimentCap: 20, experimentsPlanned: 19 });
  assert.equal(s.experiments, 19); assert.equal(s.examples, 4); assert.equal(s.variants, 15); assert.equal(s.results, 19);
  assert.deepEqual(s.byOutcome, { ambiguous: 6, held: 13 });
  assert.equal(s.distinctBehaviourKeys, 14, '13 held keys plus one key shared by the six ambiguous results');
  assert.equal(s.approved.source, 'unavailable');
  assert.deepEqual(s.processStarts.map(x => x.progressEvents > 0), [true, false, true]);
  assert.deepEqual(s.reconciliations.map(x => [x.owner, x.result]), [['eeeeeeeeeeee', 'removed']]);
  const [first, second, third] = s.processStarts;
  assert.ok(s.evidenceLimitations.includes(`Process start at seq ${second!.seq} recorded no durable progress before the next start at seq ${third!.seq}; the ledger does not record why that attempt ended.`));
  assert.ok(!s.evidenceLimitations.some(x => x.includes(`seq ${first!.seq} recorded`)), 'a start with progress is not a limitation');
  assert.ok(s.evidenceLimitations.some(x => /Approved contracts are not recorded/u.test(x)));
  assert.ok(s.evidenceLimitations.some(x => /Per-choice selection reasons were not recorded/u.test(x)));
});

test('approved contracts from the bound operator file list the contracts that never ran; a different file is refused', t => {
  const f = fixture(t);
  const s = readInvestigationSections(f.ledger, MISSION, Number.MAX_SAFE_INTEGER, { reviewedContractsRaw: Buffer.from(f.raw) });
  assert.equal(s.contractExploration.approved.source, 'reviewed-contracts-file');
  assert.deepEqual(s.contractExploration.approved.neverRun, ['beta-contract', 'gamma-contract']);
  assert.deepEqual(s.coverage.contract.map(r => [r.contractId, r.approved, r.planned]),
    [['alpha-contract', true, 19], ['beta-contract', true, 0], ['gamma-contract', true, 0]]);
  assert.ok(!s.contractExploration.evidenceLimitations.some(x => /Approved contracts are not recorded/u.test(x)));
  assert.throws(() => readInvestigationSections(f.ledger, MISSION, Number.MAX_SAFE_INTEGER,
    { reviewedContractsRaw: Buffer.from(reviewedFile(['alpha-contract'])) }), /Reviewed contracts do not match this mission\./u);
});

test('missions that record approved contracts and selections need no operator file and report selection modes', t => {
  const f = fixture(t, { contractsEvent: true, selection: true });
  const s = readInvestigationSections(f.ledger, MISSION, Number.MAX_SAFE_INTEGER).contractExploration;
  assert.equal(s.approved.source, 'ledger'); assert.deepEqual(s.approved.neverRun, ['beta-contract', 'gamma-contract']);
  assert.equal(s.selection.recorded, 19); assert.deepEqual(s.selection.byMode, { ranked: 19 });
  assert.ok(!s.evidenceLimitations.some(x => /selection reasons|Approved contracts/u.test(x)));
});

test('the rendered sections state outcomes and the corrected stop reason, never the status count as violations', t => {
  const f = fixture(t);
  const sections = readInvestigationSections(f.ledger, MISSION, Number.MAX_SAFE_INTEGER, { reviewedContractsRaw: Buffer.from(f.raw) });
  const html = renderInvestigationSectionsHtml(sections, { overviewRecorded: false });
  for (const text of ['container-budget-exhausted', 'corrected from durable counts', 'held=13, ambiguous=6, violated=0, infra=0',
    'beta-contract', 'gamma-contract', 'Contract-exploration experiments are counted separately', 'Automated container reconciliation',
    'the ledger does not record why that attempt ended', 'Per-choice selection reasons were not recorded']) assert.ok(html.includes(text), text);
  assert.ok(!html.includes('violated=6'));
});

test('contract experiment task completions are not Omega discovery adjudications in the overview', t => {
  const f = fixture(t);
  assert.equal(readMorningVerdict(f.ledger, MISSION).discovery.recorded, false);
});

test('an edition rendered with the operator file verifies with it and fails closed without it', t => {
  const f = fixture(t);
  const dir = join(f.root, 'edition');
  writeInvestigatorEdition(f.ledger, MISSION, dir, { generatedAtUtc: '2026-12-20T00:00:00Z', reviewedContractsPath: f.reviewedPath });
  const ok = verifyInvestigatorEdition(f.ledger, MISSION, dir, { reviewedContractsPath: f.reviewedPath });
  assert.equal(ok.ok, true); assert.equal(ok.reproduction, 'reproduced'); assert.equal(ok.integrity, 'intact');
  const without = verifyInvestigatorEdition(f.ledger, MISSION, dir);
  assert.equal(without.ok, false); assert.deepEqual(without.mismatches, ['reviewed-contracts-not-reverifiable']);
  assert.equal(without.integrity, 'intact');
  assert.match(readFileSync(join(dir, 'investigation-sections.json'), 'utf8'), /"neverRun": \[\s*"beta-contract"/u);
  assert.throws(() => writeInvestigatorEdition(f.ledger, MISSION, join(f.root, 'rel'),
    { generatedAtUtc: '2026-12-20T00:00:00Z', reviewedContractsPath: 'reviewed.json' }), /Invalid edition arguments/u);
});

test('a count-based stop label the durable counts do not support is reported as stopped, never echoed', t => {
  const f = fixture(t, { maxContainers: 64 });
  const stop = readInvestigationSections(f.ledger, MISSION, Number.MAX_SAFE_INTEGER).contractExploration.stop!;
  assert.equal(stop.recordedLabel, 'max-experiments'); assert.equal(stop.derivedReason, 'stopped'); assert.equal(stop.labelCorrected, true);
});

test('a policy-2 mission reports its selection policy and the documented examples that could not run', t => {
  const f = fixture(t, { contractsEvent: true, policy2: true });
  const sections = readInvestigationSections(f.ledger, MISSION, Number.MAX_SAFE_INTEGER);
  assert.equal(sections.contractExploration.selectionPolicy, 2);
  assert.deepEqual(sections.contractExploration.examplesNotRun,
    [{ contractId: 'beta-contract', documented: 1, executed: 0 }, { contractId: 'gamma-contract', documented: 2, executed: 0 }]);
  const html = renderInvestigationSectionsHtml(sections, { overviewRecorded: false });
  assert.ok(html.includes('beta-contract 1 of 1, gamma-contract 2 of 2'));
  assert.ok(html.includes('not exhaustive semantic coverage'));
  // A ledger without a bound policy (every mission before policy 2) renders without either field: historical editions reproduce.
  const legacy = readInvestigationSections(fixture(t).ledger, MISSION, Number.MAX_SAFE_INTEGER).contractExploration;
  assert.ok(!('selectionPolicy' in legacy) && !('examplesNotRun' in legacy));
});
