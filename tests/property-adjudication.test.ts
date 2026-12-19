import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  adjudicatePropertyInstance,
  loadPropertyApproval,
  parsePropertyApproval,
  type PropertyApproval,
} from '../src/m3/property-adjudication.js';
import { enumerateInstances } from '../src/m3/property-generator.js';
import { runSimulatedBlackBoxExperiment } from '../src/m3/black-box-runner.js';
import { catalogueDigest, findProperty, propertyDefinitionDigest } from '../src/m3/property-oracle.js';
import { discoveryOutcome } from '../src/m3/adjudication.js';
import type { Invariant } from '../src/m3/contracts.js';

const SHA = 'a'.repeat(40);
const oracle: Invariant = {
  id: 'inv-unconditional-trigger-enters-dest', statement: 'An unconditional trigger enters its destination.',
  component: 'm3', sourceType: 'doc', sourceRef: 'test-doc', applicableSha: SHA,
  status: 'approved', rationale: 'Approved invariant.',
};
const instance = [...enumerateInstances('P-I1-unconditional-enters-dest', 5, 500)]
  .find(candidate => candidate.spec.states.length >= 3);
assert.ok(instance);
const approvalFor = (ids: readonly string[], overrides: Record<string, unknown> = {}) => parsePropertyApproval(JSON.stringify({
  schemaVersion: 2, baselineSha: SHA, catalogueSha256: catalogueDigest(), approvedBy: 'operator', approvedUtc: '2026-12-19T16:00:00Z',
  approvedProperties: ids.map(id => {
    const def = findProperty(id);
    assert.ok(def);
    return { id, definitionSha256: propertyDefinitionDigest(def) };
  }), ...overrides,
}));
const approval = approvalFor([instance.propertyId]);
const run = (i: 0 | 1, fault?: 'wrong-destination' | 'infra-error', runIndex: 0 | 1 = i) =>
  runSimulatedBlackBoxExperiment(instance.spec, {
    targetSha: SHA, seed: 10 + i, runIndex, ...(fault ? { fault } : {}),
  });
const adjudicate = (
  runs: readonly [ReturnType<typeof run>, ReturnType<typeof run>],
  overrides: Partial<Parameters<typeof adjudicatePropertyInstance>[0]> = {},
) => adjudicatePropertyInstance({ instance, component: 'm3', oracle, approval, baselineSha: SHA, evidenceMode: 'fixture', runs, ...overrides });

test('clean runs reject the hypothesis', () => {
  const finding = adjudicate([run(0), run(1)]);
  assert.equal(finding.classification, 'rejected');
  assert.equal(discoveryOutcome(finding), 'hypothesis-rejected');
});

test('simulated violations confirm only as fixture evidence', () => {
  const runs = [run(0, 'wrong-destination'), run(1, 'wrong-destination')] as const;
  const finding = adjudicate(runs);
  assert.equal(finding.classification, 'verified');
  assert.equal(discoveryOutcome(finding), 'confirmed');
  const production = adjudicate(runs, { evidenceMode: 'production' });
  assert.equal(production.observed, 'invalid-evidence=simulated-run');
  assert.equal(discoveryOutcome(production), 'infrastructure');
});

test('approval binds property, baseline, catalogue and definition', () => {
  const wrongDigest = parsePropertyApproval(JSON.stringify({
    schemaVersion: 2, baselineSha: SHA, catalogueSha256: catalogueDigest(), approvedBy: 'operator', approvedUtc: '2026-12-19T16:00:00Z',
    approvedProperties: [{ id: instance.propertyId, definitionSha256: '0'.repeat(64) }],
  }));
  const cases: (PropertyApproval | null)[] = [null, approvalFor(['P-I2-false-condition-halts']),
    approvalFor([instance.propertyId], { catalogueSha256: '0'.repeat(64) }), wrongDigest,
    approvalFor([instance.propertyId], { baselineSha: 'b'.repeat(40) }), approvalFor(['M1-renaming-invariance'])];
  for (const item of cases) {
    const candidate = item === cases[5] ? { ...instance, propertyId: 'M1-renaming-invariance' } as never : instance;
    const finding = adjudicatePropertyInstance({ instance: candidate, component: 'm3', oracle, approval: item, baselineSha: SHA, evidenceMode: 'fixture', runs: [run(0, 'wrong-destination'), run(1, 'wrong-destination')] });
    assert.equal(finding.classification, 'ambiguity');
    assert.equal(finding.observed, 'property-status=unapproved');
    assert.equal(discoveryOutcome(finding), 'ambiguity');
  }
});

test('derived oracle checks, not generated checks, determine findings', () => {
  const altered = { ...instance, checks: [{ field: 'state', expectedValue: 'nowhere' }] } as typeof instance;
  const finding = adjudicate([run(0), run(1)], { instance: altered });
  assert.equal(finding.classification, 'rejected');
  assert.equal(discoveryOutcome(finding), 'hypothesis-rejected');
});

test('missing and mismatched observations are invalid evidence', () => {
  const clean = run(1);
  const missing = adjudicate([run(0), { ...clean, observations: [] }]);
  assert.equal(missing.observed, 'invalid-evidence=missing-observation');
  assert.equal(discoveryOutcome(missing), 'infrastructure');
  const observations = clean.observations.map((obs, i) => i === instance.opIndex ? { ...obs, model: 'wrong' } : obs);
  const mismatch = adjudicate([run(0), { ...clean, observations }]);
  assert.equal(mismatch.observed, 'invalid-evidence=observation-mismatch');
  assert.equal(discoveryOutcome(mismatch), 'infrastructure');
});

test('receipts prove exact experiments and independent runs', () => {
  const badId = adjudicate([run(0), { ...run(1), id: 'f'.repeat(64) }]);
  assert.equal(badId.observed, 'invalid-evidence=receipt-mismatch');
  assert.equal(discoveryOutcome(badId), 'infrastructure');
  const repeated = adjudicate([run(0), run(0, undefined, 0)]);
  assert.ok(repeated.observed.startsWith('invalid-evidence='));
  assert.equal(discoveryOutcome(repeated), 'infrastructure');
  const badRunner = adjudicate([{ ...run(0), runnerVersion: 'other' }, { ...run(1), runnerVersion: 'other' }]);
  assert.equal(badRunner.observed, 'invalid-evidence=runner-version');
  assert.equal(discoveryOutcome(badRunner), 'infrastructure');
});

test('target and runner infrastructure failures reject evidence', () => {
  const target = adjudicate([run(0), { ...run(1), targetSha: 'c'.repeat(40) }]);
  assert.equal(target.observed, 'target-sha-mismatch');
  assert.equal(discoveryOutcome(target), 'infrastructure');
  const infra = adjudicate([run(0, 'infra-error'), run(1)]);
  assert.equal(infra.classification, 'rejected');
  assert.equal(discoveryOutcome(infra), 'infrastructure');
});

test('unmet derived preconditions remain ambiguous', () => {
  assert.ok(instance.opIndex >= 1);
  const operations = [...instance.spec.operations];
  operations[0] = { ...operations[0]!, enqueueTrigger: 'ev' } as typeof operations[number];
  const altered = { ...instance, spec: { ...instance.spec, operations } };
  const finding = adjudicate([run(0), run(1)], { instance: altered });
  assert.equal(finding.classification, 'ambiguity');
  assert.equal(finding.observed, 'preconditions-not-met');
  assert.equal(discoveryOutcome(finding), 'ambiguity');
});

test('approval parsing rejects invalid schemas', () => {
  const base = { schemaVersion: 2, baselineSha: SHA, catalogueSha256: catalogueDigest(), approvedBy: 'operator', approvedUtc: '2026-12-19T16:00:00Z', approvedProperties: [{ id: instance.propertyId, definitionSha256: propertyDefinitionDigest(findProperty(instance.propertyId)!) }] };
  const invalid = [{ ...base, schemaVersion: 1 }, { ...base, extra: true }, { ...base, approvedBy: 'claude' }, { ...base, approvedProperties: [] },
    { ...base, approvedProperties: [base.approvedProperties[0], base.approvedProperties[0]] }, { ...base, approvedProperties: [{ id: instance.propertyId, definitionSha256: 'xyz' }] },
    { ...base, approvedUtc: 'yesterday' }];
  for (const value of invalid) assert.throws(() => parsePropertyApproval(JSON.stringify(value)), /Invalid property approval/);
  assert.throws(() => parsePropertyApproval('{'), /Invalid property approval/);
});

test('approval storage enforces operator-owned trusted files', t => {
  const root = mkdtempSync(join(tmpdir(), 'property-approval-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const operator = join(root, 'operator'); mkdirSync(operator);
  const text = JSON.stringify({ schemaVersion: 2, baselineSha: SHA, catalogueSha256: catalogueDigest(), approvedBy: 'operator', approvedUtc: '2026-12-19T16:00:00Z', approvedProperties: [{ id: instance.propertyId, definitionSha256: propertyDefinitionDigest(findProperty(instance.propertyId)!) }] });
  const valid = join(operator, 'approval.json'); writeFileSync(valid, text, { mode: 0o600 });
  const loaded = loadPropertyApproval(valid, operator);
  assert.equal(loaded.fileSha256, createHash('sha256').update(text).digest('hex'));
  const writable = join(operator, 'writable.json'); writeFileSync(writable, text); chmodSync(writable, 0o666);
  assert.throws(() => loadPropertyApproval(writable, operator), /Untrusted property approval storage/);
  const link = join(operator, 'link.json'); symlinkSync(valid, link);
  assert.throws(() => loadPropertyApproval(link, operator), /Untrusted property approval storage/);
  const outside = join(root, 'outside.json'); writeFileSync(outside, text, { mode: 0o600 });
  assert.throws(() => loadPropertyApproval(outside, operator), /Untrusted property approval storage/);
});
