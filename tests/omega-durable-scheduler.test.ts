import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { BLACK_BOX_OP, createMission, effects, EXTERNAL_OP, ledgerEvents, runMission, type KillPoint } from './omega-durable-scheduler-fixture.js';

function scenario(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'arima-omega-durable-'));
  chmodSync(dir, 0o700);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  createMission(dir);
  return dir;
}

function crash(dir: string, kill: KillPoint, reconcile: boolean): void {
  const child = fileURLToPath(new URL('./omega-durable-scheduler-child.js', import.meta.url));
  const result = spawnSync(process.execPath, [child, dir, kill, reconcile ? 'reconcile' : 'plain'], { encoding: 'utf8' });
  assert.equal(result.signal, 'SIGKILL', result.stderr);
}

function count(events: ReturnType<typeof ledgerEvents>, kind: string, op: string): number {
  return events.filter(event => event.kind === kind &&
    (event.payload.operationId === op || event.payload.taskId === op)).length;
}

test('killed before a deterministic step: it reruns under a new attempt and is adjudicated once', async t => {
  const dir = scenario(t);
  crash(dir, 'before-step:black', false);
  const result = await runMission(dir, 'none', false);
  const events = ledgerEvents(dir);
  assert.equal(count(events, 'mission.discovery-adjudicated', BLACK_BOX_OP), 1);
  assert.equal(count(events, 'mission.task-attempt', BLACK_BOX_OP), 2);
  assert.equal(result.terminalState, 'COMPLETED');
});

test('killed after Omega completed a deterministic step but before ARIMA settled it: settled from the journal, never re-executed', async t => {
  const dir = scenario(t);
  crash(dir, 'after-step:black', false);
  await runMission(dir, 'none', false);
  const events = ledgerEvents(dir);
  const adjudications = events.filter(event => event.kind === 'mission.discovery-adjudicated' &&
    event.payload.taskId === BLACK_BOX_OP);
  assert.equal(adjudications.length, 1);
  assert.equal(adjudications[0]!.payload.reconciledFrom, 'omega-journal');
  assert.equal(count(events, 'mission.task-attempt', BLACK_BOX_OP), 1);
  assert.ok(events.some(event => event.kind === 'mission.task-recovery' &&
    event.payload.operationId === BLACK_BOX_OP && event.payload.decision === 'settle-from-journal'));
});

test('killed before external dispatch: the ledger proves nothing was sent, so it runs once', async t => {
  const dir = scenario(t);
  crash(dir, 'before-external-dispatch', true);
  assert.equal(effects(dir), 0);
  const result = await runMission(dir, 'none', true);
  const events = ledgerEvents(dir);
  assert.ok(events.some(event => event.kind === 'mission.task-reconciled' &&
    event.payload.operationId === EXTERNAL_OP && event.payload.reconciled === 'not-started'));
  assert.equal(effects(dir), 1);
  assert.equal(result.terminalState, 'COMPLETED');
});

test('killed after external dispatch but before its receipt was persisted: uncertain, never replayed', async t => {
  const dir = scenario(t);
  crash(dir, 'after-external-dispatch', true);
  const result = await runMission(dir, 'none', true);
  const events = ledgerEvents(dir);
  assert.equal(effects(dir), 1);
  assert.ok(events.some(event => event.kind === 'mission.task-uncertain' && event.payload.taskId === EXTERNAL_OP));
  assert.equal(result.terminalState, 'PARTIAL');
});

test('killed after the receipt was persisted but before Omega completed the step: reconciled from ARIMA evidence', async t => {
  const dir = scenario(t);
  crash(dir, 'after-receipt', true);
  const result = await runMission(dir, 'none', true);
  const events = ledgerEvents(dir);
  assert.equal(effects(dir), 1);
  assert.ok(events.some(event => event.kind === 'mission.task-completed' && event.payload.taskId === EXTERNAL_OP &&
    event.payload.reconciledFrom === 'arima-ledger'));
  assert.equal(result.terminalState, 'COMPLETED');
});

test('killed after Omega completed an external step: settled from the journal', async t => {
  const dir = scenario(t);
  crash(dir, 'after-step:external', true);
  await runMission(dir, 'none', true);
  const events = ledgerEvents(dir);
  assert.equal(effects(dir), 1);
  assert.ok(events.some(event => event.kind === 'mission.task-completed' && event.payload.taskId === EXTERNAL_OP &&
    event.payload.reconciledFrom === 'omega-journal'));
});

test('without ledger evidence an interrupted external step fails closed', async t => {
  const dir = scenario(t);
  crash(dir, 'before-external-dispatch', false);
  const result = await runMission(dir, 'none', false);
  const events = ledgerEvents(dir);
  assert.equal(effects(dir), 0);
  assert.ok(events.some(event => event.kind === 'mission.task-uncertain' && event.payload.taskId === EXTERNAL_OP &&
    event.payload.reason === 'indeterminate-external-effect'));
  assert.equal(result.terminalState, 'PARTIAL');
});

test('a second restart replays nothing', async t => {
  const dir = scenario(t);
  crash(dir, 'after-step:black', false);
  await runMission(dir, 'none', false);
  const before = ledgerEvents(dir);
  await assert.rejects(runMission(dir, 'none', true));
  assert.deepEqual(ledgerEvents(dir), before);
});
