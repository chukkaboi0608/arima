import assert from 'node:assert/strict';
import test from 'node:test';
import { discoveryTirionArgs, parseDiscoveryReceipt, preflightDiscoveryTirion } from '../src/local/production-discovery-tirion.js';
import type { DiscoveryTirionInstallation } from '../src/local/production-discovery-tirion.js';

const inst: DiscoveryTirionInstallation = { tirion: '/usr/bin/tirion', home: '/tmp/home', configSet: 'arima_dev_chatgpt',
  providerProfile: 'chatgpt', receiptProvider: 'openai_codex', model: 'gpt-6-luna', scratch: '/tmp/private', timeoutSeconds: 120 };
function goodReceipt(): Record<string, unknown> {
  return { schema_version: 1, provider: 'openai_codex', configured_model: 'gpt-6-luna', effective_model: 'gpt-6-luna',
    permissions: { mode: 'fail-on-ask', auto_approved: 0, denied: 0 }, sandbox_degraded: false, approval_bypass: false,
    effective_restrictions: { max_model_requests: 2, no_subagents: true, no_memory_auto_save: true, deny_patterns: ['*'] },
    usage: { session: { provider_request_attempts: 1, input_tokens: 10, cached_input_tokens: 0, output_tokens: 5,
      estimated_usd_micros: 0, subscription_covered_usd_micros: 0 } }, tools: { calls: 0 },
    outcome: { status: 'completed' }, exit_classification: 'success', exit_code: 0, final_text: '[]', session_id: 'sess_0123456789abcdef' };
}
test('arguments enforce tool-free ask and request ceiling', () => {
  const args = discoveryTirionArgs(inst, 2, '/tmp/sessions');
  assert.ok(args.includes('--deny-tool') && args.includes('*') && args.includes('--mode') && args.includes('ask'));
  assert.equal(args.includes('build'), false);
  assert.throws(() => discoveryTirionArgs(inst, 17, '/tmp/sessions'));
});
test('receipt validation checks identity, restrictions, usage and failure classification', () => {
  const receipt = parseDiscoveryReceipt(JSON.stringify(goodReceipt()), inst, 2);
  assert.equal(receipt.outcome, 'completed'); assert.deepEqual(receipt.problems, []);
  const mutations: Array<[string, (value: Record<string, unknown>) => void, string]> = [
    ['tool calls', value => { (value.tools as Record<string, unknown>).calls = 2; }, 'tools'],
    ['effective model', value => { value.effective_model = 'other'; }, 'model'],
    ['paid usage', value => { const usage = ((value.usage as Record<string, unknown>).session as Record<string, unknown>);
      usage.estimated_usd_micros = 5; }, 'paid-usage'],
    ['deny patterns', value => { (value.effective_restrictions as Record<string, unknown>).deny_patterns = ['shell']; }, 'restrictions'],
  ];
  for (const [name, mutate, problem] of mutations) {
    const value = goodReceipt(); mutate(value);
    const parsed = parseDiscoveryReceipt(JSON.stringify(value), inst, 2);
    assert.ok(problem === 'tools' ? parsed.toolCalls === 2 : parsed.problems.includes(problem), name);
  }
  const failure = goodReceipt(); failure.error = 'server_is_overloaded';
  (failure.outcome as Record<string, unknown>).status = 'failed';
  assert.equal(parseDiscoveryReceipt(JSON.stringify(failure), inst, 2).failureKind, 'overload');
  assert.equal(parseDiscoveryReceipt('not json', inst, 2).outcome, 'invalid-receipt');
});
test('preflight checks MCP, role routing, retries and auth without invoking model', () => {
  const settings = `[provider_profiles.chatgpt]\nrequest_max_retries = 0\nstream_reconnect_max_retries_without_progress = 0\n` +
    `stream_connect_failure_retry_window_ms = 0\ncapacity_retry_window_ms = 0\n`;
  const fake = (mcp: unknown = [], role = 'openai_codex/gpt-6-luna') => (args: readonly string[]): string => {
    const data = args[0] === 'mcp' ? mcp : args[0] === 'auth' ? { statuses: [{ provider: 'chatgpt', status: 'ok',
      effective_source: 'account' }] } : args.includes('roles.ask') ? { value: role } : { ok: true };
    return JSON.stringify({ data });
  };
  assert.deepEqual(preflightDiscoveryTirion(inst, 'account', fake(), () => settings),
    { mcpServers: 0, strict: true, retries: 0, auth: 'account' });
  assert.throws(() => preflightDiscoveryTirion(inst, 'account', fake(), () => settings.replace('request_max_retries = 0',
    'request_max_retries = 2')));
  assert.throws(() => preflightDiscoveryTirion(inst, 'account', fake([{}]), () => settings));
  assert.throws(() => preflightDiscoveryTirion(inst, 'account', fake([], 'other'), () => settings));
});

test('retry settings are read from the provider\'s own section only', () => {
  const zero = ['request_max_retries', 'stream_reconnect_max_retries_without_progress', 'stream_connect_failure_retry_window_ms',
    'capacity_retry_window_ms'].map(key => `${key} = 0`).join('\n');
  const fake = (args: readonly string[]): string => JSON.stringify({ data: args[0] === 'mcp' ? [] : args[0] === 'auth'
    ? { statuses: [{ provider: 'chatgpt', status: 'ok', effective_source: 'oauth' }] }
    : args.includes('roles.ask') ? { value: 'openai_codex/gpt-6-luna' } : { ok: true } });
  // Zero retries configured for another profile must not satisfy the check for this one.
  const elsewhere = `[provider_profiles.chatgpt]\nservice = "openai_codex"\nrequest_max_retries = 3\n\n[provider_profiles.google]\n${zero}\n`;
  assert.throws(() => preflightDiscoveryTirion(inst, 'oauth', fake, () => elsewhere), /retry settings/u);
  const own = `[provider_profiles.chatgpt]\nservice = "openai_codex"\n${zero}\n\n[provider_profiles.chatgpt.authentication]\n` +
    `\n[provider_profiles.google]\nrequest_max_retries = 9\n`;
  assert.equal(preflightDiscoveryTirion(inst, 'oauth', fake, () => own).retries, 0);
  // The dev-role layout: a service line before the retry keys.
  assert.throws(() => preflightDiscoveryTirion(inst, 'oauth', fake, () => own.replace('[mcp', '') + '\n[mcp_servers.x]\n'), /MCP settings/u);
});

test('the invoker spawns tool-free in an empty private directory, feeds the prompt on stdin and removes the directory', async () => {
  const { mkdtempSync, chmodSync, writeFileSync, readdirSync, readFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { productionDiscoveryInvoker } = await import('../src/local/production-discovery-tirion.js');
  const root = mkdtempSync(join(tmpdir(), 'arima-discovery-invoker-'));
  chmodSync(root, 0o700);
  try {
    const scratch = join(root, 'scratch');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(scratch, { mode: 0o700 });
    const observed = join(root, 'observed.txt');
    const receipt = { ...goodReceipt(), final_text: '[{"echo":true}]' };
    // A stand-in binary: records its argv, cwd listing and stdin, then prints a receipt.
    const fakeTirion = join(root, 'tirion');
    writeFileSync(fakeTirion, `#!/bin/sh\nprintf '%s\\n' "$@" > ${observed}\nprintf 'cwd=%s\\n' "$(ls -A | tr '\\n' ' ')" >> ${observed}\n` +
      `printf 'stdin=%s\\n' "$(cat)" >> ${observed}\nprintf '%s' '${JSON.stringify(receipt)}'\n`, { mode: 0o700 });
    let raw = '';
    const invoke = productionDiscoveryInvoker({ ...inst, tirion: fakeTirion, home: root, scratch }, text => { raw = text; });
    const result = await invoke('PROMPT-BODY', 2, new AbortController().signal);
    assert.equal(result.outcome, 'completed');
    assert.equal(result.text, '[{"echo":true}]');
    assert.deepEqual(result.problems, []);
    assert.equal(JSON.parse(raw).final_text, '[{"echo":true}]');
    const lines = readFileSync(observed, 'utf8').split('\n');
    assert.ok(lines.includes('--deny-tool') && lines[lines.indexOf('--deny-tool') + 1] === '*');
    assert.equal(lines[lines.indexOf('--max-model-requests') + 1], '2');
    assert.ok(lines.includes('cwd=sessions '), 'the working directory holds only the session store');
    assert.ok(lines.includes('stdin=PROMPT-BODY'));
    assert.deepEqual(readdirSync(scratch), [], 'the per-call directory is removed');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('MCP or Sonar configuration anywhere in the settings refuses the preflight', () => {
  const zero = ['request_max_retries', 'stream_reconnect_max_retries_without_progress', 'stream_connect_failure_retry_window_ms',
    'capacity_retry_window_ms'].map(key => `${key} = 0`).join('\n');
  const fake = (args: readonly string[]): string => JSON.stringify({ data: args[0] === 'mcp' ? [] : args[0] === 'auth'
    ? { statuses: [{ provider: 'chatgpt', status: 'ok', effective_source: 'oauth' }] }
    : args.includes('roles.ask') ? { value: 'openai_codex/gpt-6-luna' } : { ok: true } });
  const good = `[provider_profiles.chatgpt]\n${zero}\n`;
  assert.equal(preflightDiscoveryTirion(inst, 'oauth', fake, () => good).retries, 0);
  for (const bad of [`${good}\n  [mcp_servers.remote]\n`, `${good}\n[MCP.x]\n`, `${good}\n# SonarQube token lives elsewhere\n`]) {
    assert.throws(() => preflightDiscoveryTirion(inst, 'oauth', fake, () => bad), /MCP settings/u);
  }
});
