import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateSonarReceipt, type SonarOperation } from '../src/adapters/sonar-receipt.js';

const gate = 'get_project_quality_gate_status';
const issues = 'search_sonar_issues_in_projects';
const project = 'synthetic:project';
const runId = 'omega-run-1';
const digest = '0123456789abcdef'.repeat(4);
const invalid = { message: 'Invalid supervised Sonar receipt.' };

function fixture(operation: SonarOperation = gate) {
  const name = `mcp__sonarqube_ci__${operation}`;
  const header = { type: 'stream_header', data: { schema_version: 1, session_id: 'session-1' } };
  const start = { type: 'tool_call_started', data: {
    call_id: 'call-1', name,
    arguments: operation === gate ? { projectKey: project } : { projectKeys: [project], pageSize: 5 },
  } };
  const end = { type: 'tool_call_completed', data: {
    call_id: 'call-1', tool_name: name, status: 'Success', receipt: { output_sha256: digest },
    content: { isError: false, text: 'synthetic-sonar-output' }, cost_hint: { truncated: false },
  } };
  const terminal = { type: 'run_outcome', data: { outcome: { status: 'completed' } } };
  const result = {
    session_id: header.data.session_id, schema_version: 1,
    exit_code: 0, exit_classification: 'success', sandbox_degraded: false, mcp_degraded: false, approval_bypass: false,
    outcome: { status: 'completed' },
    permissions: { mode: 'fail-on-ask', auto_approved: 0, denied: 0 },
    tools: { calls: 1, successes: 1, errors: 0, denials: 0 },
    usage: { turn: {
      input_tokens: 20, cached_input_tokens: 10, output_tokens: 5,
      provider_request_attempts: 1, subscription_covered_usd_micros: 30,
    } },
  };
  const events: unknown[] = [header, start, end, terminal];
  const jsonl = () => events.map(event => JSON.stringify(event)).join('\n') + '\n';
  const aggregate = () => JSON.stringify(result);
  const validate = () => validateSonarReceipt(jsonl(), aggregate(), runId, operation, project);
  return { name, header, start, end, terminal, result, events, jsonl, aggregate, validate };
}

test('validates both operations and returns only safe metadata', () => {
  for (const operation of [gate, issues] as const) {
    const f = fixture(operation);
    f.events.splice(1, 0, ...['accepted', 'started', 'effective_restrictions', 'pricing_status'].map(type => ({ type, data: {} })));
    f.events.splice(-1, 0, { type: 'text_delta', data: { text: 'synthetic-private-text' } },
      { type: 'session_usage', data: {} }, { type: 'completed', data: {} });
    assert.deepEqual(f.validate(), {
      toolName: f.name, runId, sessionId: 'session-1', receiptSha256: digest,
      usage: { inputTokens: 20, cachedInputTokens: 10, outputTokens: 5, providerAttempts: 1, coveredEstimate: 30 },
      monetarySpend: 'unknown',
    });
  }
});

test('takes the Omega run ID from the caller rather than the capture', () => {
  const f = fixture();
  f.events[0] = { ...f.header, data: { ...f.header.data, run_id: 'untrusted-stream-id' } };
  const aggregate = JSON.stringify({ ...f.result, run_id: 'untrusted-aggregate-id' });
  assert.equal(validateSonarReceipt(f.jsonl(), aggregate, runId, gate, project).runId, runId);
  assert.throws(() => validateSonarReceipt(f.jsonl(), aggregate, '', gate, project), invalid);
});

test('accounts for provider usage when no subscription estimate is reported', () => {
  const f = fixture();
  const { subscription_covered_usd_micros: _covered, ...turn } = f.result.usage.turn;
  const raw = JSON.stringify({ ...f.result, usage: { turn } });
  const receipt = validateSonarReceipt(f.jsonl(), raw, runId, gate, project);
  assert.equal(receipt.usage.coveredEstimate, null);
  assert.equal(receipt.usage.providerAttempts, 1);
  assert.equal(receipt.monetarySpend, 'unknown');
});

test('provider schema adjustment does not replace exact tool or acknowledgement validation', () => {
  const f = fixture();
  f.events.splice(-1, 0, { type: 'warning', data: { kind: 'provider_adjustment' } });
  assert.equal(f.validate().receiptSha256, digest);
  f.events.splice(-1, 0, { type: 'warning', data: { kind: 'sandbox_degradation' } });
  assert.throws(f.validate, invalid);
});

test('rejects wrong or extra arguments and tool name lookalikes', () => {
  for (const [operation, args] of [
    [gate, { projectKey: 'other' }], [gate, { projectKey: project, extra: true }],
    [issues, { projectKeys: ['other'], pageSize: 5 }], [issues, { projectKeys: [project, 'other'], pageSize: 5 }],
    [issues, { projectKeys: [project], pageSize: '5' }], [issues, { projectKeys: [project], pageSize: 6 }],
    [issues, { projectKeys: [project], pageSize: 5, extra: true }],
  ] as const) {
    const f = fixture(operation);
    f.events[1] = { ...f.start, data: { ...f.start.data, arguments: args } };
    assert.throws(f.validate, invalid);
  }
  for (const name of [gate, `mcp__other__${gate}`, `mcp__sonarqube__${gate}`, `mcp__sonarqube_ci__${gate}_extra`]) {
    const f = fixture();
    f.start.data.name = f.end.data.tool_name = name;
    assert.throws(f.validate, invalid);
  }
});

test('requires one matching successful MCP call and rejects shell and schema loading', () => {
  const cases: ((f: ReturnType<typeof fixture>) => void)[] = [
    f => { f.events.splice(2, 1); },
    f => { f.events.splice(1, 2, f.end, f.start); },
    f => { f.events.splice(1, 0, { ...f.start, data: { ...f.start.data, name: 'shell' } }); },
    f => { f.events.splice(1, 0, { ...f.start, data: { ...f.start.data, name: 'load_tool_schema' } }); },
    f => { f.events.splice(3, 0, { ...f.start, data: { ...f.start.data, call_id: 'call-2' } },
      { ...f.end, data: { ...f.end.data, call_id: 'call-2' } }); },
    f => { f.events.splice(3, 0, f.end); },
    f => { f.events.splice(3, 0, { type: 'error', data: { text: 'synthetic-private-text' } }); },
    f => { f.end.data.status = 'Error'; },
    f => { f.end.data.call_id = 'unmatched'; },
    f => { f.end.data.tool_name = `mcp__sonarqube_ci__${issues}`; },
  ];
  for (const change of cases) {
    const f = fixture();
    change(f);
    assert.throws(f.validate, invalid);
  }
});

test('requires successful text content and a non-truncated cost hint', () => {
  for (const change of [
    { content: undefined }, { content: [] }, { content: { text: '' } },
    { content: { isError: true, text: '' } }, { content: { isError: 'false', text: '' } },
    { content: { isError: false } }, { content: { isError: false, text: 42 } },
    { cost_hint: undefined }, { cost_hint: [] }, { cost_hint: {} },
    { cost_hint: { truncated: true } }, { cost_hint: { truncated: 'false' } },
  ]) {
    const f = fixture();
    f.events[2] = { ...f.end, data: { ...f.end.data, ...change } };
    assert.throws(f.validate, invalid);
  }
});

test('requires an MCP receipt containing only a SHA-256 hex digest', () => {
  for (const receipt of [undefined, [], {}, { opaque: true }, { output_sha256: 42 },
    { output_sha256: digest.slice(1) }, { output_sha256: 'g'.repeat(64) }, { output_sha256: digest, extra: true }]) {
    const f = fixture();
    f.events[2] = { ...f.end, data: { ...f.end.data, receipt } };
    assert.throws(f.validate, invalid);
  }
});

test('requires a successful run_outcome and a separate successful aggregate', () => {
  const cases: ((f: ReturnType<typeof fixture>) => void)[] = [
    f => { f.header.data.schema_version = 2; }, f => { f.header.data.session_id = ''; },
    f => { f.result.session_id = 'other-session'; }, f => { f.result.schema_version = 2; },
    f => { f.terminal.data.outcome.status = 'failed'; }, f => { f.result.outcome.status = 'failed'; },
    f => { f.result.exit_code = 1; }, f => { f.result.exit_classification = 'failure'; },
    f => { f.result.sandbox_degraded = true; }, f => { f.result.approval_bypass = true; },
    f => { f.result.mcp_degraded = true; }, f => { f.result.permissions.mode = 'ask'; },
    f => { f.result.permissions.auto_approved = 1; }, f => { f.result.permissions.denied = 1; },
    f => { f.result.tools.calls = 2; },
    f => { f.result.tools.successes = 0; }, f => { f.result.tools.errors = 1; }, f => { f.result.tools.denials = 1; },
    f => { f.result.usage.turn.input_tokens = -1; }, f => { f.result.usage.turn.subscription_covered_usd_micros = 1.5; },
    f => { f.events.pop(); }, f => { f.events.push(f.terminal); },
    f => { f.events[3] = { type: 'result', data: { result: f.result } }; },
  ];
  for (const change of cases) {
    const f = fixture();
    change(f);
    assert.throws(f.validate, invalid);
  }
});

test('accepts an omitted mcp_degraded flag and rejects non-boolean values', () => {
  const f = fixture();
  const validateWithFlag = (mcp_degraded: unknown) => validateSonarReceipt(
    f.jsonl(), JSON.stringify({ ...f.result, mcp_degraded }), runId, gate, project,
  );
  assert.deepEqual(validateWithFlag(undefined), f.validate());
  for (const flag of [[], null]) {
    assert.throws(() => validateWithFlag(flag), invalid);
  }
});

test('requires cached input not to exceed input and one to four provider attempts', () => {
  for (const [cached, attempts] of [[21, 1], [10, 0], [10, 5], [10, 1.5]]) {
    const f = fixture();
    f.result.usage.turn.cached_input_tokens = cached;
    f.result.usage.turn.provider_request_attempts = attempts;
    assert.throws(f.validate, invalid);
  }
  const f = fixture();
  f.result.usage.turn.cached_input_tokens = f.result.usage.turn.input_tokens;
  f.result.usage.turn.provider_request_attempts = 4;
  const { usage } = f.validate();
  assert.equal(usage.cachedInputTokens, usage.inputTokens);
  assert.equal(usage.providerAttempts, 4);
});

test('rejects malformed, oversized or ambiguous input in either capture', () => {
  const f = fixture();
  const jsonl = f.jsonl();
  const aggregate = f.aggregate();
  for (const stream of [jsonl.replace('"projectKey":', '"projectKey":"other","project\\u004bey":'),
    jsonl.replace('"arguments":', '"arguments" '),
    jsonl.replace('\n', `\n${JSON.stringify({ type: 'text_delta', data: { text: 'é'.repeat(600_000) } })}\n`),
    jsonl.replace('\n', '\n' + '{"type":"session_usage","data":{}}\n'.repeat(256))]) {
    assert.throws(() => validateSonarReceipt(stream, aggregate, runId, gate, project), invalid);
  }
  for (const result of ['', '[]', aggregate.replace('"exit_code":', '"exit_code":1,"exit_\\u0063ode":'),
    JSON.stringify({ ...f.result, extra: 'é'.repeat(600_000) })]) {
    assert.throws(() => validateSonarReceipt(jsonl, result, runId, gate, project), invalid);
  }
});
