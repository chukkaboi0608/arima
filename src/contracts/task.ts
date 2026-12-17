import { Buffer } from 'node:buffer';

export type TaskCapability =
  | 'read-artifact'
  | 'write-artifact'
  | 'request-model'
  | 'structured-experiment';

// Ceilings are not grants. Black-red cannot invoke general-purpose capabilities.
// Commander and judge are deterministic; scout, white-red, and reporter produce projections only.
const ROLE_CEILINGS = {
  commander: ['read-artifact', 'write-artifact'],
  scout: ['read-artifact', 'request-model'],
  'white-red': ['read-artifact', 'request-model'],
  'black-red': ['structured-experiment'],
  blue: ['read-artifact', 'write-artifact', 'request-model'],
  judge: ['read-artifact'],
  reporter: ['read-artifact', 'request-model'],
} as const satisfies Record<string, readonly TaskCapability[]>;

export type TaskRole = keyof typeof ROLE_CEILINGS;

export interface TaskEnvelope {
  readonly schemaVersion: 1;
  readonly missionId: string;
  readonly taskId: string;
  readonly operationId: string;
  readonly role: TaskRole;
  readonly attempt: number;
  readonly baselineSha: string;
  readonly candidateSha?: string;
  readonly deadlineUtc: string;
  readonly budgetRemaining: number;
  readonly allowedCapabilities: readonly TaskCapability[];
  readonly inputArtifactIds: readonly string[];
}

const REQUIRED_KEYS = [
  'schemaVersion', 'missionId', 'taskId', 'operationId', 'role', 'attempt',
  'baselineSha', 'deadlineUtc', 'budgetRemaining', 'allowedCapabilities', 'inputArtifactIds',
] as const satisfies readonly (keyof TaskEnvelope)[];
const MAX_BYTES = 64 * 1024;
const MAX_ATTEMPT = 1_000;
const MAX_BUDGET = 10_000;
const MAX_ARTIFACTS = 128;
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}(?![\s\S])/;
const SHA = /^[0-9a-f]{40}(?![\s\S])/;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z(?![\s\S])/;

function reject(): never {
  throw new Error('Invalid task envelope.');
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && pattern.test(value);
}

function boundedInteger(value: unknown, min: number, max: number): boolean {
  return typeof value === 'number' && Number.isInteger(value) &&
    !Object.is(value, -0) && value >= min && value <= max;
}

function uniqueStrings(value: unknown, max: number, accepts: (item: string) => boolean): boolean {
  return Array.isArray(value) && value.length <= max &&
    value.every((item: unknown) => typeof item === 'string' && accepts(item)) &&
    new Set(value).size === value.length;
}

function isFutureUtc(value: unknown, nowMs: number): boolean {
  if (!matches(value, UTC)) return false;
  const millis = Date.parse(value);
  if (!Number.isFinite(millis) || !(millis > nowMs)) return false;
  const canonical = value.length === 20 ? `${value.slice(0, -1)}.000Z` : value;
  return new Date(millis).toISOString() === canonical;
}

function isEnvelope(value: unknown, nowMs: number): value is TaskEnvelope {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const task = value as Record<string, unknown>;
  const hasCandidate = Object.hasOwn(task, 'candidateSha');
  if (Object.keys(task).length !== REQUIRED_KEYS.length + Number(hasCandidate) ||
      !REQUIRED_KEYS.every(key => Object.hasOwn(task, key))) return false;

  const { role } = task;
  if (typeof role !== 'string' || !Object.hasOwn(ROLE_CEILINGS, role)) return false;
  const ceiling: readonly string[] = ROLE_CEILINGS[role as TaskRole];
  return task.schemaVersion === 1 &&
    matches(task.missionId, ID) && matches(task.taskId, ID) && matches(task.operationId, ID) &&
    boundedInteger(task.attempt, 1, MAX_ATTEMPT) && matches(task.baselineSha, SHA) &&
    (!hasCandidate || matches(task.candidateSha, SHA)) && isFutureUtc(task.deadlineUtc, nowMs) &&
    boundedInteger(task.budgetRemaining, 0, MAX_BUDGET) &&
    uniqueStrings(task.allowedCapabilities, ceiling.length, cap => ceiling.includes(cap)) &&
    uniqueStrings(task.inputArtifactIds, MAX_ARTIFACTS, id => ID.test(id));
}

function sameList(actual: readonly string[], expected: readonly string[]): boolean {
  return actual.length === expected.length && actual.every((item, i) => item === expected[i]);
}

/** Parse untrusted JSON against a trusted assignment. Lists must match in order. */
export function parseTaskEnvelope(text: string, expected: TaskEnvelope, nowMs = Date.now()): TaskEnvelope {
  if (typeof text !== 'string' || text.length > MAX_BYTES ||
      Buffer.byteLength(text, 'utf8') > MAX_BYTES || !Number.isFinite(nowMs)) reject();

  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    reject();
  }
  if (!isEnvelope(value, nowMs)) reject();

  // A valid envelope has no nested objects. Count key tokens in the original
  // JSON to reject duplicate keys, including names spelled with JSON escapes.
  let keyCount = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '"') continue;
    // JSON.parse already checked that the string terminates and escapes are valid.
    while (text[++i] !== '"') {
      if (text[i] === '\\') i++;
    }
    let next = i + 1;
    while (text[next] === ' ' || text[next] === '\t' ||
           text[next] === '\r' || text[next] === '\n') next++;
    if (text[next] === ':') keyCount++;
  }
  if (keyCount !== Object.keys(value).length ||
      REQUIRED_KEYS.some(key => key !== 'allowedCapabilities' && key !== 'inputArtifactIds' &&
        value[key] !== expected[key]) ||
      value.candidateSha !== expected.candidateSha ||
      !sameList(value.allowedCapabilities, expected.allowedCapabilities) ||
      !sameList(value.inputArtifactIds, expected.inputArtifactIds)) reject();

  return value;
}
