import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import type { DiscoveryInvoker, DiscoveryReceipt } from '../investigation/discovery-stage.js';
import type { InferenceUsage } from '../ledger/store.js';

export interface DiscoveryTirionInstallation {
  readonly tirion: string; readonly home: string; readonly configSet: string; readonly providerProfile: string;
  readonly receiptProvider: string; readonly model: string; readonly scratch: string; readonly timeoutSeconds: number;
}
function valid(inst: DiscoveryTirionInstallation): void {
  if (![inst.tirion, inst.home, inst.scratch].every(isAbsolute) ||
      ![inst.configSet, inst.providerProfile, inst.model].every(value => /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u.test(value)) ||
      !Number.isInteger(inst.timeoutSeconds) || inst.timeoutSeconds < 30 || inst.timeoutSeconds > 900) {
    throw new Error('Invalid discovery Tirion installation.');
  }
}
export function discoveryTirionArgs(inst: DiscoveryTirionInstallation, maxRequests: number, sessionDir: string): string[] {
  valid(inst);
  if (!Number.isInteger(maxRequests) || maxRequests < 1 || maxRequests > 16 || !isAbsolute(sessionDir)) {
    throw new Error('Invalid discovery Tirion arguments.');
  }
  return ['--config-set', inst.configSet, '--in-process', '--mode', 'ask', '--access', 'workspace', '--shell-sandbox', 'required',
    '--prompt-permission-mode', 'fail-on-ask', '--no-subagents', '--no-memory-auto-save', '--deny-tool', '*',
    '--max-model-requests', String(maxRequests), '--build-provider-profile', inst.providerProfile, '--build-base-model', inst.model,
    '--session-storage-dir', sessionDir, '--timeout', String(inst.timeoutSeconds), '--format', 'result-json', '--prompt', '-'];
}
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function invalid(evidenceSha256: string): DiscoveryReceipt {
  return { outcome: 'invalid-receipt', text: '', sessionId: null, usage: null, toolCalls: null, failureKind: null,
    problems: [], evidenceSha256 };
}
export function parseDiscoveryReceipt(raw: string, inst: DiscoveryTirionInstallation, maxRequests: number): DiscoveryReceipt {
  const evidenceSha256 = createHash('sha256').update(raw).digest('hex');
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return invalid(evidenceSha256); }
  if (!record(value) || !record(value.usage)) return invalid(evidenceSha256);
  const usageObject = record(value.usage.session) ? value.usage.session : value.usage.turn;
  if (!record(usageObject) || !Number.isInteger(usageObject.provider_request_attempts)) return invalid(evidenceSha256);
  const providerAttempts = usageObject.provider_request_attempts;
  const inputTokens = usageObject.input_tokens, cachedInputTokens = usageObject.cached_input_tokens,
    outputTokens = usageObject.output_tokens;
  if (![providerAttempts, inputTokens, cachedInputTokens, outputTokens].every(n => Number.isSafeInteger(n) && (n as number) >= 0) ||
      (cachedInputTokens as number) > (inputTokens as number)) return invalid(evidenceSha256);
  const usage: InferenceUsage = { providerAttempts: providerAttempts as number, inputTokens: inputTokens as number,
    cachedInputTokens: cachedInputTokens as number, outputTokens: outputTokens as number };
  const problems: string[] = [];
  if (value.schema_version !== 1) problems.push('schema');
  if (value.provider !== inst.receiptProvider) problems.push('provider');
  if (value.configured_model !== inst.model || (value.effective_model != null && value.effective_model !== inst.model)) problems.push('model');
  const permissions = record(value.permissions) ? value.permissions : {};
  if (permissions.mode !== 'fail-on-ask' || permissions.auto_approved !== 0 || permissions.denied !== 0) problems.push('permissions');
  if (value.sandbox_degraded !== false) problems.push('sandbox-degraded');
  if (value.approval_bypass !== false) problems.push('approval-bypass');
  const restrictions = record(value.effective_restrictions) ? value.effective_restrictions : {};
  if (restrictions.max_model_requests !== maxRequests || restrictions.no_subagents !== true ||
      restrictions.no_memory_auto_save !== true || JSON.stringify(restrictions.deny_patterns) !== '["*"]') problems.push('restrictions');
  if (Object.hasOwn(value, 'mcp_degraded')) problems.push('mcp-degraded');
  if (!Number.isInteger(usageObject.estimated_usd_micros) ||
      usageObject.estimated_usd_micros !== usageObject.subscription_covered_usd_micros ||
      !Number.isInteger(usageObject.subscription_covered_usd_micros)) problems.push('paid-usage');
  if (usage.providerAttempts > maxRequests) problems.push('overrun');
  const tools = record(value.tools) ? value.tools : {};
  const toolCalls = Number.isInteger(tools.calls) && (tools.calls as number) >= 0 ? tools.calls as number : null;
  const outcome = record(value.outcome) ? value.outcome : {};
  const completed = outcome.status === 'completed' && value.exit_classification === 'success' && value.exit_code === 0 &&
    typeof value.final_text === 'string' && value.final_text.length > 0;
  let failureKind: DiscoveryReceipt['failureKind'] = null;
  if (!completed) {
    const requests = [value.usage.session, value.usage.turn].flatMap(entry => record(entry) && Array.isArray(entry.provider_requests)
      ? entry.provider_requests.flatMap(item => record(item) ? [String(item.failure_kind ?? ''), String(item.failure_http_status ?? '')] : []) : []);
    const message = [typeof value.error === 'string' ? value.error : '', ...requests].join(' ').toLowerCase();
    failureKind = /overload/u.test(message) ? 'overload' :
      /usage[ _-]?limit|rate[ _-]?limit|quota|\b429\b/u.test(message) ? 'quota' :
      /\b401\b|\b403\b|unauthori[sz]ed|authentication|login/u.test(message) ? 'auth' : 'other';
  }
  return { outcome: completed ? 'completed' : 'provider-failure', text: completed ? value.final_text as string : '',
    sessionId: typeof value.session_id === 'string' && /^sess_[0-9a-f]{16}$/u.test(value.session_id) ? value.session_id : null,
    usage, toolCalls, failureKind, problems, evidenceSha256 };
}
export interface DiscoveryPreflight { readonly mcpServers: 0; readonly strict: true; readonly retries: 0; readonly auth: string }
export function preflightDiscoveryTirion(inst: DiscoveryTirionInstallation, expectedAuthSource: string,
  exec: (args: readonly string[]) => string = args => {
    const result = spawnSync(inst.tirion, [...args], { encoding: 'utf8', shell: false, timeout: 60000,
      env: { HOME: inst.home, TIRION_HOME: inst.home, TMPDIR: inst.scratch, PATH: '/usr/local/bin:/usr/bin:/bin' } });
    if (result.status !== 0 || result.error) throw new Error('Discovery preflight: command failed.');
    return result.stdout;
  }, readSettings: () => string = () => readFileSync(join(inst.home, 'config/user-settings.toml'), 'utf8')): DiscoveryPreflight {
  valid(inst);
  function data(args: readonly string[]): unknown {
    try { const parsed: unknown = JSON.parse(exec(args)); return record(parsed) ? parsed.data : undefined; }
    catch { return undefined; }
  }
  const mcp = data(['mcp', 'list', '--json']);
  if (!Array.isArray(mcp) || mcp.length !== 0) throw new Error('Discovery preflight: MCP servers.');
  const config = data(['--config-set', inst.configSet, 'config', 'validate', '--strict', '--json']);
  if (!record(config) || config.ok !== true) throw new Error('Discovery preflight: strict configuration.');
  const role = data(['--config-set', inst.configSet, 'config', 'show', 'roles.ask', '--json']);
  if (!record(role) || role.value !== `${inst.receiptProvider}/${inst.model}`) throw new Error('Discovery preflight: ask role.');
  const settings = readSettings();
  // Any MCP table header, or any mention of Sonar, refuses (the development lane's rule, stated without regex precedence).
  const lower = settings.toLowerCase();
  if (lower.split('\n').some(line => line.trimStart().startsWith('[mcp')) || lower.includes('sonar')) {
    throw new Error('Discovery preflight: MCP settings.');
  }
  // The profile's own section: from its header up to the next header line (the dev lane's split).
  const section = settings.split(/^\[/mu).find(part => part.startsWith(`provider_profiles.${inst.providerProfile}]`)) ?? '';
  for (const key of ['request_max_retries', 'stream_reconnect_max_retries_without_progress',
    'stream_connect_failure_retry_window_ms', 'capacity_retry_window_ms']) {
    if (!new RegExp(`^${key} = 0$`, 'm').test(section)) throw new Error('Discovery preflight: retry settings.');
  }
  const auth = data(['auth', 'status', '--json']);
  if (!record(auth) || !Array.isArray(auth.statuses) || !auth.statuses.some(item => record(item) &&
      item.provider === inst.providerProfile && item.status === 'ok' && item.effective_source === expectedAuthSource)) {
    throw new Error('Discovery preflight: auth.');
  }
  return { mcpServers: 0, strict: true, retries: 0, auth: expectedAuthSource };
}
/** `retainRaw` receives the complete raw receipt (it contains the model's final text) for private operator evidence;
 * it is never written to the ledger. */
export function productionDiscoveryInvoker(inst: DiscoveryTirionInstallation,
  retainRaw?: (raw: string) => void): DiscoveryInvoker {
  valid(inst);
  return (prompt, maxRequests, signal) => new Promise((resolve, reject) => {
    const workdir = mkdtempSync(join(inst.scratch, 'discovery-'));
    chmodSync(workdir, 0o700);
    const sessions = join(workdir, 'sessions');
    mkdirSync(sessions, { mode: 0o700 });
    const args = discoveryTirionArgs(inst, maxRequests, sessions);
    let stdout = '', overCap = false, settled = false, stdoutBytes = 0, stderrBytes = 0;
    const child = spawn(inst.tirion, args, { cwd: workdir, shell: false, env: {
      HOME: inst.home, TIRION_HOME: inst.home, TMPDIR: workdir, PATH: '/usr/local/bin:/usr/bin:/bin' } });
    const timer = setTimeout(() => child.kill('SIGKILL'), (inst.timeoutSeconds + 30) * 1000);
    const abort = () => child.kill('SIGKILL');
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    const finish = (receipt?: DiscoveryReceipt, error?: Error) => {
      if (settled) return;
      settled = true; clearTimeout(timer); signal.removeEventListener('abort', abort);
      rmSync(workdir, { recursive: true, force: true });
      if (error) reject(error); else resolve(receipt!);
    };
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdoutBytes += Buffer.byteLength(chunk);
      if (stdoutBytes > 4 * 1024 * 1024) { overCap = true; child.kill('SIGKILL'); } else stdout += chunk;
    });
    // stderr is counted for the cap but never retained.
    child.stderr.on('data', (chunk: string) => {
      stderrBytes += Buffer.byteLength(chunk);
      if (stderrBytes > 64 * 1024) { overCap = true; child.kill('SIGKILL'); }
    });
    child.stdin.on('error', () => undefined);
    child.on('error', error => finish(undefined, error));
    child.on('close', () => { if (!overCap) retainRaw?.(stdout); });
    child.on('close', () => finish(overCap ? { outcome: 'invalid-receipt', text: '', sessionId: null, usage: null,
      toolCalls: null, failureKind: null, problems: [], evidenceSha256: createHash('sha256').update(stdout).digest('hex') } :
      parseDiscoveryReceipt(stdout, inst, maxRequests)));
    child.stdin.end(prompt);
  });
}
