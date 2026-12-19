import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LedgerStore, eventsOfKinds } from '../src/ledger/store.js';
import { scannerBaselineSha } from '../src/contracts/baseline-pins.js';
import type { CapturedSnapshot } from '../src/local/snapshot-baseline.js';
import { runSimulatedBlackBoxExperiment } from '../src/m3/black-box-runner.js';
import { semanticKey } from '../src/m3/exploration-planner.js';
import { explorationSource } from '../src/m3/exploration-tasks.js';
import { parsePropertyApproval } from '../src/m3/property-adjudication.js';
import { approvedPropertyOracles } from '../src/m3/property-approval.js';
import { PROPERTY_BASELINE_SHA } from '../src/m3/property-catalogue.js';
import { enumerateInstances, type PropertyInstance } from '../src/m3/property-generator.js';
import { catalogueDigest, findProperty, propertyDefinitionDigest } from '../src/m3/property-oracle.js';
import {
  LOCAL_PASS_REASON, REPAIR_PLANNED_EVENT, REPAIR_VERDICT_EVENT, repairBehavioralFinding,
  type BehavioralRepairInput, type BehavioralRepairPorts, type PytestOutcome,
} from '../src/m3/behavioral-repair.js';

// Fixture evidence only: the "defect" is the simulator's guard-inversion fault, standing in for an image whose core.py says BUG.
const PROPERTY = 'P-N2-failed-condition-falls-through';
const approvalOf = (id: string) => parsePropertyApproval(JSON.stringify({ schemaVersion: 2, baselineSha: PROPERTY_BASELINE_SHA,
  catalogueSha256: catalogueDigest(), approvedBy: 'operator', approvedUtc: '2026-12-19T20:00:00Z',
  approvedProperties: [{ id, definitionSha256: propertyDefinitionDigest(findProperty(id)!) }] }));
const approval = approvalOf(PROPERTY);
const oracle = approvedPropertyOracles(approval, 'c'.repeat(64))[0]!;
const file = (path: string, text: string) => ({ path, mode: 0o644 as const, size: Buffer.byteLength(text),
  readBytes: () => Buffer.from(text) });
const baselineSnapshot: CapturedSnapshot = Object.freeze({ treeDigest: 'b'.repeat(64),
  files: Object.freeze([file('tests/test_core.py', 'T'), file('transitions/core.py', 'BUG')]) });
type Pair = readonly [ReturnType<typeof runSimulatedBlackBoxExperiment>, ReturnType<typeof runSimulatedBlackBoxExperiment>];
const simulate = (imageId: string, instance: PropertyInstance, seeds: readonly [number, number]): Pair => {
  // The simulator's trace is a superset of the production runner's; project it onto the production vocabulary
  // (before:/after:) so the exact-trace oracle compares like with like.
  const run = (runIndex: 0 | 1) => {
    const result = runSimulatedBlackBoxExperiment(instance.spec, { targetSha: scannerBaselineSha,
      seed: seeds[runIndex], runIndex, ...(imageId.includes('BUG') ? { fault: 'guard-inversion' as const } : {}) });
    return { ...result, observations: result.observations.map(observation => ({ ...observation,
      trace: observation.trace.filter(entry => entry.startsWith('before:') || entry.startsWith('after:')) })) };
  };
  return [run(0), run(1)];
};
const signal = () => new AbortController().signal;

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'behavioral-repair-'));
  chmodSync(dir, 0o700);
  const scratch = join(dir, 'scratch');
  mkdirSync(scratch, { mode: 0o700 });
  const store = new LedgerStore(join(dir, 'm.sqlite'));
  const id = 'r-001';
  store.createMission({ id, configSha256: 'a'.repeat(64), baselineSha: scannerBaselineSha,
    deadlineUtc: new Date(Date.now() + 6 * 3_600_000).toISOString() });
  store.appendEvent(id, store.getMission(id)!.seq, 'test.baselined', '{}', { state: 'BASELINED', checkpoint: null });
  // A genuine verified finding from exploration of the approved property on the faulty runner.
  const executed: PropertyInstance[] = [];
  const source = explorationSource({ store, missionId: id, baselineSha: scannerBaselineSha, origin: 'simulated',
    planner: { propertyIds: [PROPERTY], seed: 1, exhaustAfter: 200 }, approval, oracles: [oracle], evidenceMode: 'fixture',
    runPair: async (instance, seeds) => { executed.push(instance); return simulate('img-BUG', instance, seeds); } });
  for (const task of source.refill(4)) await task.execute!({} as never);
  const found = source.authoritativeFindings().find(item => item.finding.classification === 'verified');
  assert.ok(found, 'the guard-inversion fault must produce a verified P-N2 finding');
  const instance = executed.find(candidate => semanticKey(candidate) === found.semanticKey);
  assert.ok(instance);
  const calls = { blue: 0, images: [] as string[], cleaned: [] as string[] };
  let pytest: PytestOutcome = { passed: 10, failed: 0, skipped: 1 };
  let blueEdit: (worktree: string) => void = worktree => writeFileSync(join(worktree, 'transitions/core.py'), 'FIXED');
  const ports: BehavioralRepairPorts = {
    blue: async ({ worktree }) => { calls.blue++; blueEdit(worktree); return { author: 'test-blue' }; },
    buildImage: async snapshot => {
      const imageId = `img-${snapshot.files.find(f => f.path === 'transitions/core.py')!.readBytes().toString('utf8')}`;
      calls.images.push(imageId);
      return { imageId, cleanup: async () => { calls.cleaned.push(imageId); } };
    },
    runPair: async (imageId, target, seeds) => simulate(imageId, target, seeds),
    pytest: async () => pytest,
  };
  const input: BehavioralRepairInput = { store, missionId: id, finding: found.finding, instance, approval, oracle,
    baselineSha: scannerBaselineSha, baseline: baselineSnapshot, baselineImageId: 'img-BUG',
    baselinePytest: { passed: 10, failed: 0, skipped: 1 }, scratch, editable: ['transitions/core.py'], contractPaths: ['README.md'],
    regression: [...enumerateInstances(PROPERTY, 7, 300)].slice(0, 5),
    challenge: [...enumerateInstances(PROPERTY, 99, 300)].slice(0, 5), seeds: [11, 12] };
  return { input, ports, calls,
    setBlue: (edit: typeof blueEdit) => { blueEdit = edit; },
    setPytest: (outcome: PytestOutcome) => { pytest = outcome; },
    kinds: () => [...eventsOfKinds(store, id, [REPAIR_PLANNED_EVENT, REPAIR_VERDICT_EVENT])].map(e => e.kind),
    close: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('a fixed candidate passes every local check and is held at the remote gate, never verified', async () => {
  const f = await fixture();
  try {
    const result = await repairBehavioralFinding(f.input, f.ports, signal());
    assert.equal(result.decision, 'blocked');
    assert.equal(result.reason, LOCAL_PASS_REASON);
    assert.deepEqual(result.checks, { baselineReproduced: true, candidateFixed: true, scope: true, integrity: true, pytest: true,
      regression: { total: 5, held: 5 }, challenge: { total: 5, held: 5 } });
    assert.deepEqual(result.changedPaths, ['transitions/core.py']);
    assert.equal(result.author, 'test-blue');
    assert.deepEqual(f.kinds(), [REPAIR_PLANNED_EVENT, REPAIR_VERDICT_EVENT]); // plan frozen before Blue, verdict after
    assert.deepEqual(f.calls.cleaned, f.calls.images); // every candidate image is cleaned up
    // A later call returns the recorded local pass and never re-runs Blue.
    assert.deepEqual(await repairBehavioralFinding(f.input, f.ports, signal()), result);
    assert.equal(f.calls.blue, 1);
  } finally { f.close(); }
});

test('suspected, foreign-baseline and unapproved findings never reach Blue and nothing is persisted', async () => {
  const f = await fixture();
  try {
    const inputs: BehavioralRepairInput[] = [
      { ...f.input, finding: { ...f.input.finding, classification: 'suspected' } },
      { ...f.input, finding: { ...f.input.finding, baselineSha: 'f'.repeat(40) } },
      { ...f.input, approval: approvalOf('P-N1-first-match-wins') },
    ];
    for (const input of inputs) assert.equal((await repairBehavioralFinding(input, f.ports, signal())).reason, 'finding-not-repairable');
    assert.equal(f.calls.blue, 0);
    assert.deepEqual(f.kinds(), []);
  } finally { f.close(); }
});

test('the Judge rejects protected edits, unfixed candidates, suite failures and new skips', async () => {
  const cases: readonly (readonly [string, (f: Awaited<ReturnType<typeof fixture>>) => void])[] = [
    ['protected-files-changed', f => f.setBlue(worktree => {
      writeFileSync(join(worktree, 'transitions/core.py'), 'FIXED');
      writeFileSync(join(worktree, 'tests/test_core.py'), 'weakened');
    })],
    ['not-fixed', f => f.setBlue(worktree => writeFileSync(join(worktree, 'transitions/core.py'), 'STILL-BUG'))],
    ['regression-suite', f => f.setPytest({ passed: 9, failed: 1, skipped: 1 })],
    ['regression-suite', f => f.setPytest({ passed: 10, failed: 0, skipped: 2 })],
  ];
  for (const [reason, arrange] of cases) {
    const f = await fixture();
    try {
      arrange(f);
      const result = await repairBehavioralFinding(f.input, f.ports, signal());
      assert.equal(result.decision, 'rejected', reason);
      assert.equal(result.reason, reason);
      assert.deepEqual(f.calls.cleaned, f.calls.images);
    } finally { f.close(); }
  }
});

test('a finding that does not reproduce on the baseline image is blocked before Blue runs', async () => {
  const f = await fixture();
  try {
    const result = await repairBehavioralFinding({ ...f.input, baselineImageId: 'img-CLEAN' }, f.ports, signal());
    assert.deepEqual([result.decision, result.reason], ['blocked', 'not-reproduced']);
    assert.equal(f.calls.blue, 0);
  } finally { f.close(); }
});

test('repair attempts are bounded, durable and bound to their frozen plan; an abort is not a verdict', async () => {
  const f = await fixture();
  try {
    f.setBlue(worktree => writeFileSync(join(worktree, 'transitions/core.py'), 'STILL-BUG'));
    const first = await repairBehavioralFinding(f.input, f.ports, signal());
    const second = await repairBehavioralFinding(f.input, f.ports, signal());
    assert.deepEqual([first.attempt, second.attempt], [1, 2]);
    f.setBlue(worktree => writeFileSync(join(worktree, 'transitions/core.py'), 'FIXED'));
    assert.deepEqual(await repairBehavioralFinding(f.input, f.ports, signal()), second); // budget spent: last verdict stands
    assert.equal(f.calls.blue, 2);
  } finally { f.close(); }
  const g = await fixture();
  try {
    const controller = new AbortController();
    g.setBlue(() => { controller.abort(); throw new Error('aborted'); });
    await assert.rejects(repairBehavioralFinding(g.input, g.ports, controller.signal));
    assert.deepEqual(g.kinds(), [REPAIR_PLANNED_EVENT]);
    await assert.rejects(repairBehavioralFinding({ ...g.input, regression: g.input.regression.slice(1) }, g.ports, signal()),
      /Repair plan differs from the recorded plan/u);
  } finally { g.close(); }
});
