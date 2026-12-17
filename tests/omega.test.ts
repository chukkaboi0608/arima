import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runMissionWorkflow } from '../src/adapters/omega.js';
import { LedgerStore } from '../src/ledger/store.js';

const pins = {
  id: 'mission-1', configSha256: 'a'.repeat(64), baselineSha: 'b'.repeat(40),
  deadlineUtc: '2099-01-01T00:00:00Z',
};

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'omega-'));
  chmodSync(dir, 0o700);
  const open = () => new LedgerStore(join(dir, 'ledger.sqlite'));
  let store = open();
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { store, reopen() { store.close(); return store = open(); } };
}

test('resumes the SDK workflow from durable preflight without repeating it', async t => {
  const db = fixture(t);
  let store = db.store;
  store.createMission(pins);
  const calls: string[] = [];
  const steps = {
    preflight: async () => { calls.push('preflight'); },
    baseline: async () => {
      calls.push('baseline');
      assert.equal(store.getMission(pins.id)?.state, 'PREFLIGHT');
    },
  };
  const interruption = new Error('interrupted after preflight');
  await assert.rejects(runMissionWorkflow(store, pins, {
    ...steps,
    afterPreflightCheckpoint: () => {
      assert.equal(store.getMission(pins.id)?.state, 'PREFLIGHT');
      throw interruption;
    },
  }), error => error === interruption);
  assert.deepEqual(calls, ['preflight']);

  store = db.reopen();
  const preflight = store.getMission(pins.id)!;
  assert.equal(preflight.state, 'PREFLIGHT');
  assert.ok(preflight.checkpoint);
  const saved = JSON.parse(preflight.checkpoint);
  assert.ok(saved.workflowRunId);
  assert.equal(saved.resumedFromRunId, undefined);
  assert.ok(saved.checkpoint.graphFingerprint);
  assert.deepEqual(saved.checkpoint.completedNodeIds, ['input', 'preflight']);
  const [event] = store.listEvents(pins.id, preflight.seq - 1);
  assert.equal(event.kind, 'workflow.checkpointed');
  assert.equal(event.payload, preflight.checkpoint);

  for (const mismatch of [{ configSha256: 'd'.repeat(64) }, { baselineSha: 'e'.repeat(40) },
    { deadlineUtc: '2099-01-02T00:00:00Z' }]) {
    await assert.rejects(runMissionWorkflow(store, { ...pins, ...mismatch }, steps), /pins do not match/);
  }
  assert.deepEqual(store.getMission(pins.id), preflight);
  assert.deepEqual(calls, ['preflight']);

  await runMissionWorkflow(store, pins, steps);
  assert.deepEqual(calls, ['preflight', 'baseline']);
  const final = store.getMission(pins.id)!;
  assert.equal(final.id, preflight.id);
  assert.equal(final.state, 'BASELINED');
  assert.ok(final.checkpoint);
  const resumed = JSON.parse(final.checkpoint);
  assert.ok(resumed.workflowRunId);
  assert.notEqual(resumed.workflowRunId, saved.workflowRunId);
  assert.equal(resumed.resumedFromRunId, saved.workflowRunId);
  assert.equal(resumed.checkpoint.graphFingerprint, saved.checkpoint.graphFingerprint);

  const resumedEvents = store.listEvents(pins.id, preflight.seq);
  assert.ok(resumedEvents.length > 0);
  assert.equal(resumedEvents.at(-1)?.payload, final.checkpoint);
  for (const event of resumedEvents) {
    assert.equal(event.kind, 'workflow.checkpointed');
    const checkpoint = JSON.parse(event.payload!);
    assert.equal(checkpoint.workflowRunId, resumed.workflowRunId);
    assert.equal(checkpoint.resumedFromRunId, saved.workflowRunId);
    assert.equal(Object.hasOwn(checkpoint, 'baselineProof'), false);
    assert.equal(checkpoint.checksum, createHash('sha256').update(JSON.stringify([
      pins, checkpoint.workflowRunId, checkpoint.checkpoint, checkpoint.resumedFromRunId,
    ])).digest('hex'));
  }

  const damagedLineage = { ...resumed, resumedFromRunId: `${saved.workflowRunId}-changed` };
  const damagedLineageSeq = store.appendEvent(pins.id, final.seq, 'fixture', null, {
    state: 'BASELINED', checkpoint: JSON.stringify(damagedLineage),
  });
  await assert.rejects(runMissionWorkflow(store, pins, steps), /Invalid Omega checkpoint/);

  // A damaged saved payload must not be handed back to the SDK or trigger a fresh run.
  const damaged = JSON.parse(preflight.checkpoint);
  damaged.workflowRunId += '-changed';
  let seq = store.appendEvent(pins.id, damagedLineageSeq, 'fixture', null, { state: 'PREFLIGHT', checkpoint: JSON.stringify(damaged) });
  await assert.rejects(runMissionWorkflow(store, pins, steps), /Invalid Omega checkpoint/);

  // A matching checksum cannot make an out-of-order or incomplete prefix valid.
  const { workflowRunId } = saved;
  for (const completedNodeIds of [['preflight', 'input'], ['input', 'baseline'], ['input', 'input']]) {
    const checkpoint = { ...saved.checkpoint, completedNodeIds };
    const checksum = createHash('sha256').update(JSON.stringify([pins, workflowRunId, checkpoint])).digest('hex');
    seq = store.appendEvent(pins.id, seq, 'fixture', null, {
      state: 'PREFLIGHT', checkpoint: JSON.stringify({ workflowRunId, checkpoint, checksum }),
    });
    await assert.rejects(runMissionWorkflow(store, pins, steps), /Invalid Omega checkpoint/);
  }
  assert.deepEqual(calls, ['preflight', 'baseline']);
});

test('refuses expired missions, unresolved operations, and unusable checkpoints before dispatch', async t => {
  const { store } = fixture(t);
  let calls = 0;
  const step = async () => { calls++; };
  const steps = { preflight: step, baseline: step };
  const expired = { ...pins, id: 'expired', deadlineUtc: '2000-01-01T00:00:00Z' };
  store.createMission(expired);
  await assert.rejects(runMissionWorkflow(store, expired, steps), /deadline/);

  store.createMission(pins);
  let seq = store.recordIntent(pins.id, 0, { id: 'op-1', kind: 'test', requestSha256: 'c'.repeat(64) });
  await assert.rejects(runMissionWorkflow(store, pins, steps), /unresolved operations/);
  seq = store.recordResult(pins.id, seq, 'op-1', 'result');
  for (const checkpoint of [null, '{', JSON.stringify({ workflowRunId: 'run-1',
    checkpoint: { completedNodeIds: ['preflight'] } })]) {
    seq = store.appendEvent(pins.id, seq, 'fixture', null, { state: 'PREFLIGHT', checkpoint });
    await assert.rejects(runMissionWorkflow(store, pins, steps), /Invalid Omega checkpoint/);
  }
  assert.equal(calls, 0);
});
