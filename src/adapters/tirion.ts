import { Buffer } from 'node:buffer';
import { isAbsolute } from 'node:path';

const prompt = 'Reply ARIMA_READY only. No tools.';
const maxResultBytes = 64 * 1024;
const subagentIdPattern = /^subagent_session_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![\s\S])/i;
const tirionIdPattern = /^sess_[0-9a-f]{16}(?![\s\S])/;

interface ReadinessPaths {
  store: string;
  command: string;
  cwd: string;
}

/** Build argv for a trusted broker. The broker must supply the isolated launcher. */
export function readinessArgs({ store, command, cwd }: ReadinessPaths): string[] {
  for (const path of [store, command, cwd]) {
    if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) {
      throw new Error('Invalid Tirion readiness paths.');
    }
  }
  const launcherArgs = [
    '--in-process', '--mode', 'ask', '--access', 'workspace', '--deny-tool', '*',
    '--shell-sandbox', 'required', '--prompt-permission-mode', 'fail-on-ask',
    '--no-subagents', '--no-memory-auto-save', '--max-model-requests', '1',
    '--timeout', '50', '--format', 'result-json', '--prompt', '-',
  ];
  return [
    'subagent', 'run', '--store', store, '--command', command,
    ...launcherArgs.map(arg => `--arg=${arg}`),
    '--task', prompt, '--cwd', cwd, '--timeout-ms', '70000', '--json',
  ];
}

export interface ReadinessReceipt {
  subagentSessionId: string;
  sessionId: string;
  durationMs: number;
  providerRequestAttempts: 1;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  estimatedUsdMicros: number;
  subscriptionCoveredUsdMicros: number;
}

function invalid(): never {
  throw new Error('Invalid Tirion readiness result.');
}

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

function parseObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'string' || value.length > maxResultBytes ||
      Buffer.byteLength(value, 'utf8') > maxResultBytes) invalid();
  let decoded: unknown;
  try {
    decoded = JSON.parse(value);
  } catch {
    // Syntax errors from JSON.parse can include fragments of the original input.
    invalid();
  }
  return record(decoded);
}

function nonnegativeInteger(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) invalid();
  return value;
}

/** Accept only an attested one-turn probe, and retain no stdout or model text. */
export function parseReadiness(raw: string): ReadinessReceipt {
  const outer = parseObject(raw);
  if (outer.status !== 'succeeded') invalid();
  const { id: subagentSessionId } = record(outer.subagentSession);
  if (typeof subagentSessionId !== 'string' || !subagentIdPattern.test(subagentSessionId)) invalid();

  const result = record(outer.result);
  if (result.status !== 'succeeded' || result.exitCode !== 0 ||
      result.cancelled !== false || result.timedOut !== false) invalid();
  const durationMs = nonnegativeInteger(result.durationMs);
  const nested = parseObject(result.stdout);
  const { session_id: sessionId } = nested;
  if (nested.schema_version !== 1 || typeof sessionId !== 'string' || !tirionIdPattern.test(sessionId) ||
      nested.final_text !== 'ARIMA_READY' || nested.sandbox_degraded !== false ||
      nested.approval_bypass !== false || Object.hasOwn(nested, 'mcp_degraded') || nested.model_steps !== 1) invalid();

  const outcome = record(nested.outcome);
  if (outcome.status !== 'completed' || nested.exit_code !== 0 || nested.exit_classification !== 'success') invalid();
  const permissions = record(nested.permissions);
  if (permissions.mode !== 'fail-on-ask' || permissions.auto_approved !== 0 || permissions.denied !== 0) invalid();
  const tools = record(nested.tools);
  if (tools.calls !== 0 || tools.successes !== 0 || tools.errors !== 0 || tools.denials !== 0) invalid();
  const restrictions = record(nested.effective_restrictions);
  const { deny_patterns: patterns } = restrictions;
  if (!Array.isArray(patterns) || patterns.length !== 1 || patterns[0] !== '*' ||
      restrictions.max_model_requests !== 1 || restrictions.no_subagents !== true ||
      restrictions.no_memory_auto_save !== true) invalid();

  const turn = record(record(nested.usage).turn);
  if (turn.provider_request_attempts !== 1) invalid();
  const inputTokens = nonnegativeInteger(turn.input_tokens);
  const outputTokens = nonnegativeInteger(turn.output_tokens);
  const cachedInputTokens = nonnegativeInteger(turn.cached_input_tokens);
  const estimatedUsdMicros = nonnegativeInteger(turn.estimated_usd_micros);
  const subscriptionCoveredUsdMicros = nonnegativeInteger(turn.subscription_covered_usd_micros);
  if (cachedInputTokens > inputTokens || subscriptionCoveredUsdMicros !== estimatedUsdMicros) invalid();

  return {
    subagentSessionId, sessionId, durationMs, providerRequestAttempts: 1,
    inputTokens, outputTokens, cachedInputTokens, estimatedUsdMicros, subscriptionCoveredUsdMicros,
  };
}
