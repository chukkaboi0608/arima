import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { runScheduledMissionWorkflow, type ScheduledMissionTask } from '../src/adapters/omega.js';
import { openMissionTaskJournal } from '../src/adapters/omega-durable.js';
import { LedgerStore, type MissionPins } from '../src/ledger/store.js';
import { DEFAULT_RESOURCE_LIMITS } from '../src/m4/scheduler.js';
import { createMission, missionConfig, runExplorationMission } from './omega-durable-scheduler-fixture.js';
import type { MissionConfig } from '../src/contracts/mission.js';

// Exploration completion semantics. A refill that offers nothing means one of two things:
//   waiting   - the source needs results of exploration tasks that are still outstanding;
//   exhausted - nothing is outstanding and the source still offers nothing.
// Only the second may close exploration. Reproduces g1-acceptance-r2, which ended at 8 of 20 experiments because an empty
// refill while one example was still queued closed exploration permanently.
function task(id: string, log: string[], status: 'completed' | 'uncertain' = 'completed'): ScheduledMissionTask {
  return { id, operationId: id, kind: 'discovery', requiresAi: false, deterministic: true, novel: true, estimatedDurationMs: 1000,
    priority: { impact: 1, evidenceConfidence: 2, novelty: 2, riskRelevance: 1, estimatedEffort: 1, repeatPenalty: 0, rationale: id },
    execute: async () => { log.push(id); return status === 'completed' ? { status } : { status, reason: 'test-uncertain' }; } };
}
async function mission(refill: (limit: number) => readonly ScheduledMissionTask[]) {
  const dir = mkdtempSync(join(tmpdir(), 'omega-waiting-')); chmodSync(dir, 0o700);
  try {
    createMission(dir);
    const config = missionConfig(dir) as MissionConfig;
    const store = new LedgerStore(join(dir, 'mission.sqlite'));
    const pins = store.getMission('omega-durable-001')! as unknown as MissionPins;
    const journal = await openMissionTaskJournal(join(dir, 'task.omega-journal.sqlite'));
    try {
      return await runScheduledMissionWorkflow(store, { id: pins.id, configSha256: pins.configSha256, baselineSha: pins.baselineSha,
        deadlineUtc: pins.deadlineUtc }, config, { origin: 'simulated', tasks: [], taskJournal: journal,
        resources: () => ({ activeExperimentContainers: 0, activeRepairWorkers: 0, missionStorageBytes: 1024,
          freeDiskBytes: DEFAULT_RESOURCE_LIMITS.minFreeDiskBytes + 1024 }), exploration: { refill } });
    } finally { journal.close(); store.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('an empty refill while exploration tasks are outstanding waits; exploration resumes once their results are durable', async () => {
  const log: string[] = []; let calls = 0;
  const result = await mission(() => {
    calls++;
    // r2 shape: two tasks offered; while the second is still queued the source must wait for results; then it plans again.
    if (calls === 1) return [task('a', log), task('b', log)];
    if (!log.includes('b')) return [];
    if (!log.includes('c')) return [task('c', log)];
    return [];
  });
  assert.deepEqual(log, ['a', 'b', 'c'], 'work offered after the pending results became durable still runs');
  assert.equal(result.terminalState, 'COMPLETED');
});

test('genuine exhaustion still completes, with a bounded number of refills (no busy loop)', async () => {
  const log: string[] = []; let calls = 0;
  const result = await mission(() => { calls++; return calls === 1 ? [task('only', log)] : []; });
  assert.deepEqual(log, ['only']); assert.equal(result.terminalState, 'COMPLETED');
  assert.ok(calls <= 3, `refill calls: ${calls}`);
});

test('a source that never offers more while its only task ends uncertain terminates instead of waiting forever', async () => {
  const log: string[] = []; let calls = 0;
  const result = await mission(() => { calls++; return calls === 1 ? [task('stuck', log, 'uncertain'), task('next', log)] : []; });
  assert.ok(log.includes('stuck')); assert.ok(calls <= 4, `refill calls: ${calls}`);
  assert.ok(['COMPLETED', 'PARTIAL'].includes(result.terminalState));
});

test('property exploration (the overnight mission path) is unaffected: identical planner records and completions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'omega-property-')); chmodSync(dir, 0o700);
  try {
    createMission(dir);
    await runExplorationMission(dir, 'none');
    const store = new LedgerStore(join(dir, 'mission.sqlite'));
    try {
      const planned = store.listEventsOfKinds('omega-durable-001', ['m3.exploration-planned']).map(e => e.payload);
      const completed = store.listEventsOfKinds('omega-durable-001', ['mission.task-completed']).length;
      const digest = createHash('sha256').update(JSON.stringify({ planned, completed })).digest('hex');
      // Recorded from 56bca35, before the completion-semantics change. Re-recorded for property-generator-v3 (P-N4/P-N6):
      // every planned record embeds plannerDigest, which hashes the generator version and catalogue digest. With
      // plannerDigest removed, the 40 records are byte-identical to fe76231 (sha256 97d5b46c...).
      assert.equal(digest, PROPERTY_GOLDEN);
    } finally { store.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
const PROPERTY_GOLDEN = 'd5c7293bb819dfe9f68ca1b48ea547b3c9b57faafa0835a1320eddab88f76761';
