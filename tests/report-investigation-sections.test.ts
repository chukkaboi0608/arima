import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LedgerStore } from '../src/ledger/store.js';
import { readInvestigationSections } from '../src/report/investigation-sections.js';
import type { Finding } from '../src/m3/contracts.js';

function finding(id: string, classification: string, observed: string): Finding {
  return { id, hypothesisIds: [], component: 'machine', baselineSha: 'b'.repeat(40), classification: classification as Finding['classification'],
    expected: 'state=A', observed, oracleRef: 'oracle', reproductionArtifacts: [], frequency: 2, severity: 'HIGH', rootCause: null,
    uncertainty: 'uncertain', duplicateOf: null };
}
function fixture(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'mv1i-sections-')); chmodSync(dir, 0o700);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'ledger.sqlite'); const store = new LedgerStore(path);
  store.createMission({ id: 'mv-1', configSha256: 'a'.repeat(64), baselineSha: 'b'.repeat(40), deadlineUtc: '2099-01-01T00:00:00Z' });
  function append(kind: string, payload: unknown): number {
    const mission = store.getMission('mv-1')!;
    return store.appendEvent('mv-1', mission.seq, kind, JSON.stringify(payload), { state: 'BASELINED', checkpoint: null });
  }
  return { path, store, append };
}
function property(id: string, semanticKey: string, classification = 'verified') {
  return { semanticKey, propertyId: id, turn: 1, attempt: 1, findingId: `f-${id}-${semanticKey}`, classification,
    exploratory: 'explored', observed: 'observed', finding: finding('f', classification, 'observed'), runs: [], runIds: ['r1', 'r2'], origin: 'live', utcMs: 1 };
}

test('seeded projection keeps defect, violation, run and property coverage counts distinct', t => {
  const f = fixture(t);
  f.append('benchmark.seeded', { benchmark: 'bench', seededDefect: true, upstream: false, seedSha256: 'c'.repeat(64) });
  f.append('m3.property-adjudicated', property('P-A', 'key-1'));
  f.append('m3.property-adjudicated', property('P-A', 'key-2'));
  f.append('m3.property-adjudicated', property('P-B', 'key-3', 'not-reproduced'));
  for (const [propertyId, kind] of [['P-A', 'planned'], ['P-A', 'exhausted'], ['P-A', 'planned'], ['P-B', 'planned']])
    f.append('m3.exploration-planned', { propertyId, kind, plannerDigest: 'd' });
  f.store.close();
  const result = readInvestigationSections(f.path, 'mv-1', Number.MAX_SAFE_INTEGER);
  assert.equal(result.findings.violationInstances, 2); assert.equal(result.findings.distinctBehaviourKeys, 2);
  assert.equal(result.findings.distinctDefects.value, 1); assert.match(result.findings.distinctDefects.basis, /seeded/u);
  assert.equal(result.findings.recordedRuns, 6); assert.deepEqual(result.coverage.property.map(row => [row.propertyId, row.planned, row.plannerExhausted]), [['P-A', 2, true], ['P-B', 1, false]]);
});

test('unknown defect grouping and cutoff are explicit; malformed payload is skipped', t => {
  const f = fixture(t); f.append('m3.property-adjudicated', property('P-A', 'a'));
  f.append('m3.property-adjudicated', '{');
  const cutoff = f.store.getMission('mv-1')!.seq;
  f.append('m3.property-adjudicated', property('P-B', 'b')); f.store.close();
  const result = readInvestigationSections(f.path, 'mv-1', cutoff);
  assert.equal(result.findings.adjudications, 1); assert.equal(result.findings.distinctDefects.value, null);
  assert.match(result.findings.distinctDefects.basis, /human/u);
  // The malformed payload (seq 2, inside the cutoff) is counted as unreadable, never guessed; the later event is beyond the cutoff.
  assert.equal(result.unreadable['m3.property-adjudicated'], 1);
});

test('repair author provenance, checks, contract coverage and discovery are projected', t => {
  const f = fixture(t); const checks = { baselineReproduced: true, candidateFixed: true, scope: true, integrity: true, pytest: true,
    regression: { total: 2, held: 2 }, challenge: { total: 2, held: 1 } };
  for (const author of ['benchmark-fixture-sd-001-seed-reversal', 'tirion:sess_x'])
    f.append('m3.repair-verdict', { findingId: author, attempt: 1, decision: 'blocked', reason: 'test', author, changedPaths: [], checks });
  f.append('contract.experiment-planned', { experimentId: 'e1', contractId: 'c-1' });
  f.append('contract.experiment-planned', { experimentId: 'e2', contractId: 'c-1' });
  f.append('contract.experiment-result', { experimentId: 'e1', status: 'held' });
  f.append('contract.experiment-exhausted', { contractId: 'c-1', behaviourKey: 'key' });
  f.append('discovery.batch-settled', { batchId: 'batch', outcome: 'complete', accepted: 1, rejected: ['a', 'b', 'c'], usage: { providerAttempts: 1 } });
  f.append('discovery.proposal', {}); f.append('discovery.proposal', {});
  f.store.close(); const result = readInvestigationSections(f.path, 'mv-1', Number.MAX_SAFE_INTEGER);
  assert.equal(result.repairs.verdicts[0]!.authorKind, 'deterministic-fixture'); assert.deepEqual(result.repairs.verdicts[0]!.checks, checks);
  assert.equal(result.repairs.verdicts[1]!.authorKind, 'recorded-author'); assert.deepEqual(result.coverage.contract[0],
    { kind: 'contract-based', contractId: 'c-1', planned: 2, examples: 2, variants: 0, executed: 1, outcomes: {},
      distinctBehaviourKeys: 0, approved: null, results: { held: 1 }, exhaustedBehaviourKeys: 1 });
  assert.equal(result.contractDiscovery.batches[0]!.rejected, 3); assert.equal(result.contractDiscovery.batches[0]!.requests, 1);
  assert.equal(result.contractDiscovery.proposalsRecorded, 2); assert.equal(result.contractDiscovery.approvals, 'not-recorded-in-ledger');
});

test('ledger free text is redacted in dossiers', t => {
  const f = fixture(t);
  // The dossier reads the authoritative finding's text, so the secret goes there.
  f.append('m3.property-adjudicated', { ...property('P-A', 'redact'), finding: finding('f', 'verified', 'token=abcdefghijk123456') }); // gitleaks:allow (synthetic redaction fixture, not a credential)
  f.store.close();
  const result = readInvestigationSections(f.path, 'mv-1', Number.MAX_SAFE_INTEGER);
  assert.equal(result.findings.dossiers[0]!.observed, '[REDACTED]');
});

test('manual restart drills are excluded and counted separately', t => {
  const f = fixture(t); f.append('mission.discovery-adjudicated', { taskId: 't', findingId: 'f', classification: 'verified',
    finding: finding('f', 'verified', 'observed'), runs: [], isManualRestartDrill: true }); f.store.close();
  const result = readInvestigationSections(f.path, 'mv-1', Number.MAX_SAFE_INTEGER);
  assert.equal(result.findings.adjudications, 0); assert.equal(result.unreadable['manual-restart-drill'], 1);
});

test('unrelated events never count as unreadable, recovery events form the timeline, and discovery uncertainty is visible', t => {
  const f = fixture(t);
  f.store.appendEvent('mv-1', f.store.getMission('mv-1')!.seq, 'mission.heartbeat', null, { state: 'BASELINED', checkpoint: null });
  f.append('mission.task-recovery', { taskId: 't' });
  f.append('discovery.batch-settled', { batchId: 'b', outcome: 'uncertain' });
  f.append('mission.discovery-image', { imageId: 'sha256:' + 'e'.repeat(64) });
  f.append('mission.property-approval', { fileSha256: 'f'.repeat(64) });
  f.append('m3.repair-planned', { findingId: 'x', attempt: 1, baselineImageId: 'img', baselineTree: 'tree', evidenceMode: 'production' });
  f.store.close();
  const result = readInvestigationSections(f.path, 'mv-1', Number.MAX_SAFE_INTEGER);
  assert.deepEqual(result.unreadable, {});
  assert.deepEqual(result.recoveryTimeline.map(row => row.kind), ['mission.task-recovery', 'discovery.batch-settled']);
  assert.deepEqual(result.provenance.discoveryImages, ['sha256:' + 'e'.repeat(64)]);
  assert.deepEqual(result.provenance.propertyApprovalSha256, ['f'.repeat(64)]);
  assert.equal(result.provenance.repairPlans[0]?.evidenceMode, 'production');
  assert.equal(result.contractDiscovery.batches[0]?.outcome, 'uncertain');
});

test('a dossier list beyond 200 is bounded and the remainder is counted, not dropped silently', t => {
  const f = fixture(t);
  for (let i = 0; i < 203; i++) f.append('m3.property-adjudicated', property('P-A', `k-${i}`));
  f.store.close();
  const result = readInvestigationSections(f.path, 'mv-1', Number.MAX_SAFE_INTEGER);
  assert.equal(result.findings.violationInstances, 203);
  assert.equal(result.findings.dossiers.length, 200);
  assert.equal(result.findings.dossiersOmitted, 3);
  assert.equal(result.findings.distinctBehaviourKeys, 203);
});
