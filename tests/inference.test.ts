import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { inferenceBudgetLimits, reserveTokenUpperBound, runBudgetedTirionAttempt, structuredInferencePlan } from '../src/adapters/inference.js';
import { DEFAULT_RUNTIME_INFERENCE, runtimeInferenceConfig, type MissionConfig } from '../src/contracts/mission.js';
import { LedgerStore } from '../src/ledger/store.js';

const config: MissionConfig = {
  schemaVersion: 1, repository: 'pytransitions/transitions', baselineSha: 'bd42b38f3627e6bca7274fb4d9af2e105f75da7c',
  targetRoot: '/tmp/checkout', publicContractPaths: ['README.md'], allowedPaths: ['transitions/core.py'],
  testProfile: 'pytest', deadlineUtc: '2030-01-01T07:00:00Z', requestLimit: 100,
  concurrency: 2, paidInr: 0, publish: false, sonarRegion: 'US', sonarProjectKey: 'operator_transitions',
  sonarOrganization: 'operator',
};
const pins = { id: 'infer-mission', configSha256: 'a'.repeat(64), baselineSha: config.baselineSha,
  deadlineUtc: '2030-01-01T07:00:00Z' };

function ledger(t: TestContext) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'inference-'));
  chmodSync(dir, 0o700);
  const path = join(dir, 'ledger.sqlite');
  const store = new LedgerStore(path);
  store.createMission(pins);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return store;
}

test('plans Gemini structured output as investigation then schema-only session resume', () => {
  const profile = runtimeInferenceConfig(config);
  const plan = structuredInferencePlan(profile, '/operator/schema.json');
  assert.equal(plan.strategy, 'two-stage');
  assert.deepEqual(plan.stageOneArgs, ['--build-provider-profile', 'google',
    '--build-base-model', 'gemini-3.5-flash-lite', '--max-model-requests', '4']);
  assert.ok(!plan.stageOneArgs.includes('--output-schema'));
  const second = plan.stageTwoArgs!('sess_0123456789abcdef');
  assert.deepEqual(second, ['--build-provider-profile', 'google', '--build-base-model', 'gemini-3.5-flash-lite',
    '--resume', 'sess_0123456789abcdef', '--deny-tool', '*', '--max-model-requests', '1',
    '--output-schema', '@/operator/schema.json',
    '--output-schema-retries', '0']);
});

test('keeps provider-agnostic one-stage structured routes and rejects unsafe schema/session inputs', () => {
  const profile = runtimeInferenceConfig({ inference: { providerProfile: 'openai', baseModel: 'gpt-4.1-mini' } });
  const plan = structuredInferencePlan(profile, '/operator/schema.json');
  assert.equal(plan.strategy, 'single-stage');
  assert.deepEqual(plan.stageOneArgs, ['--build-provider-profile', 'openai', '--build-base-model', 'gpt-4.1-mini',
    '--max-model-requests', '4', '--output-schema', '@/operator/schema.json', '--output-schema-retries', '0']);
  assert.throws(() => structuredInferencePlan(DEFAULT_RUNTIME_INFERENCE, 'schema.json'), /Invalid runtime inference/);
  assert.throws(() => structuredInferencePlan(DEFAULT_RUNTIME_INFERENCE, '/schema/../schema.json'), /Invalid runtime inference/);
  assert.equal(plan.stageTwoArgs, undefined);
  assert.throws(() => structuredInferencePlan(DEFAULT_RUNTIME_INFERENCE, '/schema.json')
    .stageTwoArgs!('not-a-session'), /Invalid Tirion resume session/);
});

test('reserves conservative token bounds and combines provider limits with the mission request ceiling', () => {
  assert.equal(reserveTokenUpperBound('é', 12), 14);
  assert.equal(reserveTokenUpperBound('prompt', 12), 18);
  assert.throws(() => reserveTokenUpperBound('x', 0), /Invalid inference reservation/);
  assert.deepEqual(inferenceBudgetLimits(config), {
    requestsPerMinute: 15, tokensPerMinute: 250_000, requestsPerDay: 100,
  });
  assert.deepEqual(inferenceBudgetLimits({ ...config, requestLimit: 900,
    inference: { requestsPerMinute: 3, tokensPerMinute: 1000, requestsPerDay: 25 } }), {
    requestsPerMinute: 3, tokensPerMinute: 1000, requestsPerDay: 25,
  });
});

test('reserves before Tirion dispatch and preserves ambiguous failures in the shared ledger', async t => {
  const store = ledger(t);
  await assert.rejects(runBudgetedTirionAttempt(store, pins.id, 'failed-call', 'prompt', 32, 1,
    { requestsPerMinute: 2, tokensPerMinute: 1000, requestsPerDay: 10 }, async () => {
      throw new Error('connection lost after dispatch');
    }), /connection lost/);
  const [failed] = store.listInferenceAttempts(pins.id);
  assert.equal(failed.status, 'unknown');
  assert.equal(failed.reservedTokens, 38);
  assert.equal(failed.reportedInputTokens, null);
  const value = await runBudgetedTirionAttempt(store, pins.id, 'successful-call', 'prompt', 32, 1,
    { requestsPerMinute: 2, tokensPerMinute: 1000, requestsPerDay: 10 }, async () => ({
      value: 'validated-result', usage: { providerAttempts: 1, inputTokens: 20, cachedInputTokens: 10, outputTokens: 4 },
    }));
  assert.equal(value, 'validated-result');
  const attempts = store.listInferenceAttempts(pins.id);
  assert.equal(attempts[1].status, 'succeeded');
  assert.equal(attempts[1].reservedTokens, 38);
  assert.equal(attempts[1].reportedInputTokens, 20);
  assert.equal(attempts[1].reportedCachedInputTokens, 10);
  assert.equal(attempts[1].reportedOutputTokens, 4);
  await assert.rejects(runBudgetedTirionAttempt(store, pins.id, 'retry-is-separate', 'prompt', 32, 1,
    { requestsPerMinute: 2, tokensPerMinute: 1000, requestsPerDay: 10 }, async () => ({ value: true })),
  /Invalid ledger input/);
});

test('charges provider-reported retries against future shared rate reservations', async t => {
  const store = ledger(t);
  const limits = { requestsPerMinute: 2, tokensPerMinute: 10_000, requestsPerDay: 10 };
  await assert.rejects(runBudgetedTirionAttempt(store, pins.id, 'retried-stage', 'prompt', 32, 1, limits,
    async () => ({ value: 'reply', usage: {
      providerAttempts: 2, inputTokens: 20, cachedInputTokens: 10, outputTokens: 4,
    } })), /exceeded the reserved provider request ceiling/);
  assert.equal(store.listInferenceAttempts(pins.id)[0].reportedRequests, 2);
  assert.throws(() => store.reserveInferenceAttempt(pins.id, 'next-stage', 1, limits), /Invalid ledger input/);
});
