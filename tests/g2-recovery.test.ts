import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runScheduledMissionWorkflow, type ScheduledMissionTask } from '../src/adapters/omega.js';
import { openMissionTaskJournal } from '../src/adapters/omega-durable.js';
import { LedgerStore, intentDescriptorSha256, type MissionPins } from '../src/ledger/store.js';
import { DEFAULT_RESOURCE_LIMITS } from '../src/m4/scheduler.js';
import { checkProposal, parseExperimentBatch } from '../src/g2/experiment.js';
import { buildInvestigatorPrompt } from '../src/g2/prompts.js';
import { g2AdaptiveSource, type G2AdaptiveLimits } from '../src/g2/omega-source.js';
import { gitSourceView } from '../src/g2/mission.js';
import { reconcileG2Containers, type G2Docker } from '../src/g2/sandbox.js';
import { parseExecutionProfile } from '../src/g2/profile.js';
import type { DiscoveryInvoker } from '../src/investigation/discovery-stage.js';
import type { MissionConfig } from '../src/contracts/mission.js';
import { createMission, missionConfig } from './omega-durable-scheduler-fixture.js';
import { batch, daemon, proposal, scripted, setup, signal } from './g2-mission-fixture.js';
import { sha } from './g2-fixture.js';
import { waitUntil } from './wait-until.js';

// Recovery of the adaptive G2 stage (live-short-g2-1b): after an interruption the stage must continue, never replay
// inference or an interrupted run, keep its novelty history, record a stop reason, and never let COMPLETED hide unmet
// obligations. Written by Claude Code for the G2RES correction (Tirion wrote the product change).

const MISSION = 'g2-recovery-m';
const RUN = { mode: 'normal', origin: 'simulated', omegaRunId: 'run-1', activeInvariants: [] } as const;
const LIMITS: G2AdaptiveLimits = { maxBatches: 2, maxExperimentsPerBatch: 2, maxContainers: 32, maxDockerMs: 3_600_000,
  requestsPerCall: 2, batchEstimateMs: 60_000 };

function art(n: number, marker: string): { language: string; content: string; sha256: string } {
  const content = `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n// ${marker}\n` +
    `test('x', () => { const value = ${n}; assert.ok(value > 0); });\n`;
  return { language: 'typescript', content, sha256: sha(content) };
}
const exp = (id: string, n: number, marker = 'HOLD') => proposal(id, marker, { artifact: art(n, marker) });

type S = ReturnType<typeof setup>;
function open(s: S, store: LedgerStore, docker: G2Docker, investigator: DiscoveryInvoker, limits: Partial<G2AdaptiveLimits> = {}) {
  if (!store.getMission(MISSION)) {
    store.createMission({ id: MISSION, configSha256: 'c'.repeat(64), baselineSha: s.profile.source.commit,
      deadlineUtc: new Date(Date.now() + 3_600_000).toISOString().replace(/\.\d{3}Z$/u, 'Z') });
  }
  return g2AdaptiveSource({ store, missionId: MISSION, profile: s.profile, approval: s.approval, repoPath: s.repo,
    contextPaths: ['README.md', 'src/a.ts'], focus: 'ledger integrity', limits: { ...LIMITS, ...limits },
    deps: { docker, investigator, judge: scripted([]).invoke, signal }, deadlineMs: Date.now() + 3_600_000, reserveMs: 1000, nowMs: Date.now });
}
const kinds = (store: LedgerStore, kind: string) => store.listEventsOfKinds(MISSION, [kind]).map(e => JSON.parse(e.payload ?? '{}') as Record<string, unknown>);
const counting = (inv: ReturnType<typeof scripted>) => { let calls = 0; const invoke: DiscoveryInvoker = async (...a) => { calls++; return inv.invoke(...a); }; return { invoke, calls: () => calls }; };

test('an interruption during an accepted experiment: resume classifies it, runs the never-started one, continues to the next batch and stops with a reason', async () => {
  const s = setup(); const first = new LedgerStore(s.ledger); const d = daemon({ hangOnExperimentStart: 1 });
  const a = open(s, first, d.docker, scripted([batch(exp('exp-a', 1), exp('exp-b', 2))]).invoke);
  await a.prepare();
  void a.next()[0]!.execute!(RUN);
  await waitUntil(() => d.experimentStarts() === 1, { timeoutMs: 20_000, what: 'exp-a run 1 in flight' });
  // The process dies here. A new process resumes on the same ledger; exp-b's artifact is re-proposed in batch 2.
  const store = new LedgerStore(s.ledger);
  const inv = counting(scripted([batch(exp('exp-b2', 2), exp('exp-c', 3))]));
  try {
    const b = open(s, store, d.docker, inv.invoke);
    await b.prepare();
    assert.ok(kinds(store, 'g2.container-reconciled').length >= 1, 'the orphaned container is reconciled');
    const [resumed] = b.next();
    assert.equal(resumed?.id, 'g2-batch-1', 'the interrupted batch is offered again, not skipped');
    await resumed!.execute!(RUN);
    assert.equal(inv.calls(), 0, 'the batch-1 investigator is never called again');
    assert.equal(d.experimentStarts(), 3, 'exp-a is not replayed; exp-b (never started) runs both runs');
    const classified = Object.fromEntries(kinds(store, 'g2.experiment-classified').map(x => [String(x.experimentId), [x.status, x.reason]]));
    assert.deepEqual(classified['exp-a'], ['infrastructure', 'interrupted']);
    assert.equal(classified['exp-b']?.[0], 'held');
    assert.equal(kinds(store, 'g2.batch-completed').length, 1);
    const [next] = b.next();
    assert.equal(next?.id, 'g2-batch-2', 'the subsequent eligible batch is scheduled after recovery');
    await next!.execute!(RUN);
    assert.equal(inv.calls(), 1, 'exactly one more investigator call');
    const verdicts = kinds(store, 'g2.novelty').map(x => `${String(x.batch)}:${String(x.experimentId)}:${String(x.verdict)}`);
    assert.deepEqual(verdicts, ['1:exp-a:novel', '1:exp-b:novel', '2:exp-b2:exact-duplicate', '2:exp-c:novel'], 'novelty history survives the restart');
    assert.equal(d.experimentStarts(), 5, 'the duplicate is never executed; exp-c runs twice');
    assert.deepEqual(b.next(), []);
    assert.deepEqual(kinds(store, 'g2.stopped').map(x => x.reason), ['batch-limit']);
    assert.deepEqual(b.obligations(), ['observation-incomplete:exp-a'], 'the interrupted experiment keeps the mission from a clean completion');
    await b.close();
    // A third process after the stage stopped: no model call, no container, no new G2 event.
    const third = new LedgerStore(s.ledger);
    try {
      const before = third.listEventsOfKinds(MISSION, ['g2.stopped', 'g2.container-reserved', 'g2.experiments-proposed', 'g2.batch-completed']).length;
      const c = open(s, third, d.docker, scripted([]).invoke);
      assert.deepEqual(c.next(), []);
      assert.equal(third.listEventsOfKinds(MISSION, ['g2.stopped', 'g2.container-reserved', 'g2.experiments-proposed', 'g2.batch-completed']).length, before);
      assert.equal(d.experimentStarts(), 5);
      assert.equal(kinds(third, 'g2.stopped').length, 1);
    } finally { third.close(); }
  } finally { store.close(); first.close(); s.close(); }
});

test('obligations: an unstopped stage, an incomplete batch and an undisposed experiment are reported; a clean stage has none', async () => {
  const s = setup(); const store = new LedgerStore(s.ledger); const d = daemon();
  try {
    const source = open(s, store, d.docker, scripted([batch(exp('exp-a', 1), exp('exp-b', 2)), batch(exp('exp-c', 3), exp('exp-d', 4))]).invoke);
    await source.prepare();
    assert.deepEqual(source.obligations(), ['g2-not-stopped']);
    const ctx = { store, missionId: MISSION, profile: s.profile, approval: s.approval, source: gitSourceView(s.repo, s.profile.source.commit),
      contextPaths: ['README.md', 'src/a.ts'], imageId: String(kinds(store, 'g2.environment')[0]?.imageId), maxContainers: 32, requestsPerCall: 2,
      deps: { docker: d.docker, investigator: scripted([batch(exp('exp-a', 1), exp('exp-b', 2))]).invoke, judge: scripted([]).invoke, signal } };
    const { runG2Batch } = await import('../src/g2/batch.js');
    await runG2Batch(ctx, { batch: 1, focus: 'ledger integrity', maxExperiments: 2, memory: null });
    assert.deepEqual(source.obligations(), ['batch-incomplete:1', 'experiment-undisposed:exp-a', 'experiment-undisposed:exp-b', 'g2-not-stopped']);
    const clean = open(s, store, d.docker, scripted([batch(exp('exp-c', 3), exp('exp-d', 4))]).invoke);
    await clean.prepare();
    for (let task = clean.next()[0]; task; task = clean.next()[0]) await task.execute!(RUN);
    assert.deepEqual(clean.obligations(), [], 'every batch completed, every experiment disposed, a stop reason recorded');
  } finally { store.close(); s.close(); }
});

test('an empty observation is an infrastructure finding, never held, and an unmet obligation', async () => {
  const s = setup(); const store = new LedgerStore(s.ledger); const d = daemon();
  try {
    const source = open(s, store, d.docker, scripted([batch(exp('exp-empty', 1, 'EMPTY'))]).invoke, { maxBatches: 1 });
    await source.prepare();
    await source.next()[0]!.execute!(RUN);
    assert.equal(d.experimentStarts(), 2, 'both runs execute');
    assert.deepEqual(kinds(store, 'g2.experiment-classified').map(x => [x.status, x.reason]), [['infrastructure', 'incomplete-observation']]);
    assert.deepEqual(kinds(store, 'g2.finding').map(x => x.classification), ['infrastructure']);
    assert.deepEqual(source.next(), []);
    assert.deepEqual(source.obligations(), ['observation-incomplete:exp-empty']);
  } finally { store.close(); s.close(); }
});

test('python experiments: the prompt requires a self-printed TAP report and a proposal without one is rejected', () => {
  const s = setup();
  try {
    const raw = s.raw as unknown as { experiment: Record<string, unknown> };
    const python = parseExecutionProfile({ ...s.raw, experiment: { ...raw.experiment, language: 'python' } });
    const prompt = buildInvestigatorPrompt({ profile: python, files: [{ path: 'README.md', text: 'x' }], focus: 'f', maxExperiments: 2 });
    assert.match(prompt, /plain Python script \(no pytest or other runner\)/u);
    assert.match(prompt, /TAP version 13/u);
    assert.doesNotMatch(prompt, /standard test runner producing TAP/u);
    assert.match(buildInvestigatorPrompt({ profile: s.profile, files: [{ path: 'README.md', text: 'x' }], focus: 'f', maxExperiments: 2 }),
      /standard test runner producing TAP/u, 'the typescript wording is unchanged');
    const source = gitSourceView(s.repo, s.profile.source.commit);
    const make = (content: string) => parseExperimentBatch(batch(proposal('exp-py', 'HOLD', { artifact: { language: 'python', content } })), 2).proposals[0]!;
    const silent = 'from transitions import Machine\n\ndef test_x():\n    assert True\n';
    assert.ok(checkProposal(make(silent), python, source).includes('artifact:tap-report-missing'));
    const reporting = 'def test_x():\n    assert True\n\nprint("TAP version 13")\ntest_x()\nprint("ok 1 - x")\nprint("1..1")\n';
    assert.ok(!checkProposal(make(reporting), python, source).includes('artifact:tap-report-missing'));
    assert.ok(!checkProposal(make(silent), s.profile, source).includes('artifact:tap-report-missing'), 'typescript proposals are not affected');
  } finally { s.close(); }
});

test('90b8841 contract: G2 reconciliation resolves only G2 rows; any other unresolved operation still blocks', async () => {
  const s = setup(); const store = new LedgerStore(s.ledger); const d = daemon();
  try {
    store.createMission({ id: MISSION, configSha256: 'c'.repeat(64), baselineSha: s.profile.source.commit,
      deadlineUtc: new Date(Date.now() + 3_600_000).toISOString().replace(/\.\d{3}Z$/u, 'Z') });
    const intent = (id: string, kind: string, descriptor: Record<string, string>) => store.recordIntent(MISSION, store.getMission(MISSION)!.seq,
      { id, kind, requestSha256: intentDescriptorSha256(MISSION, { id, kind }, descriptor) }, descriptor);
    intent('g2c-1', 'g2.container', { owner: 'a'.repeat(32) });
    intent('other-1', 'baseline.image', { purpose: 'discovery' });
    assert.equal(store.listUnresolved(MISSION, '', 100).length, 2);
    assert.deepEqual(await reconcileG2Containers({ store, missionId: MISSION }, d.docker), ['a'.repeat(32)]);
    assert.deepEqual(store.listUnresolved(MISSION, '', 100).map(r => r.id), ['other-1'], 'a non-G2 operation is left for the guard');
    assert.deepEqual(await reconcileG2Containers({ store, missionId: MISSION }, d.docker), [], 'a repeated restart has no further effect');
  } finally { store.close(); s.close(); }
});

// Omega level: the loop and finalization.
function aiTask(id: string, log: string[]): ScheduledMissionTask {
  return { id, operationId: id, kind: 'discovery', requiresAi: true, deterministic: false, novel: true, estimatedDurationMs: 1000,
    estimatedRequests: 1, priority: { impact: 1, evidenceConfidence: 1, novelty: 3, riskRelevance: 1, estimatedEffort: 2, repeatPenalty: 0, rationale: id },
    reconcileIndeterminate: () => 'not-started', execute: async () => { log.push(id); return { status: 'completed' }; } };
}
function doneRepair(id: string): ScheduledMissionTask {
  return { id, operationId: id, kind: 'repair', requiresAi: false, deterministic: true, novel: true, estimatedDurationMs: 1000,
    priority: { impact: 1, evidenceConfidence: 2, novelty: 2, riskRelevance: 1, estimatedEffort: 1, repeatPenalty: 0, rationale: id },
    execute: async () => { throw new Error('a completed repair is never dispatched'); } };
}
async function omega(o: { after?: () => readonly ScheduledMissionTask[]; next: () => readonly ScheduledMissionTask[]; obligations?: () => readonly string[];
  completedBefore?: readonly string[] }) {
  const dir = mkdtempSync(join(tmpdir(), 'omega-g2-recovery-')); chmodSync(dir, 0o700);
  try {
    createMission(dir);
    const config = missionConfig(dir) as MissionConfig;
    const store = new LedgerStore(join(dir, 'mission.sqlite'));
    const pins = store.getMission('omega-durable-001')! as unknown as MissionPins;
    // A completed operation recorded by an earlier process, as the m2-repair of live-short-g2-1b was.
    for (const op of o.completedBefore ?? []) {
      const m = store.getMission(pins.id)!;
      store.appendEvent(pins.id, m.seq, 'mission.task-completed', JSON.stringify({ taskId: op, operationId: op, kind: 'repair', mode: 'normal',
        utcMs: Date.now(), origin: 'simulated' }), { state: m.state, checkpoint: m.checkpoint });
    }
    const journal = await openMissionTaskJournal(join(dir, 'task.omega-journal.sqlite'));
    try {
      const result = await runScheduledMissionWorkflow(store, { id: pins.id, configSha256: pins.configSha256, baselineSha: pins.baselineSha,
        deadlineUtc: pins.deadlineUtc }, config, { origin: 'simulated', tasks: [], taskJournal: journal,
        resources: () => ({ activeExperimentContainers: 0, activeRepairWorkers: 0, missionStorageBytes: 1024,
          freeDiskBytes: DEFAULT_RESOURCE_LIMITS.minFreeDiskBytes + 1024 }),
        exploration: { refill: () => [], ...(o.after ? { afterExploration: o.after } : {}) },
        adaptive: { next: o.next, ...(o.obligations ? { obligations: o.obligations } : {}) } });
      const finalized = store.listEventsOfKinds('omega-durable-001', ['mission.finalized']).map(e => JSON.parse(e.payload ?? '{}') as Record<string, unknown>).at(-1);
      return { result, finalized };
    } finally { journal.close(); store.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('reproduction: a post-exploration task resolved at admission (as on resume) no longer ends the mission before the adaptive stage', async () => {
  const log: string[] = []; let afterCalls = 0, nexts = 0;
  const { result, finalized } = await omega({
    completedBefore: ['m2-repair'],
    after: () => (afterCalls++ === 0 ? [doneRepair('m2-repair')] : []),
    next: () => (nexts++ === 0 ? [aiTask('g2-batch-3', log)] : []),
  });
  assert.deepEqual(log, ['g2-batch-3'], 'the adaptive stage is asked for work and its batch runs');
  assert.equal(nexts, 2, 'the stage ends only at its own empty batch');
  assert.equal(result.terminalState, 'COMPLETED');
  assert.equal(finalized?.unmetObligations, undefined, 'no obligations key without obligations');
});

test('unmet adaptive obligations withhold COMPLETED and are recorded in the finalization', async () => {
  const { result, finalized } = await omega({ next: () => [], obligations: () => ['g2-not-stopped'] });
  assert.equal(result.terminalState, 'PARTIAL');
  assert.deepEqual(finalized?.unmetObligations, ['g2-not-stopped']);
  const clean = await omega({ next: () => [], obligations: () => [] });
  assert.equal(clean.result.terminalState, 'COMPLETED');
  assert.equal(clean.finalized?.unmetObligations, undefined);
});
