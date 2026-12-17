import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { parseReadiness, readinessArgs } from '../src/adapters/tirion.js';

const paths = { store: resolve('probe store'), command: resolve('isolated launcher'), cwd: resolve('probe cwd') };
const genericError = { name: 'Error', message: 'Invalid Tirion readiness result.' };
const subagentId = 'subagent_session_67e55044-10b1-426f-9247-bb680e5fe0c8';
const sessionId = 'sess_d1765b8a75b25cd4';

function nested() {
  return {
    schema_version: 1, session_id: sessionId,
    outcome: { status: 'completed' }, exit_code: 0, exit_classification: 'success',
    final_text: 'ARIMA_READY', sandbox_degraded: false, approval_bypass: false,
    permissions: { mode: 'fail-on-ask', auto_approved: 0, denied: 0 },
    tools: { calls: 0, successes: 0, errors: 0, denials: 0 },
    model_steps: 1,
    effective_restrictions: { deny_patterns: ['*'], max_model_requests: 1, no_subagents: true, no_memory_auto_save: true },
    usage: { turn: { provider_request_attempts: 1, input_tokens: 120, output_tokens: 5, cached_input_tokens: 80,
      estimated_usd_micros: 30, subscription_covered_usd_micros: 30 } },
    debug_log: 'not part of the receipt',
  };
}

function outer(stdout = JSON.stringify(nested())) {
  return {
    status: 'succeeded', subagentSession: { id: subagentId },
    result: { status: 'succeeded', durationMs: 1730, exitCode: 0, cancelled: false, timedOut: false,
      stdout, stderr: 'also not part of the receipt' },
  };
}

function rejectNested(patch: Record<string, unknown>) {
  assert.throws(() => parseReadiness(JSON.stringify(outer(JSON.stringify({ ...nested(), ...patch })))), genericError);
}

function rejectResult(patch: Record<string, unknown>) {
  const value = outer();
  assert.throws(() => parseReadiness(JSON.stringify({ ...value, result: { ...value.result, ...patch } })), genericError);
}

test('builds the exact bounded broker argv without quoting paths or expanding the deny wildcard', () => {
  assert.deepEqual(readinessArgs(paths), [
    'subagent', 'run', '--store', paths.store, '--command', paths.command,
    '--arg=--in-process', '--arg=--mode', '--arg=ask', '--arg=--access', '--arg=workspace',
    '--arg=--deny-tool', '--arg=*', '--arg=--shell-sandbox', '--arg=required',
    '--arg=--prompt-permission-mode', '--arg=fail-on-ask', '--arg=--no-subagents',
    '--arg=--no-memory-auto-save', '--arg=--max-model-requests', '--arg=1', '--arg=--timeout', '--arg=50',
    '--arg=--format', '--arg=result-json', '--arg=--prompt', '--arg=-',
    '--task', 'Reply ARIMA_READY only. No tools.', '--cwd', paths.cwd, '--timeout-ms', '70000', '--json',
  ]);
  for (const key of ['store', 'command', 'cwd'] as const) {
    for (const invalid of ['', 'relative', `${paths[key]}\0`]) {
      assert.throws(() => readinessArgs({ ...paths, [key]: invalid }), { message: 'Invalid Tirion readiness paths.' });
    }
  }
});

test('projects only safe receipt fields and does not infer cash from usage', () => {
  assert.deepEqual(parseReadiness(JSON.stringify(outer())), {
    subagentSessionId: subagentId, sessionId, durationMs: 1730, providerRequestAttempts: 1,
    inputTokens: 120, outputTokens: 5, cachedInputTokens: 80,
    estimatedUsdMicros: 30, subscriptionCoveredUsdMicros: 30,
  });
  const value = nested();
  Object.assign(value.usage.turn, { estimated_usd_micros: 0, subscription_covered_usd_micros: 0 });
  assert.equal(parseReadiness(JSON.stringify(outer(JSON.stringify(value)))).estimatedUsdMicros, 0);
});

test('rejects malformed, truncated, oversized or unsuccessful envelopes with one generic error', () => {
  for (const raw of ['{"private":"not for logs"', 'null', '[]', ' '.repeat(64 * 1024 + 1)]) {
    assert.throws(() => parseReadiness(raw), genericError);
  }
  for (const patch of [{ status: 'failed' }, { subagentSession: null }, { subagentSession: { id: `${subagentId}\n` } }]) {
    assert.throws(() => parseReadiness(JSON.stringify({ ...outer(), ...patch })), genericError);
  }
  for (const patch of [{ status: 'failed' }, { exitCode: '0' }, { cancelled: true }, { timedOut: true },
    { durationMs: -1 }, { durationMs: undefined }, { stdout: {} }, { stdout: 'null' }, { stdout: '{"private":' }]) {
    rejectResult(patch);
  }
});

test('bounds readiness JSON to 65,536 UTF-8 bytes', () => {
  const value = outer();
  value.result.stderr = 'é'.repeat(1024);
  const raw = JSON.stringify(value);
  const atLimit = raw + ' '.repeat(65536 - Buffer.byteLength(raw, 'utf8'));
  assert.equal(parseReadiness(atLimit).sessionId, sessionId);
  assert.throws(() => parseReadiness(atLimit + ' '), genericError);
});

test('rejects missing or relaxed safety attestations and near-match replies', () => {
  const value = nested();
  for (const patch of [
    { schema_version: 2 }, { session_id: `${sessionId}\n` }, { final_text: 'ARIMA_READY\n' },
    { sandbox_degraded: true }, { approval_bypass: true },
    { mcp_degraded: true }, { mcp_degraded: false }, { mcp_degraded: null },
    { model_steps: 2 }, { outcome: { status: 'failed' } },
    { exit_code: 1 }, { exit_classification: 'error' },
    { outcome: { ...value.outcome, exit_code: 0, exit_classification: 'success' },
      exit_code: undefined, exit_classification: undefined },
    { permissions: { ...value.permissions, mode: 'ask' } }, { permissions: { ...value.permissions, auto_approved: 1 } },
    { permissions: { ...value.permissions, denied: 1 } },
  ]) rejectNested(patch);
  for (const key of Object.keys(value.tools)) rejectNested({ tools: { ...value.tools, [key]: 1 } });
  for (const patch of [{ deny_patterns: [] }, { deny_patterns: ['*', 'extra'] }, { deny_patterns: '*' },
    { max_model_requests: 2 }, { no_subagents: false }, { no_memory_auto_save: false }]) {
    rejectNested({ effective_restrictions: { ...value.effective_restrictions, ...patch } });
  }
});

test('rejects missing, invalid or incompletely covered turn usage', () => {
  const { turn } = nested().usage;
  for (const key of ['input_tokens', 'output_tokens', 'cached_input_tokens', 'estimated_usd_micros',
    'subscription_covered_usd_micros']) {
    for (const invalid of [undefined, null, '1', -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      rejectNested({ usage: { turn: { ...turn, [key]: invalid } } });
    }
  }
  for (const patch of [{ provider_request_attempts: 0 }, { provider_request_attempts: 2 },
    { subscription_covered_usd_micros: 29 }, { subscription_covered_usd_micros: 31 }]) {
    rejectNested({ usage: { turn: { ...turn, ...patch } } });
  }
  rejectNested({ usage: {} });
});

test('accepts cached input equal to total input but not greater', () => {
  const value = nested();
  const { turn } = value.usage;
  turn.cached_input_tokens = turn.input_tokens;
  assert.equal(parseReadiness(JSON.stringify(outer(JSON.stringify(value)))).cachedInputTokens, turn.input_tokens);
  rejectNested({ usage: { turn: { ...turn, cached_input_tokens: turn.input_tokens + 1 } } });
});
