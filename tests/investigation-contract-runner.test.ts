import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createProfileContractRunner, ContractBudgetExhausted } from '../src/investigation/contract-runner.js';
import { PYTHON_SEMVER_PROFILE, profileTreeLabel } from '../src/targets/investigation-profiles.js';
import type { BlackBoxDockerExec, InvocationPlan } from '../src/local/python-invocation-runner.js';

const plan: InvocationPlan = { schemaVersion: 1, modules: ['builtins'], steps: [{ call: 'builtins.int', args: [1] }] };
const output = Buffer.from('ARIMA_INVOKE_V2 [{"kind":"value","type":"builtins.int","value":1}]\n');
const imageId = `sha256:${'a'.repeat(64)}`;
function fakeDocker(overrides: { id?: string; label?: string; startOk?: boolean; onStart?: (stdin: Uint8Array | undefined) => void } = {}) {
  const calls: string[] = [];
  const docker: BlackBoxDockerExec = async (command, _args, options) => {
    calls.push(command);
    const stdout = command === 'inspect' ? Buffer.from(JSON.stringify({ Id: overrides.id ?? imageId,
      Config: { Labels: { 'arima.baseline.source-tree': overrides.label ?? profileTreeLabel(PYTHON_SEMVER_PROFILE) } } }))
      : command === 'start' && (overrides.startOk ?? true) ? output : Buffer.alloc(0);
    if (command === 'start') overrides.onStart?.(options.stdin);
    return { ok: command !== 'start' || (overrides.startOk ?? true), exitCode: 0, exitSignal: null, timedOut: false,
      aborted: false, stdout: { bytes: stdout, truncated: false }, stderr: { bytes: Buffer.alloc(0), truncated: false } };
  };
  return { docker, calls };
}

test('checks image provenance', async () => {
  for (const overrides of [{ label: 'wrong' }, { id: `sha256:${'b'.repeat(64)}` }]) {
    const { docker } = fakeDocker(overrides);
    await assert.rejects(createProfileContractRunner({ profile: PYTHON_SEMVER_PROFILE, imageId, budget: { maxContainers: 2, used: 0 }, docker }), /provenance mismatch/u);
  }
  const { docker } = fakeDocker();
  await assert.doesNotReject(createProfileContractRunner({ profile: PYTHON_SEMVER_PROFILE, imageId, budget: { maxContainers: 2, used: 0 }, docker }));
});

test('enforces shared container budget', async () => {
  const { docker, calls } = fakeDocker();
  const budget = { maxContainers: 2, used: 0 };
  const runner = await createProfileContractRunner({ profile: PYTHON_SEMVER_PROFILE, imageId, budget, docker });
  await runner(plan, 0);
  await runner(plan, 1);
  await assert.rejects(runner(plan, 0), ContractBudgetExhausted);
  assert.equal(budget.used, 2);
  assert.equal(calls.filter(command => command === 'create').length, 2);
});

test('counts failed containers and supplies import roots', async () => {
  let stdin = '';
  const { docker } = fakeDocker({ startOk: false, onStart: value => { stdin = Buffer.from(value ?? []).toString('utf8'); } });
  const budget = { maxContainers: 2, used: 0 };
  const runner = await createProfileContractRunner({ profile: PYTHON_SEMVER_PROFILE, imageId, budget, docker });
  const result = await runner(plan, 0);
  assert.equal(result.status, 'infra_error');
  assert.equal(budget.used, 1);
  assert.match(stdin, /sys\.path\[:0\] = \["\/work\/src"\]/u);
});

test('awaits execution accounting with roots runner version', async () => {
  let eventVersion = '';
  const { docker } = fakeDocker();
  const runner = await createProfileContractRunner({ profile: PYTHON_SEMVER_PROFILE, imageId,
    budget: { maxContainers: 2, used: 0 }, docker, onExecution: async event => { await Promise.resolve(); eventVersion = event.runnerVersion; } });
  await runner(plan, 0);
  assert.equal(eventVersion, 'py-invoke-v4');
});

test('rejects invalid budgets', async () => {
  const { docker } = fakeDocker();
  for (const budget of [{ maxContainers: 0, used: 0 }, { maxContainers: 65, used: 0 }, { maxContainers: 2, used: 3 }]) {
    await assert.rejects(createProfileContractRunner({ profile: PYTHON_SEMVER_PROFILE, imageId, budget, docker }));
  }
});

test('records each dispatch before Docker runs, and keeps the charge when dispatch recording fails', async () => {
  const order: string[] = [];
  const { docker } = fakeDocker({ onStart: () => order.push('start') });
  const budget = { maxContainers: 3, used: 0 };
  const runner = await createProfileContractRunner({ profile: PYTHON_SEMVER_PROFILE, imageId, budget, docker,
    onDispatch: () => order.push('dispatch'), onExecution: () => { order.push('executed'); } });
  await runner(plan, 0);
  assert.deepEqual(order, ['dispatch', 'start', 'executed']);
  const failing = await createProfileContractRunner({ profile: PYTHON_SEMVER_PROFILE, imageId, budget, docker,
    onDispatch: () => { throw new Error('ledger unavailable'); } });
  const before = order.length;
  await assert.rejects(failing(plan, 1), /ledger unavailable/u);
  assert.equal(order.length, before, 'no container starts without a durable dispatch record');
  assert.equal(budget.used, 2);
});
