// Shared fixture for behavioural repair tests (not a test file itself).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
  REPAIR_PLANNED_EVENT, REPAIR_VERDICT_EVENT, type BehavioralRepairInput, type BehavioralRepairPorts, type PytestOutcome,
} from '../src/m3/behavioral-repair.js';

// Fixture evidence only: the "defect" is the simulator's guard-inversion fault, standing in for an image whose core.py says BUG.
const PROPERTY = 'P-N2-failed-condition-falls-through';
export const approvalOf = (id: string) => parsePropertyApproval(JSON.stringify({ schemaVersion: 2, baselineSha: PROPERTY_BASELINE_SHA,
  catalogueSha256: catalogueDigest(), approvedBy: 'operator', approvedUtc: '2026-12-19T20:00:00Z',
  approvedProperties: [{ id, definitionSha256: propertyDefinitionDigest(findProperty(id)!) }] }));
const approval = approvalOf(PROPERTY);
const oracle = approvedPropertyOracles(approval, 'c'.repeat(64), { kind: 'upstream' })[0]!;
const file = (path: string, text: string) => ({ path, mode: 0o644 as const, size: Buffer.byteLength(text),
  readBytes: () => Buffer.from(text) });
const baselineSnapshot: CapturedSnapshot = Object.freeze({ treeDigest: 'b'.repeat(64),
  files: Object.freeze([file('tests/test_core.py', 'T'), file('transitions/core.py', 'BUG')]) });
type Pair = readonly [ReturnType<typeof runSimulatedBlackBoxExperiment>, ReturnType<typeof runSimulatedBlackBoxExperiment>];
export const simulate = (imageId: string, instance: PropertyInstance, seeds: readonly [number, number]): Pair => {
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
/** Pytest evidence by exact test identity: digests of the sorted passed, skipped and failed node IDs. */
export const suiteOf = (passed: readonly string[], skipped: readonly string[], failed: readonly string[] = []): PytestOutcome => ({
  passed: passed.length, failed: failed.length, skipped: skipped.length,
  passedSha256: createHash('sha256').update([...passed].sort().join('\n')).digest('hex'),
  skippedSha256: createHash('sha256').update([...skipped].sort().join('\n')).digest('hex'),
  failedSha256: createHash('sha256').update([...failed].sort().join('\n')).digest('hex') });
export const CLEAN_SUITE = suiteOf(['t.py::a', 't.py::b'], ['t.py::s']);
export const signal = () => new AbortController().signal;

export async function fixture() {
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
  let pytest: PytestOutcome = CLEAN_SUITE;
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
    baselinePytest: CLEAN_SUITE, evidenceMode: 'fixture', scratch, editable: ['transitions/core.py'], contractPaths: ['README.md'],
    regression: [...enumerateInstances(PROPERTY, 7, 300)].slice(0, 8), seeds: [11, 12] };
  return { input, ports, calls,
    setBlue: (edit: typeof blueEdit) => { blueEdit = edit; },
    setPytest: (outcome: PytestOutcome) => { pytest = outcome; },
    kinds: () => [...eventsOfKinds(store, id, [REPAIR_PLANNED_EVENT, REPAIR_VERDICT_EVENT])].map(e => e.kind),
    close: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}
