import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LedgerStore } from '../src/ledger/store.js';
import { InvestigationMemory } from '../src/investigation/memory.js';

const key = (n: number): string => n.toString(16).padStart(64, '0');
function setup(fn: (store: LedgerStore, missionId: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'investigation-memory-'));
  const store = new LedgerStore(join(dir, 'ledger.sqlite'));
  const missionId = 'investigation-test';
  store.createMission({ id: missionId, configSha256: key(1), baselineSha: 'a'.repeat(40), deadlineUtc: '2030-01-01T00:00:00.000Z' });
  try { fn(store, missionId); } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
}
const open = (store: LedgerStore, id: string, floor = 0, misses = 3): InvestigationMemory =>
  InvestigationMemory.open(store, id, ['a', 'b'], { saturationMisses: misses, explorationFloor: floor });

test('tracks global novelty and saturates per strategy', () => setup((store, id) => {
  const memory = open(store, id);
  memory.recordAttempt('a', key(10), 'held');
  for (let i = 0; i < 3; i++) memory.recordAttempt('a', key(10), 'held');
  assert.equal(memory.stats('a').saturated, true);
  memory.recordAttempt('b', key(11), 'held');
  assert.equal(memory.stats('a').consecutiveMisses, 3);
}));
test('leads are prioritized and un-saturate their strategy', () => setup((store, id) => {
  const memory = open(store, id);
  memory.recordAttempt('a', key(1), 'held');
  for (let i = 0; i < 3; i++) memory.recordAttempt('a', key(1), 'held');
  const result = memory.recordAttempt('a', key(2), 'violated');
  assert.equal(result.leads.length, 1);
  assert.equal(memory.next(0)?.leadId, result.leads[0]);
  assert.equal(memory.stats('a').saturated, false);
  memory.consumeLead(result.leads[0]!);
  assert.equal(memory.stats('a').saturated, false);
}));
test('yield scoring, exploration and replay are deterministic', () => setup((store, id) => {
  const memory = open(store, id);
  // a: 5 of 6 attempts novel; b: 1 of 6. With no exploration floor the higher smoothed yield wins.
  for (let i = 0; i < 5; i++) memory.recordAttempt('a', key(100 + i), 'held');
  memory.recordAttempt('a', key(100), 'held');
  memory.recordAttempt('b', key(200), 'held');
  for (let i = 0; i < 5; i++) memory.recordAttempt('b', key(200), 'held');
  assert.equal(memory.stats('b').saturated, true); // 5 consecutive misses >= 3
  assert.equal(memory.next(4)?.strategy, 'a');
  const replay = open(store, id);
  assert.deepEqual(replay.stats('a'), memory.stats('a'));
  assert.deepEqual(replay.stats('b'), memory.stats('b'));
  assert.deepEqual(replay.openLeads(), memory.openLeads());
  assert.deepEqual(replay.next(4), memory.next(4));
}));

test('an exploration floor makes the choice depend on the seed, reproducibly', () => setup((store, id) => {
  const memory = open(store, id, 1, 1000);
  memory.recordAttempt('a', key(1), 'held');
  const choices = new Set(Array.from({ length: 51 }, (_, seed) => memory.next(seed)?.strategy));
  assert.ok(choices.size > 1);
  assert.deepEqual(memory.next(7), memory.next(7));
}));

test('all saturated returns null', () => setup((store, id) => {
  const memory = open(store, id, 0, 1);
  memory.recordAttempt('a', key(1), 'held');
  memory.recordAttempt('a', key(1), 'held'); // a repeat is a miss
  memory.recordAttempt('b', key(2), 'held');
  memory.recordAttempt('b', key(2), 'held');
  assert.equal(memory.next(0), null);
}));

test('replay refuses forged or inconsistent investigation memory', () => {
  const forged: readonly (readonly [string, unknown])[] = [
    ['investigation.lead-consumed', { leadId: 'lead-0123456789abcdef' }],
    ['investigation.attempt', { strategy: 'a', behaviourKey: 'not-a-key', novel: true, outcome: 'held' }],
    ['investigation.attempt', { strategy: 'unknown', behaviourKey: key(1), novel: true, outcome: 'held' }],
    ['investigation.attempt', { strategy: 'a', behaviourKey: key(1), novel: false, outcome: 'held' }], // novelty misstated
    ['investigation.lead', { leadId: 'lead-0000000000000000', strategy: 'a', reason: 'x', sourceKey: key(1), priority: 1 }],
  ];
  for (const [kind, payload] of forged) setup((store, id) => {
    const m = store.getMission(id)!;
    store.appendEvent(id, m.seq, kind, JSON.stringify(payload), { state: m.state, checkpoint: m.checkpoint });
    assert.throws(() => open(store, id), /Invalid investigation memory/u, kind);
  });
  // A conflicting duplicate lead (same id, different priority) is refused; an identical duplicate is accepted.
  setup((store, id) => {
    const memory = open(store, id);
    const leadId = memory.recordAttempt('a', key(5), 'violated').leads[0]!;
    const lead = memory.openLeads().find(item => item.leadId === leadId)!;
    const m = store.getMission(id)!;
    store.appendEvent(id, m.seq, 'investigation.lead', JSON.stringify(lead), { state: m.state, checkpoint: m.checkpoint });
    assert.equal(open(store, id).openLeads().length, 1);
    const n = store.getMission(id)!;
    store.appendEvent(id, n.seq, 'investigation.lead', JSON.stringify({ ...lead, priority: 3 }), { state: n.state, checkpoint: n.checkpoint });
    assert.throws(() => open(store, id), /Invalid investigation memory/u);
  });
});
