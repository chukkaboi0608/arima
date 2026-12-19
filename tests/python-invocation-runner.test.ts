import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import {
  buildInvocationScript,
  parseInvocationOutput,
  parseInvocationPlan,
  runInvocationInDocker,
  type BlackBoxDockerExec,
  type InvocationPlan,
} from '../src/local/python-invocation-runner.js';

const plan: InvocationPlan = { schemaVersion: 1, modules: ['fractions'], steps: [
  { call: 'fractions.Fraction', args: [1, 3] },
  { call: 'builtins.str', args: [{ ref: 0 }] },
  { call: 'limit_denominator', target: { ref: 0 }, args: [10] },
  { call: 'fractions.Fraction', args: [1, 0] },
  { call: 'builtins.str', args: [{ ref: 3 }] },
] };
const raw = (steps: unknown[]) => JSON.stringify({ schemaVersion: 1, modules: ['fractions'], steps });
test('strictly validates invocation plans', () => {
  const bad = [
    raw([{ call: 'os.path', args: [] }]), raw([{ call: 'os.system', args: [] }]),
    raw([{ call: 'fractions._private', args: [] }]), raw([{ call: 'fractions.__class__', args: [] }]),
    raw([{ call: 'builtins.str', args: [{ ref: 0 }] }]),
    raw(Array.from({ length: 33 }, () => ({ call: 'builtins.str', args: [] }))),
    ...['eval', 'open', '__import__'].map(n => raw([{ call: `builtins.${n}`, args: [] }])),
    // JSON cannot carry NaN; a non-finite number arrives as an overflowing literal.
    '{"schemaVersion":1,"modules":["fractions"],"steps":[{"call":"builtins.str","args":[1e400]}]}',
    JSON.stringify({ schemaVersion: 1, modules: ['fractions'], steps: [{ call: 'builtins.str', args: [], extra: true }] }),
    raw([{ call: 'builtins.str', args: [[[[[[1]]]]]] }]), // five nested lists inside args: deeper than 4
  ];
  for (const value of bad) assert.throws(() => parseInvocationPlan(value), /Invalid invocation plan/u);
});

test('script embeds only base64 plan data and excludes dynamic-code primitives', () => {
  const script = buildInvocationScript(plan);
  for (const token of ['eval(', 'exec(', 'compile(', '__import__', 'subprocess', 'open(']) assert.equal(script.includes(token), false);
  assert.match(script, /base64\.b64decode\("[A-Za-z0-9+/=]+"\)/u);
});

test('executes the fixed script with host Python when available', t => {
  const result = spawnSync('python3', ['-I', '-B', '-S', '-'], { input: buildInvocationScript(plan), encoding: 'utf8', timeout: 5000, shell: false });
  if (result.error?.message.includes('ENOENT')) { t.skip('python3 unavailable'); return; }
  assert.equal(result.status, 0, result.stderr);
  const records = parseInvocationOutput(result.stdout.trimEnd(), 5);
  assert.deepEqual(records[1], { kind: 'value', type: 'builtins.str', value: '1/3' });
  assert.equal(records[0]?.kind, 'value');
  if (records[0]?.kind === 'value') assert.deepEqual(records[0].value, { repr: 'Fraction(1, 3)', str: '1/3' });
  assert.equal(records[2]?.kind, 'value');
  assert.equal(records[3]?.kind, 'exception');
  if (records[3]?.kind === 'exception') assert.match(records[3].type, /ZeroDivisionError$/u);
  assert.deepEqual(records[4], { kind: 'exception', type: 'arima.UnresolvedReference', message: '' });
});

test('rejects malformed invocation output', () => {
  for (const text of ['', 'bad', 'ARIMA_INVOKE_V1 []\nARIMA_INVOKE_V1 []', 'ARIMA_INVOKE_V1 []', 'ARIMA_INVOKE_V1 [{"kind":"other"}]']) {
    assert.throws(() => parseInvocationOutput(text, 1));
  }
});

test('Docker runner uses isolation and cleans up after timeout', async () => {
  const calls: string[] = [];
  const docker: BlackBoxDockerExec = async (command, args) => {
    calls.push(command);
    if (command === 'create') {
      assert.ok(args.includes('--network=none'));
      assert.ok(args.includes('--read-only'));
    }
    return { ok: command !== 'start', exitCode: 0, exitSignal: null, timedOut: command === 'start', aborted: false,
      stdout: { bytes: Buffer.alloc(0), truncated: false }, stderr: { bytes: Buffer.alloc(0), truncated: false } };
  };
  const result = await runInvocationInDocker({ imageId: `sha256:${'a'.repeat(64)}`, plan, docker });
  assert.equal(result.status, 'timeout');
  assert.deepEqual(calls, ['create', 'start', 'kill', 'rm']);
});

test('the script re-validates the plan itself: a forbidden plan injected past TypeScript is refused by Python', t => {
  const script = buildInvocationScript(plan);
  const payload = /b64decode\("([A-Za-z0-9+/=]+)"\)/u.exec(script)?.[1];
  assert.ok(payload);
  for (const forbidden of [
    { schemaVersion: 1, modules: ['fractions'], steps: [{ call: 'fractions.__class__', args: [] }] },
    { schemaVersion: 1, modules: ['fractions'], steps: [{ call: 'os.system', args: ['true'] }] },
    { schemaVersion: 1, modules: ['fractions'], steps: [{ call: 'builtins.eval', args: ['1'] }] },
  ]) {
    const injected = script.replace(payload, Buffer.from(JSON.stringify(forbidden)).toString('base64'));
    const result = spawnSync('python3', ['-I', '-B', '-S', '-'], { input: injected, encoding: 'utf8', timeout: 5000, shell: false });
    if (result.error?.message.includes('ENOENT')) { t.skip('python3 unavailable'); return; }
    assert.notEqual(result.status, 0, forbidden.steps[0]!.call);
    assert.doesNotMatch(result.stdout, /ARIMA_INVOKE_V1/u);
  }
});
