// Durable runtime Blue: reservation and intent before dispatch, frozen candidate before verification, and resumption
// without a second provider call. Fixture evidence only (the simulator's guard-inversion fault stands in for the defect).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { eventsOfKinds, type InferenceBudgetLimits } from '../src/ledger/store.js';
import type { CapturedSnapshot } from '../src/local/snapshot-baseline.js';
import {
  DURABLE_BLUE_MODE, LOCAL_PASS_REASON, REPAIR_BLUE_INTENT_EVENT, REPAIR_CANDIDATE_FROZEN_EVENT, REPAIR_PLANNED_EVENT,
  REPAIR_VERDICT_EVENT, repairBehavioralFinding, type BehavioralRepairPorts, type BlueReceipt, type DurableBlue,
} from '../src/m3/behavioral-repair.js';
import { repairSource } from '../src/m3/repair-tasks.js';
import { fixture } from './behavioral-repair-fixture.js';

type Fixture = Awaited<ReturnType<typeof fixture>>;
const LIMITS: InferenceBudgetLimits = { requestsPerMinute: 6, tokensPerMinute: 10_000_000, requestsPerDay: 6 };
const edits = (...items: [string, string, string][]) =>
  JSON.stringify({ edits: items.map(([path, search, replace]) => ({ path, search, replace })) });
const FIX = edits(['transitions/core.py', 'BUG', 'FIXED']);
const receipt = (text: string, extra: Partial<BlueReceipt> = {}): BlueReceipt => ({ outcome: 'completed', text, sessionId: 'sess_0123456789abcdef',
  usage: { providerAttempts: 1, inputTokens: 100, cachedInputTokens: 0, outputTokens: 20 }, problems: [], evidenceSha256: 'e'.repeat(64),
  ...extra });

function durable(f: Fixture, reply: (prompt: string) => Promise<BlueReceipt> | BlueReceipt = () => receipt(FIX),
  options: Partial<Pick<DurableBlue, 'limits' | 'maxRequests' | 'nowMs'>> = {}) {
  const calls = { invoke: 0, prompts: [] as string[] };
  const blue: DurableBlue = { author: 'tirion-runtime-blue', maxRequests: 1, maxOutputTokens: 16_384, limits: LIMITS, ...options,
    invoke: async prompt => { calls.invoke++; calls.prompts.push(prompt); return reply(prompt); } };
  const { blue: _legacy, ...rest } = f.ports;
  const ports: BehavioralRepairPorts = { ...rest, durableBlue: blue };
  return { ports, calls };
}
/** Ports whose Nth run pair aborts the signal while that pair runs (a SIGKILL during a verification container). */
function crashOnPair(ports: BehavioralRepairPorts, n: number, controller: AbortController): BehavioralRepairPorts {
  let pairs = 0;
  return { ...ports, runPair: async (...args) => { if (++pairs === n) controller.abort(); return ports.runPair(...args); } };
}
const events = (f: Fixture, kind: string) => [...eventsOfKinds(f.input.store, f.input.missionId, [kind])]
  .map(e => JSON.parse(e.payload!) as Record<string, unknown>);
const attempts = (f: Fixture) => f.input.store.listInferenceAttempts(f.input.missionId);
const ok = () => new AbortController().signal;
const source = (f: Fixture, ports: BehavioralRepairPorts) => repairSource({ store: f.input.store, missionId: f.input.missionId,
  evidenceMode: 'fixture', approval: f.input.approval, oracles: [f.input.oracle], confirmed: () => [{
    propertyId: f.input.instance.propertyId, semanticKey: 'a', finding: f.input.finding, instance: f.input.instance }],
  context: async () => ({ ...f.input, ports }) });

test('durable Blue: reservation and intent precede dispatch, the candidate is frozen before verification', async () => {
  const f = await fixture();
  try {
    const { ports, calls } = durable(f);
    const result = await repairBehavioralFinding(f.input, ports, ok());
    assert.equal(result.reason, LOCAL_PASS_REASON);
    assert.equal(result.author, 'tirion-runtime-blue');
    assert.deepEqual(result.changedPaths, ['transitions/core.py']);
    assert.equal(calls.invoke, 1);
    const kinds = [...eventsOfKinds(f.input.store, f.input.missionId, [REPAIR_PLANNED_EVENT, REPAIR_BLUE_INTENT_EVENT,
      'operation-intent', 'operation-result', REPAIR_CANDIDATE_FROZEN_EVENT, REPAIR_VERDICT_EVENT])].map(e => e.kind);
    assert.deepEqual(kinds, [REPAIR_PLANNED_EVENT, REPAIR_BLUE_INTENT_EVENT, 'operation-intent', 'operation-result',
      REPAIR_CANDIDATE_FROZEN_EVENT, REPAIR_VERDICT_EVENT]);
    const [plan] = events(f, REPAIR_PLANNED_EVENT);
    assert.equal(plan!.blue, DURABLE_BLUE_MODE);
    const [frozen] = events(f, REPAIR_CANDIDATE_FROZEN_EVENT);
    assert.equal(frozen!.candidateTree, result.candidateTree);
    assert.deepEqual(frozen!.edits, [{ path: 'transitions/core.py', search: 'BUG', replace: 'FIXED' }]);
    assert.deepEqual(attempts(f).map(a => [a.status, a.reservedRequests, a.reportedRequests]), [['succeeded', 1, 1]]);
    // Exposure: only the finding, property statement, reproduction and seeded source; never the plan's verification sets.
    const prompt = calls.prompts[0]!;
    assert.ok(prompt.includes(f.input.oracle.statement) && prompt.includes('"source":"BUG"'));
    for (const key of [...(plan!.regressionKeys as string[]), ...(plan!.challengeKeys as string[])]) assert.ok(!prompt.includes(key));
    for (const word of ['challenge', 'regression', 'seeds', 'tests/test_core.py']) assert.ok(!prompt.includes(word), word);
    // A terminal verdict is replayed; Blue is never called again.
    assert.deepEqual(await repairBehavioralFinding(f.input, ports, ok()), result);
    assert.equal(calls.invoke, 1);
  } finally { f.close(); }
});

test('crash before dispatch (during baseline reproduction): nothing reserved, the resume dispatches once', async () => {
  const f = await fixture();
  try {
    const { ports, calls } = durable(f);
    const controller = new AbortController();
    await assert.rejects(repairBehavioralFinding(f.input, crashOnPair(ports, 1, controller), controller.signal));
    assert.equal(calls.invoke, 0);
    assert.deepEqual(attempts(f), []);
    assert.equal(source(f, ports).refill(1)[0]!.reconcileIndeterminate!(), 'not-started');
    assert.equal((await repairBehavioralFinding(f.input, ports, ok())).reason, LOCAL_PASS_REASON);
    assert.equal(calls.invoke, 1);
  } finally { f.close(); }
});

test('crash after the intent but before dispatch, and crash after dispatch: blue-uncertain, never a second call', async () => {
  for (const when of ['before-dispatch', 'after-dispatch'] as const) {
    const f = await fixture();
    try {
      const controller = new AbortController();
      const first = durable(f, () => { controller.abort(); throw new Error('killed'); },
        when === 'before-dispatch' ? { nowMs: () => { controller.abort(); return Date.now(); } } : {});
      await assert.rejects(repairBehavioralFinding(f.input, first.ports, controller.signal));
      assert.equal(first.calls.invoke, when === 'before-dispatch' ? 0 : 1);
      assert.equal(events(f, REPAIR_BLUE_INTENT_EVENT).length, 1);
      // A failed dispatch is settled 'unknown' at once; only a crash before dispatch leaves it reserved for the resume.
      assert.deepEqual(attempts(f).map(a => a.status), [when === 'before-dispatch' ? 'reserved' : 'unknown']);
      // The task is safe to re-execute: the Judge resolves the unresolved intent itself.
      const resumed = durable(f);
      assert.equal(source(f, resumed.ports).refill(1)[0]!.reconcileIndeterminate!(), 'not-started');
      const result = await repairBehavioralFinding(f.input, resumed.ports, ok());
      assert.deepEqual([result.decision, result.reason, result.evidenceProblem], ['blocked', 'blue-uncertain', 'blue-outcome-unknown']);
      assert.equal(resumed.calls.invoke, 0, 'an unresolved intent is never dispatched again');
      // The reservation stays charged: settled unknown, never refunded.
      assert.deepEqual(attempts(f).map(a => [a.status, a.reservedRequests]), [['unknown', 1]]);
    } finally { f.close(); }
  }
});

test('crash after freeze during a verification container: the resume rebuilds the frozen candidate without Blue', async () => {
  const f = await fixture();
  try {
    const first = durable(f);
    const controller = new AbortController();
    // Pair 1 is the baseline reproduction; pair 2 is the first candidate verification container.
    await assert.rejects(repairBehavioralFinding(f.input, crashOnPair(first.ports, 2, controller), controller.signal));
    assert.equal(events(f, REPAIR_CANDIDATE_FROZEN_EVENT).length, 1);
    assert.equal(events(f, REPAIR_VERDICT_EVENT).length, 0);
    const resumed = durable(f);
    assert.equal(source(f, resumed.ports).refill(1)[0]!.reconcileIndeterminate!(), 'not-started');
    const result = await repairBehavioralFinding(f.input, resumed.ports, ok());
    assert.equal(result.reason, LOCAL_PASS_REASON);
    assert.equal(first.calls.invoke + resumed.calls.invoke, 1);
    assert.equal(events(f, REPAIR_BLUE_INTENT_EVENT).length, 1);
    assert.equal(events(f, REPAIR_CANDIDATE_FROZEN_EVENT).length, 1);
    assert.equal(result.candidateTree, events(f, REPAIR_CANDIDATE_FROZEN_EVENT)[0]!.candidateTree);
    assert.deepEqual(attempts(f).map(a => a.status), ['succeeded']);
  } finally { f.close(); }
});

test('a tampered frozen candidate is rejected on resume, and Blue is not called', async () => {
  const tamper: [string, (payload: string) => string][] = [
    ['edits', p => p.replace('"replace":"FIXED"', '"replace":"FIXEX"')],
    ['tree', p => p.replace(/"candidateTree":"[0-9a-f]{64}"/u, `"candidateTree":"${'0'.repeat(64)}"`)],
    ['edit-shape', p => p.replace('"search":"BUG"', '"search":"BUG","extra":1')],
    ['edits-digest', p => p.replace(/"editsDigest":"[0-9a-f]{64}"/u, `"editsDigest":"${'1'.repeat(64)}"`)],
  ];
  for (const [label, change] of tamper) {
    const f = await fixture();
    try {
      const controller = new AbortController();
      await assert.rejects(repairBehavioralFinding(f.input, crashOnPair(durable(f).ports, 2, controller), controller.signal));
      const db = new DatabaseSync(join(f.input.scratch, '..', 'm.sqlite'));
      const row = db.prepare('SELECT seq, payload FROM events WHERE kind = ?').get(REPAIR_CANDIDATE_FROZEN_EVENT) as { seq: number; payload: string };
      db.prepare('UPDATE events SET payload = ? WHERE kind = ? AND seq = ?').run(change(row.payload), REPAIR_CANDIDATE_FROZEN_EVENT, row.seq);
      db.close();
      const resumed = durable(f);
      const result = await repairBehavioralFinding(f.input, resumed.ports, ok());
      assert.deepEqual([result.decision, result.reason, result.evidenceProblem], ['rejected', 'candidate-integrity',
        'frozen-candidate-mismatch'], label);
      assert.equal(resumed.calls.invoke, 0, label);
    } finally { f.close(); }
  }
});

test('invalid, ambiguous, overlapping, out-of-scope and unmatched edits are rejected before any candidate is frozen', async () => {
  const twice: CapturedSnapshot = { treeDigest: 'd'.repeat(64), files: [
    { path: 'tests/test_core.py', mode: 0o644, size: 1, readBytes: () => Buffer.from('T') },
    { path: 'transitions/core.py', mode: 0o644, size: 7, readBytes: () => Buffer.from('BUG BUG') }] };
  const cases: [string, string, 'rejected', string, CapturedSnapshot | null][] = [
    ['not json', 'here is a fix', 'rejected', 'edits:malformed', null],
    ['extra key', JSON.stringify({ edits: [{ path: 'transitions/core.py', search: 'BUG', replace: 'X' }], note: 1 }), 'rejected', 'edits:malformed', null],
    ['empty search', edits(['transitions/core.py', '', 'X']), 'rejected', 'edits:malformed', null],
    ['not found', edits(['transitions/core.py', 'NOPE', 'X']), 'rejected', 'edits:not-found', null],
    ['no-op', edits(['transitions/core.py', 'BUG', 'BUG']), 'rejected', 'edits:no-op', null],
    ['out of scope', edits(['tests/test_core.py', 'T', 'X']), 'rejected', 'edits:out-of-scope', null],
    ['ambiguous', edits(['transitions/core.py', 'BUG', 'FIXED']), 'rejected', 'edits:ambiguous', twice],
    ['overlapping', edits(['transitions/core.py', 'BUG B', 'X'], ['transitions/core.py', 'G BUG', 'Y']), 'rejected', 'edits:overlapping', twice],
  ];
  for (const [label, text, decision, problem, baseline] of cases) {
    const f = await fixture();
    try {
      const { ports, calls } = durable(f, () => receipt(text));
      const result = await repairBehavioralFinding(baseline ? { ...f.input, baseline } : f.input, ports, ok());
      assert.deepEqual([result.decision, result.evidenceProblem], [decision, problem], label);
      assert.equal(result.reason, problem === 'edits:out-of-scope' ? 'out-of-scope-edit' : 'candidate-integrity', label);
      assert.equal(calls.invoke, 1, label);
      assert.equal(events(f, REPAIR_CANDIDATE_FROZEN_EVENT).length, 0, label);
      assert.deepEqual(f.calls.images, [], label);
    } finally { f.close(); }
  }
});

test('provider failure, receipt problems and overrun block without a candidate; usage is recorded', async () => {
  const cases: [string, BlueReceipt, string, string][] = [
    ['provider failure', receipt('', { outcome: 'provider-failure' }), 'blue:provider-failure', 'failed'],
    ['invalid receipt', receipt('', { outcome: 'invalid-receipt', usage: null }), 'blue:invalid-receipt', 'unknown'],
    ['paid usage', receipt(FIX, { problems: ['paid-usage'] }), 'blue:completed:paid-usage', 'succeeded'],
    ['overrun', receipt(FIX, { usage: { providerAttempts: 2, inputTokens: 1, cachedInputTokens: 0, outputTokens: 1 } }),
      'blue:completed', 'succeeded'],
  ];
  for (const [label, reply, problem, status] of cases) {
    const f = await fixture();
    try {
      const result = await repairBehavioralFinding(f.input, durable(f, () => reply).ports, ok());
      assert.deepEqual([result.decision, result.reason, result.evidenceProblem], ['blocked', 'blue-failed', problem], label);
      assert.deepEqual(attempts(f).map(a => a.status), [status], label);
      assert.equal(events(f, REPAIR_CANDIDATE_FROZEN_EVENT).length, 0, label);
    } finally { f.close(); }
  }
});

test('budget: a refused reservation dispatches nothing, and an unknown outcome stays charged for the next attempt', async () => {
  const f = await fixture();
  try {
    const tight = { ...LIMITS, requestsPerDay: 1 };
    const controller = new AbortController();
    const first = durable(f, () => { controller.abort(); throw new Error('killed'); }, { limits: tight });
    await assert.rejects(repairBehavioralFinding(f.input, first.ports, controller.signal));
    assert.equal((await repairBehavioralFinding(f.input, durable(f, undefined, { limits: tight }).ports, ok())).reason, 'blue-uncertain');
    // Attempt 2 would need a second request; the unknown attempt still counts against the daily ceiling.
    const second = durable(f, undefined, { limits: tight });
    const result = await repairBehavioralFinding(f.input, second.ports, ok());
    assert.deepEqual([result.attempt, result.reason, result.evidenceProblem], [2, 'blue-failed', 'inference-budget']);
    assert.equal(second.calls.invoke, 0);
    assert.equal(events(f, REPAIR_BLUE_INTENT_EVENT).length, 1);
    assert.deepEqual(attempts(f).map(a => [a.status, a.reservedRequests]), [['unknown', 1]]);
  } finally { f.close(); }
});

test('exactly one Blue port; the legacy path records no durable events and keeps its plan shape', async () => {
  const f = await fixture();
  try {
    const both = { ...f.ports, durableBlue: durable(f).ports.durableBlue! };
    await assert.rejects(repairBehavioralFinding(f.input, both, ok()), /Exactly one Blue port/u);
    const { blue: _b, ...none } = f.ports;
    await assert.rejects(repairBehavioralFinding(f.input, none, ok()), /Exactly one Blue port/u);
    const legacy = await repairBehavioralFinding(f.input, f.ports, ok());
    assert.equal(legacy.reason, LOCAL_PASS_REASON);
    // Golden recorded at e5d887a (before durable Blue existed): the legacy plan digest is unchanged.
    assert.equal(legacy.planDigest, '8e2b2b5620073820a61c08064a8c863071732a1e46206dc20c15ac37f83fa9b8');
    assert.equal(events(f, REPAIR_BLUE_INTENT_EVENT).length + events(f, REPAIR_CANDIDATE_FROZEN_EVENT).length, 0);
    assert.ok(!Object.hasOwn(events(f, REPAIR_PLANNED_EVENT)[0]!, 'blue'));
  } finally { f.close(); }
});
