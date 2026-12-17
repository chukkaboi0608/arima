import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { LedgerStore } from '../src/ledger/store.js';
import { runMissionBaseline } from '../src/mission-baseline.js';

const pins = {
  id: 'synthetic-m1', configSha256: 'a'.repeat(64), baselineSha: 'bd42b38f3627e6bca7274fb4d9af2e105f75da7c',
  deadlineUtc: '2099-01-01T00:00:00Z',
};

type Adapters = Parameters<typeof runMissionBaseline>[2];
type Evidence = Awaited<ReturnType<Adapters['baseline']>>;

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'synthetic-m1-'));
  const store = new LedgerStore(join(dir, 'ledger.sqlite'));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.createMission(pins);
  return store;
}

function syntheticEvidence(overrides: Partial<Evidence> = {}): Evidence {
  const body = { baselineSha: pins.baselineSha, brokerSucceeded: true, exitCode: 0, testsPassed: 3,
    testsFailed: 0, timedOut: false, oom: false, stdoutTruncated: false, stderrTruncated: false, ...overrides };
  const { baselineSha, brokerSucceeded, exitCode, testsPassed, testsFailed, timedOut, oom,
    stdoutTruncated, stderrTruncated } = body;
  const digest = createHash('sha256').update(JSON.stringify([
    'm1-baseline-evidence-v1', pins.id, pins.configSha256, baselineSha, pins.deadlineUtc,
    brokerSucceeded, exitCode, testsPassed, testsFailed, timedOut, oom, stdoutTruncated, stderrTruncated,
  ])).digest('hex');
  return { ...body, evidenceSha256: overrides.evidenceSha256 ?? digest };
}

const syntheticPreflight = () => pins;

test('synthetic M1 checkpoints PREFLIGHT before dispatch and BASELINED only after broker evidence', async t => {
  const store = fixture(t);
  const calls: string[] = [];
  const adapters = {
    preflight: () => {
      calls.push('preflight');
      assert.equal(store.getMission(pins.id)?.state, 'CREATED');
      return syntheticPreflight();
    },
    baseline: async (requested: Readonly<typeof pins>) => {
      calls.push('baseline');
      assert.deepEqual(requested, pins);
      const mission = store.getMission(pins.id)!;
      assert.equal(mission.state, 'PREFLIGHT');
      assert.deepEqual(JSON.parse(mission.checkpoint!).checkpoint.completedNodeIds, ['input', 'preflight']);
      return syntheticEvidence();
    },
  };
  await runMissionBaseline(store, pins, adapters);
  const mission = store.getMission(pins.id)!;
  assert.equal(mission.state, 'BASELINED');
  assert.ok(JSON.parse(mission.checkpoint!).checkpoint.completedNodeIds.includes('baseline'));
  await assert.rejects(runMissionBaseline(store, pins, adapters), /fresh mission/);
  assert.deepEqual(calls, ['preflight', 'baseline']);
});

test('synthetic M1 does not dispatch on a mismatched preflight proof', async t => {
  const store = fixture(t);
  let calls = 0;
  await assert.rejects(runMissionBaseline(store, pins, {
    preflight: () => ({ ...pins, configSha256: 'b'.repeat(64) }),
    baseline: async () => { calls++; return syntheticEvidence(); },
  }));
  assert.equal(calls, 0);
  assert.equal(store.getMission(pins.id)?.state, 'CREATED');
});

test('synthetic M1 leaves durable PREFLIGHT when broker evidence is missing or invalid', async t => {
  const cases: Record<string, () => Promise<unknown>> = {
    'missing evidence': async () => undefined,
    'broker rejection': async () => { throw new Error('Synthetic broker rejection'); },
    'wrong SHA': async () => syntheticEvidence({ baselineSha: 'b'.repeat(40) }),
    'missing digest': async () => ({ ...syntheticEvidence(), evidenceSha256: undefined }),
    'malformed digest': async () => syntheticEvidence({ evidenceSha256: 'not-a-digest' }),
    'well-formed but wrong digest': async () => syntheticEvidence({ evidenceSha256: 'b'.repeat(64) }),
    'zero passed': async () => syntheticEvidence({ testsPassed: 0 }),
    'non-integer passed': async () => syntheticEvidence({ testsPassed: 0.5 }),
    'failures': async () => syntheticEvidence({ testsFailed: 1 }),
    'broker did not succeed despite zero exit': async () => syntheticEvidence({ brokerSucceeded: false }),
    'nonzero exit': async () => syntheticEvidence({ exitCode: 1 }),
    'timeout': async () => syntheticEvidence({ timedOut: true }),
    'OOM': async () => syntheticEvidence({ oom: true }),
    'stdout truncated': async () => syntheticEvidence({ stdoutTruncated: true }),
    'stderr truncated': async () => syntheticEvidence({ stderrTruncated: true }),
    'missing status flag': async () => ({ ...syntheticEvidence(), oom: undefined }),
  };
  for (const [name, result] of Object.entries(cases)) {
    await t.test(name, async t => {
      const store = fixture(t);
      let calls = 0;
      const adapters = {
        preflight: syntheticPreflight,
        baseline: async () => { calls++; return await result() as Evidence; },
      };
      await assert.rejects(runMissionBaseline(store, pins, adapters));
      const mission = store.getMission(pins.id)!;
      assert.equal(mission.state, 'PREFLIGHT');
      assert.deepEqual(JSON.parse(mission.checkpoint!).checkpoint.completedNodeIds, ['input', 'preflight']);
      await assert.rejects(runMissionBaseline(store, pins, adapters), /fresh mission/);
      assert.equal(calls, 1);
    });
  }
});
