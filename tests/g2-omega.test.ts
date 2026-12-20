import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runScheduledMissionWorkflow, type ScheduledMissionTask } from '../src/adapters/omega.js';
import { openMissionTaskJournal } from '../src/adapters/omega-durable.js';
import type { DiscoveryInvoker } from '../src/investigation/discovery-stage.js';
import { LedgerStore, type MissionPins } from '../src/ledger/store.js';
import { DEFAULT_RESOURCE_LIMITS } from '../src/m4/scheduler.js';
import { runG2Batch } from '../src/g2/batch.js';
import { experimentIdentity, normaliseArtifact } from '../src/g2/novelty.js';
import { g2AdaptiveSource, NON_NOVEL_BATCH_LIMIT, type G2AdaptiveLimits } from '../src/g2/omega-source.js';
import { gitSourceView } from '../src/g2/mission.js';
import type { G2Docker } from '../src/g2/sandbox.js';
import type { MissionConfig } from '../src/contracts/mission.js';
import { createMission, missionConfig } from './omega-durable-scheduler-fixture.js';
import { batch, daemon, proposal, receipt, scripted, setup, signal, verdict } from './g2-mission-fixture.js';
import { sha } from './g2-fixture.js';
import { waitUntil } from './wait-until.js';

// G2 as an Omega adaptive stage: batches share the mission ledger, never replay uncertain inference or interrupted
// experiments, detect duplicates across batches and resumes, and stop for a recorded reason without resetting counters.

const MISSION = 'g2-omega-m';
const RUN = { mode: 'normal', origin: 'simulated', omegaRunId: 'run-1', activeInvariants: [] } as const;
const LIMITS: G2AdaptiveLimits = { maxBatches: 10, maxExperimentsPerBatch: 2, maxContainers: 32, maxDockerMs: 3_600_000,
  requestsPerCall: 2, batchEstimateMs: 60_000 };

/** A TAP test whose structure is set by `n` (numbers are kept by normalisation); `marker` drives the fake daemon. */
function art(n: number, marker: string, name = 'x', variable = 'value'): { language: string; content: string; sha256: string } {
  const content = `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n// ${marker}\n` +
    `test('${name}', () => { const ${variable} = ${n}; assert.ok(${variable} > 0); });\n`;
  return { language: 'typescript', content, sha256: sha(content) };
}
const exp = (id: string, n: number, marker = 'HOLD', name?: string, variable?: string) =>
  proposal(id, marker, { artifact: art(n, marker, name, variable) });

type S = ReturnType<typeof setup>;
function open(s: S, store: LedgerStore, docker: G2Docker, investigator: DiscoveryInvoker, judge: DiscoveryInvoker,
  limits: Partial<G2AdaptiveLimits> = {}, o: { deadlineMs?: number } = {}) {
  if (!store.getMission(MISSION)) {
    store.createMission({ id: MISSION, configSha256: 'c'.repeat(64), baselineSha: s.profile.source.commit,
      deadlineUtc: new Date(Date.now() + 3_600_000).toISOString().replace(/\.\d{3}Z$/u, 'Z') });
  }
  return g2AdaptiveSource({ store, missionId: MISSION, profile: s.profile, approval: s.approval, repoPath: s.repo,
    contextPaths: ['README.md', 'src/a.ts'], focus: 'ledger integrity', limits: { ...LIMITS, ...limits },
    deps: { docker, investigator, judge, signal }, deadlineMs: o.deadlineMs ?? Date.now() + 3_600_000, reserveMs: 1000, nowMs: Date.now });
}
async function runNext(source: ReturnType<typeof g2AdaptiveSource>): Promise<ScheduledMissionTask | undefined> {
  const [task] = source.next();
  if (task) await task.execute!(RUN);
  return task;
}
const kinds = (store: LedgerStore, kind: string) => store.listEventsOfKinds(MISSION, [kind]).map(e => JSON.parse(e.payload ?? '{}') as Record<string, unknown>);

test('normalisation collapses renamed variables, test names and comments but keeps structure and numbers', () => {
  const a = art(1, 'HOLD', 'first', 'value').content, b = art(1, 'FAIL', 'renamed', 'other').content, c = art(2, 'HOLD').content;
  assert.equal(normaliseArtifact('typescript', a), normaliseArtifact('typescript', b));
  assert.notEqual(normaliseArtifact('typescript', a), normaliseArtifact('typescript', c));
  const py1 = 'from transitions import Machine\nm = Machine(states=["A", "B#x"], initial="A")  # c\nprint("ok 1 - t")\n';
  const py2 = 'from transitions import Machine\nmachine = Machine(states=["X", "Y#z"], initial="X")\nprint("ok 1 - other")\n';
  assert.equal(normaliseArtifact('python', py1), normaliseArtifact('python', py2));
  assert.match(normaliseArtifact('python', py1), /Machine \( states =/u, 'imported names and keyword arguments are kept');
});

test('batches share the mission ledger; duplicates are detected across batches; three non-novel batches stop the stage', async () => {
  const s = setup(); const store = new LedgerStore(s.ledger); const d = daemon();
  const inv = scripted([
    batch(exp('exp-a', 1), exp('exp-b', 2)),
    batch(exp('exp-a2', 1)),                                   // exact duplicate of exp-a (same artifact)
    batch(exp('exp-c', 2, 'HOLD', 'reworded', 'renamed')),     // behavioural duplicate of exp-b
    receipt('no reply', { outcome: 'failed' as never }),       // investigator failure: a non-novel batch
  ]);
  try {
    const source = open(s, store, d.docker, inv.invoke, scripted([]).invoke);
    await source.prepare();
    for (let i = 0; i < 4; i++) assert.ok(await runNext(source), `batch ${i + 1}`);
    assert.equal(d.experimentStarts(), 4, 'only the two novel experiments ran (2 runs each)');
    const verdicts = kinds(store, 'g2.novelty').map(x => `${String(x.batch)}:${String(x.experimentId)}:${String(x.verdict)}`);
    assert.deepEqual(verdicts, ['1:exp-a:novel', '1:exp-b:novel', '2:exp-a2:exact-duplicate', '3:exp-c:behavioural-duplicate']);
    assert.match(inv.prompts[1]!, /EARLIER INVESTIGATION/u); assert.match(inv.prompts[1]!, /exp-a/u);
    assert.deepEqual(source.next(), [], `${NON_NOVEL_BATCH_LIMIT} consecutive non-novel batches end the stage`);
    assert.deepEqual(kinds(store, 'g2.stopped').map(x => x.reason), ['novelty-exhausted']);
    assert.deepEqual(source.next(), [], 'a stopped stage stays stopped');
    await source.close();
    assert.equal(d.containers.size, 0); assert.equal(d.images.size, 0); assert.deepEqual(store.listUnresolved(MISSION), []);
  } finally { store.close(); s.close(); }
});

test('a crash during proposal generation is uncertain on resume: the investigator is never called again', async () => {
  const s = setup(); const first = new LedgerStore(s.ledger); const d = daemon();
  const hang: DiscoveryInvoker = () => new Promise(() => undefined);
  const a = open(s, first, d.docker, hang, scripted([]).invoke);
  await a.prepare();
  void a.next()[0]!.execute!(RUN);
  await waitUntil(() => first.getIntentDescriptor(MISSION, 'g2-investigator-b1') !== undefined, { timeoutMs: 20_000, what: 'investigator intent' });
  const store = new LedgerStore(s.ledger);
  try {
    const b = open(s, store, d.docker, scripted([]).invoke, scripted([]).invoke);
    await b.prepare();
    const task = await runNext(b);
    assert.equal(task?.id, 'g2-batch-1', 'the started batch is resumed, not skipped');
    assert.equal(kinds(store, 'g2.batch-completed')[0]?.investigator, 'uncertain');
    assert.equal(store.listInferenceAttempts(MISSION).find(x => x.id === 'g2-investigator-b1')?.status, 'unknown');
    assert.deepEqual(store.listUnresolved(MISSION), []); assert.equal(d.experimentStarts(), 0);
  } finally { store.close(); s.close(); }
});

test('a crash after proposals were accepted runs each accepted experiment exactly once on resume', async () => {
  const s = setup(); const first = new LedgerStore(s.ledger); const d = daemon();
  const a = open(s, first, d.docker, scripted([batch(exp('exp-a', 1), exp('exp-b', 2))]).invoke, scripted([]).invoke);
  await a.prepare();
  const ctx = { store: first, missionId: MISSION, profile: s.profile, approval: s.approval, source: gitSourceView(s.repo, s.profile.source.commit),
    contextPaths: ['README.md', 'src/a.ts'], imageId: String(kinds(first, 'g2.environment')[0]?.imageId), maxContainers: 32, requestsPerCall: 2,
    deps: { docker: d.docker, investigator: scripted([batch(exp('exp-a', 1), exp('exp-b', 2))]).invoke, judge: scripted([]).invoke, signal } };
  await runG2Batch(ctx, { batch: 1, focus: 'ledger integrity', maxExperiments: 2, memory: null }); // then the process dies
  const store = new LedgerStore(s.ledger);
  try {
    const b = open(s, store, d.docker, scripted([]).invoke, scripted([]).invoke);
    await b.prepare(); await runNext(b);
    assert.equal(d.experimentStarts(), 4, 'two experiments x two runs, none skipped, none repeated');
    assert.deepEqual(kinds(store, 'g2.finding').map(x => [x.experimentId, x.classification]), [['exp-a', 'held'], ['exp-b', 'held']]);
  } finally { store.close(); first.close(); s.close(); }
});

for (const hangAt of [1, 2]) {
  test(`a crash during experiment run ${hangAt} is classified infrastructure on resume and never re-executed`, async () => {
    const s = setup(); const first = new LedgerStore(s.ledger); const d = daemon({ hangOnExperimentStart: hangAt });
    const a = open(s, first, d.docker, scripted([batch(exp('exp-a', 1))]).invoke, scripted([]).invoke);
    await a.prepare();
    void a.next()[0]!.execute!(RUN);
    await waitUntil(() => d.experimentStarts() === hangAt, { timeoutMs: 20_000, what: 'run in flight' });
    const store = new LedgerStore(s.ledger);
    try {
      const b = open(s, store, d.docker, scripted([]).invoke, scripted([]).invoke);
      await b.prepare(); await runNext(b);
      assert.equal(d.experimentStarts(), hangAt, 'the interrupted experiment is not replayed');
      assert.deepEqual(kinds(store, 'g2.finding').map(x => [x.experimentId, x.classification]), [['exp-a', 'infrastructure']]);
      assert.ok(kinds(store, 'g2.container-reconciled').length >= 1, 'the orphaned container is reconciled');
      await b.close(); assert.equal(d.containers.size, 0);
    } finally { store.close(); s.close(); }
  });
}

test('a crash before adjudication runs the Judge once on resume; a crash during it never calls the Judge again', async () => {
  const s = setup(); const d = daemon();
  // before: experiments ran, process died before the Judge step
  const first = new LedgerStore(s.ledger);
  const a = open(s, first, d.docker, scripted([]).invoke, scripted([]).invoke);
  await a.prepare();
  const ctx = { store: first, missionId: MISSION, profile: s.profile, approval: s.approval, source: gitSourceView(s.repo, s.profile.source.commit),
    contextPaths: ['README.md', 'src/a.ts'], imageId: String(kinds(first, 'g2.environment')[0]?.imageId), maxContainers: 32, requestsPerCall: 2,
    deps: { docker: d.docker, investigator: scripted([batch(exp('exp-f', 1, 'FAIL'), exp('exp-g', 2, 'FAIL'))]).invoke, judge: scripted([]).invoke, signal } };
  await runG2Batch(ctx, { batch: 1, focus: 'ledger integrity', maxExperiments: 2, memory: null });
  const { adjudicateG2Batch } = await import('../src/g2/batch.js');
  const judgeHang: DiscoveryInvoker = () => new Promise(() => undefined);
  // the first Judge call hangs (process dies during adjudication of exp-f)
  void adjudicateG2Batch({ ...ctx, deps: { ...ctx.deps, judge: judgeHang } }, { batch: 1, focus: 'ledger integrity', maxExperiments: 2, memory: null });
  await waitUntil(() => first.getIntentDescriptor(MISSION, 'g2-judge-b1-exp-f') !== undefined, { timeoutMs: 20_000, what: 'judge intent' });
  const store = new LedgerStore(s.ledger);
  try {
    const judge = scripted([verdict('confirmed')]);
    const b = open(s, store, d.docker, scripted([]).invoke, judge.invoke);
    await b.prepare(); await runNext(b);
    assert.equal(judge.prompts.length, 1, 'only the Judge call that never started runs (exp-g)');
    const by = Object.fromEntries(kinds(store, 'g2.finding').map(x => [x.experimentId, x.classification]));
    assert.deepEqual(by, { 'exp-f': 'suspected-unconfirmed', 'exp-g': 'confirmed-defect' });
    assert.deepEqual(store.listUnresolved(MISSION), []);
  } finally { store.close(); first.close(); s.close(); }
});

test('after a resume the recorded memory is offered and a re-proposed experiment is a duplicate, never executed', async () => {
  const s = setup(); const d = daemon();
  const first = new LedgerStore(s.ledger);
  const a = open(s, first, d.docker, scripted([batch(exp('exp-a', 1))]).invoke, scripted([]).invoke);
  await a.prepare(); await runNext(a); first.close();
  const store = new LedgerStore(s.ledger);
  try {
    const inv = scripted([batch(exp('exp-again', 1, 'HOLD', 'new name', 'renamed'))]);
    const b = open(s, store, d.docker, inv.invoke, scripted([]).invoke);
    await b.prepare(); await runNext(b);
    assert.match(inv.prompts[0]!, /EARLIER INVESTIGATION[\s\S]*exp-a/u, 'memory comes from the ledger after a restart');
    assert.equal(d.experimentStarts(), 2, 'the duplicate was not executed');
    assert.equal(kinds(store, 'g2.novelty').at(-1)?.verdict, 'behavioural-duplicate');
    assert.equal(experimentIdentity(proposal('x', 'HOLD', { artifact: art(1, 'HOLD') }) as never).behavioural,
      kinds(store, 'g2.novelty')[0]?.behavioural);
  } finally { store.close(); s.close(); }
});

test('container, Docker-time and deadline ceilings stop the stage with a recorded reason before the next batch', async () => {
  const cases: [string, Partial<G2AdaptiveLimits>, { deadlineMs?: number }, number][] = [
    // environment (stage + baseline) = 2 containers; one batch of 2 experiments x 2 runs = 4 more
    ['container-budget', { maxContainers: 6 }, {}, 1],
    // the environment build alone (stage + baseline containers) already uses more than 1 ms of container time
    ['docker-time-budget', { maxDockerMs: 1 }, {}, 0],
    ['deadline', {}, { deadlineMs: Date.now() + 30_000 }, 0],
  ];
  for (const [reason, limits, o, batches] of cases) {
    const s = setup(); const store = new LedgerStore(s.ledger); const d = daemon();
    const slow: G2Docker = async (command, args, options) => {
      if (command === 'start') await new Promise(resolve => setTimeout(resolve, 5));
      return d.docker(command, args, options);
    };
    try {
      const source = open(s, store, slow, scripted([batch(exp('exp-a', 1), exp('exp-b', 2))]).invoke, scripted([]).invoke, limits, o);
      await source.prepare();
      for (let i = 0; i < batches; i++) assert.ok(await runNext(source), reason);
      assert.deepEqual(source.next(), [], reason);
      assert.deepEqual(kinds(store, 'g2.stopped').map(x => x.reason), [reason]);
    } finally { store.close(); s.close(); }
  }
});

test('a provider error inside a batch is never retried in the same process: the stage stops as batch-uncertain', async () => {
  const s = setup(); const store = new LedgerStore(s.ledger); const d = daemon();
  try {
    const source = open(s, store, d.docker, scripted([new Error('connection reset')]).invoke, scripted([]).invoke);
    await source.prepare();
    await assert.rejects(source.next()[0]!.execute!(RUN));
    assert.equal(store.listInferenceAttempts(MISSION).find(x => x.id === 'g2-investigator-b1')?.status, 'unknown');
    assert.deepEqual(source.next(), []);
    assert.deepEqual(kinds(store, 'g2.stopped').map(x => x.reason), ['batch-uncertain']);
  } finally { store.close(); s.close(); }
});

test('a changed adaptive configuration and a scope beyond the approval are refused', async () => {
  const s = setup(); const store = new LedgerStore(s.ledger); const d = daemon();
  try {
    await open(s, store, d.docker, scripted([]).invoke, scripted([]).invoke).prepare();
    await assert.rejects(open(s, store, d.docker, scripted([]).invoke, scripted([]).invoke, { maxBatches: 11 }).prepare(),
      /configuration differs/u);
    assert.throws(() => open(s, store, d.docker, scripted([]).invoke, scripted([]).invoke, { maxExperimentsPerBatch: 5 }), /scope exceeded/u);
    assert.throws(() => open(s, store, d.docker, scripted([]).invoke, scripted([]).invoke, { requestsPerCall: 8 }), /scope exceeded/u);
  } finally { store.close(); s.close(); }
});

// Omega level: ordering, admission, request budget and finalization.
function aiTask(id: string, log: string[], o: Partial<ScheduledMissionTask> = {}): ScheduledMissionTask {
  return { id, operationId: id, kind: 'discovery', requiresAi: true, deterministic: false, novel: true, estimatedDurationMs: 1000,
    estimatedRequests: 1, priority: { impact: 1, evidenceConfidence: 1, novelty: 3, riskRelevance: 1, estimatedEffort: 2, repeatPenalty: 0, rationale: id },
    reconcileIndeterminate: () => 'not-started', execute: async () => { log.push(id); return { status: 'completed' }; }, ...o };
}
function detTask(id: string, log: string[]): ScheduledMissionTask {
  return { id, operationId: id, kind: 'discovery', requiresAi: false, deterministic: true, novel: true, estimatedDurationMs: 1000,
    priority: { impact: 1, evidenceConfidence: 2, novelty: 2, riskRelevance: 1, estimatedEffort: 1, repeatPenalty: 0, rationale: id },
    execute: async () => { log.push(id); return { status: 'completed' }; } };
}
async function omegaMission(o: { refill?: (limit: number) => readonly ScheduledMissionTask[]; next: () => readonly ScheduledMissionTask[];
  requestLimit?: number }) {
  const dir = mkdtempSync(join(tmpdir(), 'omega-adaptive-')); chmodSync(dir, 0o700);
  try {
    createMission(dir);
    const config = { ...(missionConfig(dir) as MissionConfig), ...(o.requestLimit !== undefined ? { requestLimit: o.requestLimit } : {}) };
    const store = new LedgerStore(join(dir, 'mission.sqlite'));
    const pins = store.getMission('omega-durable-001')! as unknown as MissionPins;
    const journal = await openMissionTaskJournal(join(dir, 'task.omega-journal.sqlite'));
    try {
      const result = await runScheduledMissionWorkflow(store, { id: pins.id, configSha256: pins.configSha256, baselineSha: pins.baselineSha,
        deadlineUtc: pins.deadlineUtc }, config, { origin: 'simulated', tasks: [], taskJournal: journal,
        resources: () => ({ activeExperimentContainers: 0, activeRepairWorkers: 0, missionStorageBytes: 1024,
          freeDiskBytes: DEFAULT_RESOURCE_LIMITS.minFreeDiskBytes + 1024 }),
        ...(o.refill ? { exploration: { refill: o.refill } } : {}), adaptive: { next: o.next } });
      const events = store.listEventsOfKinds('omega-durable-001', ['mission.finalized']).map(e => JSON.parse(e.payload ?? '{}') as Record<string, unknown>);
      return { result, finalized: events.at(-1) };
    } finally { journal.close(); store.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('structured exploration runs to exhaustion first; then adaptive batches; an empty adaptive batch finalizes the mission', async () => {
  const log: string[] = []; let refills = 0, nexts = 0;
  const { result } = await omegaMission({
    refill: () => { refills++; return refills === 1 ? [detTask('det-a', log), detTask('det-b', log)] : []; },
    next: () => { nexts++; assert.ok(log.includes('det-a') && log.includes('det-b'), 'adaptive work waits for exploration'); return nexts <= 2 ? [aiTask(`g2-batch-${nexts}`, log)] : []; },
  });
  assert.deepEqual(log, ['det-a', 'det-b', 'g2-batch-1', 'g2-batch-2']);
  assert.equal(result.terminalState, 'COMPLETED');
  assert.equal(nexts, 3, 'the stage ends at the first empty batch');
});

test('an adaptive task that is deterministic, lacks reconciliation or needs no AI is refused', async () => {
  for (const bad of [{ deterministic: true }, { reconcileIndeterminate: undefined }, { requiresAi: false }] as Partial<ScheduledMissionTask>[]) {
    let offered = false;
    await assert.rejects(omegaMission({ next: () => { if (offered) return []; offered = true; return [aiTask('g2-batch-1', [], bad)]; } }),
      /Invalid adaptive task/u);
  }
});

test('an adaptive batch whose request reserve exceeds the remaining mission budget is never dispatched', async () => {
  const log: string[] = [];
  const { result, finalized } = await omegaMission({ requestLimit: 3,
    next: () => (log.length === 0 ? [aiTask('g2-batch-1', log, { estimatedRequests: 5 })] : []) });
  assert.deepEqual(log, [], 'a batch that cannot reserve its Judge requests does not start');
  assert.notEqual(result.terminalState, 'COMPLETED');
  assert.equal(finalized?.deferReason, 'request-budget-exhausted');
});

test('the Investigator Edition projects the adaptive stage: counters, reasons, dossier, uncited lines; model text escaped', async () => {
  const { readInvestigationSections } = await import('../src/report/investigation-sections.js');
  const { renderInvestigationSectionsHtml } = await import('../src/report/investigation-html.js');
  const s = setup(); const store = new LedgerStore(s.ledger); const d = daemon();
  const hostile = exp('exp-f', 1, 'FAIL');
  (hostile as { hypothesis: string }).hypothesis = '<script>alert(1)</script> appended events are rewritten';
  const inv = scripted([batch(hostile, exp('exp-h', 2)), batch(exp('exp-f2', 1, 'FAIL')), batch(exp('exp-h2', 2)), batch(exp('exp-f3', 1, 'FAIL'))]);
  try {
    const source = open(s, store, d.docker, inv.invoke, scripted([verdict('confirmed')]).invoke);
    await source.prepare();
    while (await runNext(source)) { /* run until the stage stops */ }
    await source.close();
    const cutoff = store.getMission(MISSION)!.seq;
    const sections = readInvestigationSections(s.ledger, MISSION, cutoff);
    const a = sections.adaptive!;
    assert.ok(a, 'present for a mission with an adaptive stage');
    assert.deepEqual(a.counters, { proposed: 5, structurallyValid: 5, rejected: 0, exactDuplicates: 3, behaviouralDuplicates: 0,
      novelAccepted: 2, executed: 2, held: 1, reproducibleFailures: 0, confirmedDefects: 1, ambiguous: 0, infrastructure: 0,
      nondeterministic: 0, invalid: 0 });
    assert.deepEqual(a.stop, { reason: 'novelty-exhausted', completedBatches: 4 });
    assert.equal(a.memoryOffered, 3); assert.equal(a.resources.investigatorCalls, 4); assert.equal(a.resources.judgeCalls, 1);
    assert.ok(a.resources.containersReserved >= 6);
    const readme = a.uncited.find(x => x.path === 'README.md')!;
    assert.equal(readme.totalLines, 4); assert.equal(readme.neverCited, 3, 'line 3 is the only cited line');
    const html = renderInvestigationSectionsHtml(sections);
    assert.match(html, /Adaptive investigation \(G2\)/u); assert.match(html, /novelty-exhausted/u);
    assert.match(html, /not repair-eligible/u); assert.match(html, /not a measure of behavioural coverage/u);
    assert.ok(!html.includes('<script>alert(1)</script>'), 'model-written text is escaped');
    const { readMorningVerdict } = await import('../src/report/morning-verdict.js');
    const verdictScope = readMorningVerdict(s.ledger, MISSION).scopeAndLimits;
    assert.ok(verdictScope.exploredScope.includes('Adaptive G2 investigation: 4 batches, 5 proposals, 2 novel experiments executed, 3 duplicates not executed, 1 Judge-confirmed'),
      JSON.stringify(verdictScope.exploredScope));
    assert.ok(verdictScope.unexploredScope.includes('Adaptive G2 stopped: novelty-exhausted'));
    assert.ok(verdictScope.limitations.some(x => x.includes('never repair-eligible')));
    const plain = readInvestigationSections(s.ledger, 'g2-m', 0);
    assert.equal(plain.adaptive, undefined, 'ledgers without an adaptive stage project exactly as before');
  } finally { store.close(); s.close(); }
});
