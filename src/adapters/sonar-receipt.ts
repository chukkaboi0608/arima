export const sonarTools = Object.freeze({
  get_project_quality_gate_status: 'mcp__sonarqube_ci__get_project_quality_gate_status',
  search_sonar_issues_in_projects: 'mcp__sonarqube_ci__search_sonar_issues_in_projects',
} as const);

export type SonarOperation = keyof typeof sonarTools;

export function sonarQuery(operation: SonarOperation, projectKey: string, componentPath?: string) {
  if (componentPath !== undefined && (operation !== 'search_sonar_issues_in_projects' || typeof componentPath !== 'string' ||
      componentPath.length > 512 || !componentPath.split('/').every(part => /^[A-Za-z0-9_.-]+(?![\s\S])/u.test(part) && part !== '.' && part !== '..' &&
        !part.startsWith('-') && part.toLowerCase() !== '.git'))) reject();
  return operation === 'get_project_quality_gate_status' ? { projectKey } : componentPath === undefined
    ? { projectKeys: [projectKey], pageSize: 5 } : { files: [`${projectKey}:${componentPath}`], pageSize: 5 };
}

export interface SonarReceipt {
  toolName: (typeof sonarTools)[SonarOperation];
  runId: string;
  sessionId: string;
  receiptSha256: string;
  usage: {
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    providerAttempts: number;
    coveredEstimate: number | null;
  };
  monetarySpend: 'unknown';
}

const searchOutput = new WeakMap<SonarReceipt, string>();

/** Only the paired, validated search completion can supply content. Keep it
 * out of the serializable M1 receipt and never use model final text. */
export function validatedSonarSearchText(receipt: SonarReceipt): string {
  return searchOutput.get(receipt) ?? reject();
}

const maxBytes = 1024 * 1024;
const maxEvents = 256;
type JsonObject = Record<string, unknown>;

function reject(): never {
  // Do not attach a parser error, event, or any caller-supplied data.
  throw new Error('Invalid supervised Sonar receipt.');
}

function object(value: unknown): JsonObject {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) reject();
  return value as JsonObject;
}

function id(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128 || /[^a-zA-Z0-9_-]/u.test(value)) reject();
  return value;
}

function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) reject();
  return value;
}

function exactArgs(value: unknown, operation: SonarOperation, projectKey: string, componentPath?: string): void {
  const args = object(value);
  const expected = sonarQuery(operation, projectKey, componentPath);
  if (Object.keys(args).length !== Object.keys(expected).length ||
      Object.entries(expected).some(([name, want]) => {
        const actual = args[name];
        return Array.isArray(want) ? !Array.isArray(actual) || actual.length !== 1 || actual[0] !== want[0] : actual !== want;
      })) reject();
}

function readObject(json: string): JsonObject {
  try {
    const parsed = object(JSON.parse(json));
    // JSON.parse accepts duplicate keys. Reject ambiguous wire records, including escaped aliases.
    const objects: (Set<string> | null)[] = [];
    for (const token of json.matchAll(/"(?:[^"\\]|\\[^])*"\s*:?|[{}\[\]]/gu)) {
      const text = token[0];
      if (text === '{') objects.push(new Set());
      else if (text === '[') objects.push(null);
      else if (text === '}' || text === ']') objects.pop();
      else if (text.endsWith(':')) {
        const keys = objects.at(-1);
        const key: string = JSON.parse(text.slice(0, -1));
        if (!keys || keys.has(key)) reject();
        keys.add(key);
      }
    }
    return parsed;
  } catch {
    return reject();
  }
}

/** Parse one bounded, duplicate-key-free JSON wire object for trusted adapters. */
export function readSonarWireObject(json: string): JsonObject {
  if (typeof json !== 'string' || Buffer.byteLength(json, 'utf8') > maxBytes) reject();
  return readObject(json);
}

function boundedJson(value: unknown): value is string {
  return typeof value === 'string' && value.length <= maxBytes && Buffer.byteLength(value, 'utf8') <= maxBytes;
}

/**
 * Validate a captured Tirion stream and its separate aggregate JSON. The caller
 * supplies the trusted Omega run ID and is responsible for pairing the captures.
 * This validator does not authenticate their source and accepts only one direct
 * Sonar MCP call; schema loading and all other tool calls are unsupported.
 */
export function validateSonarReceipt(
  jsonl: string,
  aggregateResultJson: string,
  trustedRunId: string,
  operation: SonarOperation,
  projectKey: string,
  componentPath?: string,
): SonarReceipt {
  if (!Object.hasOwn(sonarTools, operation) || typeof projectKey !== 'string' || projectKey.length === 0 ||
    projectKey.length > 400 || /[^a-zA-Z0-9_.:-]/u.test(projectKey) || !boundedJson(jsonl) ||
    !boundedJson(aggregateResultJson)) reject();
  const runId = id(trustedRunId);
  const toolName = sonarTools[operation];
  const lines = jsonl.split('\n', maxEvents + 2);
  if (lines.at(-1) === '') lines.pop();
  if (lines.length < 4 || lines.length > maxEvents) reject();

  const header = readObject(lines[0]);
  if (header.type !== 'stream_header') reject();
  const headerData = object(header.data);
  if (headerData.schema_version !== 1) reject();
  const sessionId = id(headerData.session_id);
  let startedCallId: string | undefined;
  let receiptSha256: string | undefined;
  let outputText: string | undefined;

  for (let i = 1; i < lines.length - 1; i++) {
    const event = readObject(lines[i]);
    switch (event.type) {
      case 'tool_call_started': {
        const data = object(event.data);
        if (startedCallId !== undefined || data.name !== toolName) reject();
        startedCallId = id(data.call_id);
        exactArgs(data.arguments, operation, projectKey, componentPath);
        break;
      }
      case 'tool_call_completed': {
        const data = object(event.data);
        if (startedCallId === undefined || receiptSha256 !== undefined || data.call_id !== startedCallId ||
          data.tool_name !== toolName || data.status !== 'Success') reject();
        const content = object(data.content);
        if (content.isError !== false || typeof content.text !== 'string' ||
          object(data.cost_hint).truncated !== false) reject();
        const receipt = object(data.receipt);
        const digest = receipt.output_sha256;
        if (Object.keys(receipt).length !== 1 || typeof digest !== 'string' || digest.length !== 64 ||
          /[^a-fA-F0-9]/u.test(digest)) reject();
        receiptSha256 = digest;
        outputText = content.text;
        break;
      }
      case 'accepted':
      case 'completed':
      case 'effective_restrictions':
      case 'pricing_status':
      case 'session_usage':
      case 'started':
      case 'text_delta':
        break;
      case 'warning':
        if (object(event.data).kind !== 'provider_adjustment') reject();
        break;
      default:
        reject();
    }
  }
  if (receiptSha256 === undefined) reject();

  const last = readObject(lines[lines.length - 1]);
  if (last.type !== 'run_outcome' || object(object(last.data).outcome).status !== 'completed') reject();
  const result = completedAggregate(aggregateResultJson, sessionId, 1);
  const safeUsage = readUsage(result);
  if (safeUsage.providerAttempts > 4) reject();
  const receipt: SonarReceipt = { toolName, runId, sessionId, receiptSha256, usage: safeUsage, monetarySpend: 'unknown' };
  if (operation === 'search_sonar_issues_in_projects' && outputText !== undefined) searchOutput.set(receipt, outputText);
  return receipt;
}

function completedAggregate(aggregateResultJson: string, sessionId: string, toolCount: number): JsonObject {
  const result = readObject(aggregateResultJson);
  if (result.session_id !== sessionId || result.schema_version !== 1 ||
    object(result.outcome).status !== 'completed' || result.exit_code !== 0 ||
    result.exit_classification !== 'success' || result.sandbox_degraded !== false ||
    (Object.hasOwn(result, 'mcp_degraded') && result.mcp_degraded !== false) || result.approval_bypass !== false) reject();
  const permissions = object(result.permissions);
  if (permissions.mode !== 'fail-on-ask' || permissions.auto_approved !== 0 || permissions.denied !== 0) reject();
  const tools = object(result.tools);
  if (tools.calls !== toolCount || tools.successes !== toolCount || tools.errors !== 0 || tools.denials !== 0) reject();
  return result;
}

function readUsage(result: JsonObject): SonarReceipt['usage'] {
  const usage = object(object(result.usage).turn);
  const safeUsage = {
    inputTokens: count(usage.input_tokens),
    cachedInputTokens: count(usage.cached_input_tokens),
    outputTokens: count(usage.output_tokens),
    providerAttempts: count(usage.provider_request_attempts),
    coveredEstimate: Object.hasOwn(usage, 'subscription_covered_usd_micros')
      ? count(usage.subscription_covered_usd_micros) : null,
  };
  if (safeUsage.cachedInputTokens > safeUsage.inputTokens || safeUsage.providerAttempts < 1) reject();
  return safeUsage;
}

/** Validate the paired, tool-free Gemini resume. The acknowledgement cannot
 * substitute for the independently validated stage-one Sonar receipt. */
export function validateSonarSchemaResume(jsonl: string, aggregate: string, expectedSession: string) {
  if (!boundedJson(jsonl) || !boundedJson(aggregate)) reject();
  const lines = jsonl.split('\n', maxEvents + 2);
  if (lines.at(-1) === '') lines.pop();
  if (lines.length < 2 || lines.length > maxEvents) reject();
  const header = readObject(lines[0]);
  const data = object(header.data);
  if (header.type !== 'stream_header' || data.schema_version !== 1 || data.session_id !== expectedSession) reject();
  for (const line of lines.slice(1, -1)) {
    const event = readObject(line);
    switch (event.type) {
      case 'accepted': case 'completed': case 'effective_restrictions': case 'pricing_status':
      case 'session_usage': case 'started': case 'text_delta': break;
      case 'warning':
        if (object(event.data).kind !== 'provider_adjustment') reject();
        break;
      default: reject();
    }
  }
  const last = readObject(lines[lines.length - 1]);
  if (last.type !== 'run_outcome' || object(object(last.data).outcome).status !== 'completed') reject();
  const result = completedAggregate(aggregate, expectedSession, 0);
  const restrictions = object(result.effective_restrictions);
  const patterns = restrictions.deny_patterns;
  if (!Array.isArray(patterns) || patterns.length !== 1 || patterns[0] !== '*' ||
      restrictions.max_model_requests !== 1 || restrictions.no_subagents !== true ||
      restrictions.no_memory_auto_save !== true) reject();
  return { usage: readUsage(result), acknowledgement: sonarAcknowledgement(result) };
}

function sonarAcknowledgement(result: JsonObject): boolean {
  try {
    if (!boundedJson(result.final_text)) return false;
    const value = readObject(result.final_text);
    return Object.keys(value).length === 1 && value.observed === true;
  } catch { return false; }
}

/** Inspect final text only after the aggregate has passed receipt validation. */
export function hasSonarAcknowledgement(aggregate: string): boolean {
  return boundedJson(aggregate) && sonarAcknowledgement(readObject(aggregate));
}
