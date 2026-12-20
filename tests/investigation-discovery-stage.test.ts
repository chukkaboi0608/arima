import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LedgerStore, eventsOfKinds } from '../src/ledger/store.js';
import { collectProfileEvidence, runDiscoveryBatch, type DiscoveryReceipt } from '../src/investigation/discovery-stage.js';
import { contractDigest } from '../src/investigation/contracts.js';
import { PYTHON_SEMVER_PROFILE, profileTreeLabel } from '../src/targets/investigation-profiles.js';
import type { CapturedSnapshot } from '../src/local/snapshot-baseline.js';

const profile = PYTHON_SEMVER_PROFILE;
const quote = 'Parsing then formatting a version returns the original string.';
const proposal = { schemaVersion: 1, id: 'version-roundtrip', statement: 'Parsing and formatting preserves a version.',
  citations: [{ path: 'README.rst', line: 2, quote }], modules: ['semver'],
  steps: [{ call: 'semver.Version.parse', args: [{ input: 'v' }] }, { call: 'builtins.str', args: [{ ref: 0 }] }],
  assertions: [{ kind: 'value-equals', step: 1, expected: { input: 'v' } }], examples: [{ inputs: { v: '1.2.3' }, cited: true }] };
function fixture(name: string, limits = { requestsPerMinute: 100, tokensPerMinute: 10_000_000, requestsPerDay: 100 }) {
  const dir = mkdtempSync(join(tmpdir(), 'arima-discovery-')); chmodSync(dir, 0o700);
  const store = new LedgerStore(join(dir, 'ledger.sqlite'));
  store.createMission({ id: name, configSha256: 'a'.repeat(64), baselineSha: profile.commitSha,
    deadlineUtc: '2099-01-01T00:00:00Z' });
  const bytes = Buffer.from(`Overview.\n${quote}\nDone.`);
  const snapshot: CapturedSnapshot = { treeDigest: profileTreeLabel(profile), files: [{ path: 'README.rst', mode: 0o644,
    size: bytes.length, readBytes: () => Buffer.from(bytes) }] };
  const receipt: DiscoveryReceipt = { outcome: 'completed', text: JSON.stringify([proposal]), sessionId: 'sess_0123456789abcdef',
    usage: { providerAttempts: 1, inputTokens: 100, cachedInputTokens: 0, outputTokens: 100 }, toolCalls: 0,
    failureKind: null, problems: [], evidenceSha256: 'b'.repeat(64) };
  return { dir, store, snapshot, receipt, limits };
}
const signal = new AbortController().signal;
test('completed discovery persists proposal and replay does not invoke', async () => {
  const f = fixture('inv-1'); let calls = 0;
  const options = { store: f.store, missionId: 'inv-1', profile, snapshot: f.snapshot, batch: { id: 'batch-a', paths: ['README.rst'] },
    modules: ['semver'], maxProposals: 3, maxRequests: 2, limits: f.limits, signal,
    invoke: async () => { calls++; return f.receipt; } };
  try {
    const first = await runDiscoveryBatch(options);
    assert.equal(first.state, 'completed');
    if (first.state === 'completed') assert.equal(contractDigest(first.accepted[0]!), contractDigest(proposal as never));
    assert.deepEqual([...eventsOfKinds(f.store, 'inv-1', ['discovery.*'])].map(event => event.kind),
      ['discovery.proposal', 'discovery.batch-settled']);
    assert.equal((await runDiscoveryBatch(options)).replayed, true); assert.equal(calls, 1);
  } finally { f.store.close(); rmSync(f.dir, { recursive: true, force: true }); }
});
test('throwing invocation is uncertain on replay and unknown attempt settles once', async () => {
  const f = fixture('inv-2'); let calls = 0;
  const options = { store: f.store, missionId: 'inv-2', profile, snapshot: f.snapshot, batch: { id: 'batch-b', paths: ['README.rst'] },
    modules: ['semver'], maxProposals: 3, maxRequests: 2, limits: f.limits, signal,
    invoke: async () => { calls++; throw new Error('lost'); } };
  try {
    await assert.rejects(runDiscoveryBatch(options));
    assert.equal((await runDiscoveryBatch(options)).state, 'uncertain');
    assert.equal((await runDiscoveryBatch(options)).state, 'uncertain'); assert.equal(calls, 1);
    assert.equal(f.store.listInferenceAttempts('inv-2')[0]?.status, 'unknown');
  } finally { f.store.close(); rmSync(f.dir, { recursive: true, force: true }); }
});
test('evidence enforces tree identity, exact paths and UTF-8', () => {
  const f = fixture('inv-3');
  try {
    assert.throws(() => collectProfileEvidence({ ...f.snapshot, treeDigest: 'wrong' }, profile, ['README.rst']));
    assert.throws(() => collectProfileEvidence(f.snapshot, profile, ['missing']));
    const bad = Buffer.from([0xff]);
    assert.throws(() => collectProfileEvidence({ treeDigest: profileTreeLabel(profile), files: [{ path: 'bad', mode: 0o644,
      size: 1, readBytes: () => bad }] }, profile, ['bad']));
  } finally { f.store.close(); rmSync(f.dir, { recursive: true, force: true }); }
});

test('a completed batch journals reservation, intent and result before any proposal, and settles the attempt', async () => {
  const f = fixture('inv-4');
  try {
    await runDiscoveryBatch({ store: f.store, missionId: 'inv-4', profile, snapshot: f.snapshot,
      batch: { id: 'batch-d', paths: ['README.rst'] }, modules: ['semver'], maxProposals: 3, maxRequests: 2, limits: f.limits,
      signal, invoke: async () => f.receipt });
    const kinds = f.store.listEvents('inv-4', 0, 100).map(event => event.kind);
    const intent = kinds.findIndex(kind => kind.includes('intent')), result = kinds.findIndex(kind => kind.includes('result'));
    assert.ok(intent >= 0 && result > intent, kinds.join(','));
    assert.ok(kinds.indexOf('discovery.proposal') > result && kinds.indexOf('discovery.batch-settled') > kinds.indexOf('discovery.proposal'));
    const [attempt] = f.store.listInferenceAttempts('inv-4');
    assert.equal(attempt?.status, 'succeeded');
    assert.equal(attempt?.reservedRequests, 2);
    assert.equal(attempt?.reportedRequests, 1);
    assert.deepEqual(f.store.listUnresolved('inv-4'), []);
  } finally { f.store.close(); rmSync(f.dir, { recursive: true, force: true }); }
});

test('an uncertain dispatch is settled exactly once, however often it is replayed', async () => {
  const f = fixture('inv-5');
  const options = { store: f.store, missionId: 'inv-5', profile, snapshot: f.snapshot, batch: { id: 'batch-e', paths: ['README.rst'] },
    modules: ['semver'], maxProposals: 3, maxRequests: 2, limits: f.limits, signal,
    invoke: async (): Promise<DiscoveryReceipt> => { throw new Error('lost'); } };
  try {
    await assert.rejects(runDiscoveryBatch(options));
    assert.equal(f.store.listUnresolved('inv-5').length, 1);
    for (let i = 0; i < 3; i++) assert.equal((await runDiscoveryBatch(options)).state, 'uncertain');
    assert.equal([...eventsOfKinds(f.store, 'inv-5', ['discovery.batch-settled'])].length, 1);
  } finally { f.store.close(); rmSync(f.dir, { recursive: true, force: true }); }
});

test('every stop condition records no proposal and reports its reason', async () => {
  const cases: [string, (r: DiscoveryReceipt) => DiscoveryReceipt, string][] = [
    ['tool', r => ({ ...r, toolCalls: 1 }), 'attempted-tool-use'],
    ['tool-unknown', r => ({ ...r, toolCalls: null }), 'attempted-tool-use'],
    ['model', r => ({ ...r, problems: ['model'] }), 'restriction-violation'],
    ['overrun', r => ({ ...r, usage: { ...r.usage!, providerAttempts: 3 } }), 'restriction-violation'],
    ['overload', r => ({ ...r, outcome: 'provider-failure', text: '', failureKind: 'overload' }), 'provider-overload'],
    ['quota', r => ({ ...r, outcome: 'provider-failure', text: '', failureKind: 'quota' }), 'provider-quota'],
    ['auth', r => ({ ...r, outcome: 'provider-failure', text: '', failureKind: 'auth' }), 'provider-auth'],
    ['receipt', r => ({ ...r, outcome: 'invalid-receipt', usage: null, toolCalls: null }), 'receipt-invalid'],
    ['secret', r => ({ ...r, text: `[] sk-${'a'.repeat(24)}` }), 'secret-exposure'],
    ['malformed', r => ({ ...r, text: 'not json' }), 'invalid-output'],
  ];
  for (const [name, mutate, reason] of cases) {
    const f = fixture(`inv-stop-${name}`);
    try {
      const outcome = await runDiscoveryBatch({ store: f.store, missionId: `inv-stop-${name}`, profile, snapshot: f.snapshot,
        batch: { id: 'batch-s', paths: ['README.rst'] }, modules: ['semver'], maxProposals: 3, maxRequests: 2, limits: f.limits,
        signal, invoke: async () => mutate(f.receipt) });
      assert.equal(outcome.state === 'stopped' ? outcome.reason : outcome.state, reason, name);
      assert.equal([...eventsOfKinds(f.store, `inv-stop-${name}`, ['discovery.proposal'])].length, 0, name);
      const settled = [...eventsOfKinds(f.store, `inv-stop-${name}`, ['discovery.batch-settled'])];
      assert.equal(settled.length, 1, name);
      assert.ok(!settled[0]!.payload!.includes('sk-'), `${name}: model text never reaches the ledger`);
    } finally { f.store.close(); rmSync(f.dir, { recursive: true, force: true }); }
  }
});

test('a reservation refused by the budget dispatches nothing and records no intent', async () => {
  const f = fixture('inv-6', { requestsPerMinute: 100, tokensPerMinute: 10_000_000, requestsPerDay: 1 });
  let calls = 0;
  try {
    await assert.rejects(runDiscoveryBatch({ store: f.store, missionId: 'inv-6', profile, snapshot: f.snapshot,
      batch: { id: 'batch-f', paths: ['README.rst'] }, modules: ['semver'], maxProposals: 3, maxRequests: 2, limits: f.limits,
      signal, invoke: async () => { calls++; return f.receipt; } }));
    assert.equal(calls, 0);
    assert.deepEqual(f.store.listUnresolved('inv-6'), []);
    assert.equal(f.store.listInferenceAttempts('inv-6').length, 0);
  } finally { f.store.close(); rmSync(f.dir, { recursive: true, force: true }); }
});

test('a proposal citing text absent from the pinned evidence is rejected, never recorded', async () => {
  const f = fixture('inv-7');
  const forged = { ...proposal, id: 'forged', citations: [{ path: 'README.rst', line: 2, quote: 'Versions are always valid, never raising.' }] };
  try {
    const outcome = await runDiscoveryBatch({ store: f.store, missionId: 'inv-7', profile, snapshot: f.snapshot,
      batch: { id: 'batch-g', paths: ['README.rst'] }, modules: ['semver'], maxProposals: 3, maxRequests: 2, limits: f.limits,
      signal, invoke: async () => ({ ...f.receipt, text: JSON.stringify([forged]) }) });
    assert.equal(outcome.state, 'completed');
    if (outcome.state === 'completed') {
      assert.equal(outcome.accepted.length, 0);
      assert.deepEqual(outcome.rejected, [{ index: 0, reason: 'unverified-citation' }]);
    }
    assert.equal([...eventsOfKinds(f.store, 'inv-7', ['discovery.proposal'])].length, 0);
  } finally { f.store.close(); rmSync(f.dir, { recursive: true, force: true }); }
});
