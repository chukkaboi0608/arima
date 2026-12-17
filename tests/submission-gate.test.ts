import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifySubmission } from '../src/adapters/submission-gate.js';

const project = 'chukkaboi0608_arima';
const sha = 'a'.repeat(40);
const env = {
  GITHUB_REPOSITORY: 'chukkaboi0608/arima', GITHUB_REF: 'refs/heads/main',
  GITHUB_EVENT_NAME: 'push', GITHUB_SHA: sha,
};
const report = `projectKey=${project}\r\nceTaskId=task_1\r\n`;
const task = { id: 'task_1', componentKey: project, type: 'REPORT', status: 'SUCCESS', analysisId: 'analysis-1' };
const latest = { analyses: [{ key: task.analysisId, revision: sha }] };
const ok = { projectStatus: { status: 'OK' } };

function script(...responses: unknown[]) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const transport: typeof fetch = async (url, init) => {
    const index = calls.push({ url: String(url), init }) - 1;
    const value = responses[index];
    return value instanceof Response ? value : Response.json(value);
  };
  return { calls, transport };
}

test('synthetic success: anonymous public verification pins and rechecks latest (no network)', async () => {
  const { calls, transport } = script({ task: { ...task, status: 'PENDING' } },
    { task: { ...task, status: 'IN_PROGRESS' } }, { task }, latest, ok, latest);
  const waits: number[] = [];
  let now = 0;
  const result = await verifySubmission({ ...env, SONAR_TOKEN: 'must-not-be-used' },
    report + 'serverUrl=https://ignored.invalid\nceTaskUrl=https://ignored.invalid/ce\ndashboardUrl=https://ignored.invalid/dashboard', {
      transport, now: () => now, wait: async (ms) => { waits.push(ms); now += ms; },
    });
  assert.deepEqual(result, { project, sha, ceTaskId: 'task_1', analysisId: 'analysis-1', status: 'OK' });
  assert.deepEqual(waits, [15_000, 15_000]);
  const search = `project_analyses/search?project=${project}&branch=main&ps=1`;
  assert.deepEqual(calls.map(({ url }) => url), [
    'ce/task?id=task_1', 'ce/task?id=task_1', 'ce/task?id=task_1', search,
    'qualitygates/project_status?analysisId=analysis-1', search,
  ].map((path) => `https://sonarqube.us/api/${path}`));
  for (const { init } of calls) {
    assert.equal(init?.method, 'GET');
    assert.equal(init?.credentials, 'omit');
    assert.equal(init?.redirect, 'error');
    assert.equal(init?.cache, 'no-store');
    assert.equal(init?.headers, undefined);
    assert.ok(init?.signal instanceof AbortSignal);
  }
});

test('untrusted environment and invalid scanner reports never reach the transport', async () => {
  const { calls, transport } = script();
  for (const overrides of [
    { GITHUB_REPOSITORY: 'fork/arima' }, { GITHUB_REF: 'refs/heads/Main' },
    { GITHUB_EVENT_NAME: 'pull_request_target' }, { GITHUB_SHA: sha.toUpperCase() },
    { GITHUB_SHA: `${sha}\n` }, { GITHUB_SHA: undefined },
  ]) {
    await assert.rejects(verifySubmission({ ...env, ...overrides }, report, { transport }), /blocked/);
  }
  for (const invalid of [
    '', `projectKey=${project} `, report.replace(project, 'other'),
    report.replace('task_1', 'x&id=other'), report.replace('task_1', '%2F'),
    report + 'ceTaskId=task_1', report + `projectKey=${project}`, report + 'x'.repeat(16_384),
  ]) {
    await assert.rejects(verifySubmission(env, invalid, { transport }), /blocked/);
  }
  assert.equal(calls.length, 0);
});

const failures: [string, ...unknown[]][] = [
  ['401', new Response(null, { status: 401 })],
  ['403', new Response(null, { status: 403 })],
  ['redirect', Response.redirect('https://ignored.invalid')],
  ['malformed JSON', new Response('{')],
  ['missing task', {}],
  ['wrong task', { task: { ...task, id: 'other' } }],
  ['wrong project', { task: { ...task, componentKey: 'other' } }],
  ['wrong type', { task: { ...task, type: 'OTHER' } }],
  ['unknown CE state', { task: { ...task, status: 'NEW_STATE' } }],
  ['failed CE task', { task: { ...task, status: 'FAILED' } }],
  ['missing analysis ID', { task: { ...task, analysisId: undefined } }],
  ['unsafe analysis ID', { task: { ...task, analysisId: '../other' } }],
  ['absent latest analysis', { task }, { analyses: [] }],
  ['stale analysis even if pinned analysis appears later', { task }, { analyses: [{ key: 'other', revision: sha }, ...latest.analyses] }],
  ['wrong revision', { task }, { analyses: [{ key: task.analysisId, revision: 'b'.repeat(40) }] }],
  ['missing revision', { task }, { analyses: [{ key: task.analysisId }] }],
  ['missing gate status', { task }, latest, { projectStatus: {} }],
  ['NONE gate', { task }, latest, { projectStatus: { status: 'NONE' } }],
  ['ERROR gate', { task }, latest, { projectStatus: { status: 'ERROR' } }],
  ['superseded before final check', { task }, latest, ok, { analyses: [{ key: 'new', revision: sha }] }],
  ['final check forbidden', { task }, latest, ok, new Response(null, { status: 403 })],
];

for (const [label, ...responses] of failures) {
  test(`blocks ${label}`, async () => {
    const { calls, transport } = script(...responses);
    await assert.rejects(verifySubmission(env, report, { transport }));
    assert.equal(calls.length, responses.length);
  });
}

test('pending CE polling stops at ten minutes without issuing another request', async () => {
  const { calls, transport } = script(...Array.from({ length: 40 }, () => ({ task: { ...task, status: 'PENDING' } })));
  let time = 0;
  await assert.rejects(verifySubmission(env, report, {
    transport, now: () => time, wait: async (ms) => { time += ms; },
  }), /blocked/);
  assert.equal(time, 600_000);
  assert.equal(calls.length, 40);
});
