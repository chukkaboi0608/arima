import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { eventsOfKinds, LedgerStore } from '../src/ledger/store.js';
import { countDiscoveryOutcomes, discoveryOutcome } from '../src/m3/adjudication.js';
import { readMorningVerdict, renderMorningVerdict } from '../src/report/morning-verdict.js';

const pins = { id: 'report-scale', baselineSha: 'a'.repeat(40), configSha256: 'b'.repeat(64), deadlineUtc: '2099-01-01T00:00:00Z' };

function ledger(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), 'arima-report-scale-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'mission.sqlite');
  const store = new LedgerStore(path);
  store.createMission(pins);
  const append = (kind: string, payload: unknown) =>
    store.appendEvent(pins.id, store.getMission(pins.id)!.seq, kind, JSON.stringify(payload), { state: 'CREATED', checkpoint: null });
  return { path, store, append };
}

const unattended = (overrides: Record<string, unknown> = {}) => ({
  longestContinuousMs: 30_000, longestStartUtc: '2026-12-19T15:18:02.096Z', longestEndUtc: '2026-12-19T15:18:32.331Z',
  usefulActivityCount: 9, maxActivityGapMs: 1000, disqualificationReason: 'duration-below-6h', qualifiesSixHours: false,
  reachesSevenHourTarget: false, segmentCount: 1, brokenByInterventions: 0, excludedDrillHeartbeats: 0, neverSummedDisconnectedRuns: true,
  ...overrides,
});

test('discovery outcomes separate confirmed defects from rejected hypotheses, ambiguity and infrastructure failures', () => {
  const at = (classification: string, observed: string) => discoveryOutcome({ classification, observed } as never);
  assert.equal(at('verified', 'state=B'), 'confirmed');
  assert.equal(at('suspected', 'state=B'), 'suspected');
  assert.equal(at('duplicate', 'state=B'), 'duplicate');
  assert.equal(at('ambiguity', 'missing-oracle-invariant'), 'ambiguity');
  assert.equal(at('rejected', 'oracle-status=stale,sourceType=doc,sha=x'), 'ambiguity');
  assert.equal(at('rejected', 'target-sha-mismatch'), 'infrastructure');
  assert.equal(at('rejected', 'run-status=infra_error,ok'), 'infrastructure');
  assert.equal(at('rejected', 'state=A'), 'hypothesis-rejected');
  assert.deepEqual(countDiscoveryOutcomes(['confirmed', 'hypothesis-rejected', 'hypothesis-rejected']), {
    confirmed: 1, suspected: 0, 'hypothesis-rejected': 2, ambiguity: 0, infrastructure: 0, duplicate: 0,
  });
});

test('Morning Verdict counts discovery outcomes separately and projects the measured unattended interval', t => {
  const { path, store, append } = ledger(t);
  append('mission.heartbeat', { utcMs: 1, monotonicMs: 1 });
  for (const outcome of ['hypothesis-rejected', 'hypothesis-rejected', 'infrastructure', 'confirmed']) {
    append('mission.discovery-adjudicated', { taskId: 't', findingId: 'f', classification: 'x', outcome, utcMs: 2, origin: 'live' });
  }
  append('mission.discovery-adjudicated', { taskId: 't', findingId: 'f', classification: 'rejected', utcMs: 2, origin: 'live' });
  append('mission.discovery-adjudicated', { taskId: 't', findingId: 'f', classification: 'verified', utcMs: 2, origin: 'live' });
  append('mission.discovery-adjudicated', { classification: 'verified', outcome: 'confirmed', isManualRestartDrill: true });
  append('mission.finalized', { terminalState: 'PARTIAL', finalizeReason: null, deferReason: 'queue-empty', unattendedInterval: unattended() });
  store.close();

  const snapshot = readMorningVerdict(path, pins.id);
  assert.deepEqual(snapshot.discovery, {
    recorded: true,
    adjudicated: 6,
    outcomes: { confirmed: 2, suspected: 0, 'hypothesis-rejected': 2, ambiguity: 0, infrastructure: 1, duplicate: 0 },
    legacyRejected: 1,
  });
  assert.equal(snapshot.timing.unattendedIntervalMeasured, true);
  assert.deepEqual(snapshot.finish, {
    event: 9, terminalState: 'PARTIAL', finalizeReason: null, deferReason: 'queue-empty',
    unattended: {
      longestContinuousMs: 30_000, startUtc: '2026-12-19T15:18:02.096Z', endUtc: '2026-12-19T15:18:32.331Z', usefulActivityCount: 9,
      qualifiesSixHours: false, reachesSevenHourTarget: false, disqualificationReason: 'duration-below-6h', brokenByInterventions: 0,
    },
  });
  const { markdown, html } = renderMorningVerdict(snapshot);
  assert.match(markdown, /Confirmed defects: 2\. Suspected \(unstable across runs\): 0\. Rejected hypotheses \(approved invariant held\): 2\./);
  assert.match(markdown, /Infrastructure failures \(prove nothing\): 1\./);
  assert.match(markdown, /not separable\): 1\./);
  assert.match(markdown, /Below the recorded internal interval criterion \(duration-below-6h\)\./);
  assert.match(markdown, /Scheduler stop reason queue-empty/);
  assert.match(markdown, /Verified repairs: 0/);
  assert.doesNotMatch(markdown, /Verified findings/);
  assert.match(html, /Confirmed defects<\/div><div class="val">2</);
  assert.match(markdown, /Heartbeats are counted, not listed \(1\)/);
});

test('Morning Verdict without finalization reports the unattended interval as unmeasured', t => {
  const { path, store, append } = ledger(t);
  append('mission.heartbeat', { utcMs: 1, monotonicMs: 1 });
  store.close();
  const snapshot = readMorningVerdict(path, pins.id);
  assert.equal(snapshot.finish, null);
  assert.equal(snapshot.timing.unattendedIntervalMeasured, false);
  assert.match(renderMorningVerdict(snapshot).markdown, /Unattended interval: not measured/);
});

test('Morning Verdict refuses unknown outcomes and qualification claims the interval does not support', t => {
  const cases: [string, unknown][] = [
    ['mission.discovery-adjudicated', { classification: 'x', outcome: 'defect-ish' }],
    ['mission.discovery-adjudicated', { classification: 'made-up' }],
    ['mission.finalized', { terminalState: 'PARTIAL', unattendedInterval: unattended({ qualifiesSixHours: true, disqualificationReason: null }) }],
    ['mission.finalized', { terminalState: 'PARTIAL', unattendedInterval: unattended({ qualifiesSixHours: true }) }],
    ['mission.finalized', { terminalState: 'PARTIAL', unattendedInterval: unattended({ disqualificationReason: 'felt-short' }) }],
    ['mission.finalized', { terminalState: 'DONE' }],
  ];
  for (const [kind, payload] of cases) {
    const { path, store, append } = ledger(t);
    append(kind, payload);
    store.close();
    assert.throws(() => readMorningVerdict(path, pins.id), /Invalid Morning Verdict evidence/, JSON.stringify(payload));
  }
});

test('P0-C: 100,000-event ledger reads by kind and renders a bounded Morning Verdict', t => {
  const { path, store } = ledger(t);
  store.close();
  // Bulk-load a realistic long-mission mix directly; per-event fsync would only measure the disk.
  const db = new DatabaseSync(path);
  const total = 100_000;
  const started = Date.parse('2026-12-19T20:00:00.000Z');
  const insert = db.prepare('INSERT INTO events (missionId, seq, kind, payload, timestampUtc) VALUES (?, ?, ?, ?, ?)');
  db.exec('BEGIN');
  for (let seq = 1; seq <= total; seq++) {
    const time = new Date(started + seq * 250).toISOString();
    const kind = seq % 10 === 0 ? 'mission.discovery-adjudicated' : seq % 10 === 5 ? 'mission.task-completed' :
      seq === 77_777 ? 'm2.plan' : 'mission.heartbeat';
    const payload = kind === 'mission.discovery-adjudicated'
      ? { classification: 'rejected', outcome: 'hypothesis-rejected', utcMs: started + seq * 250 }
      : kind === 'mission.heartbeat' ? { utcMs: started + seq * 250, monotonicMs: seq * 250 } : { taskId: `t${seq}` };
    insert.run(pins.id, seq, kind, JSON.stringify(payload), time);
  }
  db.prepare('UPDATE missions SET seq = ? WHERE id = ?').run(total, pins.id);
  db.exec('COMMIT');
  db.close();
  const reopened = new LedgerStore(path);

  let begin = performance.now();
  const m2 = [...eventsOfKinds(reopened, pins.id, ['m2.*'])];
  const kindMs = performance.now() - begin;
  assert.deepEqual(m2.map(event => event.seq), [77_777]);
  assert.equal([...eventsOfKinds(reopened, pins.id, ['mission.discovery-adjudicated'])].length, 10_000);
  reopened.close();

  begin = performance.now();
  const snapshot = readMorningVerdict(path, pins.id);
  const { html, markdown } = renderMorningVerdict(snapshot);
  const reportMs = performance.now() - begin;
  assert.equal(snapshot.eventCutoff, total);
  assert.equal(snapshot.discovery.outcomes['hypothesis-rejected'], 10_000);
  assert.equal(snapshot.discovery.outcomes.confirmed, 0);
  assert.equal(snapshot.timeline.length, 400);
  assert.equal(snapshot.timelineOmitted, 20_001 - 400);
  assert.ok(markdown.includes('key events omitted here'));
  assert.ok(Buffer.byteLength(html) < 400_000, `html ${Buffer.byteLength(html)} bytes`);
  // Generous ceilings for CI runners; measured values are printed for the status record.
  assert.ok(kindMs < 1000, `kind read ${kindMs} ms`);
  assert.ok(reportMs < 20_000, `report ${reportMs} ms`);
  console.log(`P0-C scale: ${total} events, m2 kind read ${kindMs.toFixed(1)} ms, report read+render ${reportMs.toFixed(0)} ms, html ${Buffer.byteLength(html)} bytes`);
});

test('Morning Verdict reports Red rounds, stops and the budget allocation', t => {
  const { path, store, append } = ledger(t);
  append('mission.budget-allocation', { requestLimit: 10, repairReserve: 6, redRoundsRequested: 3, redRoundsPerRole: 2, origin: 'live' });
  append('m3.hypotheses-submitted', { role: 'black-red', round: 1, sessionId: 's1', accepted: [{}, {}], rejected: 1,
    rejectedReasons: { invalid: 0, trivial: 1, duplicate: 0 } });
  append('m3.hypotheses-submitted', { role: 'white-red', sessionId: 's2', accepted: [], rejected: 0 });
  append('m3.red-round-stopped', { role: 'white-red', round: 2, reason: 'previous-round-saturated', origin: 'live' });
  append('m3.red-dispatch-failed', { role: 'black-red', round: 2, reason: 'red-role-dispatch-failed', errorClass: 'Error', origin: 'live' });
  store.close();
  const snapshot = readMorningVerdict(path, pins.id);
  assert.deepEqual(snapshot.red, {
    allocation: { requestLimit: 10, repairReserve: 6, roundsRequested: 3, roundsPerRole: 2, skippedReason: null },
    rounds: [
      { role: 'black-red', round: 1, outcome: 'submitted', accepted: 2, rejectedInvalid: 0, rejectedTrivial: 1,
        rejectedDuplicate: 0, reason: null },
      { role: 'white-red', round: 1, outcome: 'submitted', accepted: 0, rejectedInvalid: null, rejectedTrivial: null,
        rejectedDuplicate: null, reason: null },
      { role: 'white-red', round: 2, outcome: 'stopped', accepted: 0, rejectedInvalid: null, rejectedTrivial: null,
        rejectedDuplicate: null, reason: 'previous-round-saturated' },
      { role: 'black-red', round: 2, outcome: 'dispatch-failed', accepted: 0, rejectedInvalid: null, rejectedTrivial: null,
        rejectedDuplicate: null, reason: 'red-role-dispatch-failed' },
    ],
  });
  const { markdown } = renderMorningVerdict(snapshot);
  assert.ok(markdown.includes('- Autonomous Red rounds: 2 White Red and 2 Black Red rounds recorded ' +
    '(2 submitted, 1 stopped, 1 failed or blocked); 2 hypotheses accepted. Budget: 2 rounds per role of 3 requested, ' +
    'request limit 10 with 6 reserved for repair.'));
  assert.ok(markdown.includes('- white-red round 2: stopped, accepted 0 (previous-round-saturated)'));
  assert.ok(markdown.includes('- black-red round 1: submitted, accepted 2, rejected invalid/trivial/duplicate 0/1/0'));
  assert.ok(markdown.includes('- white-red round 1: submitted, accepted 0'));
  assert.ok(markdown.includes('- black-red round 2: dispatch-failed, accepted 0 (red-role-dispatch-failed)'));
});

test('Morning Verdict refuses malformed Red round records', t => {
  for (const payload of [
    { role: 'grey-red', round: 1, reason: 'x' },
    { role: 'white-red', round: 21, reason: 'x' },
    { role: 'white-red', round: 0, reason: 'x' },
  ]) {
    const { path, store, append } = ledger(t);
    append('m3.red-round-stopped', payload);
    store.close();
    assert.throws(() => readMorningVerdict(path, pins.id), /Invalid Morning Verdict evidence/);
  }
  const { path, store, append } = ledger(t);
  append('m3.hypotheses-submitted', { role: 'white-red', accepted: [], rejected: 0,
    rejectedReasons: { invalid: -1, trivial: 0, duplicate: 0 } });
  store.close();
  assert.throws(() => readMorningVerdict(path, pins.id), /Invalid Morning Verdict evidence/);
});
