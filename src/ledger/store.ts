import { createHash } from 'node:crypto';
import { closeSync, lstatSync, openSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, normalize } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const MISSION_STATES = [
  'CREATED', 'PREFLIGHT', 'BASELINED', 'DISCOVERING', 'ADJUDICATING', 'REPAIRING',
  'CHALLENGING', 'GATING', 'REPORTING', 'COMPLETED', 'DEGRADED', 'STOPPING',
  'FAILED', 'PARTIAL', 'STOPPED',
] as const;
export type MissionState = typeof MISSION_STATES[number];

export interface MissionPins {
  id: string;
  configSha256: string;
  baselineSha: string;
  deadlineUtc: string;
}

export interface MissionCheckpoint {
  state: MissionState;
  checkpoint: string | null;
}

export interface Mission extends MissionPins, MissionCheckpoint {
  seq: number;
}

export interface LedgerEvent {
  seq: number;
  kind: string;
  payload: string | null;
  timestampUtc: string;
}

export interface OperationIntent {
  id: string;
  kind: string;
  requestSha256: string;
}

type IntentJson = null | boolean | number | string | readonly IntentJson[] | OperationIntentDescriptor;

// Recovery metadata for a single external operation. Only plain JSON data is accepted.
export interface OperationIntentDescriptor {
  readonly [key: string]: IntentJson;
}

export interface ExternalOperation extends OperationIntent {
  missionId: string;
  intentSeq: number;
  resultSeq: number | null;
  remoteId: string | null;
}

const VERSION = 3;
const MAX_TEXT = 64 * 1024;
const MAX_DESCRIPTOR_BYTES = 16 * 1024;
const MAX_DESCRIPTOR_DEPTH = 32;
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}(?![\s\S])/;
const KIND = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}(?![\s\S])/;
const SHA256 = /^[a-f0-9]{64}(?![\s\S])/;
const SHA = /^[a-f0-9]{40}(?![\s\S])/;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z(?![\s\S])/;
const INTENT = 'operation-intent';
const RESULT = 'operation-result';
const states = new Set<string>(MISSION_STATES);

const INFERENCE_SCHEMA = `
  CREATE TABLE inference_attempts (
    id TEXT PRIMARY KEY CHECK(length(id) BETWEEN 1 AND 64),
    missionId TEXT NOT NULL REFERENCES missions(id),
    createdAtMs INTEGER NOT NULL CHECK(createdAtMs BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER}),
    reservedRequests INTEGER NOT NULL CHECK(reservedRequests BETWEEN 1 AND 1000),
    reservedTokens INTEGER NOT NULL CHECK(reservedTokens BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER}),
    status TEXT NOT NULL CHECK(status IN ('reserved', 'succeeded', 'failed', 'unknown')),
    reportedRequests INTEGER CHECK(reportedRequests BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER}),
    reportedInputTokens INTEGER CHECK(reportedInputTokens BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}),
    reportedCachedInputTokens INTEGER CHECK(reportedCachedInputTokens BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}),
    reportedOutputTokens INTEGER CHECK(reportedOutputTokens BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}),
    CHECK((reportedInputTokens IS NULL) = (reportedCachedInputTokens IS NULL)),
    CHECK((reportedInputTokens IS NULL) = (reportedOutputTokens IS NULL)),
    CHECK(reportedCachedInputTokens IS NULL OR reportedCachedInputTokens <= reportedInputTokens)
  ) STRICT;
  CREATE INDEX inference_attempt_window ON inference_attempts (missionId, createdAtMs);
`;

// Version 3: lets long missions read one kind of event without scanning every heartbeat.
const KIND_INDEX = 'CREATE INDEX events_by_kind ON events (missionId, kind, seq);';

const SCHEMA = `
  CREATE TABLE missions (
    id TEXT PRIMARY KEY CHECK(length(id) BETWEEN 1 AND 64),
    configSha256 TEXT NOT NULL CHECK(length(configSha256) = 64),
    baselineSha TEXT NOT NULL CHECK(length(baselineSha) = 40),
    deadlineUtc TEXT NOT NULL CHECK(length(deadlineUtc) IN (20, 24)),
    state TEXT NOT NULL CHECK(state IN (${MISSION_STATES.map(state => `'${state}'`).join(', ')})),
    seq INTEGER NOT NULL CHECK(seq BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}),
    checkpoint TEXT CHECK(length(CAST(checkpoint AS BLOB)) <= ${MAX_TEXT})
  ) STRICT;
  CREATE TABLE events (
    missionId TEXT NOT NULL REFERENCES missions(id),
    seq INTEGER NOT NULL CHECK(seq BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER}),
    kind TEXT NOT NULL CHECK(length(kind) BETWEEN 1 AND 64),
    payload TEXT CHECK(length(CAST(payload AS BLOB)) <= ${MAX_TEXT}),
    timestampUtc TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    PRIMARY KEY (missionId, seq)
  ) STRICT;
  CREATE TABLE operations (
    id TEXT PRIMARY KEY CHECK(length(id) BETWEEN 1 AND 64),
    missionId TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(length(kind) BETWEEN 1 AND 64),
    requestSha256 TEXT NOT NULL CHECK(length(requestSha256) = 64),
    intentSeq INTEGER NOT NULL,
    resultSeq INTEGER,
    remoteId TEXT CHECK(length(CAST(remoteId AS BLOB)) BETWEEN 1 AND 512),
    CHECK((resultSeq IS NULL) = (remoteId IS NULL)),
    CHECK(resultSeq > intentSeq),
    FOREIGN KEY (missionId, intentSeq) REFERENCES events(missionId, seq),
    FOREIGN KEY (missionId, resultSeq) REFERENCES events(missionId, seq)
  ) STRICT;
  CREATE INDEX unresolved_operations ON operations (missionId, id) WHERE resultSeq IS NULL;
  ${INFERENCE_SCHEMA}
  ${KIND_INDEX}
`;

export interface InferenceBudgetLimits {
  requestsPerMinute: number;
  tokensPerMinute: number;
  requestsPerDay: number;
}

export interface InferenceUsage {
  providerAttempts: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

export interface InferenceAttempt {
  id: string;
  missionId: string;
  createdAtMs: number;
  reservedRequests: number;
  reservedTokens: number;
  status: 'reserved' | 'succeeded' | 'failed' | 'unknown';
  reportedRequests: number | null;
  reportedInputTokens: number | null;
  reportedCachedInputTokens: number | null;
  reportedOutputTokens: number | null;
}

function requireInput(valid: unknown): asserts valid {
  if (!valid) throw new Error('Invalid ledger input.');
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && pattern.test(value);
}

function text(value: unknown, max: number): value is string {
  if (typeof value !== 'string' || value.length > max || Buffer.byteLength(value) > max || value.includes('\0')) {
    return false;
  }
  // String iteration yields valid surrogate pairs as a single code point.
  for (const character of value) {
    const point = character.codePointAt(0);
    if (point !== undefined && point >= 0xD800 && point <= 0xDFFF) return false;
  }
  return true;
}

function plainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// Encode without invoking accessors or toJSON, or silently dropping non-JSON values.
function descriptorJson(descriptor: unknown): string {
  requireInput(plainObject(descriptor));
  let remaining = MAX_DESCRIPTOR_BYTES;
  const parts: string[] = [];
  function emit(part: string): void {
    remaining -= Buffer.byteLength(part);
    requireInput(remaining >= 0);
    parts.push(part);
  }
  function quoted(value: string): void {
    requireInput(value.length <= remaining);
    emit(JSON.stringify(value));
  }
  function visit(value: unknown, depth: number): void {
    requireInput(depth <= MAX_DESCRIPTOR_DEPTH);
    if (typeof value === 'string') return quoted(value);
    if (value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
      return emit(JSON.stringify(value));
    }
    const array = Array.isArray(value);
    requireInput(array || plainObject(value));
    const keys = Reflect.ownKeys(value);
    if (array) requireInput(keys.length === value.length + 1);
    emit(array ? '[' : '{');
    let count = 0;
    for (const key of keys) {
      if (array && key === 'length') continue;
      requireInput(typeof key === 'string' && (!array || key === String(count)));
      const property = Object.getOwnPropertyDescriptor(value, key);
      requireInput(property?.enumerable && Object.hasOwn(property, 'value'));
      if (count++ > 0) emit(',');
      if (!array) {
        quoted(key);
        emit(':');
      }
      visit(property.value, depth + 1);
    }
    emit(array ? ']' : '}');
  }
  visit(descriptor, 0);
  return parts.join('');
}

function descriptorDigest(missionId: string, id: string, kind: string, json: string): string {
  return createHash('sha256').update(JSON.stringify(['ledger-intent-descriptor-v1', missionId, id, kind]))
    .update(json).digest('hex');
}

// For descriptor-backed intents, use this digest as requestSha256. Object key order is significant.
export function intentDescriptorSha256(missionId: string, { id, kind }: Pick<OperationIntent, 'id' | 'kind'>,
  descriptor: OperationIntentDescriptor): string {
  requireInput(matches(missionId, ID) && matches(id, ID) && matches(kind, KIND));
  return descriptorDigest(missionId, id, kind, descriptorJson(descriptor));
}

function intentPayload(intent: OperationIntent, descriptor?: string): string {
  const encoded = JSON.stringify(intent);
  return descriptor === undefined ? encoded : `${encoded.slice(0, -1)},"descriptor":${descriptor}}`;
}

function sequence(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function pageSize(limit: number): boolean {
  return Number.isInteger(limit) && limit >= 1 && limit <= 100;
}

// The operator supplies a trusted path: ancestors must not permit untrusted replacement.
// Reject path aliases and non-private files before letting SQLite open the database or sidecars.
function privateFile(path: string, create = true): void {
  requireInput(text(path, 4096) && isAbsolute(path) && normalize(path) === path && !path.endsWith('/'));
  const parent = dirname(path);
  const dir = lstatSync(parent);
  const uid = process.getuid?.();
  if (realpathSync(parent) !== parent || !dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o7777) !== 0o700) {
    throw new Error('Ledger directory must be private and operator-owned.');
  }
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const file = lstatSync(path + suffix, { throwIfNoEntry: false });
    if (file && (!file.isFile() || file.uid !== uid || file.nlink !== 1 || (file.mode & 0o7077) !== 0)) {
      throw new Error('Ledger files must be private, regular, and operator-owned.');
    }
    if (!file && !suffix && create) {
      try {
        closeSync(openSync(path, 'wx', 0o600));
      } catch (error) {
        // A concurrent opener may have just created it in the same trusted directory.
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const created = lstatSync(path);
        if (!created.isFile() || created.uid !== uid || created.nlink !== 1 || (created.mode & 0o7077) !== 0) throw error;
      }
    }
  }
}

const brokerLeaseSuffix = '.baseline-lease';
const reservedLeasePath = /\.baseline-lease(?:-wal|-shm|-journal)?(?![\s\S])/;

/** Hold a separate SQLite writer lock for the broker lifetime, not a ledger transaction.
 * Never unlink or replace the lease file (even when idle). Keep the containing
 * directory and its ancestors operator-controlled, as for the ledger itself. */
export function acquireBaselineBrokerLease(ledgerPath: string): () => void {
  requireInput(!reservedLeasePath.test(ledgerPath));
  privateFile(ledgerPath, false);
  const path = ledgerPath + brokerLeaseSuffix;
  privateFile(path);
  const lease = new DatabaseSync(path);
  try {
    lease.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE;');
  } catch (cause) {
    lease.close();
    throw new Error('Cannot acquire exclusive baseline broker lease.', { cause });
  }
  // Close rolls back the empty transaction; process death releases the OS lock.
  return () => lease.close();
}

// SQLite returns null-prototype rows; the STRICT schema defines their shape.
function row<T>(data: object): T {
  return { ...data } as T;
}

export class LedgerStore {
  readonly #db: DatabaseSync;

  constructor(path: string) {
    requireInput(!reservedLeasePath.test(path));
    privateFile(path);
    this.#db = new DatabaseSync(path);
    try {
      this.#db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL;');
      this.#transaction(() => {
        const version = this.#db.prepare('PRAGMA user_version').get()?.user_version;
        if (version === VERSION) return;
        if (version === 1 || version === 2) {
          if (version === 1) this.#db.exec(INFERENCE_SCHEMA);
          this.#db.exec(KIND_INDEX);
          this.#db.exec(`PRAGMA user_version = ${VERSION}`);
          return;
        }
        if (version !== 0) throw new Error('Unsupported ledger schema version.');
        if (this.#db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
          throw new Error('Cannot migrate a non-empty unversioned ledger.');
        }
        this.#db.exec(SCHEMA);
        this.#db.exec(`PRAGMA user_version = ${VERSION}`);
      });
      if (this.#db.prepare('PRAGMA journal_mode = WAL').get()?.journal_mode !== 'wal') {
        throw new Error('Cannot enable ledger WAL.');
      }
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  close(): void {
    this.#db.close();
  }

  createMission({ id, configSha256, baselineSha, deadlineUtc }: MissionPins): void {
    requireInput(matches(id, ID) && matches(configSha256, SHA256) && matches(baselineSha, SHA) &&
      matches(deadlineUtc, UTC));
    const millis = Date.parse(deadlineUtc);
    requireInput(Number.isFinite(millis) && new Date(millis).toISOString() ===
      (deadlineUtc.length === 20 ? `${deadlineUtc.slice(0, -1)}.000Z` : deadlineUtc));
    this.#db.prepare(`INSERT INTO missions (id, configSha256, baselineSha, deadlineUtc, state, seq)
      VALUES (?, ?, ?, ?, 'CREATED', 0)`).run(id, configSha256, baselineSha, deadlineUtc);
  }

  getMission(id: string): Mission | undefined {
    requireInput(matches(id, ID));
    const data = this.#db.prepare('SELECT * FROM missions WHERE id = ?').get(id);
    return data && row<Mission>(data);
  }

  appendEvent(missionId: string, expectedSeq: number, kind: string, payload: string | null,
    { state, checkpoint }: MissionCheckpoint): number {
    requireInput(matches(missionId, ID) && sequence(expectedSeq) && matches(kind, KIND) &&
      kind !== INTENT && kind !== RESULT && states.has(state) &&
      (payload === null || text(payload, MAX_TEXT)) && (checkpoint === null || text(checkpoint, MAX_TEXT)));
    return this.#transaction(() => this.#append(missionId, expectedSeq, kind, payload, { state, checkpoint }));
  }

  listEvents(missionId: string, afterSeq = 0, limit = 100): LedgerEvent[] {
    requireInput(matches(missionId, ID) && sequence(afterSeq) && pageSize(limit));
    return this.#db.prepare(`SELECT seq, kind, payload, timestampUtc FROM events
      WHERE missionId = ? AND seq > ? ORDER BY seq LIMIT ?`).all(missionId, afterSeq, limit)
      .map(data => row<LedgerEvent>(data));
  }

  /** Page through events of the given kinds (exact names, or `prefix.*`), in sequence order. */
  listEventsOfKinds(missionId: string, kinds: readonly string[], afterSeq = 0, limit = 500): LedgerEvent[] {
    requireInput(matches(missionId, ID) && sequence(afterSeq) && Number.isInteger(limit) && limit >= 1 && limit <= 1000 &&
      Array.isArray(kinds) && kinds.length >= 1 && kinds.length <= 32 &&
      kinds.every(kind => typeof kind === 'string' && matches(kind.endsWith('.*') ? kind.slice(0, -2) : kind, KIND)));
    const exact = kinds.filter(kind => !kind.endsWith('.*'));
    const prefixes = kinds.filter(kind => kind.endsWith('.*')).map(kind => kind.slice(0, -1));
    // A prefix "m2." covers kinds k with "m2." <= k < "m2/": a range on the kind index.
    const clauses = [
      ...(exact.length ? [`kind IN (${exact.map(() => '?').join(',')})`] : []),
      ...prefixes.map(() => '(kind >= ? AND kind < ?)'),
    ];
    const bounds = prefixes.flatMap(prefix => [prefix, `${prefix.slice(0, -1)}/`]);
    return this.#db.prepare(`SELECT seq, kind, payload, timestampUtc FROM events
      WHERE missionId = ? AND seq > ? AND (${clauses.join(' OR ')}) ORDER BY seq LIMIT ?`)
      .all(missionId, afterSeq, ...exact, ...bounds, limit)
      .map(data => row<LedgerEvent>(data));
  }

  // Only a successful first insert permits dispatch. A row without a result is
  // unknown even after restart: reconcile it, never dispatch it again.
  recordIntent(missionId: string, expectedSeq: number, { id, kind, requestSha256 }: OperationIntent,
    descriptor?: OperationIntentDescriptor): number {
    requireInput(matches(missionId, ID) && sequence(expectedSeq) && matches(id, ID) &&
      matches(kind, KIND) && matches(requestSha256, SHA256));
    const json = descriptor === undefined ? undefined : descriptorJson(descriptor);
    requireInput(json === undefined || descriptorDigest(missionId, id, kind, json) === requestSha256);
    const payload = intentPayload({ id, kind, requestSha256 }, json);
    return this.#transaction(() => {
      const seq = this.#append(missionId, expectedSeq, INTENT, payload);
      this.#db.prepare(`INSERT INTO operations (id, missionId, kind, requestSha256, intentSeq)
        VALUES (?, ?, ?, ?, ?)`).run(id, missionId, kind, requestSha256, seq);
      return seq;
    });
  }

  // Missing operations and legacy intents have no descriptor. Never return unverified recovery metadata.
  getIntentDescriptor(missionId: string, id: string): OperationIntentDescriptor | undefined {
    requireInput(matches(missionId, ID) && matches(id, ID));
    const data = this.#db.prepare(`SELECT o.kind, o.requestSha256, e.kind AS eventKind, e.payload
      FROM operations o LEFT JOIN events e ON e.missionId = o.missionId AND e.seq = o.intentSeq
      WHERE o.missionId = ? AND o.id = ?`).get(missionId, id);
    if (!data) return undefined;
    const { kind, requestSha256, eventKind, payload } = data;
    try {
      requireInput(matches(kind, KIND) && matches(requestSha256, SHA256) && eventKind === INTENT &&
        text(payload, MAX_TEXT));
      const intent = { id, kind, requestSha256 };
      if (payload === intentPayload(intent)) return undefined;
      const event: unknown = JSON.parse(payload);
      requireInput(plainObject(event));
      const descriptor = event.descriptor;
      requireInput(plainObject(descriptor));
      const json = descriptorJson(descriptor);
      requireInput(payload === intentPayload(intent, json) &&
        descriptorDigest(missionId, id, kind, json) === requestSha256);
      return descriptor as OperationIntentDescriptor;
    } catch (cause) {
      throw new Error('Invalid ledger intent event.', { cause });
    }
  }

  recordResult(missionId: string, expectedSeq: number, id: string, remoteId: string): number {
    requireInput(matches(missionId, ID) && sequence(expectedSeq) && matches(id, ID) &&
      text(remoteId, 512) && remoteId.length > 0);
    return this.#transaction(() => {
      const seq = this.#append(missionId, expectedSeq, RESULT, JSON.stringify({ id, remoteId }));
      const update = this.#db.prepare(`UPDATE operations SET resultSeq = ?, remoteId = ?
        WHERE id = ? AND missionId = ? AND resultSeq IS NULL`).run(seq, remoteId, id, missionId);
      if (update.changes !== 1) throw new Error('Missing or already resolved ledger operation.');
      return seq;
    });
  }

  listUnresolved(missionId: string, afterId = '', limit = 100): ExternalOperation[] {
    requireInput(matches(missionId, ID) && (afterId === '' || matches(afterId, ID)) && pageSize(limit));
    return this.#db.prepare(`SELECT * FROM operations
      WHERE missionId = ? AND resultSeq IS NULL AND id > ? ORDER BY id LIMIT ?`)
      .all(missionId, afterId, limit).map(data => row<ExternalOperation>(data));
  }

  /** Atomically reserve one provider request before dispatch. Reservation survives process death. */
  reserveInferenceAttempt(missionId: string, id: string, reservedTokens: number,
    limits: InferenceBudgetLimits, nowMs = Date.now(), reservedRequests = 1): void {
    requireInput(matches(missionId, ID) && matches(id, ID) && safeCount(reservedTokens) && reservedTokens > 0 &&
      Number.isSafeInteger(nowMs) && nowMs > 0 && Number.isInteger(reservedRequests) &&
      reservedRequests >= 1 && reservedRequests <= 1000 && positiveLimit(limits?.requestsPerMinute) &&
      positiveLimit(limits?.tokensPerMinute) && positiveLimit(limits?.requestsPerDay));
    this.#transaction(() => {
      const latest = this.#db.prepare('SELECT MAX(createdAtMs) AS latest FROM inference_attempts WHERE missionId = ?')
        .get(missionId)?.latest as number | null | undefined;
      // A backwards wall-clock jump cannot reopen a request window.
      requireInput(latest === null || latest === undefined || nowMs >= latest);
      const minuteRaw = this.#db.prepare(`SELECT COALESCE(SUM(CASE WHEN reportedRequests IS NULL THEN reservedRequests
          WHEN reportedRequests > reservedRequests THEN reportedRequests ELSE reservedRequests END), 0) AS requests,
        COALESCE(SUM(CASE WHEN reportedInputTokens IS NULL THEN reservedTokens
          WHEN reportedInputTokens + reportedOutputTokens > reservedTokens
          THEN reportedInputTokens + reportedOutputTokens ELSE reservedTokens END), 0) AS tokens
        FROM inference_attempts WHERE missionId = ? AND createdAtMs > ?`).get(missionId, nowMs - 60_000);
      const dayRaw = this.#db.prepare(`SELECT COALESCE(SUM(CASE WHEN reportedRequests IS NULL THEN reservedRequests
          WHEN reportedRequests > reservedRequests THEN reportedRequests ELSE reservedRequests END), 0) AS requests FROM inference_attempts
        WHERE missionId = ? AND createdAtMs > ?`).get(missionId, nowMs - 86_400_000);
      requireInput(minuteRaw && dayRaw);
      const minute = row<{ requests: number; tokens: number }>(minuteRaw);
      const day = row<{ requests: number }>(dayRaw);
      requireInput(minute.requests + reservedRequests <= limits.requestsPerMinute &&
        day.requests + reservedRequests <= limits.requestsPerDay && minute.tokens + reservedTokens <= limits.tokensPerMinute);
      this.#db.prepare(`INSERT INTO inference_attempts
        (id, missionId, createdAtMs, reservedRequests, reservedTokens, status)
        VALUES (?, ?, ?, ?, ?, 'reserved')`)
        .run(id, missionId, nowMs, reservedRequests, reservedTokens);
    });
  }

  /** Record provider usage independently; failed or ambiguous calls keep their reservation. */
  settleInferenceAttempt(missionId: string, id: string, status: 'succeeded' | 'failed' | 'unknown',
    usage?: InferenceUsage): void {
    requireInput(matches(missionId, ID) && matches(id, ID) &&
      (status === 'succeeded' || status === 'failed' || status === 'unknown') &&
      (usage === undefined || (safeCount(usage.providerAttempts) && usage.providerAttempts > 0 &&
        safeCount(usage.inputTokens) && safeCount(usage.cachedInputTokens) &&
        safeCount(usage.outputTokens) && usage.cachedInputTokens <= usage.inputTokens)));
    const changes = this.#db.prepare(`UPDATE inference_attempts SET status = ?, reportedRequests = ?, reportedInputTokens = ?,
      reportedCachedInputTokens = ?, reportedOutputTokens = ?
      WHERE missionId = ? AND id = ? AND status = 'reserved'`).run(status,
      usage?.providerAttempts ?? null, usage?.inputTokens ?? null, usage?.cachedInputTokens ?? null,
      usage?.outputTokens ?? null, missionId, id);
    requireInput(changes.changes === 1);
  }

  listInferenceAttempts(missionId: string): InferenceAttempt[] {
    requireInput(matches(missionId, ID));
    return this.#db.prepare(`SELECT id, missionId, createdAtMs, reservedRequests, reservedTokens, status,
      reportedRequests, reportedInputTokens, reportedCachedInputTokens, reportedOutputTokens
      FROM inference_attempts WHERE missionId = ? ORDER BY createdAtMs, id`).all(missionId)
      .map(data => row<InferenceAttempt>(data));
  }

  #append(missionId: string, expectedSeq: number, kind: string, payload: string | null,
    checkpoint?: MissionCheckpoint): number {
    const seq = expectedSeq + 1;
    requireInput(sequence(seq));
    const update = checkpoint
      ? this.#db.prepare('UPDATE missions SET seq = ?, state = ?, checkpoint = ? WHERE id = ? AND seq = ?')
        .run(seq, checkpoint.state, checkpoint.checkpoint, missionId, expectedSeq)
      : this.#db.prepare('UPDATE missions SET seq = ? WHERE id = ? AND seq = ?').run(seq, missionId, expectedSeq);
    if (update.changes !== 1) throw new Error('Missing mission or stale ledger sequence.');
    this.#db.prepare('INSERT INTO events (missionId, seq, kind, payload) VALUES (?, ?, ?, ?)')
      .run(missionId, seq, kind, payload);
    return seq;
  }

  #transaction<T>(run: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = run();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK');
      throw error;
    }
  }
}

function safeCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function positiveLimit(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 10_000_000;
}

/** Every event of the given kinds, in sequence order, read in pages. */
export function* eventsOfKinds(store: LedgerStore, missionId: string, kinds: readonly string[]): Generator<LedgerEvent> {
  for (let cursor = 0; ;) {
    const page = store.listEventsOfKinds(missionId, kinds, cursor, 500);
    yield* page;
    if (page.length < 500) return;
    cursor = page[page.length - 1].seq;
  }
}
