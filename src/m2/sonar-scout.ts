import { readSonarWireObject, validatedSonarSearchText, type SonarReceipt } from '../adapters/sonar-receipt.js';
import { count, hash, invalid, matches, normalizeScoutIssues, sha } from './contracts.js';

const origin = 'https://sonarqube.us';
const limit = 64 * 1024;
const sonarId = /^[A-Za-z0-9_.:-]{1,400}$/u;
const branchName = /^[A-Za-z0-9_./-]{1,255}$/u;

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

/** Anonymous Browse only. The trusted transport can be replaced in tests, but
 * all requests are constructed here: no host, method, credential or path input. */
export function publicSonarRevisionReader(project: string, deadlineUtc: string, send: typeof fetch = fetch) {
  if (!matches(project, sonarId)) invalid();
  async function read(path: 'project_branches/list' | 'project_analyses/search' | 'ce/component',
    params: Record<string, string>, outer?: AbortSignal) {
    const remaining = Math.min(10_000, Date.parse(deadlineUtc) - Date.now());
    if (!(remaining > 0)) invalid();
    const timeout = AbortSignal.timeout(remaining);
    const signal = outer ? AbortSignal.any([outer, timeout]) : timeout;
    signal.throwIfAborted();
    const url = new URL(`/api/${path}`, origin);
    url.search = new URLSearchParams(params).toString();
    const response = await send(url.href, { method: 'GET', redirect: 'error', cache: 'no-store', credentials: 'omit',
      headers: { accept: 'application/json' }, signal });
    const unavailable = path === 'ce/component' && [401, 403, 404].includes(response.status);
    const length = response.headers.get('content-length');
    if (response.redirected || (response.url && response.url !== url.href) || response.status !== 200 ||
        !response.body || (length !== null && (!/^\d+$/u.test(length) || Number(length) > limit)) ||
        response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      void response.body?.cancel().catch(() => {});
      if (unavailable && !response.redirected && (!response.url || response.url === url.href)) return null;
      invalid();
    }
    const reader = response.body.getReader();
    const bytes = Buffer.alloc(limit);
    let size = 0;
    try {
      for (;;) {
        const part = await reader.read();
        signal.throwIfAborted();
        if (part.done) break;
        if (part.value.byteLength > limit - size) invalid();
        bytes.set(part.value, size);
        size += part.value.byteLength;
      }
      const raw = bytes.subarray(0, size);
      const body = readSonarWireObject(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw));
      if (Object.hasOwn(body, 'errors')) invalid();
      return { body, responseSha256: hash(raw) };
    } finally { void reader.cancel().catch(() => {}); }
  }

  return {
    async snapshot(signal?: AbortSignal) {
      const branches = await read('project_branches/list', { project }, signal) ?? invalid();
      const rows: unknown = branches.body.branches;
      if (!Array.isArray(rows) || rows.length > 500) invalid();
      const names = new Set<string>();
      let branch: string | undefined;
      for (const row of rows as unknown[]) {
        const { name, isMain } = object(row);
        if (!matches(name, branchName) || typeof isMain !== 'boolean' || names.has(name)) invalid();
        names.add(name);
        if (isMain) {
          if (branch !== undefined) invalid();
          branch = name;
        }
      }
      if (branch === undefined) invalid();
      // Sonar documents the unqualified analysis search as the main/default branch.
      // Avoid the branch parameter, which is internal in some Web API releases.
      const latest = await read('project_analyses/search', { project, p: '1', ps: '1' }, signal) ?? invalid();
      const { analyses, paging } = latest.body;
      const { pageIndex, pageSize, total } = object(paging);
      if (pageIndex !== 1 || pageSize !== 1 || !count(total, Number.MAX_SAFE_INTEGER) || total < 1 ||
          !Array.isArray(analyses) || analyses.length !== 1) invalid();
      const { key: analysisId, revision } = object(analyses[0]);
      if (!matches(analysisId, sonarId) || !matches(revision, sha)) invalid();
      return Object.freeze({ project, branch, analysisId, revision, observedAt: new Date(Date.now()).toISOString(),
        branchesSha256: branches.responseSha256, analysesSha256: latest.responseSha256 });
    },
    async task(analysisId: string, signal?: AbortSignal) {
      // This endpoint returns the current project task, not a reverse lookup
      // by analysis. An unrelated task is not evidence for this analysis.
      const response = await read('ce/component', { component: project }, signal);
      if (response === null) return { taskId: null, responseSha256: null, status: 'not-readable' };
      const current = response.body.current;
      if (current === undefined || current === null) return { taskId: null, responseSha256: response.responseSha256, status: 'not-found' };
      const task = object(current);
      if (!matches(task.id, sonarId) || task.componentKey !== project ||
          (task.analysisId !== undefined && !matches(task.analysisId, sonarId))) invalid();
      if (task.analysisId !== analysisId) return { taskId: null, responseSha256: response.responseSha256, status: 'not-found' };
      if (task.status !== 'SUCCESS') invalid();
      return { taskId: task.id, responseSha256: response.responseSha256, status: 'correlated' };
    },
  };
}

export function scoutIssuesFromReceipt(receipt: SonarReceipt, project: string, componentPath?: string) {
  const text = validatedSonarSearchText(receipt);
  if (Buffer.byteLength(text, 'utf8') > limit) invalid();
  const payload = readSonarWireObject(text);
  const { issues } = payload;
  if (Object.hasOwn(payload, 'errors') || (payload.project !== undefined && payload.project !== project) ||
      payload.branch !== undefined || payload.pullRequest !== undefined || !Array.isArray(issues) || issues.length > 5) invalid();
  const prefix = `${project}:`;
  const rows = (issues as unknown[]).map(row => {
    const { key, rule, severity, component, line, textRange, project: issueProject, branch, pullRequest } = object(row);
    if (issueProject !== project || typeof component !== 'string' || !component.startsWith(prefix) ||
        (componentPath !== undefined && component !== `${prefix}${componentPath}`) ||
        branch !== undefined || pullRequest !== undefined) invalid();
    const start = textRange !== undefined && textRange !== null ? object(textRange).startLine : undefined;
    if (line !== undefined && line !== null && start !== undefined && start !== line) invalid();
    return { key, rule, severity, line: line ?? start, path: component.slice(prefix.length) };
  });
  return { findings: normalizeScoutIssues(rows, project), outputTextSha256: hash(text) };
}
