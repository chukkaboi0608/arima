import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

// dist/tests/verify-script.test.js -> repository root
const script = fileURLToPath(new URL('../../scripts/verify.sh', import.meta.url));
const selfTest = (env: Record<string, string> = {}) =>
  spawnSync('bash', [script, '--self-test'], { encoding: 'utf8', env: { ...process.env, ...env }, timeout: 30_000 });

test('the verification runner reports a failing check even when its output looks like success and is filtered', () => {
  const result = selfTest();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /self-test: OK/u);
});

test('the self-test detects the masking pattern itself: a filter whose status replaces the failed command', () => {
  const result = selfTest({ VERIFY_SELF_TEST_BREAK: 'masked' });
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /a failing check returned 0, expected 3/u);
  assert.match(result.stdout, /a failing check did not fail the gate/u);
});

test('an unknown argument is refused', () => {
  const result = spawnSync('bash', [script, '--skip-tests'], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(result.status, 2);
});
