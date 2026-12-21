import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { DEFAULT_RUNTIME_INFERENCE, preflight, preflightWithPins, runtimeInferenceConfig, type MissionConfig } from '../src/contracts/mission.js';
import { baselinePins, scannerBaselineSha } from '../src/contracts/baseline-pins.js';

const now = Date.parse('2030-01-01T00:00:00Z');
const linux = { skip: process.platform !== 'linux' };
const failure = { name: 'Error', message: 'Invalid mission preflight.' };
const BASELINE = 'bd42b38f3627e6bca7274fb4d9af2e105f75da7c';

function fixture(t: TestContext) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'mission-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const targetRoot = join(home, 'checkout');
  const operator = `${targetRoot}-operator`;
  mkdirSync(targetRoot);
  mkdirSync(operator, { mode: 0o700 });
  chmodSync(operator, 0o700);
  const configPath = join(home, 'mission.json');
  const approvalPath = join(operator, 'approval.json');
  const config: MissionConfig = {
    schemaVersion: 1, repository: 'pytransitions/transitions', baselineSha: BASELINE,
    targetRoot, publicContractPaths: ['README.md'], allowedPaths: ['transitions/core.py'],
    testProfile: 'pytest', deadlineUtc: '2030-01-01T07:00:00Z', requestLimit: 100,
    concurrency: 2, paidInr: 0, publish: false, sonarRegion: 'US',
    sonarProjectKey: 'operator_transitions', sonarOrganization: 'operator',
  };
  const raw = `${JSON.stringify(config, null, 2)}\n`;
  function sign(text = raw, overrides = {}, path = approvalPath) {
    writeFileSync(configPath, text);
    const approval = {
      schemaVersion: 1, baselineSha: BASELINE, authorized: true,
      configSha256: createHash('sha256').update(text).digest('hex'), ...overrides,
    };
    writeFileSync(path, JSON.stringify(approval), { mode: 0o600 });
    chmodSync(path, 0o600);
  }
  function rejects(approval = approvalPath, configFile = configPath, clock = now) {
    assert.throws(() => preflight(configFile, approval, clock), failure);
  }
  sign();
  return { config, raw, configPath, approvalPath, operator, home, sign, rejects };
}

test('preflights an authorized configuration without inspecting the checkout', linux, t => {
  const { config, raw, configPath, approvalPath } = fixture(t);
  assert.deepEqual(preflight(configPath, approvalPath, now), config);
  const approved = preflightWithPins(configPath, approvalPath, now);
  writeFileSync(configPath, JSON.stringify(config));
  assert.deepEqual(approved.config, config);
  assert.equal(approved.configSha256, createHash('sha256').update(raw).digest('hex'));
  assert.throws(() => preflightWithPins(configPath, approvalPath, now), failure);
});

test('the scanner baseline needs its own exact approval and target binding', linux, t => {
  const { config, configPath, approvalPath, sign, rejects } = fixture(t);
  const scannerPin = baselinePins[scannerBaselineSha];
  const scanner = { ...config, baselineSha: scannerBaselineSha, repository: scannerPin.repository,
    sonarOrganization: scannerPin.sonar.organization, sonarProjectKey: scannerPin.sonar.project };
  sign(JSON.stringify(scanner));
  rejects();
  sign(JSON.stringify(scanner), { baselineSha: scannerBaselineSha });
  assert.deepEqual(preflight(configPath, approvalPath, now), scanner);
  for (const invalid of [
    { repository: config.repository }, { sonarProjectKey: config.sonarProjectKey }, { sonarOrganization: config.sonarOrganization },
  ]) {
    sign(JSON.stringify({ ...scanner, ...invalid }), { baselineSha: scannerBaselineSha });
    rejects();
  }
  const verifiedBaseScan = { runId: 1, jobId: 2, branch: 'm1-baseline', status: 'OK',
    analysisId: '0'.repeat(8) + '-0000-0000-0000-' + '0'.repeat(12), taskId: 'synthetic-task' };
  sign(JSON.stringify({ ...scanner, verifiedBaseScan }), { baselineSha: scannerBaselineSha });
  assert.deepEqual(preflight(configPath, approvalPath, now).verifiedBaseScan, verifiedBaseScan);
  sign(JSON.stringify({ ...scanner, verifiedBaseScan: { ...verifiedBaseScan, status: 'ERROR' } }), { baselineSha: scannerBaselineSha });
  rejects();
  sign(JSON.stringify({ ...config, verifiedBaseScan }));
  rejects();
});

test('defaults inference to Gemini Flash-Lite and accepts an explicit provider-agnostic route', linux, t => {
  const { config, configPath, approvalPath, sign } = fixture(t);
  assert.deepEqual(runtimeInferenceConfig(config), DEFAULT_RUNTIME_INFERENCE);
  assert.deepEqual(DEFAULT_RUNTIME_INFERENCE, {
    providerProfile: 'google', baseModel: 'gemini-3.5-flash-lite',
    requestsPerMinute: 15, tokensPerMinute: 250_000, requestsPerDay: 500,
  });
  const custom = { providerProfile: 'openai', baseModel: 'gpt-4.1-mini', requestsPerMinute: 4,
    tokensPerMinute: 12_000, requestsPerDay: 80 };
  sign(JSON.stringify({ ...config, inference: custom }));
  const parsed = preflight(configPath, approvalPath, now);
  assert.deepEqual(parsed.inference, custom);
  assert.deepEqual(runtimeInferenceConfig(parsed), custom);
  sign(JSON.stringify({ ...config, inference: { providerProfile: 'anthropic', baseModel: 'claude-sonnet-4' } }));
  assert.equal(runtimeInferenceConfig(preflight(configPath, approvalPath, now)).requestsPerMinute, 15);
});

test('rejects invalid inference budgets, route values, unknown keys and duplicate nested keys', linux, t => {
  const { config, configPath, approvalPath, sign, rejects } = fixture(t);
  for (const inference of [
    { providerProfile: 'Google' }, { providerProfile: 'other' },
    { providerProfile: 'google', baseModel: '' }, { requestsPerMinute: 0 },
    { tokensPerMinute: 1.5 }, { requestsPerDay: 10_000_001 }, { extra: true },
  ]) {
    sign(JSON.stringify({ ...config, inference }));
    rejects();
  }
  const duplicate = `${JSON.stringify(config).slice(0, -1)},"inference":{"providerProfile":"google","providerProfile":"openai","baseModel":"x"}}`;
  sign(duplicate);
  rejects();
});

test('rejects deviations from the mission policy even when the bytes are approved', linux, t => {
  const { config, raw, configPath, sign, rejects } = fixture(t);
  for (const overrides of [
    { repository: 'unapproved/secret-canary' }, { baselineSha: '0'.repeat(40) }, { schemaVersion: 2 },
    { extra: 'secret-canary' }, { approval: { authorized: true } }, { testProfile: 'pytest -x' },
    { targetRoot: `${config.targetRoot}/..` }, { targetRoot: configPath }, { targetRoot: 'checkout' },
    { publicContractPaths: [] }, { publicContractPaths: ['a/../b'] }, { allowedPaths: [] },
    { allowedPaths: ['/etc/passwd'] }, { allowedPaths: ['a//b'] }, { allowedPaths: ['a\\b'] },
    { deadlineUtc: '2030-01-01T07:00:00.001Z' }, { deadlineUtc: '2030-01-01T00:00:00Z' },
    { deadlineUtc: '2030-01-01T01:00:00+00:00' }, { deadlineUtc: '2030-02-30T01:00:00Z' },
    { requestLimit: 0 }, { requestLimit: 10_001 }, { requestLimit: 1.5 }, { concurrency: 3 },
    { paidInr: 1 }, { publish: true }, { sonarRegion: 'EU' },
    { sonarOrganization: 'not an org' }, { sonarProjectKey: '123' },
  ]) {
    sign(JSON.stringify({ ...config, ...overrides }));
    rejects();
  }
  for (const malformed of [`{"\\u0070ublish":false,${raw.slice(1)}`, '{bad-json', raw.padEnd(65_537)]) {
    sign(malformed);
    rejects();
  }
  sign();
  rejects(undefined, undefined, NaN);
});

test('accepts only a bounded, concrete Night Watch objective in the approved bytes', linux, t => {
  const { config, configPath, approvalPath, sign, rejects } = fixture(t);
  const watch = { upstreamBranch: 'master', intervalMinutes: 15 };
  sign(JSON.stringify({ ...config, nightWatch: watch }));
  assert.deepEqual(preflight(configPath, approvalPath, now).nightWatch, watch);
  for (const invalid of [
    { upstreamBranch: 'https://example.test/repo' }, { upstreamBranch: '../main' },
    { upstreamBranch: 'main..evil' }, { upstreamBranch: '-flag' }, { upstreamBranch: 'a//b' },
    { upstreamBranch: 'main', extra: true }, { upstreamBranch: 'main', intervalMinutes: 4 },
    { upstreamBranch: 'main', intervalMinutes: 61 }, { sonarBranch: 'main' },
    { upstreamBranch: 'master', sonarBranch: 'm1-baseline' }, { upstreamBranch: '' }, { upstreamBranch: 'main!' },
  ]) {
    sign(JSON.stringify({ ...config, nightWatch: invalid }));
    rejects();
  }
});

test('rejects Git metadata and leading-dash components in both relative path lists', linux, t => {
  const { config, sign, rejects } = fixture(t);
  for (const field of ['publicContractPaths', 'allowedPaths'] as const) {
    for (const path of ['.git/config', 'nested/.GiT/config', 'nested/.GIT', '-flag/file', 'nested/-flag/file', 'nested/-file']) {
      sign(JSON.stringify({ ...config, [field]: [...config[field], path] }));
      rejects();
    }
  }
});

test('requires exact separate approval for the raw bytes and baseline', linux, t => {
  const { configPath, raw, sign, rejects } = fixture(t);
  for (const overrides of [
    { baselineSha: 'a'.repeat(40) }, { configSha256: 'b'.repeat(64) }, { authorized: false },
    { authorized: undefined }, { authorized: { value: true } }, { extra: {} }, { schemaVersion: 2 },
  ]) {
    sign(raw, overrides);
    rejects();
  }
  sign();
  writeFileSync(configPath, `${raw} `);
  rejects();
});

test('rejects approval inside the checkout, symlinks, path aliases and directory inputs', linux, t => {
  const { config, home, operator, approvalPath, configPath, raw, sign, rejects } = fixture(t);
  const nested = join(config.targetRoot, 'private');
  mkdirSync(nested);
  chmodSync(nested, 0o700);
  const internalApproval = join(nested, 'approval.json');
  sign(raw, {}, internalApproval);
  rejects(internalApproval);
  const operatorAlias = join(home, 'operator-link');
  symlinkSync(operator, operatorAlias);
  rejects(join(operatorAlias, 'approval.json'));
  const approvalAlias = join(operator, 'approval-link');
  symlinkSync(approvalPath, approvalAlias);
  rejects(approvalAlias);
  const configAlias = join(home, 'config-link');
  symlinkSync(configPath, configAlias);
  rejects(approvalPath, configAlias);
  rejects(`${operator}/./approval.json`);
  rejects(operator);
  rejects(approvalPath, home);
  const targetAlias = join(home, 'checkout-link');
  symlinkSync(config.targetRoot, targetAlias);
  sign(JSON.stringify({ ...config, targetRoot: targetAlias }));
  rejects();
});

test('requires exact private modes and a single approval link', linux, t => {
  const { operator, approvalPath, rejects } = fixture(t);
  for (const mode of [0o400, 0o640, 0o666, 0o4600]) {
    chmodSync(approvalPath, mode);
    rejects();
  }
  chmodSync(approvalPath, 0o600);
  for (const mode of [0o750, 0o500]) {
    chmodSync(operator, mode);
    rejects();
  }
  chmodSync(operator, 0o700);
  linkSync(approvalPath, join(operator, 'second-link'));
  rejects();
});
