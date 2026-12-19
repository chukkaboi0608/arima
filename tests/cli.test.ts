import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runPreflight } from '../src/cli/preflight.js';
import { runM1Cli } from '../src/cli/run-m1.js';
import type { MissionConfig } from '../src/contracts/mission.js';

const cli = fileURLToPath(new URL('../src/cli/index.js', import.meta.url));

function runCli(args: string[]) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

test('--version prints the package version', () => {
  const result = runCli(['--version']);
  assert.equal(result.status, 0);
  assert.equal(result.stdout.trim(), '0.1.0');
  assert.equal(result.stderr, '');
});

test('--help prints usage', () => {
  const result = runCli(['--help']);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Usage: arima/);
  assert.match(result.stdout, /--version/);
  assert.equal(result.stderr, '');
});

test('run-m1 CLI rejects missing, duplicate and unsupported options before dispatch', async () => {
  await assert.rejects(() => runM1Cli([]), /Invalid run-m1 arguments/);
  await assert.rejects(() => runM1Cli(Array.from({ length: 22 }, (_, i) => i % 2 ? '/tmp/value' : '--config')),
    /Invalid run-m1 arguments/);
});

test('an invalid command fails with a generic error', () => {
  const result = runCli(['not-a-command']);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr.trim(), 'Invalid arguments. See arima --help.');
});

test('invalid arguments do not expose a secret canary', () => {
  const canary = 'secret-canary-do-not-echo';
  const result = runCli(['--version', canary]);
  assert.equal(result.status, 1);
  assert.ok(!result.stdout.includes(canary));
  assert.ok(!result.stderr.includes(canary));
  assert.equal(result.stdout, '');
  assert.equal(result.stderr.trim(), 'Invalid arguments. See arima --help.');
});

test('preflight rejects invalid arguments without reporting success or echoing inputs', () => {
  const config = '/secret-config-canary.json';
  for (const args of [
    [],
    ['--config', config],
    ['--config', config, '--config', '/second.json'],
    ['--config', 'relative.json', '--approval', '/approval.json'],
    ['--config', config, '--approval', '/approval.json', '--ledger', '/ledger.db', '--mission', 'm1'],
  ]) {
    assert.throws(() => runPreflight(args), { message: 'Invalid preflight arguments.' });
    const result = runCli(['preflight', ...args]);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr.trim(), 'Mission preflight failed.');
  }
});

test('preflight rejects the wrong HEAD after valid authorization', { skip: process.platform !== 'linux' }, t => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'cli-preflight-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const targetRoot = join(home, 'checkout');
  const operator = join(home, 'operator');
  const git = join(targetRoot, '.git');
  mkdirSync(git, { recursive: true });
  mkdirSync(operator, { mode: 0o700 });
  chmodSync(operator, 0o700);
  writeFileSync(join(git, 'HEAD'), `${'a'.repeat(40)}\n`);
  const config: MissionConfig = {
    schemaVersion: 1, repository: 'pytransitions/transitions', baselineSha: 'bd42b38f3627e6bca7274fb4d9af2e105f75da7c',
    targetRoot, publicContractPaths: ['README.md'], allowedPaths: ['transitions/core.py'],
    testProfile: 'pytest', deadlineUtc: new Date(Date.now() + 3_600_000).toISOString(), requestLimit: 100,
    concurrency: 2, paidInr: 0, publish: false, sonarRegion: 'US',
    sonarProjectKey: 'operator_transitions', sonarOrganization: 'operator',
  };
  const raw = `${JSON.stringify(config, null, 2)}\n`;
  const configPath = join(home, 'mission.json');
  const approvalPath = join(operator, 'approval.json');
  writeFileSync(configPath, raw);
  writeFileSync(approvalPath, JSON.stringify({
    schemaVersion: 1, authorized: true, baselineSha: config.baselineSha,
    configSha256: createHash('sha256').update(raw).digest('hex'),
  }), { mode: 0o600 });
  chmodSync(approvalPath, 0o600);

  const args = ['--approval', approvalPath, '--config', configPath];
  assert.throws(() => runPreflight(args), { message: 'Pinned checkout commit could not be verified.' });
  const result = runCli(['preflight', ...args]);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr.trim(), 'Mission preflight failed.');
});

test('run-mission is listed in usage and fails closed on invalid arguments without dispatch', () => {
  assert.match(runCli(['--help']).stdout, /arima run-mission --config ABS --approval ABS --ledger ABS --mission-id ID/);
  for (const args of [['run-mission'], ['run-mission', '--config', 'relative.json'], ['run-mission', '--role-root', '/tmp/x']]) {
    const result = runCli(args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^Production mission execution failed\.\n/);
  }
});
