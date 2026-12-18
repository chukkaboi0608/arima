import { constants, open, type FileHandle } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const project = 'chukkaboi0608_arima';
const api = 'https://sonarqube.us/api/';
const reportLimit = 16 * 1024;
const responseLimit = 256 * 1024;
const requestTimeout = 10_000;
const pollInterval = 15_000;
const verificationLimit = 10 * 60_000;

type Runtime = {
  transport?: typeof fetch;
  now?: () => number;
  wait?: (ms: number) => Promise<unknown>;
};

type FailureReason = 'invalid_context' | 'invalid_report' | 'invalid_token' | 'invalid_response' |
  'response_too_large' | 'invalid_json' | 'request_timeout' | 'transport_failure' | 'http_status' |
  'redirect_rejected' | 'task_identity_mismatch' | 'task_failed' | 'invalid_analysis' |
  'latest_analysis_mismatch' | 'quality_gate_not_green' | 'verification_failed';
type Diagnostic = Readonly<{
  reason: FailureReason; endpoint?: string; httpStatus?: number; gateStatus?: string; failedConditions?: string[];
}>;

export class SubmissionVerificationFailure extends Error {
  constructor(readonly diagnostic: Diagnostic) {
    super('Submission verification blocked');
    this.name = 'SubmissionVerificationFailure';
  }
}

function blocked(reason: FailureReason = 'invalid_response', details: Omit<Diagnostic, 'reason'> = {}): never {
  throw new SubmissionVerificationFailure({ reason, ...details });
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) blocked();
  return value as Record<string, unknown>;
}

function id(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}(?![\s\S])/.test(value)) blocked();
  return value;
}

function trustedSha(env: Readonly<Record<string, string | undefined>>): string {
  const sha = env.GITHUB_SHA;
  if (
    env.GITHUB_REPOSITORY !== 'chukkaboi0608/arima' ||
    env.GITHUB_REF !== 'refs/heads/main' || env.GITHUB_EVENT_NAME !== 'push' ||
    typeof sha !== 'string' || !/^[0-9a-f]{40}(?![\s\S])/.test(sha)
  ) blocked('invalid_context');
  return sha;
}

function reportTaskId(report: string): string {
  if (Buffer.byteLength(report) > reportLimit) blocked('invalid_report');
  const fields = new Map<string, string>();
  for (const line of report.split(/\r?\n/)) {
    const equals = line.indexOf('=');
    const name = equals < 0 ? line : line.slice(0, equals);
    if (name !== 'projectKey' && name !== 'ceTaskId') continue;
    if (equals < 0 || fields.has(name)) blocked('invalid_report');
    fields.set(name, line.slice(equals + 1));
  }
  if (fields.get('projectKey') !== project) blocked('invalid_report');
  try { return id(fields.get('ceTaskId')); }
  catch { blocked('invalid_report'); }
}

async function readReport(): Promise<string> {
  let file: FileHandle | undefined;
  try {
    // Do not follow a final symlink or block opening a FIFO before fstat.
    file = await open('.scannerwork/report-task.txt',
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > reportLimit) blocked();
    const buffer = Buffer.alloc(reportLimit + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > reportLimit) blocked();
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, length));
  } finally {
    await file?.close();
  }
}

async function readJson(body: ReadableStream<Uint8Array>, signal: AbortSignal, checkTime: () => void) {
  const reader = body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  let done = false;
  try {
    const buffer = new Uint8Array(responseLimit);
    let length = 0;
    for (;;) {
      const chunk = await reader.read();
      checkTime();
      if (chunk.done) {
        done = true;
        break;
      }
      if (chunk.value.byteLength > responseLimit - length) blocked('response_too_large');
      buffer.set(chunk.value, length);
      length += chunk.value.byteLength;
    }
    let data: unknown;
    try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length))); }
    catch { blocked('invalid_json'); }
    checkTime();
    return object(data);
  } finally {
    signal.removeEventListener('abort', cancel);
    if (!done && !signal.aborted) cancel();
    reader.releaseLock();
  }
}

export async function verifySubmission(
  env: Readonly<Record<string, string | undefined>>,
  report: string,
  { transport = fetch, now = () => performance.now(), wait = sleep }: Runtime = {},
) {
  const sha = trustedSha(env);
  const ceTaskId = reportTaskId(report);
  const token = env.ARIMA_SONAR_TOKEN;
  // RFC 6750 Bearer token syntax, with no whitespace or trailing newline.
  if (typeof token !== 'string' || !/^[A-Za-z0-9._~+/-]+=*(?![\s\S])/.test(token)) blocked('invalid_token');
  const taskUrl = `https://sonarqube.us/api/ce/task?id=${ceTaskId}`;

  const deadline = now() + verificationLimit;

  async function get(path: string, params: Record<string, string>) {
    const started = now();
    const requestDeadline = Math.min(deadline, started + requestTimeout);
    const timeout = Math.floor(requestDeadline - started);
    if (timeout < 1) blocked();

    const url = new URL(path, api);
    url.search = new URLSearchParams(params).toString();
    const controller = new AbortController();
    const { signal } = controller;
    const checkTime = () => {
      if (signal.aborted || now() >= requestDeadline) blocked('request_timeout', { endpoint: path });
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const expired = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new SubmissionVerificationFailure({ reason: 'request_timeout', endpoint: path }));
        }, timeout);
      });
      const request = (async () => {
        checkTime();
        let response: Response;
        try {
          response = await transport(url, {
            method: 'GET', credentials: 'omit', redirect: 'error', cache: 'no-store', signal,
            ...(url.href === taskUrl ? { headers: { Authorization: `Bearer ${token}` } } : {}),
          });
        } catch { blocked(signal.aborted ? 'request_timeout' : 'transport_failure', { endpoint: path }); }
        const { body } = response;
        checkTime();
        if (response.redirected) {
          void body?.cancel().catch(() => {});
          blocked('redirect_rejected', { endpoint: path, httpStatus: response.status });
        }
        if (response.status !== 200) {
          void body?.cancel().catch(() => {});
          blocked('http_status', { endpoint: path, httpStatus: response.status });
        }
        if (!body) blocked('invalid_response', { endpoint: path, httpStatus: response.status });
        try { return await readJson(body, signal, checkTime); }
        catch (error) {
          if (error instanceof SubmissionVerificationFailure) throw error;
          blocked(signal.aborted ? 'request_timeout' : 'invalid_response', { endpoint: path, httpStatus: response.status });
        }
      })();
      const data = await Promise.race([request, expired]);
      checkTime();
      return data;
    } catch (error) {
      if (error instanceof SubmissionVerificationFailure) throw error;
      blocked('transport_failure', { endpoint: path });
    } finally {
      clearTimeout(timer);
    }
  }

  let analysisId: string;
  for (;;) {
    const { task: value } = await get('ce/task', { id: ceTaskId });
    const task = object(value);
    if (task.id !== ceTaskId || task.componentKey !== project || task.type !== 'REPORT') {
      blocked('task_identity_mismatch', { endpoint: 'ce/task' });
    }
    if (task.status === 'SUCCESS') {
      try { analysisId = id(task.analysisId); }
      catch { blocked('invalid_analysis', { endpoint: 'ce/task' }); }
      break;
    }
    if (task.status !== 'PENDING' && task.status !== 'IN_PROGRESS') blocked('task_failed', { endpoint: 'ce/task' });
    const delay = Math.min(pollInterval, deadline - now());
    if (delay <= 0) blocked();
    await wait(delay);
  }

  async function requireLatest() {
    const { analyses } = await get('project_analyses/search', { project, branch: 'main', ps: '1' });
    if (!Array.isArray(analyses)) blocked('invalid_response', { endpoint: 'project_analyses/search' });
    const latest = object(analyses[0]);
    if (latest.key !== analysisId || latest.revision !== sha) {
      blocked('latest_analysis_mismatch', { endpoint: 'project_analyses/search' });
    }
  }

  await requireLatest();
  const { projectStatus } = await get('qualitygates/project_status', { analysisId });
  const gate = object(projectStatus);
  const gateStatus = gate.status;
  if (gateStatus !== 'OK') {
    const failedConditions = Array.isArray(gate.conditions) && gate.conditions.length <= 32
      ? Array.from(new Set(gate.conditions.flatMap(condition => {
        if (!condition || typeof condition !== 'object' || Array.isArray(condition)) return [];
        const item = condition as Record<string, unknown>;
        return item.status === 'ERROR' && typeof item.metricKey === 'string' &&
          /^[a-z][a-z0-9_]{0,63}$/.test(item.metricKey) ? [item.metricKey] : [];
      })))
      : [];
    blocked('quality_gate_not_green', { endpoint: 'qualitygates/project_status',
      gateStatus: gateStatus === 'ERROR' || gateStatus === 'NONE' ? gateStatus : 'unknown',
      ...(failedConditions.length ? { failedConditions } : {}) });
  }
  await requireLatest();
  return { project, sha, ceTaskId, analysisId, status: 'OK' as const };
}

async function main() {
  try {
    trustedSha(process.env);
    console.log(JSON.stringify(await verifySubmission(process.env, await readReport())));
  } catch (error) {
    const diagnostic = error instanceof SubmissionVerificationFailure ? error.diagnostic :
      { reason: 'verification_failed' as const };
    console.error(JSON.stringify({ project, status: 'BLOCKED', ...diagnostic }));
    process.exitCode = 1;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main();
}
