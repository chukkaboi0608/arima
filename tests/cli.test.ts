import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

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
