import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { decideTaskRecovery, openMissionTaskJournal, runTaskStep } from '../src/adapters/omega-durable.js';

// Real process interruption: each case runs a child that SIGKILLs itself at one boundary of a durable step.
const childPath = resolve(dirname(fileURLToPath(import.meta.url)), 'omega-durable-child.js');

function setup(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(resolve(tmpdir(), 'omega-durable-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const journal = resolve(dir, 'task.omega-journal.sqlite');
  const effects = resolve(dir, 'effects');
  const marker = resolve(dir, 'settled');
  const countEffects = () => existsSync(effects) ? readFileSync(effects, 'utf8').split('\n').filter(Boolean).length : 0;
  const settled = () => existsSync(marker);
  const child = (mode: string) => spawnSync(process.execPath, [childPath, journal, effects, marker, mode]);
  return { dir, journal, effects, marker, countEffects, settled, child };
}

async function withJournal<T>(path: string, callback: (journal: Awaited<ReturnType<typeof openMissionTaskJournal>>) => Promise<T>): Promise<T> {
  const journal = await openMissionTaskJournal(path);
  try { return await callback(journal); }
  finally { (journal as { close?: () => void }).close?.(); }
}

const identity = { missionId: 'mission-1', operationId: 'op-1' };
const result = { outcome: 'adjudicated', operationId: 'op-1' };

test('killed before the effect: deterministic steps restart, external steps fail closed', async t => {
  const state = setup(t);
  assert.equal(state.child('before-effect').signal, 'SIGKILL');
  assert.equal(state.countEffects(), 0);
  await withJournal(state.journal, async (journal) => {
    assert.deepEqual(await decideTaskRecovery({ journal, ...identity, arimaCompleted: false, effect: 'external' }), { action: 'uncertain', reason: 'indeterminate-external-effect' });
    assert.deepEqual(await decideTaskRecovery({ journal, ...identity, arimaCompleted: false, effect: 'deterministic-local' }), { action: 'restart-deterministic' });
    assert.equal((await runTaskStep({ journal, ...identity, takeOver: false, handler: async () => result })).status, 'failed');
    assert.deepEqual(await runTaskStep({ journal, ...identity, takeOver: true, handler: async () => result }), { status: 'succeeded', result, replayed: false });
    assert.deepEqual(await decideTaskRecovery({ journal, ...identity, arimaCompleted: false, effect: 'external' }), { action: 'settle-from-journal', result });
  });
});

test('killed after the effect but before Omega completion: the effect is never assumed absent', async t => {
  const state = setup(t);
  assert.equal(state.child('after-effect').signal, 'SIGKILL');
  assert.equal(state.countEffects(), 1);
  await withJournal(state.journal, async (journal) => {
    assert.deepEqual(await decideTaskRecovery({ journal, ...identity, arimaCompleted: false, effect: 'external' }), { action: 'uncertain', reason: 'indeterminate-external-effect' });
    assert.deepEqual(await decideTaskRecovery({ journal, ...identity, arimaCompleted: false, effect: 'deterministic-local' }), { action: 'restart-deterministic' });
  });
});

test('killed after Omega completion but before ARIMA settlement: settle from the journal without re-executing', async t => {
  const state = setup(t);
  assert.equal(state.child('after-step').signal, 'SIGKILL');
  assert.equal(state.countEffects(), 1);
  await withJournal(state.journal, async (journal) => {
    for (const effect of ['external', 'deterministic-local'] as const) {
      assert.deepEqual(await decideTaskRecovery({ journal, ...identity, arimaCompleted: false, effect }), { action: 'settle-from-journal', result });
    }
    assert.equal(state.countEffects(), 1);
  });
});

test('killed after settlement: completed work is skipped', async t => {
  const state = setup(t);
  assert.equal(state.child('after-settle').status, 0);
  assert.equal(state.settled(), true);
  await withJournal(state.journal, async (journal) => {
    for (const effect of ['external', 'deterministic-local'] as const) {
      assert.deepEqual(await decideTaskRecovery({ journal, ...identity, arimaCompleted: true, effect }), { action: 'skip-completed' });
    }
    assert.deepEqual(await runTaskStep({ journal, ...identity, takeOver: false, handler: async () => {
      appendFileSync(state.effects, 'effect\n');
      return result;
    } }), { status: 'succeeded', result, replayed: true });
    assert.equal(state.countEffects(), 1);
  });
});

test('Omega and ARIMA cannot disagree silently', async t => {
  const state = setup(t);
  assert.equal(state.child('before-effect').signal, 'SIGKILL');
  await withJournal(state.journal, async (journal) => {
    for (const effect of ['external', 'deterministic-local'] as const) {
      assert.deepEqual(await decideTaskRecovery({ journal, ...identity, arimaCompleted: true, effect }), { action: 'uncertain', reason: 'omega-arima-disagreement' });
    }
  });
});

test('ledgers without Omega records stay compatible', async t => {
  const state = setup(t);
  await withJournal(state.journal, async (journal) => {
    assert.deepEqual(await decideTaskRecovery({ journal, ...identity, arimaCompleted: true, effect: 'external' }), { action: 'skip-completed' });
    assert.deepEqual(await decideTaskRecovery({ journal, ...identity, arimaCompleted: false, effect: 'external' }), { action: 'run' });
  });
});

test('identity and journal path are validated', async t => {
  await assert.rejects(openMissionTaskJournal('relative.omega-journal.sqlite'), /Invalid Omega journal path/);
  await assert.rejects(openMissionTaskJournal('/tmp/invalid.sqlite'), /Invalid Omega journal path/);
  const state = setup(t);
  await withJournal(state.journal, async (journal) => {
    await assert.rejects(runTaskStep({ journal, ...identity, operationId: '', takeOver: false, handler: async () => result }), /Invalid durable task identity/);
  });
});

test('a failed step is terminal for its epoch; deterministic work retries in a new attempt epoch', async t => {
  const state = setup(t);
  await withJournal(state.journal, async (journal) => {
    let calls = 0;
    const failing = async (): Promise<typeof result> => { calls++; throw new Error('transient'); };
    assert.equal((await runTaskStep({ journal, ...identity, takeOver: false, handler: failing })).status, 'failed');
    assert.deepEqual(await decideTaskRecovery({ journal, ...identity, arimaCompleted: false, effect: 'deterministic-local' }),
      { action: 'retry-new-attempt' });
    assert.deepEqual(await decideTaskRecovery({ journal, ...identity, arimaCompleted: false, effect: 'external' }),
      { action: 'uncertain', reason: 'failed-external-step' });
    const again = await runTaskStep({ journal, ...identity, takeOver: true, handler: async () => { calls++; return result; } });
    assert.equal(again.status, 'failed');
    assert.match(again.status === 'failed' ? again.reason : '', /^omega-journal: /);
    assert.equal(calls, 1);
    assert.deepEqual(await runTaskStep({ journal, missionId: 'mission-1', operationId: 'op-1~2', takeOver: false, handler: async () => result }),
      { status: 'succeeded', result, replayed: false });
  });
});
