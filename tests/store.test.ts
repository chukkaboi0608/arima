import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { LedgerStore, MISSION_STATES, type LedgerEvent, type MissionState } from '../src/ledger/store.js';

const pins = {
  id: 'mission-1', configSha256: 'a'.repeat(64), baselineSha: 'b'.repeat(40),
  deadlineUtc: '2030-01-01T00:00:00Z',
};
const intent = { id: 'op-1', kind: 'publish', requestSha256: 'c'.repeat(64) };
const checkpoint = { state: 'BASELINED', checkpoint: '{"cursor":1}' } as const;
const crashChildFlag = '--ledger-crash-child';

if (process.argv[2] === crashChildFlag) {
  const store = new LedgerStore(process.argv[3]);
  store.createMission(pins);
  store.appendEvent(pins.id, 0, 'baseline', null, checkpoint);
  store.recordIntent(pins.id, 1, intent);
  // Both writes committed; leave the database open so SQLite must recover on reopen.
  process.kill(process.pid, 'SIGKILL');
  throw new Error('Crash fixture survived SIGKILL.');
}

function eventDetails(events: LedgerEvent[]) {
  return events.map(row => {
    assert.equal(Object.getPrototypeOf(row), Object.prototype);
    const { timestampUtc, ...event } = row;
    assert.equal(new Date(timestampUtc).toISOString(), timestampUtc);
    return event;
  });
}

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'ledger-'));
  chmodSync(dir, 0o700);
  const stores = new Set<LedgerStore>();
  t.after(() => {
    for (const store of stores) store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const path = join(dir, 'ledger.sqlite');
  return { dir, path, open() {
    const store = new LedgerStore(path);
    stores.add(store);
    return store;
  }, close(store: LedgerStore) {
    stores.delete(store);
    store.close();
  } };
}

test('migrates a fresh ledger to v1 and rejects unknown versions without changing data', t => {
  const f = fixture(t);
  const store = f.open();
  store.createMission(pins);
  f.close(store);
  const db = new DatabaseSync(f.path);
  try {
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 1);
    assert.equal(db.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal');
    for (const version of [-1, 2]) {
      db.exec(`PRAGMA user_version = ${version}`);
      assert.throws(f.open, /Unsupported ledger schema version/);
      assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, version);
    }
    db.exec('PRAGMA user_version = 1');
  } finally {
    db.close();
  }
  assert.deepEqual(f.open().getMission(pins.id), { ...pins, seq: 0, state: 'CREATED', checkpoint: null });
});

test('requires a private directory and rejects aliased database files', t => {
  const f = fixture(t);
  chmodSync(f.dir, 0o755);
  assert.throws(f.open, /private/);
  chmodSync(f.dir, 0o700);
  symlinkSync(join(f.dir, 'missing'), f.path);
  assert.throws(f.open, /regular/);
});

test('enforces pins, canonical states and bounded inputs', t => {
  const store = fixture(t).open();
  for (const bad of [{ id: 'x\n' }, { configSha256: 'x'.repeat(64) }, { baselineSha: 'aa' },
    { deadlineUtc: '2030-02-30T00:00:00Z' }]) {
    assert.throws(() => store.createMission({ ...pins, ...bad }), /Invalid ledger input/);
  }
  store.createMission(pins);
  assert.throws(() => store.createMission({ ...pins, configSha256: 'd'.repeat(64) }), /UNIQUE/);
  assert.equal(store.getMission(pins.id)?.configSha256, pins.configSha256);
  for (const state of MISSION_STATES) {
    const seq = store.getMission(pins.id)!.seq;
    assert.equal(store.appendEvent(pins.id, seq, 'state', null, { state, checkpoint: null }), seq + 1);
  }
  const seq = MISSION_STATES.length;
  assert.throws(() => store.appendEvent(pins.id, seq, 'state', null,
    { ...checkpoint, state: 'UNKNOWN' as MissionState }), /Invalid ledger input/);
  assert.throws(() => store.appendEvent(pins.id, seq, 'state', 'é'.repeat(32_769), checkpoint), /Invalid ledger input/);
  assert.throws(() => store.appendEvent(pins.id, seq, 'state', null,
    { ...checkpoint, checkpoint: 'x'.repeat(65_537) }), /Invalid ledger input/);
  assert.throws(() => store.appendEvent(pins.id, seq, 'operation-result', null, checkpoint), /Invalid ledger input/);
  assert.throws(() => store.recordIntent(pins.id, seq, { ...intent, requestSha256: 'bad' }), /Invalid ledger input/);
  assert.throws(() => store.recordResult(pins.id, seq, intent.id, 'é'.repeat(257)), /Invalid ledger input/);
  assert.throws(() => store.listEvents(pins.id, 0, 101), /Invalid ledger input/);
  assert.equal(store.getMission(pins.id)?.seq, seq);
});

test('validates event text and round-trips it through exclusive sequence pages', t => {
  const store = fixture(t).open();
  store.createMission(pins);
  const maxText = 'é'.repeat(32_768);
  for (const bad of ['a\0b', 'a\uD800b', 'a\uDC00b', `${maxText}x`]) {
    assert.throws(() => store.appendEvent(pins.id, 0, 'text', bad, checkpoint), /Invalid ledger input/);
    assert.throws(() => store.appendEvent(pins.id, 0, 'text', null,
      { ...checkpoint, checkpoint: bad }), /Invalid ledger input/);
  }

  const accepted = ['😀', 'first\nsecond', '', maxText];
  const expected = accepted.map((payload, index) => {
    const seq = index + 1;
    assert.equal(store.appendEvent(pins.id, index, 'text', payload, { ...checkpoint, checkpoint: payload }), seq);
    assert.equal(store.getMission(pins.id)?.checkpoint, payload);
    return { seq, kind: 'text', payload };
  });
  assert.deepEqual(eventDetails(store.listEvents(pins.id, 0, 2)), expected.slice(0, 2));
  assert.deepEqual(eventDetails(store.listEvents(pins.id, 2, 2)), expected.slice(2));
  assert.deepEqual(store.listEvents(pins.id, 4, 2), []);
});

test('rejects malformed and empty remote IDs but accepts the exact UTF-8 byte limit', t => {
  const store = fixture(t).open();
  store.createMission(pins);
  assert.equal(store.recordIntent(pins.id, 0, intent), 1);
  const remoteId = `😀\n${'é'.repeat(253)}x`;
  for (const bad of ['a\0b', 'a\uD800b', 'a\uDC00b', '', `${remoteId}x`]) {
    assert.throws(() => store.recordResult(pins.id, 1, intent.id, bad), /Invalid ledger input/);
  }
  assert.equal(store.recordResult(pins.id, 1, intent.id, remoteId), 2);
  assert.deepEqual(eventDetails(store.listEvents(pins.id, 1)), [
    { seq: 2, kind: 'operation-result', payload: JSON.stringify({ id: intent.id, remoteId }) },
  ]);
});

test('paginates plain unresolved operation rows by exclusive ID within a mission', t => {
  const store = fixture(t).open();
  const other = 'mission-2';
  store.createMission(pins);
  store.createMission({ ...pins, id: other });
  const later = { ...intent, id: 'op-3' };
  const resolved = { ...intent, id: 'op-2' };
  assert.equal(store.recordIntent(pins.id, 0, later), 1);
  assert.equal(store.recordIntent(pins.id, 1, intent), 2);
  assert.equal(store.recordIntent(pins.id, 2, resolved), 3);
  assert.equal(store.recordResult(pins.id, 3, resolved.id, 'remote-2'), 4);
  assert.equal(store.recordIntent(other, 0, { ...intent, id: 'op-0' }), 1);

  assert.deepEqual(store.listUnresolved(pins.id, '', 1), [
    { ...intent, missionId: pins.id, intentSeq: 2, resultSeq: null, remoteId: null },
  ]);
  assert.deepEqual(store.listUnresolved(pins.id, intent.id, 1), [
    { ...later, missionId: pins.id, intentSeq: 1, resultSeq: null, remoteId: null },
  ]);
  assert.deepEqual(store.listUnresolved(pins.id, later.id, 1), []);
});

test('rolls back stale writes and retains ordered events and the checkpoint on reopen', t => {
  const f = fixture(t);
  const store = f.open();
  store.createMission(pins);
  const second = f.open();
  assert.equal(store.appendEvent(pins.id, 0, 'preflight', null, { state: 'PREFLIGHT', checkpoint: null }), 1);
  assert.throws(() => second.appendEvent(pins.id, 0, 'baseline', null, checkpoint), /stale ledger sequence/);
  assert.equal(second.getMission(pins.id)?.state, 'PREFLIGHT');
  assert.equal(second.appendEvent(pins.id, 1, 'baseline', "it's pinned", checkpoint), 2);
  f.close(second);
  f.close(store);
  const reopened = f.open();
  assert.deepEqual(reopened.getMission(pins.id), { ...pins, ...checkpoint, seq: 2 });
  assert.deepEqual(eventDetails(reopened.listEvents(pins.id, 0, 1)), [{ seq: 1, kind: 'preflight', payload: null }]);
  assert.deepEqual(eventDetails(reopened.listEvents(pins.id, 1)), [{ seq: 2, kind: 'baseline', payload: "it's pinned" }]);
});

test('keeps unknown intents across restart, blocks duplicates, and records one result atomically', t => {
  const f = fixture(t);
  let store = f.open();
  const other = 'mission-2';
  store.createMission(pins);
  store.createMission({ ...pins, id: other });
  assert.equal(store.appendEvent(pins.id, 0, 'baseline', null, checkpoint), 1);
  assert.equal(store.recordIntent(pins.id, 1, intent), 2);
  f.close(store);
  store = f.open();
  assert.deepEqual(store.listUnresolved(pins.id), [{ ...intent, missionId: pins.id, intentSeq: 2,
    resultSeq: null, remoteId: null }]);
  assert.throws(() => store.recordIntent(pins.id, 2, intent), /UNIQUE/);
  assert.throws(() => store.recordIntent(other, 0, intent), /UNIQUE/);
  assert.deepEqual(store.listEvents(other), []);
  assert.throws(() => store.recordResult(other, 0, intent.id, 'remote-1'), /Missing or already resolved/);
  assert.throws(() => store.recordResult(pins.id, 1, intent.id, 'remote-1'), /stale ledger sequence/);
  assert.equal(store.getMission(other)?.seq, 0);
  assert.equal(store.listEvents(pins.id).length, 2);
  assert.equal(store.recordResult(pins.id, 2, intent.id, 'remote-1'), 3);
  assert.throws(() => store.recordResult(pins.id, 3, intent.id, 'remote-2'), /already resolved/);
  assert.throws(() => store.recordIntent(pins.id, 3, intent), /UNIQUE/);
  f.close(store);
  store = f.open();
  assert.deepEqual(store.listUnresolved(pins.id), []);
  assert.deepEqual(store.getMission(pins.id), { ...pins, ...checkpoint, seq: 3 });
  assert.deepEqual(eventDetails(store.listEvents(pins.id, 1)), [
    { seq: 2, kind: 'operation-intent', payload: JSON.stringify(intent) },
    { seq: 3, kind: 'operation-result', payload: JSON.stringify({ id: intent.id, remoteId: 'remote-1' }) },
  ]);
});

test('recovers a committed checkpoint and blocks duplicate intents after SIGKILL', t => {
  const f = fixture(t);
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), crashChildFlag, f.path],
    { timeout: 10_000, encoding: 'utf8' });
  assert.ifError(child.error);
  assert.equal(child.signal, 'SIGKILL', child.stderr);

  const store = f.open();
  const mission = { ...pins, ...checkpoint, seq: 2 };
  const unresolved = [{ ...intent, missionId: pins.id, intentSeq: 2, resultSeq: null, remoteId: null }];
  assert.deepEqual(store.getMission(pins.id), mission);
  assert.deepEqual(store.listUnresolved(pins.id), unresolved);
  const events = store.listEvents(pins.id);
  assert.deepEqual(eventDetails(events), [
    { seq: 1, kind: 'baseline', payload: null },
    { seq: 2, kind: 'operation-intent', payload: JSON.stringify(intent) },
  ]);
  assert.throws(() => store.recordIntent(pins.id, mission.seq, intent), /UNIQUE/);
  assert.deepEqual(store.getMission(pins.id), mission);
  assert.deepEqual(store.listUnresolved(pins.id), unresolved);
  assert.deepEqual(store.listEvents(pins.id), events);
});
