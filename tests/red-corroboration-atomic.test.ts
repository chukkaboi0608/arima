import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { scannerBaselineSha } from '../src/contracts/baseline-pins.js';
import { LedgerStore } from '../src/ledger/store.js';
import { ExplorationCoverage, experimentSignature } from '../src/m3/interaction.js';
import { hydrateRedCorroborations, RED_CORROBORATION_EVENT, RED_SUBMISSION_EVENT } from '../src/m3/red-roles.js';
import { hypothesis } from './omega-durable-scheduler-fixture.js';

const ID = 'red-atomic-001';
const signature = experimentSignature(hypothesis.experimentSpec, hypothesis.failurePredicate);

function ledger(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'red-atomic-'));
  chmodSync(dir, 0o700);
  const store = new LedgerStore(join(dir, 'm.sqlite'));
  t.after(() => { try { store.close(); } catch { /* closed */ } rmSync(dir, { recursive: true, force: true }); });
  store.createMission({ id: ID, configSha256: 'a'.repeat(64), baselineSha: scannerBaselineSha,
    deadlineUtc: new Date(Date.now() + 6 * 3_600_000).toISOString() });
  const append = (kind: string, payload: unknown) => {
    const m = store.getMission(ID)!;
    store.appendEvent(ID, m.seq, kind, JSON.stringify(payload), { state: m.state, checkpoint: m.checkpoint });
  };
  return { store, append };
}

const submission = (overrides: Record<string, unknown> = {}) => ({ role: 'black-red', round: 1, accepted: [], corroborated: 1,
  corroborations: [{ hypothesisId: hypothesis.id, signature, hypothesis, corroborates: 'white-red' }], ...overrides });

test('a corroboration embedded in its submission event hydrates', t => {
  const { store, append } = ledger(t);
  append(RED_SUBMISSION_EVENT, submission());
  assert.equal(hydrateRedCorroborations(store, ID, new ExplorationCoverage()), 1);
});

test('legacy and embedded forms of the same corroboration count once', t => {
  const { store, append } = ledger(t);
  append(RED_CORROBORATION_EVENT, { role: 'black-red', round: 1, sessionId: 's', hypothesisId: hypothesis.id, signature,
    hypothesis, corroborates: 'white-red', origin: 'simulated' });
  append(RED_SUBMISSION_EVENT, submission());
  assert.equal(hydrateRedCorroborations(store, ID, new ExplorationCoverage()), 1);
});

test('damaged embedded corroboration evidence fails closed', t => {
  for (const damaged of [
    submission({ corroborations: [{ hypothesisId: hypothesis.id, signature: 'f'.repeat(64), hypothesis, corroborates: 'white-red' }] }),
    submission({ corroborated: 2 }),
    submission({ corroborations: 'not-an-array' }),
  ]) {
    const { store, append } = ledger(t);
    append(RED_SUBMISSION_EVENT, damaged);
    assert.throws(() => hydrateRedCorroborations(store, ID, new ExplorationCoverage()), /Invalid persisted Red corroboration/u);
  }
});

test('a legacy submission without embedded corroborations contributes nothing', t => {
  const { store, append } = ledger(t);
  append(RED_SUBMISSION_EVENT, { role: 'black-red', round: 1, accepted: [], corroborated: 0 });
  assert.equal(hydrateRedCorroborations(store, ID, new ExplorationCoverage()), 0);
});
