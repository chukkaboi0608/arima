import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LedgerStore } from '../src/ledger/store.js';
import { buildPresentation } from '../src/report/presentation.js';
import { readMorningVerdict } from '../src/report/morning-verdict.js';
import { dispatchMorningVerdict, type Channel, type Destination, type Transport } from '../src/report/notify.js';

function fixture(t: import('node:test').TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'arima-notify-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new LedgerStore(join(root, 'fixture.sqlite'));
  const missionId = 'notify-test';
  store.createMission({ id: missionId, baselineSha: 'a'.repeat(40), configSha256: 'b'.repeat(64),
    deadlineUtc: '2099-01-01T00:00:00Z' });
  const presentation = buildPresentation(readMorningVerdict(join(root, 'fixture.sqlite'), missionId),
    { generatedAtUtc: '2025-01-01T00:00:00Z' });
  return { store, missionId, presentation };
}
const assets = { bannerUrl: null, avatarUrl: null };
const destination = (channel: Channel = 'webhook', id = 'primary', url = 'https://example.test/hook'): Destination =>
  ({ id, channel, url });
const config = (destinations: readonly Destination[], options: { enabled?: boolean; dryRun?: boolean; timeoutMs?: number } = {}) =>
  ({ enabled: options.enabled ?? true, dryRun: options.dryRun ?? false, destinations, timeoutMs: options.timeoutMs });
function fake(result: () => Promise<{ status: number; receipt: string | null }> = async () => ({ status: 204, receipt: null })) {
  const calls: string[] = [];
  const transport: Transport = { async post(url, _body, _type, signal) { calls.push(url); return resultWithSignal(result, signal); } };
  return { calls, transport };
}
async function resultWithSignal(run: () => Promise<{ status: number; receipt: string | null }>, _signal: AbortSignal) {
  return run();
}
// 'default' selects an enabled config; null reaches dispatch as an ABSENT config (undefined would trigger the default).
const dispatch = (f: ReturnType<typeof fixture>, destinations: readonly Destination[], transport: Transport,
  cfg: ReturnType<typeof config> | null | 'default' = 'default', signal = new AbortController().signal, eventKey = 'morning') =>
  dispatchMorningVerdict({ ...f, eventKey, assets, config: cfg === 'default' ? config(destinations) : cfg ?? undefined, transport, signal });

test('disabled or absent config does not touch ledger or transport', async t => {
  const f = fixture(t); const mission = f.store.getMission(f.missionId)!; const spy = fake();
  assert.deepEqual(await dispatch(f, [destination()], spy.transport, null), []);
  assert.equal((await dispatch(f, [destination()], spy.transport, config([destination()], { enabled: false })))[0]?.state, 'disabled');
  assert.equal(f.store.getMission(f.missionId)!.seq, mission.seq); assert.equal(spy.calls.length, 0);
});

test('dry run hashes previews without reserving', async t => {
  const f = fixture(t); const spy = fake();
  const outcomes = await dispatch(f, [destination()], spy.transport, config([destination()], { dryRun: true }));
  assert.equal(outcomes[0]?.state, 'dry-run'); assert.match(outcomes[0]?.reason ?? '', /^[a-f0-9]{64}$/u);
  assert.equal(spy.calls.length, 0); assert.deepEqual(f.store.listUnresolved(f.missionId), []);
});

test('invalid destinations are refused', async t => {
  const f = fixture(t); const spy = fake();
  const invalid = [
    destination('webhook', 'http', 'http://example.com'), destination('webhook', 'ip', 'https://127.0.0.1/x'),
    destination('webhook', 'local', 'https://localhost/x'), destination('webhook', 'creds', 'https://u:p@example.com/x'),
    destination('discord', 'discord', 'https://evil.example/api/webhooks/x'),
    destination('google-chat', 'chat', 'https://chat.googleapis.com/wrong'),
  ];
  const outcomes = await dispatch(f, invalid, spy.transport);
  assert.ok(outcomes.every(item => item.state === 'refused')); assert.equal(spy.calls.length, 0);
});

test('success persists result and duplicate event is not dispatched', async t => {
  const f = fixture(t); let count = 0; const spy = fake(async () => { count++; return { status: 204, receipt: null }; });
  const first = await dispatch(f, [destination()], spy.transport); const second = await dispatch(f, [destination()], spy.transport);
  assert.equal(first[0]?.state, 'delivered'); assert.equal(second[0]?.state, 'delivered'); assert.equal(count, 1);
  assert.equal(f.store.listEventsOfKinds(f.missionId, ['operation-result']).length, 1);
});

test('4xx is terminal failed and network failure is uncertain after restart', async t => {
  const f = fixture(t); let count = 0;
  const bad = fake(async () => { count++; return { status: 400, receipt: null }; });
  assert.equal((await dispatch(f, [destination()], bad.transport))[0]?.state, 'failed');
  assert.equal((await dispatch(f, [destination()], bad.transport))[0]?.state, 'failed'); assert.equal(count, 1);
  assert.deepEqual(f.store.listUnresolved(f.missionId), []); // a definite rejection is resolved, not left unresolved
  const g = fixture(t); const throwing = fake(async () => { throw new Error('secret URL must not surface'); });
  assert.equal((await dispatch(g, [destination()], throwing.transport))[0]?.state, 'uncertain');
  assert.equal((await dispatch(g, [destination()], throwing.transport))[0]?.state, 'uncertain');
  assert.equal(throwing.calls.length, 1);
});

test('timeout abort leaves the reservation uncertain', async t => {
  const f = fixture(t);
  const transport: Transport = { post(_url, _body, _type, signal) {
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
  } };
  const outcomes = await dispatch(f, [destination()], transport, config([destination()], { timeoutMs: 1000 }));
  assert.equal(outcomes[0]?.state, 'uncertain');
  assert.equal(f.store.listUnresolved(f.missionId).length, 1);
});

test('preexisting intent does not dispatch and URLs are absent from ledger events', async t => {
  const f = fixture(t); const d = destination('webhook', 'secret', 'https://example.test/SECRET123');
  const id = 'n' + (await import('node:crypto')).createHash('sha256')
    .update(`${f.missionId}\nmorning\nwebhook\nsecret`).digest('hex').slice(0, 39);
  const mission = f.store.getMission(f.missionId)!;
  f.store.recordIntent(f.missionId, mission.seq, { id, kind: 'notify', requestSha256: 'c'.repeat(64) });
  const spy = fake(); const out = await dispatch(f, [d], spy.transport);
  assert.equal(out[0]?.state, 'uncertain'); assert.equal(spy.calls.length, 0);
  assert.ok(f.store.listEvents(f.missionId).every(event => !(event.payload ?? '').includes('SECRET123')));
  assert.ok(!JSON.stringify(out).includes('SECRET123'));
});

test('destination names produce stable distinct delivery ids', async t => {
  const f = fixture(t); const spy = fake();
  const one = await dispatch(f, [destination('webhook', 'one'), destination('webhook', 'two')], spy.transport,
    config([destination('webhook', 'one'), destination('webhook', 'two')], { dryRun: true }));
  assert.notEqual(one[0]?.deliveryId, one[1]?.deliveryId);
  const repeated = await dispatch(f, [destination('webhook', 'one')], spy.transport,
    config([destination('webhook', 'one')], { dryRun: true }));
  assert.equal(one[0]?.deliveryId, repeated[0]?.deliveryId);
});
