import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SubmissionVerificationFailure, verifySubmission } from '../src/adapters/submission-gate.js';

const project = 'chukkaboi0608_arima';
const sha = 'a'.repeat(40);
const token = 'synthetic-verifier-token';
const taskUrl = 'https://sonarqube.us/api/ce/task?id=task_1';
const env = {
  ARIMA_SONAR_TOKEN: token,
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

test('synthetic success: authenticates task polling and rechecks latest publicly (no network)', async () => {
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
  for (const { url, init } of calls) {
    assert.equal(init?.method, 'GET');
    assert.equal(init?.credentials, 'omit');
    assert.equal(init?.redirect, 'error');
    assert.equal(init?.cache, 'no-store');
    assert.deepEqual(init?.headers, url === taskUrl ? { Authorization: `Bearer ${token}` } : undefined);
    assert.ok(init?.signal instanceof AbortSignal);
  }
});

test('accepts a one-character token and Bearer punctuation, with a maximum-length task ID', async () => {
  const maxId = 'a_0-'.repeat(32);
  for (const bearer of ['x', 'AZaz09-._~+/==']) {
    const { calls, transport } = script({ task: { ...task, id: maxId } }, latest, ok, latest);
    const result = await verifySubmission({ ...env, ARIMA_SONAR_TOKEN: bearer },
      report.replace('task_1', maxId), { transport });
    assert.equal(result.ceTaskId, maxId);
    assert.equal(calls[0].url, `https://sonarqube.us/api/ce/task?id=${maxId}`);
    assert.deepEqual(calls.map(({ init }) => init?.headers), [
      { Authorization: `Bearer ${bearer}` }, undefined, undefined, undefined,
    ]);
  }
});

test('missing or unsafe verifier tokens block before HTTP even with a scanner token', async () => {
  const { calls, transport } = script();
  for (const invalid of [undefined, '', ' ', ' token', 'token ', 'token\n', 'token\r\nX-Test: injected',
    'to\tken', 'to\0ken', 'tokén', 'to,ken', 'to=ken', '=']) {
    await assert.rejects(verifySubmission({ ...env, ARIMA_SONAR_TOKEN: invalid, SONAR_TOKEN: token },
      report, { transport }), { message: 'Submission verification blocked' });
  }
  assert.equal(calls.length, 0);
});

test('blocks a task redirect without following it or exposing the transport error', async () => {
  const redirectTransportCalls: { url: string; init: RequestInit | undefined }[] = [];
  const transport: typeof fetch = async (url, init) => {
    redirectTransportCalls.push({ url: String(url), init });
    throw new TypeError(`Redirect blocked for Bearer ${token}`);
  };
  await assert.rejects(verifySubmission(env, report, { transport }), { message: 'Submission verification blocked' });
  assert.deepEqual(redirectTransportCalls.map(({ url }) => url), [taskUrl]);
  assert.equal(redirectTransportCalls[0].init?.redirect, 'error');
  assert.deepEqual(redirectTransportCalls[0].init?.headers, { Authorization: `Bearer ${token}` });
});

test('reports only the safe HTTP endpoint and status for authenticated CE failures', async () => {
  const { transport } = script(new Response('private upstream detail', { status: 403 }));
  await assert.rejects(verifySubmission(env, report, { transport }), (error: unknown) => {
    assert.ok(error instanceof SubmissionVerificationFailure);
    assert.equal(error.message, 'Submission verification blocked');
    assert.deepEqual(error.diagnostic, { reason: 'http_status', endpoint: 'ce/task', httpStatus: 403 });
    assert.ok(!JSON.stringify(error.diagnostic).includes('private upstream detail'));
    return true;
  });
});

test('identifies a non-green gate without exposing raw gate response details', async () => {
  const internalNote = 'synthetic-private-gate-response';
  const { transport } = script({ task }, latest, { projectStatus: {
    status: 'ERROR', conditions: [{ status: 'ERROR', metricKey: 'new_security_rating', actualValue: '4', internalNote }],
  } });
  await assert.rejects(verifySubmission(env, report, { transport }), (error: unknown) => {
    assert.ok(error instanceof SubmissionVerificationFailure);
    assert.equal(error.message, 'Submission verification blocked');
    assert.deepEqual(error.diagnostic, {
      reason: 'quality_gate_not_green', endpoint: 'qualitygates/project_status', gateStatus: 'ERROR',
      failedConditions: ['new_security_rating'],
    });
    assert.ok(!JSON.stringify(error.diagnostic).includes(internalNote));
    return true;
  });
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
    report.replace('task_1', 'a'.repeat(129)),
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

function paddedTaskBody(size: number) {
  const bytes = new Uint8Array(size).fill(0x20);
  bytes.set(new TextEncoder().encode(JSON.stringify({ task, note: 'é' })));
  return bytes;
}

test('accepts a REST JSON body of exactly 256 KiB', async () => {
  const { transport } = script(new Response(paddedTaskBody(256 * 1024)), latest, ok, latest);
  const result = await verifySubmission(env, report, { transport });
  assert.equal(result.status, 'OK');
});

test('blocks and cancels a streamed REST JSON body one byte over 256 KiB', async () => {
  const bytes = paddedTaskBody(256 * 1024 + 1);
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.subarray(0, 256 * 1024));
      controller.enqueue(bytes.subarray(256 * 1024));
    },
    cancel() { cancelled = true; },
  });
  const { calls, transport } = script(new Response(body), latest, ok, latest);
  await assert.rejects(verifySubmission(env, report, { transport }), /blocked/);
  assert.equal(calls.length, 1);
  assert.equal(cancelled, true);
});

for (const [label, beforeFollowups, endTime] of [
  ['the ten-minute verification deadline', 595_000, 600_000],
  ['the ten-second request deadline', 15_000, 25_000],
] as const) {
  test(`blocks when the final recheck body arrives at ${label}`, async () => {
    let time = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        time = endTime;
        controller.enqueue(new TextEncoder().encode(JSON.stringify(latest)));
        controller.close();
      },
    }, { highWaterMark: 0 });
    const { calls, transport } = script({ task: { ...task, status: 'PENDING' } },
      { task }, latest, ok, new Response(body));
    await assert.rejects(verifySubmission(env, report, {
      transport, now: () => time, wait: async () => { time = beforeFollowups; },
    }), /blocked/);
    assert.equal(time, endTime);
    assert.equal(calls.length, 5);
  });
}

test('aborts a stalled follow-up body using the remaining verification budget', { timeout: 2_000 }, async () => {
  let time = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    cancel() { cancelled = true; },
  });
  const { calls, transport } = script({ task: { ...task, status: 'PENDING' } }, { task }, new Response(body));
  await assert.rejects(verifySubmission(env, report, {
    transport, now: () => time, wait: async () => { time = 599_995; },
  }), /blocked/);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].init?.signal?.aborted, true);
  assert.equal(cancelled, true);
});
