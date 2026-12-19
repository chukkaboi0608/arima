import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runMissionWorkflow, type BaselineJournal } from '../src/adapters/omega.js';
import { intentDescriptorSha256, LedgerStore } from '../src/ledger/store.js';
import { APPROVED_BASELINE_TREE } from '../src/local/snapshot-baseline.js';
import { runMissionBaseline } from '../src/mission-baseline.js';

const pins = {
  id: 'synthetic-m1', configSha256: 'a'.repeat(64), baselineSha: 'bd42b38f3627e6bca7274fb4d9af2e105f75da7c',
  deadlineUtc: '2099-01-01T00:00:00Z',
};

type Adapters = Parameters<typeof runMissionBaseline>[2];
type Evidence = Awaited<ReturnType<Adapters['baseline']>>;

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'synthetic-m1-'));
  const open = () => new LedgerStore(join(dir, 'ledger.sqlite'));
  let store = open();
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.createMission(pins);
  return { store, reopen() { store.close(); return store = open(); } };
}

function syntheticEvidence(overrides: Partial<Evidence> = {}): Evidence {
  const body = { baselineSha: pins.baselineSha, brokerSucceeded: true, exitCode: 0, testsPassed: 3,
    testsFailed: 0, timedOut: false, oom: false, stdoutTruncated: false, stderrTruncated: false, ...overrides };
  const { baselineSha, brokerSucceeded, exitCode, testsPassed, testsFailed, timedOut, oom,
    stdoutTruncated, stderrTruncated } = body;
  const digest = createHash('sha256').update(JSON.stringify([
    'm1-baseline-evidence-v1', pins.id, pins.configSha256, baselineSha, pins.deadlineUtc,
    brokerSucceeded, exitCode, testsPassed, testsFailed, timedOut, oom, stdoutTruncated, stderrTruncated,
  ])).digest('hex');
  return { ...body, evidenceSha256: overrides.evidenceSha256 ?? digest };
}

const syntheticPreflight = () => pins;

test('synthetic M1 persists only the validated proof at the first BASELINED checkpoint', async t => {
  const db = fixture(t);
  const { store } = db;
  const proof = syntheticEvidence();
  const calls: string[] = [];
  const adapters = {
    preflight: () => {
      calls.push('preflight');
      assert.equal(store.getMission(pins.id)?.state, 'CREATED');
      return syntheticPreflight();
    },
    baseline: async (requested: Readonly<typeof pins>) => {
      calls.push('baseline');
      assert.deepEqual(requested, pins);
      const mission = store.getMission(pins.id)!;
      assert.equal(mission.state, 'PREFLIGHT');
      assert.deepEqual(JSON.parse(mission.checkpoint!).checkpoint.completedNodeIds, ['input', 'preflight']);
      return { ...proof, stdout: 'synthetic-raw-log', token: 'synthetic-secret' };
    },
  };
  await runMissionBaseline(store, pins, adapters);
  const reopened = db.reopen();
  const mission = reopened.getMission(pins.id)!;
  assert.equal(mission.state, 'BASELINED');
  assert.ok(mission.checkpoint);
  const events = reopened.listEvents(pins.id);
  assert.equal(events.at(-1)?.payload, mission.checkpoint);
  let baselineCheckpoint: string | undefined;
  for (const { payload } of events) {
    assert.ok(payload);
    assert.doesNotMatch(payload, /synthetic-raw-log|synthetic-secret/);
    const { workflowRunId, checkpoint, checksum, baselineProof } = JSON.parse(payload);
    if (checkpoint.completedNodeIds.includes('baseline')) {
      baselineCheckpoint ??= payload;
      assert.deepEqual(baselineProof, proof);
      assert.equal(checksum, createHash('sha256').update(JSON.stringify([
        pins, workflowRunId, checkpoint, { baselineProof },
      ])).digest('hex'));
    } else {
      assert.equal(baselineProof, undefined);
    }
  }
  assert.ok(baselineCheckpoint);
  await assert.rejects(runMissionBaseline(reopened, pins, adapters), /fresh mission/);
  assert.deepEqual(calls, ['preflight', 'baseline']);

  // Replay from just after the durable baseline step, without calling either adapter again.
  reopened.appendEvent(pins.id, mission.seq, 'fixture', null, { state: 'BASELINED', checkpoint: baselineCheckpoint });
  const step = async () => { assert.fail('completed step was replayed'); };
  await runMissionWorkflow(reopened, pins, { requireBaselineProof: true, preflight: step, baseline: step });
  const replayed = reopened.getMission(pins.id)!;
  assert.equal(replayed.state, 'BASELINED');
  const saved = JSON.parse(replayed.checkpoint!);
  assert.deepEqual(saved.baselineProof, proof);
  assert.deepEqual(saved.checkpoint.completedNodeIds, ['input', 'preflight', 'baseline', 'final']);

  // Even a replacement with internally valid evidence must match the saved checkpoint checksum.
  reopened.appendEvent(pins.id, replayed.seq, 'fixture', null, { state: 'BASELINED',
    checkpoint: JSON.stringify({ ...saved, baselineProof: syntheticEvidence({ testsPassed: 4 }) }) });
  await assert.rejects(runMissionWorkflow(reopened, pins, { preflight: step, baseline: step }), /Invalid Omega checkpoint/);
});

test('synthetic M1 does not dispatch on a mismatched preflight proof', async t => {
  const { store } = fixture(t);
  let calls = 0;
  await assert.rejects(runMissionBaseline(store, pins, {
    preflight: () => ({ ...pins, configSha256: 'b'.repeat(64) }),
    baseline: async () => { calls++; return syntheticEvidence(); },
  }));
  assert.equal(calls, 0);
  assert.equal(store.getMission(pins.id)?.state, 'CREATED');
});

test('synthetic M1 leaves durable PREFLIGHT when broker evidence is missing or invalid', async t => {
  const cases: Record<string, () => Promise<unknown>> = {
    'missing evidence': async () => undefined,
    'cancelled broker': async () => { throw new DOMException('Synthetic cancellation', 'AbortError'); },
    'broker rejection': async () => { throw new Error('Synthetic broker rejection'); },
    'wrong SHA': async () => syntheticEvidence({ baselineSha: 'b'.repeat(40) }),
    'missing digest': async () => ({ ...syntheticEvidence(), evidenceSha256: undefined }),
    'malformed digest': async () => syntheticEvidence({ evidenceSha256: 'not-a-digest' }),
    'well-formed but wrong digest': async () => syntheticEvidence({ evidenceSha256: 'b'.repeat(64) }),
    'zero passed': async () => syntheticEvidence({ testsPassed: 0 }),
    'non-integer passed': async () => syntheticEvidence({ testsPassed: 0.5 }),
    'failures': async () => syntheticEvidence({ testsFailed: 1 }),
    'broker did not succeed despite zero exit': async () => syntheticEvidence({ brokerSucceeded: false }),
    'nonzero exit': async () => syntheticEvidence({ exitCode: 1 }),
    'timeout': async () => syntheticEvidence({ timedOut: true }),
    'OOM': async () => syntheticEvidence({ oom: true }),
    'stdout truncated': async () => syntheticEvidence({ stdoutTruncated: true }),
    'stderr truncated': async () => syntheticEvidence({ stderrTruncated: true }),
    'missing status flag': async () => ({ ...syntheticEvidence(), oom: undefined }),
  };
  for (const [name, result] of Object.entries(cases)) {
    await t.test(name, async t => {
      const db = fixture(t);
      let calls = 0;
      const adapters = {
        preflight: syntheticPreflight,
        baseline: async () => { calls++; return await result() as Evidence; },
      };
      await assert.rejects(runMissionBaseline(db.store, pins, adapters));
      const store = db.reopen();
      assertOnlyPreflight(store);
      await assert.rejects(runMissionBaseline(store, pins, adapters), /fresh mission/);
      assert.equal(calls, 1);
    });
  }
});

function assertOnlyPreflight(store: LedgerStore) {
  const mission = store.getMission(pins.id)!;
  assert.equal(mission.state, 'PREFLIGHT');
  assert.deepEqual(JSON.parse(mission.checkpoint!).checkpoint.completedNodeIds, ['input', 'preflight']);
  for (const { kind, payload } of store.listEvents(pins.id)) {
    if (kind !== 'workflow.checkpointed') continue;
    const saved = JSON.parse(payload!);
    assert.equal(saved.baselineProof, undefined);
    assert.ok(!saved.checkpoint.completedNodeIds.includes('baseline'));
  }
}

const provenance = {
  imageId: `sha256:${'c'.repeat(64)}`,
  baseImageId: `sha256:${'d'.repeat(64)}`,
  sourceTreeDigest: APPROVED_BASELINE_TREE,
  sourceArchiveSha256: '4'.repeat(64),
  wheelManifestDigest: 'e'.repeat(64),
  wheelArchiveSha256: '5'.repeat(64),
  containerId: '6'.repeat(64),
  testsSkipped: 2,
};

function productionEvidence() {
  const proof = syntheticEvidence();
  const { baselineSha, brokerSucceeded, exitCode, testsPassed, testsFailed, timedOut, oom,
    stdoutTruncated, stderrTruncated } = proof;
  const evidenceSha256 = createHash('sha256').update(JSON.stringify([
    'm1-baseline-evidence-v2', pins.id, pins.configSha256, baselineSha, pins.deadlineUtc,
    brokerSucceeded, exitCode, testsPassed, testsFailed, timedOut, oom, stdoutTruncated, stderrTruncated,
    provenance.imageId, provenance.baseImageId, provenance.sourceTreeDigest, provenance.sourceArchiveSha256,
    provenance.wheelManifestDigest, provenance.wheelArchiveSha256, provenance.containerId, provenance.testsSkipped,
  ])).digest('hex');
  return { ...proof, evidenceSha256, provenance };
}

const productionAdapters = (baseline: () => Promise<Evidence & { provenance: typeof provenance }>): Adapters =>
  ({ requireProductionProof: true, preflight: syntheticPreflight, baseline });

test('production M1 records provenance together with the first baseline checkpoint', async t => {
  const db = fixture(t);
  const proof = productionEvidence();
  await runMissionBaseline(db.store, pins, productionAdapters(async () => ({
    ...proof, provenance: { ...provenance, imageTag: 'unused-tag' },
  })));
  const store = db.reopen();
  const events = store.listEvents(pins.id);
  const baselined = events.map(event => JSON.parse(event.payload!))
    .filter(event => event.checkpoint.completedNodeIds.includes('baseline'));
  assert.ok(baselined.length);
  for (const checkpoint of baselined) {
    assert.deepEqual(checkpoint.baselineProof, proof);
    assert.equal(Object.hasOwn(checkpoint, 'productionBaselineProof'), false);
    assert.equal(checkpoint.checksum, checkpointChecksum(checkpoint));
  }
  assert.equal(events.at(-1)?.payload, store.getMission(pins.id)?.checkpoint);
});

function checkpointChecksum(saved: { workflowRunId: string; resumedFromRunId?: string;
  checkpoint: unknown; baselineProof: Evidence }): string {
  const fields: unknown[] = [pins, saved.workflowRunId, saved.checkpoint];
  if (saved.resumedFromRunId !== undefined) fields.push(saved.resumedFromRunId);
  fields.push({ baselineProof: saved.baselineProof });
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

test('Omega restores valid production proof but rejects tampered provenance even with a new checkpoint checksum', async t => {
  const { store } = fixture(t);
  const proof = productionEvidence();
  const controller = new AbortController();
  const append = store.appendEvent.bind(store);
  t.mock.method(store, 'appendEvent', (...args: Parameters<LedgerStore['appendEvent']>) => {
    const seq = append(...args);
    if (args[4].state === 'BASELINED') controller.abort();
    return seq;
  });
  await runMissionBaseline(store, pins, productionAdapters(async () => proof), controller.signal);
  const mission = store.getMission(pins.id)!;
  assert.ok(controller.signal.aborted);
  assert.deepEqual(JSON.parse(mission.checkpoint!).checkpoint.completedNodeIds, ['input', 'preflight', 'baseline', 'final']);
  const first = store.listEvents(pins.id).map(event => JSON.parse(event.payload!))
    .find(saved => saved.checkpoint.completedNodeIds.length === 3);
  assert.ok(first);
  let seq = append(pins.id, mission.seq, 'fixture', null, { state: 'BASELINED', checkpoint: JSON.stringify(first) });
  const step = async () => { assert.fail('completed step was replayed'); };
  const steps = { requireBaselineProof: true, requireProductionProof: true, preflight: step, baseline: step } as const;
  await runMissionWorkflow(store, pins, steps, controller.signal);
  const restored = store.getMission(pins.id)!;
  const saved = JSON.parse(restored.checkpoint!);
  assert.deepEqual(saved.baselineProof, proof);
  seq = restored.seq;

  for (const baselineProof of [syntheticEvidence(), ...[
    { imageId: `sha256:${'1'.repeat(64)}` }, { baseImageId: `sha256:${'2'.repeat(64)}` },
    { sourceTreeDigest: '3'.repeat(40) }, { sourceArchiveSha256: '7'.repeat(64) },
    { wheelManifestDigest: '8'.repeat(64) }, { wheelArchiveSha256: '9'.repeat(64) },
    { containerId: 'a'.repeat(64) }, { testsSkipped: 0 },
  ].map(change => ({ ...proof, provenance: { ...provenance, ...change } }))]) {
    const tampered = { ...saved, baselineProof };
    tampered.checksum = checkpointChecksum(tampered);
    seq = append(pins.id, seq, 'fixture', null, { state: 'BASELINED', checkpoint: JSON.stringify(tampered) });
    await assert.rejects(runMissionWorkflow(store, pins, steps), /Invalid Omega checkpoint/);
    assert.equal(store.getMission(pins.id)?.seq, seq);
  }
});

test('production M1 rejects invalid staged provenance', async t => {
  for (const [field, value] of Object.entries({ imageId: 'arima-baseline:tag', baseImageId: provenance.imageId,
    sourceTreeDigest: '0'.repeat(40), wheelManifestDigest: 'invalid', sourceArchiveSha256: 'invalid',
    wheelArchiveSha256: 'invalid', containerId: 'invalid', testsSkipped: -1 })) {
    await t.test(field, async t => {
      const db = fixture(t);
      await assert.rejects(runMissionBaseline(db.store, pins, productionAdapters(async () => ({
        ...productionEvidence(), provenance: { ...provenance, [field]: value },
      }))));
      assertOnlyPreflight(db.reopen());
    });
  }
});

test('cancellation after proof validation prevents the durable baseline checkpoint', async t => {
  const db = fixture(t);
  const controller = new AbortController();
  const reason = new Error('cancelled just before checkpoint');
  let returned = false, checks = 0;
  const listUnresolved = db.store.listUnresolved.bind(db.store);
  t.mock.method(db.store, 'listUnresolved', (...args: Parameters<LedgerStore['listUnresolved']>) => {
    // First guard is after validating the tool result; the next is in the checkpoint observer.
    if (returned && ++checks === 2) controller.abort(reason);
    return listUnresolved(...args);
  });
  await assert.rejects(runMissionBaseline(db.store, pins, productionAdapters(async () => {
    returned = true;
    return productionEvidence();
  }), controller.signal), error => error === reason);
  assertOnlyPreflight(db.reopen());
});

test('valid proof returned at the deadline cannot advance the mission', async t => {
  const db = fixture(t);
  let baselineReturned = false;
  const now = Date.now.bind(Date);
  const clock = t.mock.method(Date, 'now', () => baselineReturned ? Date.parse(pins.deadlineUtc) : now());
  try {
    await assert.rejects(runMissionBaseline(db.store, pins, {
      preflight: syntheticPreflight,
      baseline: async () => {
        assert.equal(db.store.getMission(pins.id)?.state, 'PREFLIGHT');
        const proof = syntheticEvidence();
        baselineReturned = true;
        return proof;
      },
    }));
  } finally {
    clock.mock.restore();
  }
  assert.ok(baselineReturned);
  assertOnlyPreflight(db.reopen());
});

const descriptor = { role: 'fixture', resource: 'synthetic-reference' };
const reference = 'fixture-verified';
function operation(id: string) {
  const op = { id, kind: 'fixture.ownership' };
  return { ...op, requestSha256: intentDescriptorSha256(pins.id, op, descriptor) };
}

test('baseline journal commits validated intents and results before accepting unchanged proof', async t => {
  const db = fixture(t);
  const { store } = db;
  const proof = syntheticEvidence();
  const first = operation('first'), second = operation('second');
  let captured: BaselineJournal | undefined;
  let preflightSeq = 0;
  await runMissionBaseline(store, pins, {
    preflight: syntheticPreflight,
    baseline: async (requested, journal) => {
      assert.deepEqual(requested, pins);
      captured = journal;
      preflightSeq = store.getMission(pins.id)!.seq;
      assert.throws(() => journal.recordIntent(first, { role: 'wrong' }), /Invalid ledger input/);
      assert.throws(() => journal.recordIntent(first, undefined!), /requires a descriptor/);
      assert.equal(store.getMission(pins.id)?.seq, preflightSeq);
      assert.equal(journal.recordIntent(first, descriptor), undefined);
      assert.deepEqual(store.getIntentDescriptor(pins.id, first.id), descriptor);
      await Promise.resolve();
      journal.recordIntent(second, descriptor);
      assert.deepEqual(store.listUnresolved(pins.id).map(op => op.id), [first.id, second.id]);
      assert.throws(() => journal.recordResult('missing', reference), /Missing or already resolved/);
      assert.throws(() => journal.recordResult(first.id, ''), /Invalid ledger input/);
      assert.equal(store.getMission(pins.id)?.seq, preflightSeq + 2);
      assert.equal(journal.recordResult(first.id, reference), undefined);
      journal.recordResult(second.id, reference);
      return proof;
    },
  });
  const closedJournal = captured;
  assert.ok(closedJournal);
  assert.throws(() => closedJournal.recordIntent(operation('late'), descriptor), /outside the active baseline callback/);
  assert.throws(() => closedJournal.recordResult(first.id, reference), /outside the active baseline callback/);
  const reopened = db.reopen();
  assert.deepEqual(reopened.listUnresolved(pins.id), []);
  const events = reopened.listEvents(pins.id, preflightSeq);
  assert.deepEqual(events.slice(0, 4).map(event => event.kind), [
    'operation-intent', 'operation-intent', 'operation-result', 'operation-result',
  ]);
  assert.deepEqual(JSON.parse(events[2].payload!), { id: first.id, remoteId: reference });
  assert.equal(events[4].kind, 'workflow.checkpointed');
  const checkpoint = JSON.parse(events[4].payload!);
  assert.deepEqual(checkpoint.baselineProof, proof);
  assert.equal(checkpoint.checksum, checkpointChecksum(checkpoint));
});

test('an unresolved journal intent blocks baseline proof and subsequent workflow entry', async t => {
  const { store } = fixture(t);
  const op = operation('unresolved');
  let captured: BaselineJournal | undefined;
  await assert.rejects(runMissionBaseline(store, pins, {
    preflight: syntheticPreflight,
    baseline: async (_pins, journal) => {
      captured = journal;
      journal.recordIntent(op, descriptor);
      return syntheticEvidence();
    },
  }));
  assertOnlyPreflight(store);
  assert.deepEqual(store.listUnresolved(pins.id).map(op => op.id), [op.id]);
  const closedJournal = captured;
  assert.ok(closedJournal);
  assert.throws(() => closedJournal.recordResult(op.id, reference), /outside the active baseline callback/);
  const unexpected = async () => { assert.fail('blocked workflow dispatched a step'); };
  await assert.rejects(runMissionWorkflow(store, pins, { preflight: unexpected, baseline: unexpected }), /unresolved operations/);
});

test('baseline journal does not adopt an external sequence for intent or result writes', async t => {
  const { store } = fixture(t);
  const own = operation('own'), next = operation('next');
  let externalSeq = 0;
  let staleRejections = 0;
  await assert.rejects(runMissionBaseline(store, pins, {
    preflight: syntheticPreflight,
    baseline: async (_pins, journal) => {
      journal.recordIntent(own, descriptor);
      const { seq, state, checkpoint } = store.getMission(pins.id)!;
      externalSeq = store.appendEvent(pins.id, seq, 'fixture.external', null, { state, checkpoint });
      assert.throws(() => journal.recordIntent(next, descriptor), /stale ledger sequence/);
      staleRejections++;
      assert.throws(() => journal.recordResult(own.id, reference), /stale ledger sequence/);
      staleRejections++;
      return syntheticEvidence();
    },
  }));
  assert.equal(staleRejections, 2);
  assertOnlyPreflight(store);
  assert.equal(store.getMission(pins.id)?.seq, externalSeq);
  assert.deepEqual(store.listUnresolved(pins.id).map(op => op.id), [own.id]);
  assert.equal(store.getIntentDescriptor(pins.id, next.id), undefined);
});

test('cancellation blocks new journal intents but permits cleanup of an existing intent', async t => {
  const { store } = fixture(t);
  const controller = new AbortController();
  const reason = new Error('fixture cancellation');
  const own = operation('cleanup'), next = operation('blocked');
  await assert.rejects(runMissionBaseline(store, pins, {
    preflight: syntheticPreflight,
    baseline: async (_pins, journal) => {
      journal.recordIntent(own, descriptor);
      controller.abort(reason);
      assert.throws(() => journal.recordIntent(next, descriptor), error => error === reason);
      journal.recordResult(own.id, reference);
      return syntheticEvidence();
    },
  }, controller.signal), error => error === reason);
  assertOnlyPreflight(store);
  assert.deepEqual(store.listUnresolved(pins.id), []);
  assert.equal(store.getIntentDescriptor(pins.id, next.id), undefined);
  assert.equal(store.listEvents(pins.id).at(-1)?.kind, 'operation-result');
});

test('resumeFromPreflight resumes a reconciled PREFLIGHT checkpoint into BASELINED only when unresolved is empty', async t => {
  const db = fixture(t);
  const { store } = db;
  const proof = syntheticEvidence();
  const calls: string[] = [];
  await assert.rejects(runMissionBaseline(store, pins, {
    preflight: () => { calls.push('preflight'); return syntheticPreflight(); },
    baseline: async () => { calls.push('baseline-fail'); throw new Error('interrupted'); },
  }), /Omega mission workflow did not succeed/);
  assert.equal(store.getMission(pins.id)?.state, 'PREFLIGHT');

  // Default (resumeFromPreflight=false) still refuses non-CREATED missions.
  await assert.rejects(runMissionBaseline(store, pins, {
    preflight: () => { calls.push('unexpected-preflight'); return syntheticPreflight(); },
    baseline: async () => proof,
  }), /fresh mission/);

  // Explicit resumeFromPreflight=true refuses if unresolved operations remain.
  const unresolvedOp = operation('unresolved');
  store.recordIntent(pins.id, store.getMission(pins.id)!.seq, unresolvedOp, descriptor);
  await assert.rejects(runMissionBaseline(store, pins, {
    preflight: () => { calls.push('unexpected-preflight'); return syntheticPreflight(); },
    baseline: async () => proof,
  }, undefined, true), /fresh mission/);
  store.recordResult(pins.id, store.getMission(pins.id)!.seq, unresolvedOp.id, reference);

  // Once reconciled (zero unresolved), resumeFromPreflight=true skips preflight and reaches BASELINED.
  const reopened = db.reopen();
  await runMissionBaseline(reopened, pins, {
    preflight: () => { calls.push('unexpected-preflight'); return syntheticPreflight(); },
    baseline: async () => { calls.push('baseline-ok'); return proof; },
  }, undefined, true);
  assert.equal(reopened.getMission(pins.id)?.state, 'BASELINED');
  assert.deepEqual(calls, ['preflight', 'baseline-fail', 'baseline-ok']);
});
