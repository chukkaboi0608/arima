import assert from 'node:assert/strict';
import { test } from 'node:test';
import { intentDescriptorSha256 } from '../src/ledger/store.js';
import {
  accountedBlackBoxDocker, containerUsage, hydrateRecordedFinding, reconcileRepairMission, recordDockerTime,
  REPAIR_MISSION_CONTAINER, REPAIR_MISSION_CONTAINER_DISPATCHED, REPAIR_MISSION_CONTAINER_RECONCILED,
} from '../src/local/benchmark-repair.js';
import type { BlackBoxDockerExec } from '../src/local/production-m3-runner.js';
import { productionRepairBlue } from '../src/local/production-repair-blue.js';
import { fixture } from './behavioral-repair-fixture.js';

const PLANNER = { propertyIds: ['P-N2-failed-condition-falls-through' as const], seed: 1, exhaustAfter: 200 };
const OWNER = 'a'.repeat(32), OTHER = 'b'.repeat(32);
const ok = { ok: true, exitCode: 0, timedOut: false, aborted: false, stdout: { bytes: Buffer.from(''), truncated: false },
  stderr: { bytes: Buffer.from(''), truncated: false } };
const fakeExec = (calls: string[]): BlackBoxDockerExec => (async (verb: string, args: readonly string[]) => {
  calls.push(`${verb}:${args.at(-1)}`);
  return ok;
}) as unknown as BlackBoxDockerExec;
const kinds = (f: Awaited<ReturnType<typeof fixture>>, kind: string) =>
  f.input.store.listEventsOfKinds(f.input.missionId, [kind]).map(e => JSON.parse(e.payload!) as Record<string, unknown>);

test('the recorded finding is rehydrated to its exact planned instance from the recorded exploration', async () => {
  const f = await fixture();
  try {
    const hydrated = hydrateRecordedFinding(f.input.store, f.input.missionId, f.input.finding.id, PLANNER);
    assert.deepEqual(hydrated.instance, f.input.instance);
    assert.deepEqual(hydrated.finding, f.input.finding);
    assert.throws(() => hydrateRecordedFinding(f.input.store, f.input.missionId, f.input.finding.id, { ...PLANNER, seed: 2 }),
      /Planner differs/u);
    assert.throws(() => hydrateRecordedFinding(f.input.store, f.input.missionId, 'prop-find-000000000000', PLANNER), /not found/u);
  } finally { f.close(); }
});

test('black-box containers are recorded before dispatch, counted durably, and refused beyond the ceiling', async () => {
  const f = await fixture();
  try {
    const { store, missionId } = f.input;
    const calls: string[] = [];
    const docker = accountedBlackBoxDocker(store, missionId, { maxContainers: 2, maxDockerMs: 600_000 }, fakeExec(calls));
    const name = (owner: string) => `arima-m3-blackbox-${owner}`;
    await docker('create', ['--name', name(OWNER), 'img'], {} as never);
    await docker('start', ['--attach', '--interactive', name(OWNER)], {} as never);
    // A pytest container is counted from its durable intent, recorded before dispatch.
    const descriptor = { kind: 'pytest' };
    store.recordIntent(missionId, store.getMission(missionId)!.seq, { id: 'baseline-pytest-x', kind: 'baseline.pytest',
      requestSha256: intentDescriptorSha256(missionId, { id: 'baseline-pytest-x', kind: 'baseline.pytest' }, descriptor) }, descriptor);
    recordDockerTime(store, missionId, 'pytest', 1500);
    assert.equal(containerUsage(store, missionId).containers, 2);
    assert.ok(containerUsage(store, missionId).dockerMs >= 1500);
    await assert.rejects(docker('create', ['--name', name(OTHER), 'img'], {} as never), /container budget exhausted/u);
    assert.deepEqual(calls, [`create:img`, `start:${name(OWNER)}`]); // the refused container never reached Docker
    assert.equal(kinds(f, REPAIR_MISSION_CONTAINER_DISPATCHED).length, 1);
    const time = accountedBlackBoxDocker(store, missionId, { maxContainers: 10, maxDockerMs: 1000 }, fakeExec(calls));
    await assert.rejects(time('create', ['--name', name(OTHER), 'img'], {} as never), /Docker time budget exhausted/u);
    await assert.rejects(docker('create', ['img'], {} as never), /owner missing/u);
  } finally { f.close(); }
});

test('reconciliation removes an interrupted container once, keeps it counted, and leaves the Blue operation alone', async () => {
  const f = await fixture();
  try {
    const { store, missionId } = f.input;
    const docker = accountedBlackBoxDocker(store, missionId, { maxContainers: 10, maxDockerMs: 600_000 }, fakeExec([]));
    await docker('create', ['--name', `arima-m3-blackbox-${OWNER}`, 'img'], {} as never); // killed before it reported
    const descriptor = { findingId: 'x' };
    store.recordIntent(missionId, store.getMission(missionId)!.seq, { id: 'repair-blue-1', kind: 'repair.blue',
      requestSha256: intentDescriptorSha256(missionId, { id: 'repair-blue-1', kind: 'repair.blue' }, descriptor) }, descriptor);
    const removed: string[] = [];
    const options = { removeContainer: async (name: string) => { removed.push(name); return 'removed' as const; },
      keepOperationIds: new Set<string>() };
    const first = await reconcileRepairMission(store, missionId, options);
    assert.deepEqual(first.containers, [{ owner: OWNER, result: 'removed' }]);
    assert.deepEqual(first.operations, []);
    assert.deepEqual(removed, [`arima-m3-blackbox-${OWNER}`]);
    assert.deepEqual((await reconcileRepairMission(store, missionId, options)).containers, []);
    assert.equal(kinds(f, REPAIR_MISSION_CONTAINER_RECONCILED).length, 1);
    assert.equal(kinds(f, REPAIR_MISSION_CONTAINER).length, 0);
    assert.equal(containerUsage(store, missionId).containers, 1);
    assert.deepEqual(store.listUnresolved(missionId).map(op => op.id), ['repair-blue-1']);
  } finally { f.close(); }
});

test('the runtime Blue adapter refuses an invalid installation before any dispatch', () => {
  assert.throws(() => productionRepairBlue({ tirion: 'tirion', home: '/h', configSet: 'c', providerProfile: 'p', receiptProvider: 'r',
    model: 'm', scratch: '/s', timeoutSeconds: 600 }), /Invalid discovery Tirion installation/u);
});
