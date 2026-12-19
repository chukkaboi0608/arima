import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  buildBlackBoxDockerPlan,
  runAuthorizedBlackBoxExperiment,
  runBlackBoxInDocker,
  validateBlackRedRoleIsolation,
  type BlackBoxDockerExec,
} from '../src/local/production-m3-runner.js';
import type { ExperimentSpec } from '../src/m3/contracts.js';

const IMAGE_ID = 'sha256:' + 'a'.repeat(64);
const BASELINE_SHA = 'b'.repeat(40);
const validSpec: ExperimentSpec = {
  schemaVersion: 1,
  states: ['idle', 'active'],
  initialState: 'idle',
  transitions: [{ trigger: 'start', source: 'idle', dest: 'active' }],
  queued: false,
  modelIds: ['m1'],
  operations: [{ op: 'trigger', model: 'm1', trigger: 'start' }],
};

test('black-box Docker plan enforces full N10/S03 isolation flags and rejects invalid image IDs', () => {
  const plan = buildBlackBoxDockerPlan(IMAGE_ID, validSpec, 5_000, '0'.repeat(32));
  for (const flag of [
    '--pull=never',
    '--network=none',
    '--read-only',
    '--ipc=none',
    '--user=65534:65534',
    '--workdir=/work',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--no-healthcheck',
    '--cpus=2',
    '--memory=2g',
    '--memory-swap=2g',
    '--pids-limit=128',
    '--entrypoint=/usr/local/bin/python',
  ]) {
    assert.ok(plan.createArgs.includes(flag), `Missing required isolation flag: ${flag}`);
  }
  assert.ok(!plan.createArgs.includes('-c'), 'Must pass runner script over stdin instead of -c');
  assert.ok(plan.createArgs.includes('-'), 'Must execute python script from stdin');
  assert.ok(Buffer.from(plan.payloadBytes).toString('utf8').includes('/arima-install/deps'));
  assert.throws(() => buildBlackBoxDockerPlan('python:3.14-slim', validSpec));
  assert.throws(() => buildBlackBoxDockerPlan(IMAGE_ID, validSpec, 60_000));
});

test('runBlackBoxInDocker parses live observations, rejects malformed output, and always cleans up', async () => {
  const calls: string[] = [];
  const okDocker: BlackBoxDockerExec = async (cmd) => {
    calls.push(cmd);
    if (cmd === 'start') {
      const stdout = JSON.stringify({
        schemaVersion: 1,
        observations: [{
          index: 0, op: 'trigger', model: 'm1', returned: true, state: 'active',
          trace: ['before:start', 'after:start'], exceptionCategory: 'none',
        }],
      });
      return {
        ok: true, exitCode: 0, exitSignal: null, timedOut: false, aborted: false,
        stdout: { bytes: Buffer.from(stdout), truncated: false },
        stderr: { bytes: Buffer.alloc(0), truncated: false },
      };
    }
    return {
      ok: true, exitCode: 0, exitSignal: null, timedOut: false, aborted: false,
      stdout: { bytes: Buffer.alloc(0), truncated: false },
      stderr: { bytes: Buffer.alloc(0), truncated: false },
    };
  };

  const res = await runBlackBoxInDocker({
    imageId: IMAGE_ID, targetSha: BASELINE_SHA, spec: validSpec, seed: 42, docker: okDocker,
  });
  assert.equal(res.origin, 'live');
  assert.equal(res.status, 'pass');
  assert.equal(res.observations[0].state, 'active');
  assert.deepEqual(calls, ['create', 'start', 'kill', 'rm']);

  // Timeout still cleans up owned container and returns timeout (never pass)
  const timeoutCalls: string[] = [];
  const timeoutDocker: BlackBoxDockerExec = async (cmd) => {
    timeoutCalls.push(cmd);
    if (cmd === 'start') {
      return {
        ok: false, exitCode: null, exitSignal: 'SIGKILL', timedOut: true, aborted: false,
        stdout: { bytes: Buffer.alloc(0), truncated: false },
        stderr: { bytes: Buffer.alloc(0), truncated: false },
      };
    }
    return {
      ok: true, exitCode: 0, exitSignal: null, timedOut: false, aborted: false,
      stdout: { bytes: Buffer.alloc(0), truncated: false },
      stderr: { bytes: Buffer.alloc(0), truncated: false },
    };
  };
  const tRes = await runBlackBoxInDocker({
    imageId: IMAGE_ID, targetSha: BASELINE_SHA, spec: validSpec, seed: 43, docker: timeoutDocker,
  });
  assert.equal(tRes.status, 'timeout');
  assert.deepEqual(timeoutCalls, ['create', 'start', 'kill', 'rm']);

  // Malformed / stack-trace stdout yields infra_error
  const badDocker: BlackBoxDockerExec = async (cmd) => ({
    ok: true, exitCode: 0, exitSignal: null, timedOut: false, aborted: false,
    stdout: { bytes: Buffer.from(cmd === 'start' ? 'Traceback (most recent call last)...' : ''), truncated: false },
    stderr: { bytes: Buffer.alloc(0), truncated: false },
  });
  const bRes = await runBlackBoxInDocker({
    imageId: IMAGE_ID, targetSha: BASELINE_SHA, spec: validSpec, seed: 44, docker: badDocker,
  });
  assert.equal(bRes.status, 'infra_error');
  assert.equal(bRes.observations.length, 0);
});

test('validateBlackRedRoleIsolation enforces S03 disjointness, mode, and zero MCP/credentials', t => {
  const root = mkdtempSync(join(tmpdir(), 'arima-br-iso-'));
  chmodSync(root, 0o700);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const brRoot = join(root, 'black-red');
  const target = join(root, 'target');
  mkdirSync(brRoot, { mode: 0o700 });
  mkdirSync(target, { mode: 0o700 });

  // Clean isolated root passes
  validateBlackRedRoleIsolation(brRoot, [target]);

  // Overlapping with target fails
  assert.throws(() => validateBlackRedRoleIsolation(brRoot, [brRoot]));

  // Wrong permissions fail
  chmodSync(brRoot, 0o755);
  assert.throws(() => validateBlackRedRoleIsolation(brRoot, [target]));
  chmodSync(brRoot, 0o700);

  // Forbidden MCP or credential file fails
  const badFile = join(brRoot, 'sonar-mcp.toml');
  writeFileSync(badFile, '', { mode: 0o600 });
  assert.throws(() => validateBlackRedRoleIsolation(brRoot, [target]));
  rmSync(badFile);

  // Symlink inside role root fails
  symlinkSync(target, join(brRoot, 'link'));
  assert.throws(() => validateBlackRedRoleIsolation(brRoot, [target]));
});

test('runAuthorizedBlackBoxExperiment validates isolation before calling Docker', async t => {
  const root = mkdtempSync(join(tmpdir(), 'arima-br-auth-'));
  chmodSync(root, 0o700);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const brRoot = join(root, 'br');
  const target = join(root, 'target');
  mkdirSync(brRoot, { mode: 0o700 });
  mkdirSync(target, { mode: 0o700 });
  let dockerCalled = false;
  const mockDocker: BlackBoxDockerExec = async (cmd) => {
    dockerCalled = true;
    return {
      ok: true, exitCode: 0, exitSignal: null, timedOut: false, aborted: false,
      stdout: {
        bytes: Buffer.from(cmd === 'start' ? JSON.stringify({
          schemaVersion: 1,
          observations: [{ index: 0, op: 'trigger', model: 'm1', returned: true, state: 'active', trace: [], exceptionCategory: 'none' }],
        }) : ''),
        truncated: false,
      },
      stderr: { bytes: Buffer.alloc(0), truncated: false },
    };
  };
  await assert.rejects(() => runAuthorizedBlackBoxExperiment({
    blackRedRoot: target, protectedPaths: [target], imageId: IMAGE_ID, targetSha: BASELINE_SHA, spec: validSpec, seed: 1, docker: mockDocker,
  }));
  assert.equal(dockerCalled, false);

  const ok = await runAuthorizedBlackBoxExperiment({
    blackRedRoot: brRoot, protectedPaths: [target], imageId: IMAGE_ID, targetSha: BASELINE_SHA, spec: validSpec, seed: 1, docker: mockDocker,
  });
  assert.equal(dockerCalled, true);
  assert.equal(ok.origin, 'live');
  assert.equal(ok.status, 'pass');
});
