import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runScheduledMissionWorkflow, type ScheduledMissionTask } from '../src/adapters/omega.js';
import { openMissionTaskJournal } from '../src/adapters/omega-durable.js';
import { LedgerStore } from '../src/ledger/store.js';
import { DEFAULT_RESOURCE_LIMITS } from '../src/m4/scheduler.js';
import { LOCAL_PASS_REASON, REPAIR_VERDICT_EVENT } from '../src/m3/behavioral-repair.js';
import { baselineRepairMission, finishRepairMission, REPAIR_BASELINED_EVENT, REPAIR_PREFLIGHT_EVENT, REPAIR_UNFINISHED_EVENT }
  from '../src/m3/repair-mission-lifecycle.js';
import { readMorningVerdict, renderMorningVerdict } from '../src/report/morning-verdict.js';

// Terminal mission state (overnight readiness fix 3). The SD-001 live repair r2 finalized with terminalState CREATED: the
// driver never baselined the mission, so finalization could not reach REPORTING or any terminal state, and the Morning
// Verdict reported UNKNOWN. A repair mission now baselines durably from its seeded evidence, the scheduler refuses a
// mission without a durable baseline, and a mission that still ends non-terminal is recorded FAILED, never left open.
const M = 'repair-lifecycle';

function ledger(evidence: { image?: boolean; pytest?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'arima-repair-lifecycle-')); chmodSync(dir, 0o700);
  const path = join(dir, 'ledger.sqlite');
  const store = new LedgerStore(path);
  store.createMission({ id: M, configSha256: 'a'.repeat(64), baselineSha: 'a4f4d815ea3cc7715e73e15a26852c22a179794e',
    deadlineUtc: new Date(Date.now() + 4 * 3600_000).toISOString().replace(/\.\d{3}Z$/u, '.000Z') });
  const append = (kind: string, payload: unknown) => { const m = store.getMission(M)!;
    store.appendEvent(M, m.seq, kind, JSON.stringify(payload), { state: m.state, checkpoint: m.checkpoint }); };
  append('benchmark.seeded', { benchmark: 'sd-001', seededDefect: true, upstream: false, seedSha256: 'f'.repeat(64), seededTree: 'b'.repeat(64) });
  if (evidence.image !== false) append('repair-mission.seeded-image', { imageId: `sha256:${'c'.repeat(64)}`, labels: {}, operationIds: [] });
  if (evidence.pytest !== false) append('repair-mission.seeded-pytest', { passed: 10, failed: 1, skipped: 0 });
  const kinds = () => { const out: string[] = []; for (let after = 0; ;) { const page = store.listEvents(M, after, 100);
    if (!page.length) return out; out.push(...page.map(e => e.kind)); after = page.at(-1)!.seq; } };
  return { dir, path, store, append, kinds, state: () => store.getMission(M)!.state,
    close: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}
type L = ReturnType<typeof ledger>;

function task(id: string, status: 'completed' | 'uncertain' = 'completed'): ScheduledMissionTask {
  return { id, operationId: id, kind: 'repair', requiresAi: false, deterministic: true, novel: true, estimatedDurationMs: 1000,
    priority: { impact: 1, evidenceConfidence: 2, novelty: 2, riskRelevance: 1, estimatedEffort: 1, repeatPenalty: 0, rationale: id },
    execute: async () => status === 'completed' ? { status } : { status, reason: 'test-uncertain' } };
}

async function schedule(l: L, tasks: readonly ScheduledMissionTask[] = []) {
  const m = l.store.getMission(M)!;
  const journal = await openMissionTaskJournal(join(l.dir, 'ledger.omega-journal.sqlite'));
  let offered = false;
  try {
    return await runScheduledMissionWorkflow(l.store, { id: M, configSha256: m.configSha256, baselineSha: m.baselineSha, deadlineUtc: m.deadlineUtc },
      { requestLimit: 0, deadlineUtc: m.deadlineUtc, dataClassification: 'private' } as never,
      { origin: 'simulated', tasks: [], taskJournal: journal,
        resources: () => ({ activeExperimentContainers: 0, activeRepairWorkers: 0, missionStorageBytes: 1024,
          freeDiskBytes: DEFAULT_RESOURCE_LIMITS.minFreeDiskBytes + 1024 }),
        exploration: { refill: () => [], afterExploration: () => { if (offered) return []; offered = true; return tasks; } } });
  } finally { journal.close(); }
}
const status = (l: L) => readMorningVerdict(l.path, M).terminalStatus;

test('r2 reproduction: a mission without a durable baseline is refused by the scheduler before anything is recorded', async () => {
  const l = ledger();
  try {
    const before = l.kinds().length;
    await assert.rejects(schedule(l), /durable baseline/u);
    assert.equal(l.kinds().length, before, 'no heartbeat, attempt or finalization is recorded');
    assert.equal(l.state(), 'CREATED');
  } finally { l.close(); }
});

test('a repair mission baselines from its seeded evidence and finishes COMPLETED; the Morning Verdict reports it', async () => {
  const l = ledger();
  try {
    assert.equal(baselineRepairMission(l.store, M), 'BASELINED');
    assert.deepEqual(l.kinds().slice(-2), [REPAIR_PREFLIGHT_EVENT, REPAIR_BASELINED_EVENT]);
    const baselined = JSON.parse(l.store.listEventsOfKinds(M, [REPAIR_BASELINED_EVENT])[0]!.payload!) as Record<string, number>;
    assert.deepEqual([baselined.seededImageSeq, baselined.seededPytestSeq], [2, 3], 'the baseline cites its durable evidence');
    const r = await schedule(l, [task('repair-a')]);
    assert.equal(r.terminalState, 'COMPLETED');
    assert.equal(finishRepairMission(l.store, M), 'COMPLETED');
    assert.equal(l.state(), 'COMPLETED');
    assert.equal(l.kinds().filter(k => k === REPAIR_UNFINISHED_EVENT).length, 0);
    assert.equal(status(l), 'completed');
  } finally { l.close(); }
});

test('a blocked repair verdict is reported as blocked inside a completed mission', async () => {
  const l = ledger();
  try {
    baselineRepairMission(l.store, M);
    l.append(REPAIR_VERDICT_EVENT, { findingId: 'prop-find-0001', attempt: 1, decision: 'blocked', reason: LOCAL_PASS_REASON,
      author: 'tirion-runtime-blue', candidateTree: 'f'.repeat(64), changedPaths: ['transitions/core.py'], reproductionKey: 'a'.repeat(64),
      planDigest: 'c'.repeat(64), evidenceProblem: null, evidence: [], checks: { baselineReproduced: true, candidateFixed: true, scope: true,
        integrity: true, pytest: true, regression: { total: 8, held: 8 }, challenge: { total: 12, held: 12 } } });
    await schedule(l, [task('repair-b')]);
    assert.equal(finishRepairMission(l.store, M), 'COMPLETED');
    const snapshot = readMorningVerdict(l.path, M);
    assert.equal(snapshot.terminalStatus, 'completed');
    assert.match(renderMorningVerdict(snapshot).markdown, /Behavioural repair verdict: blocked \(remote-gate-not-run\)\./u);
  } finally { l.close(); }
});

test('an uncertain repair operation finishes PARTIAL, never COMPLETED', async () => {
  const l = ledger();
  try {
    baselineRepairMission(l.store, M);
    assert.equal((await schedule(l, [task('repair-c', 'uncertain')])).terminalState, 'PARTIAL');
    assert.equal(finishRepairMission(l.store, M), 'PARTIAL');
    assert.equal(status(l), 'partial');
  } finally { l.close(); }
});

test('a mission that is still non-terminal after scheduling is recorded FAILED, never left open', () => {
  const l = ledger();
  try {
    baselineRepairMission(l.store, M);
    // e.g. finalization could not reach a terminal state: never report that as finished.
    assert.equal(finishRepairMission(l.store, M), 'FAILED');
    const unfinished = l.store.listEventsOfKinds(M, [REPAIR_UNFINISHED_EVENT]);
    assert.equal(unfinished.length, 1);
    assert.deepEqual(JSON.parse(unfinished[0]!.payload!), { reason: 'non-terminal-after-finalization', state: 'BASELINED' });
    assert.equal(status(l), 'failed');
    assert.equal(finishRepairMission(l.store, M), 'FAILED', 'idempotent');
    assert.equal(l.store.listEventsOfKinds(M, [REPAIR_UNFINISHED_EVENT]).length, 1);
  } finally { l.close(); }
});

test('baselining is refused without seeded evidence and is idempotent across interruption and resume', async () => {
  for (const missing of [{ image: false }, { pytest: false }]) {
    const l = ledger(missing);
    try {
      assert.throws(() => baselineRepairMission(l.store, M), /baseline evidence/u);
      assert.equal(l.state(), 'CREATED');
    } finally { l.close(); }
  }
  const l = ledger();
  try {
    // Interrupted between PREFLIGHT and BASELINED: the resumed driver completes the baseline once.
    const m = l.store.getMission(M)!;
    l.store.appendEvent(M, m.seq, REPAIR_PREFLIGHT_EVENT, JSON.stringify({ seededImageSeq: 3 }), { state: 'PREFLIGHT', checkpoint: m.checkpoint });
    assert.equal(baselineRepairMission(l.store, M), 'BASELINED');
    assert.equal(baselineRepairMission(l.store, M), 'BASELINED');
    assert.deepEqual(l.kinds().filter(k => k === REPAIR_PREFLIGHT_EVENT || k === REPAIR_BASELINED_EVENT), [REPAIR_PREFLIGHT_EVENT, REPAIR_BASELINED_EVENT]);
    // Interrupted after baselining, before finalization: open, and the report does not claim an outcome.
    assert.equal(status(l), 'unknown');
    assert.equal((await schedule(l, [task('repair-d')])).terminalState, 'COMPLETED');
    assert.equal(finishRepairMission(l.store, M), 'COMPLETED');
    // A terminal mission is never re-baselined or changed.
    const count = l.kinds().length;
    assert.equal(baselineRepairMission(l.store, M), 'COMPLETED');
    assert.equal(l.kinds().length, count);
  } finally { l.close(); }
});
