import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  adjudicatePropertyInstance,
  parsePropertyApproval,
} from '../src/m3/property-adjudication.js';
import { enumerateInstances } from '../src/m3/property-generator.js';
import { runSimulatedBlackBoxExperiment } from '../src/m3/black-box-runner.js';
import { discoveryOutcome } from '../src/m3/adjudication.js';
import type { Invariant } from '../src/m3/contracts.js';

const SHA = 'a'.repeat(40);
const oracle: Invariant = {
  id: 'inv-unconditional-trigger-enters-dest',
  statement: 'An unconditional trigger enters its destination.',
  component: 'm3',
  sourceType: 'doc',
  sourceRef: 'test-doc',
  applicableSha: SHA,
  status: 'approved',
  rationale: 'Approved invariant.',
};
const instance = [...enumerateInstances('P-I1-unconditional-enters-dest', 5, 500)]
  .find(candidate => candidate.spec.states.length >= 3);
assert.ok(instance);
const approval = parsePropertyApproval(JSON.stringify({
  schemaVersion: 1,
  baselineSha: SHA,
  approvedBy: 'operator',
  approvedUtc: '2026-12-19T16:00:00Z',
  approvedPropertyIds: ['P-I1-unconditional-enters-dest'],
}));
const run = (fault?: 'wrong-destination' | 'infra-error') =>
  runSimulatedBlackBoxExperiment(instance.spec, {
    targetSha: SHA,
    seed: 1,
    ...(fault ? { fault } : {}),
  });
const adjudicate = (
  runs: readonly [ReturnType<typeof run>, ReturnType<typeof run>],
  overrides: Partial<Parameters<typeof adjudicatePropertyInstance>[0]> = {},
) => adjudicatePropertyInstance({
  instance,
  component: 'm3',
  oracle,
  approval,
  baselineSha: SHA,
  runs,
  ...overrides,
});

test('approved invariant holding is a rejected hypothesis', () => {
  const finding = adjudicate([run(), run()]);
  assert.equal(finding.classification, 'rejected');
  assert.equal(discoveryOutcome(finding), 'hypothesis-rejected');
});

test('reproduced violation is verified only for an approved property', () => {
  const runs = [run('wrong-destination'), run('wrong-destination')] as const;
  const finding = adjudicate(runs);
  assert.equal(finding.classification, 'verified');
  assert.equal(discoveryOutcome(finding), 'confirmed');
  const unapproved = adjudicate(runs, { approval: null });
  assert.equal(unapproved.classification, 'ambiguity');
  assert.equal(unapproved.observed, 'property-status=unapproved');
  assert.equal(adjudicate(runs, {
    approval: { baselineSha: SHA, approvedPropertyIds: new Set(['P-I2-false-condition-halts']) },
  }).classification, 'ambiguity');
  assert.equal(adjudicate(runs, {
    approval: { baselineSha: 'b'.repeat(40), approvedPropertyIds: new Set([instance.propertyId]) },
  }).classification, 'ambiguity');
});

test('non-authoritative oracle cannot confirm', () => {
  const runs = [run('wrong-destination'), run('wrong-destination')] as const;
  const candidate = adjudicate(runs, { oracle: { ...oracle, status: 'candidate' } });
  assert.equal(candidate.classification, 'ambiguity');
  assert.equal(candidate.observed, 'oracle-status=candidate');
  assert.equal(adjudicate(runs, { oracle: undefined }).observed, 'oracle-status=missing');
});

test('infrastructure and sha mismatch prove nothing', () => {
  const infra = adjudicate([run('infra-error'), run()]);
  assert.equal(infra.classification, 'rejected');
  assert.equal(discoveryOutcome(infra), 'infrastructure');
  const mismatch = run();
  const targetMismatch = { ...mismatch, targetSha: 'c'.repeat(40) };
  const finding = adjudicate([mismatch, targetMismatch]);
  assert.equal(finding.observed, 'target-sha-mismatch');
  assert.equal(discoveryOutcome(finding), 'infrastructure');
});

test('flaky outcome is suspected', () => {
  const finding = adjudicate([run('wrong-destination'), run()]);
  assert.equal(finding.classification, 'suspected');
});

test('approval parsing is strict', () => {
  const base = {
    schemaVersion: 1,
    baselineSha: SHA,
    approvedBy: 'operator',
    approvedUtc: '2026-12-19T16:00:00Z',
    approvedPropertyIds: ['P-I1-unconditional-enters-dest'],
  };
  const invalid = [
    { ...base, extra: true },
    { ...base, approvedBy: 'claude' },
    { ...base, approvedPropertyIds: [] },
    { ...base, approvedPropertyIds: ['P-I1-unconditional-enters-dest', 'P-I1-unconditional-enters-dest'] },
    { ...base, approvedUtc: 'yesterday' },
  ];
  for (const raw of invalid) {
    assert.throws(() => parsePropertyApproval(JSON.stringify(raw)), /Invalid property approval/);
  }
});
