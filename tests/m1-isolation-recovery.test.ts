import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { effectiveMissionIdentity } from '../src/contracts/mission-identity.js';
import { preflightWithPins, type MissionConfig } from '../src/contracts/mission.js';
import { scannerBaselineSha } from '../src/contracts/baseline-pins.js';
import { LedgerStore } from '../src/ledger/store.js';
import { M2RoleAuthUnavailable, requireM2ModelAuth } from '../src/local/production-m2-models.js';
import { hasProviderAttemptOverrun } from '../src/m2/stage-journal.js';
import { readMorningVerdict } from '../src/report/morning-verdict.js';

const FUTURE_DEADLINE = '2026-12-19T16:00:00Z';
const NOW_MS = Date.parse('2026-12-19T10:00:00Z');

function makeTempDirs(t: { after(fn: () => void): void }, prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(root, 0o700);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const target = join(root, 'target');
  const ops = join(root, 'ops');
  const auth = join(root, 'auth-home');
  mkdirSync(target, { mode: 0o700 });
  mkdirSync(ops, { mode: 0o700 });
  mkdirSync(auth, { mode: 0o700 });
  return { root, target, ops, auth };
}

function writeApprovedMission(ops: string, target: string, overrides: Partial<MissionConfig> = {}) {
  const config: MissionConfig = {
    schemaVersion: 1,
    repository: 'chukkaboi0608/transitions',
    baselineSha: scannerBaselineSha,
    targetRoot: target,
    publicContractPaths: ['README.md'],
    allowedPaths: ['transitions/extensions/states.py'],
    testProfile: 'pytest',
    deadlineUtc: FUTURE_DEADLINE,
    requestLimit: 10,
    concurrency: 1,
    paidInr: 0,
    publish: false,
    sonarRegion: 'US',
    sonarProjectKey: 'chukkaboi0608_transitions',
    sonarOrganization: 'chukkaboi0608',
    dataClassification: 'public',
    ...overrides,
  };
  const raw = JSON.stringify(config, null, 2);
  const configPath = join(ops, 'mission.json');
  writeFileSync(configPath, raw, { mode: 0o600 });
  const configSha256 = createHash('sha256').update(raw).digest('hex');
  const approvalPath = join(ops, 'approval.json');
  writeFileSync(approvalPath, JSON.stringify({
    schemaVersion: 1,
    configSha256,
    baselineSha: config.baselineSha,
    authorized: true,
  }), { mode: 0o600 });
  return { config, configPath, approvalPath, configSha256 };
}

test('M1 negative preflight rejects unsafe approvals, paid budget, publish, and non-US region', t => {
  const { target, ops } = makeTempDirs(t, 'arima-m1-neg-');
  const { configPath, approvalPath, configSha256 } = writeApprovedMission(ops, target);
  const valid = preflightWithPins(configPath, approvalPath, NOW_MS);
  assert.equal(valid.configSha256, configSha256);

  // Approval inside target root must be rejected
  const insideApproval = join(target, 'approval.json');
  writeFileSync(insideApproval, JSON.stringify({
    schemaVersion: 1, configSha256, baselineSha: scannerBaselineSha, authorized: true,
  }), { mode: 0o600 });
  assert.throws(() => preflightWithPins(configPath, insideApproval, NOW_MS));

  // World/group-readable approval file must be rejected
  chmodSync(approvalPath, 0o644);
  assert.throws(() => preflightWithPins(configPath, approvalPath, NOW_MS));
  chmodSync(approvalPath, 0o600);

  // paidInr > 0, publish: true, non-US region, deadline > 7h must all be rejected
  for (const bad of [
    { paidInr: 1 as unknown as 0 },
    { publish: true as unknown as false },
    { sonarRegion: 'EU' as unknown as 'US' },
    { deadlineUtc: '2026-12-20T10:00:00Z' },
  ]) {
    const sub = mkdtempSync(join(ops, 'bad-'));
    chmodSync(sub, 0o700);
    const pair = writeApprovedMission(sub, target, bad);
    assert.throws(() => preflightWithPins(pair.configPath, pair.approvalPath, NOW_MS));
  }
});

test('M1 isolation rejects missing, overlapping, or weakened-retry model auth roots', t => {
  const { root, target, ops, auth } = makeTempDirs(t, 'arima-m1-iso-');
  const roleRoot = join(root, 'scout-home');
  mkdirSync(roleRoot, { mode: 0o700 });
  const omega = join(root, 'omega');
  const tirion = join(root, 'tirion');

  // Missing auth root
  assert.throws(
    () => requireM2ModelAuth({ roleRoot, omega, tirion }, 'google', [target, ops]),
    (err: unknown) => err instanceof M2RoleAuthUnavailable && err.reason === 'google-role-auth-unavailable',
  );

  // Overlapping with Scout roleRoot
  assert.throws(
    () => requireM2ModelAuth({ roleRoot, omega, tirion, modelAuthRoot: roleRoot }, 'google', [target, ops]),
    (err: unknown) => err instanceof M2RoleAuthUnavailable && err.reason === 'model-auth-root-invalid',
  );

  // Non-zero retry setting in user-settings.toml must fail closed
  mkdirSync(join(auth, 'config'), { mode: 0o700 });
  mkdirSync(join(auth, 'auth'), { mode: 0o700 });
  writeFileSync(join(auth, 'auth', 'provider-credentials.json'), '{}', { mode: 0o600 });
  writeFileSync(join(auth, 'config', 'user-settings.toml'), [
    'schema_version = 1',
    '[provider_profiles]',
    '[provider_profiles.google]',
    'request_max_retries = 1',
    'stream_reconnect_max_retries_without_progress = 0',
    'stream_connect_failure_retry_window_ms = 0',
    'capacity_retry_window_ms = 0',
    '[provider_profiles.google.authentication]',
    '[provider_profiles.google.authentication.primary]',
    'source = "stored"',
    'scope = "user"',
    'key = "TIRION_CREDENTIAL_0123456789ABCDEF0123456789ABCDEF"',
    '[config_sets.arima_m2.roles]',
    'ask = "google/gemini-3.5-flash-lite"',
  ].join('\n'), { mode: 0o600 });

  assert.throws(
    () => requireM2ModelAuth({ roleRoot, omega, tirion, modelAuthRoot: auth }, 'google', [target, ops]),
    (err: unknown) => err instanceof M2RoleAuthUnavailable && err.reason === 'model-request-policy-unverified',
  );
});

test('M1 next-step recovery preserves conservative reservations, blocks overrun, and rejects pin drift', t => {
  const { target, ops } = makeTempDirs(t, 'arima-m1-rec-');
  const { config, configSha256 } = writeApprovedMission(ops, target);
  const idPublic = effectiveMissionIdentity(configSha256, config);
  const idPrivate = effectiveMissionIdentity(configSha256, { ...config, dataClassification: 'private' });
  assert.notEqual(idPublic.configSha256, idPrivate.configSha256);

  const ledger = join(ops, 'mission.sqlite');
  const missionId = 'm1-recovery-fixture';
  const limits = { requestsPerMinute: 10, tokensPerMinute: 50_000, requestsPerDay: 10 };

  const store = new LedgerStore(ledger);
  try {
    store.createMission({
      id: missionId,
      configSha256: idPublic.configSha256,
      baselineSha: config.baselineSha,
      deadlineUtc: config.deadlineUtc,
    });
    // Record a completed baseline op and a conservative unknown inference reservation
    store.recordIntent(missionId, 0, { id: 'op-base-1', kind: 'baseline.pytest', requestSha256: '1'.repeat(64) });
    store.recordResult(missionId, 1, 'op-base-1', 'done-1');
    store.reserveInferenceAttempt(missionId, 'att-unknown', 1000, limits, NOW_MS, 2);
    store.settleInferenceAttempt(missionId, 'att-unknown', 'unknown');
    store.appendEvent(missionId, 2, 'm2.scout-blocked', JSON.stringify({
      verdict: { decision: 'blocked', reason: 'scout-mcp-unavailable', headSha: null, simulated: false },
    }), { state: 'BASELINED', checkpoint: null });
    assert.equal(hasProviderAttemptOverrun(store, missionId), false);
    // Simulate a duplicate intent insert -> must fail
    assert.throws(() => store.recordIntent(missionId, 3, { id: 'op-base-1', kind: 'baseline.pytest', requestSha256: '1'.repeat(64) }));
  } finally { store.close(); }

  // Reopen ledger after simulated restart -> reservation and verdict intact
  const reopened = readMorningVerdict(ledger, missionId);
  assert.equal(reopened.ledgerState, 'BASELINED');
  assert.equal(reopened.operations.total, 1);
  assert.equal(reopened.operations.unresolved, 0);
  assert.deepEqual(reopened.inference, { counted: 2, reported: 0, unknownReserved: 2, actualCashInr: null });
  assert.equal(reopened.verdict?.reason, 'scout-mcp-unavailable');

  // Record a reported overrun -> hasProviderAttemptOverrun must return true and block future dispatches
  const store2 = new LedgerStore(ledger);
  try {
    store2.reserveInferenceAttempt(missionId, 'att-overrun', 500, limits, NOW_MS + 1000, 1);
    store2.settleInferenceAttempt(missionId, 'att-overrun', 'succeeded', {
      providerAttempts: 2,
      inputTokens: 100,
      cachedInputTokens: 20,
      outputTokens: 30,
    });
    assert.equal(hasProviderAttemptOverrun(store2, missionId), true);
  } finally { store2.close(); }
});
