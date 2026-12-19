import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PROPERTY_BASELINE_SHA } from '../src/m3/property-catalogue.js';
import { approvedPropertyOracles, PYTRANSITIONS_V1_TARGET } from '../src/m3/property-approval.js';
import { catalogueDigest, findProperty, propertyDefinitionDigest } from '../src/m3/property-oracle.js';
import { parsePropertyApproval, type ApprovalTarget, type PropertyApproval } from '../src/m3/property-adjudication.js';
import { isAuthoritativeOracle } from '../src/m3/contracts.js';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LedgerStore, eventsOfKinds } from '../src/ledger/store.js';
import { scannerBaselineSha } from '../src/contracts/baseline-pins.js';
import { EXPLORATION_ADJUDICATED_EVENT, explorationSource } from '../src/m3/exploration-tasks.js';
import { runSimulatedBlackBoxExperiment } from '../src/m3/black-box-runner.js';
import type { PropertyInstance } from '../src/m3/property-generator.js';
import type { ScheduledMissionTask } from '../src/adapters/omega.js';

const approvalFor = (entries: readonly { id: string; definitionSha256: string }[], overrides: Record<string, unknown> = {}) =>
  parsePropertyApproval(JSON.stringify({ schemaVersion: 2, baselineSha: PROPERTY_BASELINE_SHA, catalogueSha256: catalogueDigest(),
    approvedBy: 'operator', approvedUtc: '2026-12-19T20:00:00Z', approvedProperties: entries, ...overrides }));
const entry = (id: string, digest = propertyDefinitionDigest(findProperty(id)!)) => ({ id, definitionSha256: digest });

test('schema 4 binds repository identity and legacy upstream compatibility is exact', () => {
  const properties = [entry('P-N1-first-match-wins')];
  const target = PYTRANSITIONS_V1_TARGET;
  const asSchema4 = (targetValue: unknown = target, extra: Record<string, unknown> = {}) => approvalFor(properties, {
    schemaVersion: 4, target: targetValue, ...extra,
  });
  const schema2 = approvalFor(properties);
  const schema4 = asSchema4();
  assert.deepEqual(approvedPropertyOracles(schema4, 'a'.repeat(64), target).map(value => value.id),
    approvedPropertyOracles(schema2, 'a'.repeat(64), target).map(value => value.id));
  assert.deepEqual(parsePropertyApproval(JSON.stringify({ schemaVersion: 2, baselineSha: PROPERTY_BASELINE_SHA,
    catalogueSha256: catalogueDigest(), approvedBy: 'operator', approvedUtc: '2026-12-19T20:00:00Z',
    approvedProperties: properties })).target, { kind: 'upstream' });

  const seeded = { kind: 'seeded-benchmark', benchmarkId: 'sd-001', treeSha256: 'd'.repeat(64), seedSha256: 'e'.repeat(64) } as const;
  const benchmark = approvalFor(properties, { schemaVersion: 3, target: { ...seeded, derivedFromSha: PROPERTY_BASELINE_SHA } });
  const refused: (readonly [PropertyApproval, ApprovalTarget])[] = [
    [schema4, { kind: 'upstream' }], [schema4, seeded], [benchmark, target],
    ...([['repository', 'other/repo'], ['commitSha', 'b'.repeat(40)], ['treeSha256', 'e'.repeat(64)],
      ['adapterId', 'other-adapter'], ['adapterVersion', '2']] as const).map(([key, value]) =>
      [schema4, { ...target, [key]: value }] as readonly [PropertyApproval, ApprovalTarget]),
  ];
  for (const [approval, requested] of refused) {
    assert.throws(() => approvedPropertyOracles(approval, 'a'.repeat(64), requested), /does not bind this target/u);
  }
  assert.equal(approvedPropertyOracles(schema2, 'a'.repeat(64), { kind: 'upstream' }).length, 1);
  assert.equal(approvedPropertyOracles(schema2, 'a'.repeat(64), target).length, 1);
  for (const [key, value] of [['repository', 'other/repo'], ['commitSha', 'b'.repeat(40)], ['treeSha256', 'e'.repeat(64)],
    ['adapterId', 'other-adapter'], ['adapterVersion', '2']] as const) {
    assert.throws(() => approvedPropertyOracles(schema2, 'a'.repeat(64), { ...target, [key]: value }), /does not bind this target/u);
  }
  for (const invalid of [
    { ...target, commitSha: 'b'.repeat(40) },
    { ...target, treeSha256: 'F'.repeat(64) },
    (() => { const { adapterVersion: _version, ...missing } = target; return missing; })(),
    { ...target, extra: true },
    { ...target, repository: 'transitions' },
  ]) assert.throws(() => asSchema4(invalid), /Invalid property approval/u);

  const schema3 = parsePropertyApproval(JSON.stringify({ schemaVersion: 3, baselineSha: PROPERTY_BASELINE_SHA,
    catalogueSha256: catalogueDigest(), approvedBy: 'operator', approvedUtc: '2026-12-19T20:00:00Z',
    approvedProperties: properties, target: { ...seeded, derivedFromSha: PROPERTY_BASELINE_SHA } }));
  assert.deepEqual(schema3.target, seeded);
});

test('approved definitions establish authoritative oracle invariants', () => {
  const sha = 'a'.repeat(64);
  const oracles = approvedPropertyOracles(approvalFor([entry('P-I1-unconditional-enters-dest'), entry('P-N1-first-match-wins')]), sha,
    { kind: 'upstream' });
  assert.deepEqual(oracles.map(oracle => oracle.id), ['inv-unconditional-trigger-enters-dest', 'inv-first-match-wins']);
  assert.ok(oracles.every(oracle => isAuthoritativeOracle(oracle, PROPERTY_BASELINE_SHA) && oracle.rationale.includes(sha)));
});

test('invalid approval bindings fail closed', () => {
  const cases = [
    approvalFor([entry('P-I1-unconditional-enters-dest')], { catalogueSha256: '0'.repeat(64) }),
    approvalFor([entry('P-I1-unconditional-enters-dest', '0'.repeat(64))]),
    approvalFor([{ id: 'unknown', definitionSha256: '0'.repeat(64) }]),
    approvalFor([entry('M1-renaming-invariance')]),
    approvalFor([entry('M3-model-isolation-shared-machine')]),
    approvalFor([entry('P-I1-unconditional-enters-dest')], { baselineSha: 'b'.repeat(40) }),
  ];
  for (const approval of cases) {
    assert.throws(() => approvedPropertyOracles(approval, 'a'.repeat(64), { kind: 'upstream' }),
      /Property approval does not bind the current catalogue/u);
  }
});


// Exploration integration: an approval makes adjudications authoritative, and persisted authoritative evidence is re-derived.
function exploration(fault: 'wrong-destination' | undefined) {
  const dir = mkdtempSync(join(tmpdir(), 'property-approval-'));
  chmodSync(dir, 0o700);
  const store = new LedgerStore(join(dir, 'm.sqlite'));
  const id = 'pa-001';
  store.createMission({ id, configSha256: 'a'.repeat(64), baselineSha: scannerBaselineSha,
    deadlineUtc: new Date(Date.now() + 6 * 3_600_000).toISOString() });
  store.appendEvent(id, store.getMission(id)!.seq, 'test.baselined', '{}', { state: 'BASELINED', checkpoint: null });
  const approval = approvalFor([entry('P-I1-unconditional-enters-dest')]);
  const oracles = approvedPropertyOracles(approval, 'c'.repeat(64), { kind: 'upstream' });
  const source = (withApproval = true) => explorationSource({ store, missionId: id, baselineSha: scannerBaselineSha,
    origin: 'simulated', planner: { propertyIds: ['P-I1-unconditional-enters-dest'], seed: 1, exhaustAfter: 200 },
    approval: withApproval ? approval : null, oracles: withApproval ? oracles : [], evidenceMode: 'fixture',
    runPair: async (instance: PropertyInstance, seeds) => [0, 1].map(runIndex => runSimulatedBlackBoxExperiment(instance.spec,
      { targetSha: scannerBaselineSha, seed: seeds[runIndex as 0 | 1], runIndex, ...(fault ? { fault } : {}) })) as never });
  const adjudications = () => [...eventsOfKinds(store, id, [EXPLORATION_ADJUDICATED_EVENT])]
    .map(event => JSON.parse(event.payload ?? 'null') as Record<string, unknown>);
  return { store, id, source, adjudications, close: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}
async function runAll(tasks: readonly ScheduledMissionTask[]) {
  for (const task of tasks) assert.deepEqual(await task.execute!({} as never), { status: 'completed' });
}

test('an approved property that holds is rejected as a hypothesis, not left ambiguous', async () => {
  const f = exploration(undefined);
  try {
    await runAll(f.source().refill(4));
    const classes = f.adjudications().map(payload => payload.classification);
    assert.equal(classes.length, 4);
    assert.ok(classes.every(value => value === 'rejected'), JSON.stringify(classes));
  } finally { f.close(); }
});

test('authoritative findings are re-derived on recovery; tampered or unbound evidence is refused', async () => {
  const f = exploration('wrong-destination');
  try {
    const first = f.source();
    await runAll(first.refill(6));
    const authoritative = first.authoritativeFindings();
    assert.ok(authoritative.length > 0, 'the injected wrong-destination fault must produce authoritative findings');
    assert.ok(authoritative.every(item => item.finding.classification === 'verified' || item.finding.classification === 'suspected'));
    // Genuine persisted evidence is re-derived and returned identically after a restart.
    assert.deepEqual(f.source().authoritativeFindings().map(item => item.finding.id), authoritative.map(item => item.finding.id));
    // The same evidence without the approval no longer derives the same finding: recovery refuses it.
    assert.throws(() => f.source(false), /Invalid persisted exploration adjudication/u);
    // A forged authoritative adjudication for an instance that was never planned is refused.
    const genuine = f.adjudications().find(payload => payload.classification === 'verified' || payload.classification === 'suspected')!;
    f.store.appendEvent(f.id, f.store.getMission(f.id)!.seq, EXPLORATION_ADJUDICATED_EVENT, JSON.stringify({ ...genuine,
      semanticKey: 'f'.repeat(64) }), { state: 'BASELINED', checkpoint: null });
    assert.throws(() => f.source(), /Invalid persisted exploration adjudication/u);
  } finally { f.close(); }
});

test('authoritative evidence whose finding was rewritten in place is refused', async () => {
  const f = exploration('wrong-destination');
  try {
    await runAll(f.source().refill(6));
    const genuine = f.adjudications().find(payload => payload.classification === 'verified' || payload.classification === 'suspected')!;
    // Recreate the ledger with every event except the genuine adjudication, which is replaced by a tampered copy.
    const g = exploration('wrong-destination');
    try {
      const replay = g.source();
      const replayTasks = replay.refill(6);
      for (const task of replayTasks) {
        if (!task.id.includes((genuine.semanticKey as string).slice(0, 32))) await task.execute!({} as never);
      }
      g.store.appendEvent(g.id, g.store.getMission(g.id)!.seq, EXPLORATION_ADJUDICATED_EVENT, JSON.stringify({ ...genuine,
        finding: { ...(genuine.finding as Record<string, unknown>), observed: 'tampered' } }), { state: 'BASELINED', checkpoint: null });
      assert.throws(() => g.source(), /Invalid persisted exploration adjudication/u);
    } finally { g.close(); }
  } finally { f.close(); }
});

test('every persisted adjudication of an approved property is re-derived, so a forged downgrade cannot hide a violation', async () => {
  const f = exploration('wrong-destination');
  try {
    await runAll(f.source().refill(6));
    assert.ok(f.source().authoritativeFindings().length > 0); // genuine evidence recovers
    const genuine = f.adjudications().find(payload => payload.classification === 'verified')!;
    for (const forged of [
      { ...genuine, classification: 'rejected', finding: { ...(genuine.finding as Record<string, unknown>), classification: 'rejected' } },
      { ...genuine, classification: 'ambiguity', finding: { ...(genuine.finding as Record<string, unknown>), classification: 'ambiguity' } },
      // Simultaneous property-ID and classification downgrade: the payload claims an unapproved property, so a payload-trusting
      // recovery would treat the record as unauthoritative measurement and skip re-derivation. The planned property decides.
      { ...genuine, propertyId: 'P-I2-false-condition-halts', classification: 'rejected',
        finding: { ...(genuine.finding as Record<string, unknown>), classification: 'rejected' } },
      { ...genuine, propertyId: 'P-I2-false-condition-halts' },
    ] as Record<string, unknown>[]) {
      const g = exploration('wrong-destination');
      try {
        // Same deterministic plan; every instance except the genuine violation executes, then the forged downgrade is appended.
        for (const task of g.source().refill(6)) {
          if (!task.id.includes((genuine.semanticKey as string).slice(0, 32))) await task.execute!({} as never);
        }
        g.store.appendEvent(g.id, g.store.getMission(g.id)!.seq, EXPLORATION_ADJUDICATED_EVENT, JSON.stringify(forged),
          { state: 'BASELINED', checkpoint: null });
        assert.throws(() => g.source(), /Invalid persisted exploration adjudication/u, `${String(forged.propertyId)}/${String(forged.classification)}`);
      } finally { g.close(); }
    }
  } finally { f.close(); }
});

test('an approval authorizes exactly one target: upstream and seeded-benchmark approvals are not interchangeable', () => {
  const seeded = { kind: 'seeded-benchmark', benchmarkId: 'sd-001', derivedFromSha: PROPERTY_BASELINE_SHA,
    treeSha256: 'd'.repeat(64), seedSha256: 'e'.repeat(64) } as const;
  const target = { kind: 'seeded-benchmark', benchmarkId: 'sd-001', treeSha256: 'd'.repeat(64), seedSha256: 'e'.repeat(64) } as const;
  const benchmark = approvalFor([entry('P-N1-first-match-wins')], { schemaVersion: 3, target: seeded });
  const upstream = approvalFor([entry('P-N1-first-match-wins')]);
  // Each authorizes only its own target.
  assert.match(approvedPropertyOracles(benchmark, 'a'.repeat(64), target)[0]!.rationale, /SEEDED BENCHMARK sd-001 tree d{64} only/u);
  assert.equal(approvedPropertyOracles(upstream, 'a'.repeat(64), { kind: 'upstream' }).length, 1);
  assert.throws(() => approvedPropertyOracles(benchmark, 'a'.repeat(64), { kind: 'upstream' }), /does not bind this target/u);
  assert.throws(() => approvedPropertyOracles(upstream, 'a'.repeat(64), target), /does not bind this target/u);
  for (const other of [{ ...target, treeSha256: 'f'.repeat(64) }, { ...target, seedSha256: 'f'.repeat(64) },
    { ...target, benchmarkId: 'sd-002' }]) {
    assert.throws(() => approvedPropertyOracles(benchmark, 'a'.repeat(64), other), /does not bind this target/u);
  }
  // Malformed bindings are refused at parse time.
  for (const overrides of [
    { schemaVersion: 3, target: { ...seeded, derivedFromSha: 'b'.repeat(40) } },
    { schemaVersion: 3, target: { ...seeded, kind: 'upstream' } },
    { schemaVersion: 3, target: { ...seeded, treeSha256: 'not-a-digest' } },
    { schemaVersion: 3 },
    { schemaVersion: 2, target: seeded },
  ]) {
    assert.throws(() => approvalFor([entry('P-N1-first-match-wins')], overrides), /Invalid property approval/u);
  }
});
