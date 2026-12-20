import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { isTransientLedgerError, runCrashWatcher, sqliteSnapshotReader, type LedgerSnapshot, type WatcherDeps,
  type WatcherOptions } from '../src/investigation/crash-watcher.js';

// The g1-acceptance-r2 drill silently did not happen: the watcher died on 'database is locked' while the ledger was being
// created and recorded nothing. These tests drive the replacement with scripted dependencies and a real SQLite lock.
const OWNER = 'a'.repeat(32);
const snap = (results: number, owner: string | null, executed: readonly string[] = []): LedgerSnapshot =>
  ({ results, lastDispatchedOwner: owner, executedOwners: new Set(executed) });
const options = (over: Partial<WatcherOptions> = {}): WatcherOptions => ({ ledgerPath: '/ledger', missionId: 'm', minResults: 3, pollMs: 1,
  pidTimeoutMs: 50, maxWatchMs: 10_000, transientRetryLimit: 5, postKillTimeoutMs: 20, onReady: () => undefined, ...over });
function locked(): Error { return Object.assign(new Error('database is locked'), { errcode: 5 }); }
interface Script { snapshots: (() => LedgerSnapshot)[]; container?: { status: string; ownerLabel: string | null };
  surviveKill?: boolean; dockerDown?: boolean; pid?: number | null; aliveFor?: number }
function deps(s: Script) {
  let clock = 0; let alive = true; let polls = 0; const kills: number[] = []; const order: string[] = [];
  const d: WatcherDeps = {
    readSnapshot: () => { polls++; if (s.aliveFor !== undefined && polls > s.aliveFor) alive = false;
      const next = s.snapshots.length > 1 ? s.snapshots.shift()! : s.snapshots[0]!; return next(); },
    containerState: async () => { if (s.dockerDown) throw new Error('docker down'); return s.container ?? { status: 'running', ownerLabel: OWNER }; },
    processAlive: () => alive,
    kill: pid => { kills.push(pid); if (!s.surviveKill) alive = false; },
    readPid: () => { order.push('readPid'); return s.pid === undefined ? 4242 : s.pid; },
    sleep: async ms => { clock += ms; }, now: () => clock,
  };
  return { d, kills, order };
}

test('transient lock and initialisation errors are retried (bounded) and the drill still kills during a running owned container', async () => {
  const { d, kills } = deps({ snapshots: [() => { throw locked(); }, () => { throw new Error('no such table: events'); },
    () => { throw new Error('unable to open database file'); }, () => snap(3, OWNER)] });
  const result = await runCrashWatcher(options(), d);
  assert.equal(result.outcome, 'killed'); assert.deepEqual(kills, [4242]);
  assert.equal(result.transientErrors, 3);
  if (result.outcome === 'killed') { assert.equal(result.containerStatusAtKill, 'running'); assert.equal(result.owner, OWNER); }
});

test('readiness is established before the mission pid is requested; without docker there is no readiness and no drill', async () => {
  const order: string[] = [];
  const { d } = deps({ snapshots: [() => snap(3, OWNER)] });
  const wrapped: WatcherDeps = { ...d, readPid: () => { order.push('readPid'); return d.readPid(); } };
  await runCrashWatcher(options({ onReady: () => order.push('ready') }), wrapped);
  assert.deepEqual(order.slice(0, 2), ['ready', 'readPid']);
  let ready = false;
  const down = deps({ snapshots: [() => snap(3, OWNER)], dockerDown: true });
  const failed = await runCrashWatcher(options({ onReady: () => { ready = true; } }), down.d);
  assert.deepEqual([failed.outcome, ready, down.kills.length], ['watcher-failed', false, 0]);
});

test('persistent locking beyond the retry bound fails explicitly instead of passing as a drill', async () => {
  const { d, kills } = deps({ snapshots: [() => { throw locked(); }] });
  const result = await runCrashWatcher(options({ transientRetryLimit: 4 }), d);
  assert.deepEqual([result.outcome, kills.length], ['watcher-failed', 0]);
  if (result.outcome === 'watcher-failed') assert.equal(result.reason, 'transient-ledger-errors-exceeded');
});

test('a non-transient ledger error fails explicitly', async () => {
  const { d } = deps({ snapshots: [() => { throw new Error('file is not a database'); }] });
  const result = await runCrashWatcher(options(), d);
  assert.equal(result.outcome, 'watcher-failed');
});

test('no kill unless the owned container is actually running with a matching owner label', async () => {
  for (const container of [{ status: 'created', ownerLabel: OWNER }, { status: 'exited', ownerLabel: OWNER },
    { status: 'absent', ownerLabel: null }, { status: 'running', ownerLabel: 'b'.repeat(32) }]) {
    const { d, kills } = deps({ snapshots: [() => snap(5, OWNER)], container, aliveFor: 20 });
    const result = await runCrashWatcher(options(), d);
    assert.deepEqual([result.outcome, kills.length], ['no-qualifying-container', 0], JSON.stringify(container));
  }
  // Too few results, or the last dispatched container already executed: no kill either.
  for (const s of [snap(2, OWNER), snap(3, OWNER, [OWNER]), snap(3, null)]) {
    const { d, kills } = deps({ snapshots: [() => s], aliveFor: 20 });
    assert.equal((await runCrashWatcher(options(), d)).outcome, 'no-qualifying-container'); assert.equal(kills.length, 0);
  }
});

test('the kill counts only when process termination is independently observed', async () => {
  const { d, kills } = deps({ snapshots: [() => snap(3, OWNER)], surviveKill: true });
  const result = await runCrashWatcher(options(), d);
  assert.deepEqual([result.outcome, kills.length], ['watcher-failed', 1]);
  if (result.outcome === 'watcher-failed') assert.equal(result.reason, 'process-survived-sigkill');
});

test('a mission pid that never appears fails explicitly', async () => {
  const { d, kills } = deps({ snapshots: [() => snap(3, OWNER)], pid: null });
  const result = await runCrashWatcher(options(), d);
  assert.deepEqual([result.outcome, kills.length], ['watcher-failed', 0]);
});

test('the SQLite reader classifies a missing ledger, an uninitialised ledger and an exclusive lock as transient', () => {
  const dir = mkdtempSync(join(tmpdir(), 'watcher-sqlite-')); chmodSync(dir, 0o700);
  try {
    const path = join(dir, 'ledger.sqlite'); const read = sqliteSnapshotReader();
    const transient = (fn: () => unknown): boolean => { try { fn(); return false; } catch (error) { return isTransientLedgerError(error); } };
    assert.ok(transient(() => read(path, 'm')), 'missing ledger');
    const writer = new DatabaseSync(path);
    assert.ok(transient(() => read(path, 'm')), 'no events table yet');
    writer.exec('CREATE TABLE events (seq INTEGER, missionId TEXT, kind TEXT, payload TEXT)');
    writer.exec('BEGIN EXCLUSIVE');
    assert.ok(transient(() => read(path, 'm')), 'exclusive lock (the r2 failure)');
    writer.exec(`INSERT INTO events VALUES (1, 'm', 'investigation-mission.container-dispatched', '{"owner":"${OWNER}"}')`);
    writer.exec('COMMIT'); writer.close();
    const s = read(path, 'm');
    assert.deepEqual([s.results, s.lastDispatchedOwner, s.executedOwners.size], [0, OWNER, 0]);
    assert.ok(!isTransientLedgerError(new Error('file is not a database')));
    // SQLITE_BUSY / SQLITE_LOCKED are transient by code whatever their wording.
    assert.ok(isTransientLedgerError(Object.assign(new Error('database busy'), { errcode: 5 })));
    assert.ok(isTransientLedgerError(Object.assign(new Error('locked'), { errcode: 6 })));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the watcher script writes readiness first and evidence for every outcome; a non-drill never exits 0', { skip: !existsSync('/usr/bin/docker') && 'docker CLI absent (the script needs it for readiness)' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'watcher-script-')); chmodSync(dir, 0o700);
  try {
    // A ledger under an exclusive lock at start (the r2 condition), released shortly after; the dispatched container does
    // not exist, so the watcher must never kill and must end with explicit evidence once the stand-in mission exits.
    const ledger = join(dir, 'ledger.sqlite'); const db = new DatabaseSync(ledger);
    db.exec('CREATE TABLE events (seq INTEGER, missionId TEXT, kind TEXT, payload TEXT)');
    for (let i = 0; i < 3; i++) db.exec(`INSERT INTO events VALUES (${i}, 'm', 'contract.experiment-result', '{}')`);
    db.exec(`INSERT INTO events VALUES (9, 'm', 'investigation-mission.container-dispatched', '{"owner":"${'c'.repeat(32)}"}')`);
    db.exec('BEGIN EXCLUSIVE');
    const files = { pid: join(dir, 'pid'), ready: join(dir, 'ready.json'), evidence: join(dir, 'evidence.json') };
    const watcher = spawn(process.execPath, ['scripts/crash-watcher.mjs', ledger, 'm', files.pid, files.ready, files.evidence],
      { stdio: 'ignore' });
    for (let i = 0; i < 400 && !existsSync(files.ready); i++) await new Promise(r => setTimeout(r, 25));
    assert.ok(existsSync(files.ready), 'readiness before the mission starts');
    const victim = spawn('sleep', ['1']);
    writeFileSync(files.pid, String(victim.pid));
    await new Promise(r => setTimeout(r, 300));
    db.exec('ROLLBACK'); db.close();
    const exit = await new Promise<number | null>(resolve => watcher.on('exit', code => resolve(code)));
    const evidence = JSON.parse(readFileSync(files.evidence, 'utf8')) as { outcome: string; transientErrors: number; watcherVersion: number };
    assert.equal(exit, 2); assert.equal(evidence.outcome, 'no-qualifying-container'); assert.equal(evidence.watcherVersion, 2);
    assert.ok(evidence.transientErrors > 0, 'the lock was met and retried'); assert.equal(statSync(files.evidence).mode & 0o777, 0o600);
    assert.equal(victim.signalCode, null, 'the stand-in mission was not killed');
    assert.equal(spawnSync(process.execPath, ['scripts/crash-watcher.mjs'], { stdio: 'ignore' }).status, 3);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
