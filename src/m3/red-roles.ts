import { createHash } from 'node:crypto';
import { ProviderAttemptBudgetExceeded } from '../adapters/inference.js';
import type { ScheduledMissionTask, ScheduledTaskOutcome } from '../adapters/omega.js';
import type { MissionConfig } from '../contracts/mission.js';
import { eventsOfKinds, type LedgerStore, type MissionPins } from '../ledger/store.js';
import { M2RoleAuthUnavailable, type RedRoleInput, type RedRoleReply } from '../local/production-m2-models.js';
import type { CapturedSnapshot } from '../local/snapshot-baseline.js';
import { m2StageJournal, m2TurnAttemptId, type RunStage } from '../m2/stage-journal.js';
import { IndependentSubmissionStore } from './adjudication.js';
import { experimentSignature, type CoverageOrigin, ExplorationCoverage, featureCatalogue, MIN_INTERACTION_FEATURES } from './interaction.js';
import {
  CALLBACK_BEHAVIORS, GUARD_NAMES, MAX_EXPERIMENT_OPS, validateHypothesis, type Hypothesis, type Invariant,
} from './contracts.js';

export type RedRole = 'white-red' | 'black-red';
export const RED_SUBMISSION_EVENT = 'm3.hypotheses-submitted';
export const RED_CORROBORATION_EVENT = 'm3.corroboration';
const OUTLINE_BYTES = 10 * 1024, TEST_NAME_BYTES = 3 * 1024, CONTRACT_BYTES = 10 * 1024, MAX_REPLY_BYTES = 64 * 1024;

/** Static description of the fixed structured runner; contains no target source. */
export const RUNNER_INTERFACE = [
  'Runner: fixed PyTransitions state machine, one Machine per experiment, models identified by modelIds.',
  'states: 1-16 names; initialState must be one of them; transitions: 1-32 {trigger, source, dest|"" (internal), guard, callback}.',
  `guard: ${GUARD_NAMES.join('|')}; callback: ${CALLBACK_BEHAVIORS.join('|')}; queued: boolean.`,
  `operations (1-${MAX_EXPERIMENT_OPS}): trigger {model, trigger, enqueueTrigger|""}, get_state, read_trace, add_model, remove_model.`,
  'Observation per operation: returned, state, trace, exceptionCategory (none|controlled_before_change|controlled_after_change|invalid_operation|infra_error).',
  'failurePredicate {opIndex, field: state|returned|exceptionCategory|traceIncludes, expectedValue} describes the EXPECTED correct value.',
].join('\n');

function capped(lines: readonly string[], bytes: number): string {
  let out = '';
  for (const line of lines) {
    if (Buffer.byteLength(out) + Buffer.byteLength(line) + 1 > bytes) break;
    out += `${line}\n`;
  }
  return out;
}

const decode = (file: CapturedSnapshot['files'][number]) =>
  new TextDecoder('utf-8', { fatal: false }).decode(file.readBytes());

/** White Red context from the frozen baseline bytes: declarations of the approved paths and public test names. */
export function whiteRedContext(snapshot: CapturedSnapshot, config: Pick<MissionConfig, 'allowedPaths'>) {
  const outline: string[] = [];
  for (const file of snapshot.files.filter(f => config.allowedPaths.includes(f.path))) {
    outline.push(`# ${file.path}`);
    for (const line of decode(file).split('\n')) {
      if (/^\s*(?:async\s+def|def|class)\s+\w+/u.test(line)) outline.push(line.replace(/\s+$/u, '').slice(0, 200));
    }
  }
  const testNames: string[] = [];
  for (const file of snapshot.files.filter(f => /^tests\/test_[A-Za-z0-9_]+\.py$/u.test(f.path))) {
    for (const match of decode(file).matchAll(/^\s*def\s+(test_\w+)/gmu)) testNames.push(match[1]);
  }
  const names = capped(testNames, TEST_NAME_BYTES).split('\n').filter(Boolean);
  return Object.freeze({ sourceOutline: capped(outline, OUTLINE_BYTES), testNames: Object.freeze(names) });
}

/** Black Red context: only the declared public contract documents, never source paths or White Red output. */
export function blackRedContext(snapshot: CapturedSnapshot, config: Pick<MissionConfig, 'publicContractPaths'>) {
  const sections: string[] = [];
  for (const file of snapshot.files.filter(f => config.publicContractPaths.includes(f.path))) {
    const text = decode(file).replace(/\r/gu, '');
    const parts = text.split(/^(?=#{1,4}\s)/mu);
    const relevant = parts.filter(part => /^#{1,4}\s.*(?:transition|state|callback|queue|condition|guard|internal|reflexive|model|trigger)/imu.test(part));
    sections.push(...(relevant.length ? relevant : [text]));
  }
  return Object.freeze({ publicContract: capped(sections.join('\n').split('\n'), CONTRACT_BYTES) });
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Red role item.');
  return value as Record<string, unknown>;
}

export interface RejectedReasons { readonly invalid: number; readonly trivial: number; readonly duplicate: number }
/** An independently proposed repeat of an experiment another source already proposed: recorded, not re-run. */
export interface RedCorroboration { readonly hypothesisId: string; readonly hypothesis: Hypothesis; readonly signature: string; readonly corroborates: CoverageOrigin }

/** Convert the flat provider shape into the M3 contract. Every entry is fully validated; invalid
 * entries are dropped and counted, never repaired. A valid entry that combines fewer than
 * MIN_INTERACTION_FEATURES behaviors, or repeats an experiment structure already explored in this
 * mission, is rejected too, so the queue spends its time on new interactions. */
export function normalizeRedHypotheses(role: RedRole, reply: RedRoleReply, submissions: IndependentSubmissionStore,
  coverage: ExplorationCoverage = new ExplorationCoverage()) {
  if (typeof reply.text !== 'string' || Buffer.byteLength(reply.text) > MAX_REPLY_BYTES) throw new Error('Invalid Red role reply.');
  const parsed = record(JSON.parse(reply.text));
  if (Object.keys(parsed).length !== 1 || !Array.isArray(parsed.hypotheses) || parsed.hypotheses.length > 3) {
    throw new Error('Invalid Red role reply.');
  }
  const accepted: Hypothesis[] = [];
  const novelty: Hypothesis['novelty'][] = [];
  const reasons = { invalid: 0, trivial: 0, duplicate: 0 };
  const corroborations: RedCorroboration[] = [];
  parsed.hypotheses.forEach((raw, index) => {
    let candidate: Hypothesis;
    try {
      const h = record(raw);
      const transitions = (h.transitions as unknown[]).map(entry => {
        const t = record(entry);
        return { trigger: t.trigger, source: t.source, dest: t.dest === '' ? null : t.dest, guard: t.guard, callback: t.callback };
      });
      const operations = (h.operations as unknown[]).map(entry => {
        const o = record(entry);
        if (o.op !== 'trigger') return { op: o.op, model: o.model };
        return { op: o.op, model: o.model, trigger: o.trigger, ...(o.enqueueTrigger === '' ? {} : { enqueueTrigger: o.enqueueTrigger }) };
      });
      const predicate = record(h.failurePredicate);
      const expectedValue = predicate.field === 'returned' && (predicate.expectedValue === 'true' || predicate.expectedValue === 'false')
        ? predicate.expectedValue === 'true' : predicate.expectedValue;
      const experimentSpec = { schemaVersion: 1, states: h.states, initialState: h.initialState, transitions, queued: h.queued,
        modelIds: h.modelIds, operations };
      const id = `${role === 'white-red' ? 'wr' : 'br'}-${createHash('sha256')
        .update(JSON.stringify([role, reply.session, index, experimentSpec])).digest('hex').slice(0, 16)}`;
      candidate = validateHypothesis({ id, role, sessionId: reply.session, component: h.component, expected: h.expected,
        oracleInvariantId: h.oracleInvariantId, experimentSpec,
        failurePredicate: { opIndex: predicate.opIndex, field: predicate.field, expectedValue },
        estimatedEffort: h.estimatedEffort, novelty: h.novelty, rationale: h.rationale });
    } catch {
      reasons.invalid++;
      return;
    }
    const verdict = coverage.assess(candidate, role);
    if (!verdict.accepted) {
      if (verdict.reason === 'corroboration') {
        corroborations.push(Object.freeze({ hypothesisId: candidate.id, hypothesis: candidate, signature: verdict.signature, corroborates: verdict.corroborates }));
        coverage.noteCorroboration(verdict.signature, role);
      } else {
        reasons[verdict.reason === 'trivial-restatement' ? 'trivial' : 'duplicate']++;
      }
      return;
    }
    try {
      accepted.push(submissions.submit(candidate).hypothesis);
    } catch {
      reasons.invalid++;
      return;
    }
    coverage.record(candidate, { source: role, hypothesisId: candidate.id });
    novelty.push(Math.min(3, verdict.newPairs) as Hypothesis['novelty']);
  });
  const rejectedReasons: RejectedReasons = Object.freeze(reasons);
  return Object.freeze({ accepted: Object.freeze(accepted), rejected: reasons.invalid + reasons.trivial + reasons.duplicate,
    rejectedReasons, novelty: Object.freeze(novelty), corroborations: Object.freeze(corroborations) });
}

/** Deterministic Black Red discovery task for a validated hypothesis. Discovery always
 * outranks the repair task, which needs the discovery image released first. */
export function discoveryTask(hypothesis: Hypothesis, invariants: readonly Invariant[], rationale: string,
  novelty: Hypothesis['novelty'] = hypothesis.novelty): ScheduledMissionTask {
  const task: ScheduledMissionTask = { id: `discovery-${hypothesis.id}`, operationId: `discovery-${hypothesis.id}`, kind: 'discovery',
    role: hypothesis.role, requiresAi: false, estimatedDurationMs: 120_000, novel: true,
    priority: { impact: 2, evidenceConfidence: 2, novelty, riskRelevance: 2,
      estimatedEffort: hypothesis.estimatedEffort, repeatPenalty: 0, rationale },
    blackBox: { hypothesis, oracle: invariants.find(i => i.id === hypothesis.oracleInvariantId) } };
  return Object.freeze(task);
}

function append(store: LedgerStore, missionId: string, kind: string, payload: unknown) {
  const m = store.getMission(missionId)!;
  store.appendEvent(missionId, m.seq, kind, JSON.stringify(payload), { state: m.state, checkpoint: m.checkpoint });
}

/** Rebuild accepted submissions from the ledger so a restart never re-asks a Red role. */
export function hydrateRedSubmissions(store: LedgerStore, missionId: string, submissions: IndependentSubmissionStore): Hypothesis[] {
  const hypotheses: Hypothesis[] = [];
  for (const event of eventsOfKinds(store, missionId, [RED_SUBMISSION_EVENT])) {
    if (!event.payload) continue;
    const { accepted } = JSON.parse(event.payload) as { accepted: unknown[] };
    for (const raw of accepted) hypotheses.push(submissions.submit(validateHypothesis(raw)).hypothesis);
  }
  return hypotheses;
}

/** Rebuild each role's corroborations from the ledger into its own coverage history. Each stored hypothesis is
 * revalidated and its signature recomputed; a mismatch means the ledger is not trustworthy and fails closed. */
export function hydrateRedCorroborations(store: LedgerStore, missionId: string, coverage: ExplorationCoverage): number {
  let count = 0;
  const seen = new Set<string>();
  const add = (role: unknown, signature: unknown, storedHypothesis: unknown) => {
    try {
      const hypothesis = validateHypothesis(storedHypothesis);
      if ((role !== 'white-red' && role !== 'black-red') || typeof signature !== 'string' ||
          !/^[0-9a-f]{64}$/iu.test(signature) || hypothesis.role !== role ||
          experimentSignature(hypothesis.experimentSpec, hypothesis.failurePredicate) !== signature) {
        throw new Error('Invalid persisted Red corroboration.');
      }
      const key = `${String(role)}:${signature}`;
      if (!seen.has(key)) { seen.add(key); coverage.noteCorroboration(signature, role); count++; }
    } catch { throw new Error('Invalid persisted Red corroboration.'); }
  };
  for (const event of eventsOfKinds(store, missionId, [RED_CORROBORATION_EVENT])) {
    if (!event.payload) throw new Error('Invalid persisted Red corroboration.');
    try {
      const payload = record(JSON.parse(event.payload));
      add(payload.role, payload.signature, payload.hypothesis);
    } catch { throw new Error('Invalid persisted Red corroboration.'); }
  }
  for (const event of eventsOfKinds(store, missionId, [RED_SUBMISSION_EVENT])) {
    if (!event.payload) continue;
    try {
      const payload = record(JSON.parse(event.payload));
      if (!Object.hasOwn(payload, 'corroborations')) continue;
      if (!Array.isArray(payload.corroborations) || payload.corroborated !== payload.corroborations.length) {
        throw new Error('Invalid persisted Red corroboration.');
      }
      for (const item of payload.corroborations) {
        const corroboration = record(item);
        add(payload.role, corroboration.signature, corroboration.hypothesis);
      }
    } catch { throw new Error('Invalid persisted Red corroboration.'); }
  }
  return count;
}

export interface RedModels {
  whiteRed(input: Readonly<RedRoleInput & { sourceOutline: string; testNames: readonly string[] }>, run: RunStage, signal: AbortSignal): Promise<RedRoleReply>;
  blackRed(input: Readonly<RedRoleInput & { publicContract: string }>, run: RunStage, signal: AbortSignal): Promise<RedRoleReply>;
}

/** Requests reserved for the repair path when Red rounds are allocated: Scout (two stages plus one
 * resume), investigation, blue and challenge, each one request. */
export const REPAIR_REQUEST_RESERVE = 6;
export const MAX_RED_ROUNDS = 20;

/** How a mission's request limit is split between the repair path and Red rounds. */
export interface MissionBudgetPlan {
  readonly requestLimit: number;
  readonly repairReserve: number;
  readonly redRoundsPerRole: number;
  readonly deferred: readonly { readonly stage: 'repair' | 'red'; readonly reason: 'request-budget'; readonly required: number; readonly available: number }[];
}

/** Allocates the mission request limit: repair first when it can be funded, Red rounds from what remains. A stage
 * that cannot be funded is deferred explicitly; no reserve is ever claimed beyond the limit. */
export function planMissionBudget(requested: number, requestLimit: number, redEnabled: boolean): MissionBudgetPlan {
  if (!Number.isSafeInteger(requested) || requested < 1 || requested > MAX_RED_ROUNDS ||
      !Number.isSafeInteger(requestLimit) || requestLimit < 1) throw new Error('Invalid Red round allocation.');
  const deferred: MissionBudgetPlan['deferred'][number][] = [];
  const repairReserve = requestLimit >= REPAIR_REQUEST_RESERVE ? REPAIR_REQUEST_RESERVE : 0;
  if (repairReserve === 0) deferred.push({ stage: 'repair', reason: 'request-budget', required: REPAIR_REQUEST_RESERVE, available: requestLimit });
  const available = requestLimit - repairReserve;
  const rounds = redEnabled ? Math.min(requested, Math.floor(available / 2)) : 0;
  if (redEnabled && rounds === 0) deferred.push({ stage: 'red', reason: 'request-budget', required: 2, available });
  return Object.freeze({ requestLimit, repairReserve, redRoundsPerRole: rounds, deferred: Object.freeze(deferred) });
}

/** Red rounds per role; below the repair reserve, repair is deferred and Red receives the available budget. */
export function redRoundsPerRole(requested: number, requestLimit: number): number {
  return planMissionBudget(requested, requestLimit, true).redRoundsPerRole;
}

const redTaskId = (role: RedRole, missionId: string, round: number) =>
  (round === 1 ? `red-${role}-${missionId}` : `red-${role}-r${String(round).padStart(2, '0')}-${missionId}`).slice(0, 64);

/** Why round `round` of a role should not ask the model, from the ledger; null when it may.
 * A round runs only after the previous round of the same role submitted at least one new experiment. */
function redRoundStop(store: LedgerStore, missionId: string, role: RedRole, round: number): string | null {
  if (round === 1) return null;
  let previous: { accepted: unknown[]; corroborated: number } | undefined;
  for (const event of eventsOfKinds(store, missionId, [RED_SUBMISSION_EVENT])) {
    const payload = JSON.parse(event.payload ?? 'null') as { role?: string; round?: number; accepted?: unknown[]; corroborated?: number } | null;
    if (payload?.role === role && (payload.round ?? 1) === round - 1 && Array.isArray(payload.accepted)) {
      previous = { accepted: payload.accepted, corroborated: typeof payload.corroborated === 'number' ? payload.corroborated : 0 };
    }
  }
  if (!previous) return 'previous-round-incomplete';
  return previous.accepted.length === 0 && previous.corroborated === 0 ? 'previous-round-saturated' : null;
}

/** One budgeted, journaled Red role turn as a scheduler task. Its validated hypotheses are
 * persisted with the receipt hash before being returned as deterministic discovery follow-ups.
 * Later rounds rank below earlier ones and stop, without a model call, once a role saturates. */
export function redRoleTask(role: RedRole, options: Readonly<{
  store: LedgerStore; pins: MissionPins; config: MissionConfig; origin: 'live' | 'simulated';
  snapshot: () => CapturedSnapshot; models: () => RedModels; invariants: readonly Invariant[];
  submissions: IndependentSubmissionStore;
  /** Mission-wide coverage shared by both Red roles; defaults to a fresh one. */
  coverage?: ExplorationCoverage;
  round?: number;
}>): ScheduledMissionTask {
  const { store, pins, config, origin, invariants, submissions } = options;
  const coverage = options.coverage ?? new ExplorationCoverage();
  const round = options.round ?? 1;
  if (!Number.isSafeInteger(round) || round < 1 || round > MAX_RED_ROUNDS) throw new Error('Invalid Red round.');
  const id = redTaskId(role, pins.id, round);
  const task: ScheduledMissionTask = { id, operationId: id, kind: 'discovery', role, requiresAi: true, estimatedRequests: 1,
    estimatedDurationMs: 5 * 60_000, novel: true,
    priority: { impact: 2, evidenceConfidence: 1, novelty: 3, riskRelevance: 2, estimatedEffort: 1,
      repeatPenalty: Math.min(3, round - 1) as 0 | 1 | 2 | 3, rationale: `${role} autonomous hypothesis generation, round ${round}` },
    reconcileIndeterminate: () => {
      const events = [...eventsOfKinds(store, pins.id, [RED_SUBMISSION_EVENT, 'm3.red-round-stopped', 'm3.red-blocked'])];
      if (events.some(event => {
        const payload = JSON.parse(event.payload ?? 'null') as Record<string, unknown> | null;
        return payload?.role === role && (payload.round ?? 1) === round;
      })) return 'completed';
      const reservationId = m2TurnAttemptId(pins.id, role, 'initial', round);
      // A reservation is always written before dispatch, so its absence proves no request was sent;
      // a reservation without a recorded submission is never replayed.
      if (!store.listInferenceAttempts(pins.id).some(attempt => attempt.id === reservationId)) return 'not-started';
      return 'uncertain';
    },
    execute: async ({ signal }): Promise<ScheduledTaskOutcome> => {
      const abort = signal ?? new AbortController().signal;
      const stop = redRoundStop(store, pins.id, role, round);
      if (stop) {
        append(store, pins.id, 'm3.red-round-stopped', { role, round, reason: stop, origin });
        return { status: 'completed' };
      }
      const base: RedRoleInput = { baselineSha: pins.baselineSha, runnerInterface: RUNNER_INTERFACE,
        approvedInvariants: invariants.filter(i => i.status === 'approved' && i.applicableSha === pins.baselineSha)
          .map(i => ({ id: i.id, statement: i.statement, component: i.component })),
        exploration: { minimumFeatures: MIN_INTERACTION_FEATURES, featureCatalogue: featureCatalogue(), ...coverage.summary(role) } };
      let reply: RedRoleReply;
      try {
        const models = options.models();
        const journal = m2StageJournal(store, pins, config, role, abort, round);
        const snapshot = options.snapshot();
        reply = role === 'white-red'
          ? await models.whiteRed({ ...base, ...whiteRedContext(snapshot, config) }, journal, abort)
          : await models.blackRed({ ...base, ...blackRedContext(snapshot, config) }, journal, abort);
      } catch (error) {
        if (error instanceof M2RoleAuthUnavailable) {
          append(store, pins.id, 'm3.red-blocked', { role, round, reason: error.reason, origin });
          return { status: 'completed' };
        }
        const reason = error instanceof ProviderAttemptBudgetExceeded ? 'provider-attempt-budget-exceeded' : 'red-role-dispatch-failed';
        // Error class only: messages may carry untrusted provider or target text.
        append(store, pins.id, 'm3.red-dispatch-failed', { role, round, reason, errorClass: error instanceof Error ? error.name : 'unknown', origin });
        return { status: 'uncertain', reason };
      }
      let result: ReturnType<typeof normalizeRedHypotheses>;
      try { result = normalizeRedHypotheses(role, reply, submissions, coverage); }
      catch {
        result = Object.freeze({ accepted: Object.freeze([]), rejected: 1,
          rejectedReasons: Object.freeze({ invalid: 1, trivial: 0, duplicate: 0 }), novelty: Object.freeze([]),
          corroborations: Object.freeze([]) });
      }
      append(store, pins.id, RED_SUBMISSION_EVENT, { role, round, sessionId: reply.session, receiptSha256: reply.evidenceSha256,
        accepted: result.accepted, rejected: result.rejected, rejectedReasons: result.rejectedReasons,
        corroborated: result.corroborations.length,
        corroborations: result.corroborations.map(item => ({ hypothesisId: item.hypothesisId, signature: item.signature,
          hypothesis: item.hypothesis, corroborates: item.corroborates })), origin, utcMs: Date.now() });
      return { status: 'completed',
        followUp: result.accepted.map((h, i) => discoveryTask(h, invariants, `${role} hypothesis`, result.novelty[i])) };
    } };
  return Object.freeze(task);
}
