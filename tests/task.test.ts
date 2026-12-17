import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseTaskEnvelope, type TaskEnvelope } from '../src/contracts/task.js';

const now = Date.parse('2030-01-01T00:00:00Z');
const task: TaskEnvelope = {
  schemaVersion: 1,
  missionId: 'mission-1',
  taskId: 'task-1',
  operationId: 'operation-1',
  role: 'blue',
  attempt: 1,
  baselineSha: 'a'.repeat(40),
  candidateSha: 'b'.repeat(40),
  deadlineUtc: '2030-01-01T00:00:01.000Z',
  budgetRemaining: 3,
  allowedCapabilities: ['read-artifact', 'request-model'],
  inputArtifactIds: ['input_1', 'input_2'],
};
const failure = { name: 'Error', message: 'Invalid task envelope.' };

function rejects(text: string, expected = task): void {
  assert.throws(() => parseTaskEnvelope(text, expected, now), failure);
}

// Mirror invalid input in the expected task to exercise validation, not just mismatch.
function rejectsShape(overrides: object): void {
  const invalid = { ...task, ...overrides };
  rejects(JSON.stringify(invalid), invalid);
}

test('accepts an exact assignment, without adding grants or requiring a candidate', () => {
  assert.deepEqual(parseTaskEnvelope(JSON.stringify(task), task, now), task);
  const { candidateSha, ...baselineOnly } = task;
  const noGrants: TaskEnvelope = {
    ...baselineOnly, allowedCapabilities: [], inputArtifactIds: [], budgetRemaining: 0,
  };
  assert.deepEqual(parseTaskEnvelope(JSON.stringify(noGrants), noGrants, now), noGrants);
  rejects(JSON.stringify(noGrants));
  rejects(JSON.stringify({ ...noGrants, candidateSha }), noGrants);
});

test('rejects stale or substituted authority fields', () => {
  const changes: Partial<TaskEnvelope>[] = [
    { missionId: 'other-mission' }, { taskId: 'other-task' }, { operationId: 'other-op' },
    { role: 'scout' }, { attempt: 2 }, { baselineSha: 'c'.repeat(40) },
    { candidateSha: 'd'.repeat(40) }, { deadlineUtc: '2030-01-01T00:00:02Z' },
    { budgetRemaining: 2 }, { allowedCapabilities: ['read-artifact'] },
    { allowedCapabilities: ['request-model', 'read-artifact'] },
    { inputArtifactIds: ['input_1', 'other-input'] },
  ];
  for (const change of changes) rejects(JSON.stringify({ ...task, ...change }));
});

test('rejects missing, extra, and duplicate keys', () => {
  const { attempt, ...missingAttempt } = task;
  rejects(JSON.stringify(missingAttempt));
  rejects(JSON.stringify({ ...task, secret: 'do-not-echo' }));
  const text = JSON.stringify(task);
  rejects(`{"attempt":${attempt},${text.slice(1)}`);
  rejects(`{"\\u0061ttempt":${attempt},${text.slice(1)}`);
  rejects(text.replace(/"attempt":1/, '"__proto__":{}'));
});

test('enforces capability ceilings independently of the expected assignment', () => {
  const experiment: TaskEnvelope = { ...task, role: 'black-red', allowedCapabilities: ['structured-experiment'] };
  assert.deepEqual(parseTaskEnvelope(JSON.stringify(experiment), experiment, now), experiment);
  for (const cap of ['request-model', 'read-artifact', 'write-artifact', 'shell', 'credentials']) {
    rejectsShape({ role: 'black-red', allowedCapabilities: [cap] });
  }
  for (const role of ['commander', 'scout', 'white-red', 'blue', 'judge', 'reporter']) {
    for (const cap of ['shell', 'credentials', 'structured-experiment']) {
      rejectsShape({ role, allowedCapabilities: [cap] });
    }
  }
});

test('denies model requests for deterministic roles even when assigned', () => {
  for (const role of ['commander', 'judge']) {
    rejectsShape({ role, allowedCapabilities: ['request-model'] });
  }
});

test('denies artifact writes for projection-only roles even when assigned', () => {
  for (const role of ['scout', 'white-red', 'reporter']) {
    rejectsShape({ role, allowedCapabilities: ['write-artifact'] });
  }
});

test('rejects malformed, unsafe, and unbounded values', () => {
  for (const overrides of [
    { schemaVersion: 2 }, { role: 'constructor' }, { missionId: '../mission' },
    { taskId: 'a'.repeat(65) }, { operationId: 'operation\n' }, { attempt: 0 },
    { attempt: 1001 }, { budgetRemaining: -1 }, { budgetRemaining: 1.5 },
    { budgetRemaining: 10001 }, { baselineSha: 'A'.repeat(40) },
    { baselineSha: 'abcd' }, { candidateSha: null },
    { inputArtifactIds: ['input_1', 'input_1'] }, { inputArtifactIds: ['a/b'] },
    { inputArtifactIds: Array.from({ length: 129 }, (_, i) => `input_${i}`) },
    { allowedCapabilities: ['read-artifact', 'read-artifact'] },
    { allowedCapabilities: 'read-artifact' },
  ]) rejectsShape(overrides);

  for (const text of ['{not-json: do-not-echo}', 'null', '[]', 'true']) rejects(text);
});

test('bounds JSON by UTF-8 bytes, including whitespace', () => {
  const text = JSON.stringify(task);
  const max = 64 * 1024;
  const atLimit = text.padEnd(max, ' ');
  assert.deepEqual(parseTaskEnvelope(atLimit, task, now), task);
  rejects(`${atLimit} `);
  // This fits in 64 Ki UTF-16 code units, but not 64 KiB of UTF-8.
  const unicode = text.replace('mission-1', 'é'.repeat(max - text.length));
  rejects(unicode);
});

test('requires an exact, real UTC timestamp strictly after the clock', () => {
  for (const deadlineUtc of [
    '2029-12-31T23:59:59.999Z', '2030-01-01T00:00:00Z', '2030-02-30T00:00:00Z',
    '2030-01-01T24:00:00Z', '2030-01-01T00:00:01+00:00', '2030-01-01T00:00:01Z\n',
  ]) rejectsShape({ deadlineUtc });
  const seconds = { ...task, deadlineUtc: '2030-01-01T00:00:01Z' };
  assert.deepEqual(parseTaskEnvelope(JSON.stringify(seconds), seconds, now), seconds);
});
