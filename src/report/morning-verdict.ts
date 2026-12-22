import { projectNightWatch, type NightWatchProjection } from './night-watch.js';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { hashBaselineEvidence, type ProductionBaselineProof } from '../adapters/omega.js';
import { MISSION_STATES } from '../ledger/store.js';
import { baselineManifests } from '../contracts/baseline-pins.js';
import { remoteGateRecordConsistent } from '../m3/repair-remote-gate.js';
import { DISCOVERY_OUTCOMES, type DiscoveryOutcome } from '../m3/adjudication.js';
import { count, digest, exact, hex, identifier, matches, sha } from '../m2/contracts.js';

const eventName = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/u;
const timestamp = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/u;
const PLANNED_MAX_MS = 7 * 3_600_000;
// The rendered timeline keeps the first and last key events; the full ledger stays the record.
const TIMELINE_HEAD = 100;
const TIMELINE_TAIL = 300;
const EVENT_PAGE = 1000;
const UNATTENDED_REASONS = ['insufficient-heartbeats', 'duration-below-6h', 'no-useful-autonomous-activity'] as const;
const MAX_DIAGNOSTIC_BYTES = 16 * 1024;
const invalid = (): never => { throw new Error('Invalid Morning Verdict evidence.'); };

function object(text: unknown): Record<string, unknown> {
  if (typeof text !== 'string' || Buffer.byteLength(text) > 65536) return invalid();
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid();
  return value as Record<string, unknown>;
}

/** Escape HTML/attribute metacharacters so untrusted text can never execute as markup. */
export const escapeHtml = (value: string): string => value
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;')
  .replaceAll("'", '&#39;');

const SECRET_PATTERNS: readonly RegExp[] = [
  /Bearer\s+[A-Za-z0-9._~+/-]+=*/giu,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/gu,
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/gu,
  /\b(?:sqp|squ|sqa)_[A-Za-z0-9]{16,}\b/gu,
  /\bsk-[A-Za-z0-9_-]{16,}\b/gu,
  /\bAIza[0-9A-Za-z_-]{20,}\b/gu,
  /\b(?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*["']?[^\s"',;]{6,}["']?/giu,
];

/** Scrub common credential patterns and bound length for report display. */
export function redactReportText(value: string, maxBytes = 1024): string {
  let clean = value;
  for (const pattern of SECRET_PATTERNS) {
    clean = clean.replace(pattern, '[REDACTED]');
  }
  if (Buffer.byteLength(clean, 'utf8') <= maxBytes) return clean;
  let out = '';
  let used = 0;
  for (const ch of clean) {
    const bytes = Buffer.byteLength(ch, 'utf8');
    if (used + bytes > maxBytes - 16) break;
    out += ch;
    used += bytes;
  }
  return `${out} [truncated]`;
}

/** Permit only safe https URLs or bounded relative artifact paths. Never allow javascript:/data:/file: links. */
export function safeHref(value: unknown): string | null {
  if (typeof value !== 'string' || !value.length || value.length > 512 || /[\u0000-\u001f\u007f\\]/u.test(value)) {
    return null;
  }
  if (/^https:\/\//iu.test(value)) {
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) return null;
      return url.toString();
    } catch {
      return null;
    }
  }
  if (/^[a-z][a-z0-9+.-]*:/iu.test(value) || value.startsWith('//') || value.startsWith('/')) {
    return null;
  }
  const parts = value.split('/');
  if (parts.some(p => !p || p === '.' || p === '..' || !/^[A-Za-z0-9._-]+$/u.test(p))) return null;
  return parts.join('/');
}

export interface ProviderDiagnosticRecord {
  readonly schemaVersion: 1;
  readonly missionId: string;
  readonly sessionId: string;
  readonly tirionVersion: string;
  readonly provider: string;
  readonly providerStatus: string;
  readonly providerReason: string;
  readonly sourceLogSha256: string;
  readonly providerUsageReported: boolean;
  readonly reservedRequests: number;
  readonly verifiedScoutReceipt: boolean;
  readonly replayed: boolean;
}

/** Parse and validate an optional redacted provider diagnostic record. */
export function parseProviderDiagnostic(raw: string, expectedMissionId?: string): ProviderDiagnosticRecord {
  if (typeof raw !== 'string' || Buffer.byteLength(raw, 'utf8') > MAX_DIAGNOSTIC_BYTES) return invalid();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return invalid();
  }
  const r = exact(parsed,
    'schemaVersion', 'missionId', 'sessionId', 'tirionVersion', 'provider',
    'providerStatus', 'providerReason', 'sourceLogSha256', 'providerUsageReported',
    'reservedRequests', 'verifiedScoutReceipt', 'replayed',
  );
  if (r.schemaVersion !== 1 || !matches(r.missionId, identifier) ||
      (expectedMissionId !== undefined && r.missionId !== expectedMissionId) ||
      !matches(r.sessionId, /^sess_[a-f0-9]{16}$/u) ||
      typeof r.tirionVersion !== 'string' || !/^[0-9A-Za-z.+_-]{1,64}$/u.test(r.tirionVersion) ||
      !matches(r.provider, /^[a-z][a-z0-9_-]{0,63}$/u) ||
      !matches(r.providerStatus, /^[A-Z][A-Z0-9_]{0,63}$/u) ||
      typeof r.providerReason !== 'string' || r.providerReason.length === 0 || r.providerReason.length > 160 ||
      !matches(r.sourceLogSha256, hex) ||
      typeof r.providerUsageReported !== 'boolean' ||
      !count(r.reservedRequests, 1000) ||
      typeof r.verifiedScoutReceipt !== 'boolean' ||
      typeof r.replayed !== 'boolean') return invalid();
  return Object.freeze({
    schemaVersion: 1,
    missionId: r.missionId,
    sessionId: r.sessionId,
    tirionVersion: r.tirionVersion,
    provider: r.provider,
    providerStatus: r.providerStatus,
    providerReason: redactReportText(r.providerReason, 160),
    sourceLogSha256: r.sourceLogSha256,
    providerUsageReported: r.providerUsageReported,
    reservedRequests: r.reservedRequests,
    verifiedScoutReceipt: r.verifiedScoutReceipt,
    replayed: r.replayed,
  });
}

export function readProviderDiagnosticFile(path: string, expectedMissionId?: string): ProviderDiagnosticRecord {
  const buf = readFileSync(path);
  if (buf.byteLength > MAX_DIAGNOSTIC_BYTES) return invalid();
  return parseProviderDiagnostic(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf), expectedMissionId);
}

export type ReportVerdictStatus = 'accepted' | 'rejected' | 'blocked' | 'unknown';

export interface ReportCaseFile {
  readonly id: string;
  readonly title: string;
  readonly category: 'current' | 'historical';
  readonly verdict: ReportVerdictStatus;
  readonly reason: string;
  readonly headSha: string | null;
  readonly baselineSha: string;
  readonly seeded: boolean;
  readonly evidenceChain: readonly { readonly stage: string; readonly status: string; readonly detail: string }[];
  readonly evidenceIds: readonly string[];
  readonly pendingDependencies: readonly string[];
  readonly safeLinks: readonly { readonly label: string; readonly href: string }[];
  readonly nextAction: string;
}

export interface HumanReviewItem {
  readonly rank: number;
  readonly priority: 1 | 2 | 3;
  readonly category: 'safety-blocker' | 'verified-draft' | 'blocked-investigation';
  readonly id: string;
  readonly title: string;
  readonly reason: string;
  readonly evidenceIds: readonly string[];
  readonly nextAction: string;
  readonly safeLink: string | null;
}

export interface DegradedPeriod {
  readonly seq: number;
  readonly timeUtc: string;
  readonly kind: string;
  readonly reason: string;
}

export interface MorningVerdictSnapshot {
  readonly schemaVersion: 1;
  readonly missionId: string;
  readonly configSha256: string;
  readonly deadlineUtc: string;
  readonly baselineSha: string;
  readonly ledgerState: string;
  readonly eventCutoff: number;
  readonly baseline: {
    readonly passed: number;
    readonly failed: number;
    readonly skipped: number;
    readonly evidenceSha256: string;
  } | null;
  readonly scout: {
    readonly event: number;
    readonly evidenceSha256: string;
  } | null;
  readonly verdict: {
    readonly event: number;
    readonly decision: string;
    readonly reason: string;
    readonly headSha: string | null;
    readonly simulated: boolean;
  } | null;
  readonly candidate: {
    readonly sha: string;
    readonly sealed: boolean;
    readonly generator: string;
  } | null;
  readonly local: {
    readonly event: number;
    readonly integrity: boolean;
    readonly scope: boolean;
    readonly candidateRule: readonly string[];
    readonly candidateRegression: {
      readonly status: string;
      readonly tests: number;
      readonly skips: number;
      readonly passed: number | null;
    };
    readonly challenge: string;
    readonly challengeReceipt: { readonly event: number; readonly evidenceSha256: string } | null;
  } | null;
  readonly operations: {
    readonly total: number;
    readonly unresolved: number;
  };
  readonly inference: {
    readonly counted: number;
    readonly reported: number;
    readonly unknownReserved: number;
    readonly actualCashInr: null;
  };
  readonly costBreakdown: {
    readonly countedRequests: number;
    readonly reportedRequests: number;
    readonly unknownReservedRequests: number;
    readonly inputTokens: number | null;
    readonly cachedInputTokens: number | null;
    readonly outputTokens: number | null;
    readonly actualCashInr: null;
    readonly subscriptionEstimateUsdMicros: null;
  };
  readonly timing: {
    readonly startUtc: string | null;
    readonly endUtc: string | null;
    readonly wallElapsedMs: number | null;
    readonly timezone: 'UTC';
    readonly plannedMaxMs: number;
    readonly activeTimeMeasured: false;
    readonly unattendedIntervalMeasured: boolean;
  };
  readonly counts: {
    readonly accepted: number;
    readonly rejected: number;
    readonly blocked: number;
    readonly verifiedFindings: number;
    readonly historicalAttempts: number;
  };
  readonly terminalStatus: 'completed' | 'partial' | 'stopped' | 'failed' | 'blocked' | 'unknown';
  readonly caseFiles: readonly ReportCaseFile[];
  readonly degradedPeriods: readonly DegradedPeriod[];
  readonly humanReviewQueue: readonly HumanReviewItem[];
  readonly scopeAndLimits: {
    readonly exploredScope: readonly string[];
    readonly unexploredScope: readonly string[];
    readonly limitations: readonly string[];
  };
  readonly recovery: {
    readonly lastCheckpointSeq: number;
    readonly ledgerState: string;
    readonly unresolvedOperations: number;
    readonly instructions: string;
    readonly evidence?: Readonly<{ supported: boolean; status: 'not-exercised' | 'attempted' | 'successful'; hostSuspensionRecorded: boolean }>;
  };
  readonly timeline: readonly { readonly seq: number; readonly kind: string; readonly timeUtc: string }[];
  /** Key events left out of the rendered timeline (heartbeats are never listed, only counted). */
  readonly timelineOmitted: number;
  readonly eventKindCounts: readonly { readonly kind: string; readonly count: number }[];
  /** Behavioral discovery adjudications. Only `confirmed` is a defect. */
  readonly discovery: {
    readonly recorded: boolean;
    readonly adjudicated: number;
    readonly outcomes: Readonly<Record<DiscoveryOutcome, number>>;
    /** Adjudications recorded before outcomes were written; rejected ones cannot be split further. */
    readonly legacyRejected: number;
  };
  /** Autonomous Red rounds as recorded in the ledger. */
  readonly red: {
    readonly allocation: { readonly requestLimit: number; readonly repairReserve: number; readonly roundsRequested: number;
      readonly roundsPerRole: number; readonly skippedReason: string | null } | null;
    readonly rounds: readonly { readonly role: 'white-red' | 'black-red'; readonly round: number;
      readonly outcome: 'submitted' | 'stopped' | 'dispatch-failed' | 'blocked'; readonly accepted: number;
      readonly rejectedInvalid: number | null; readonly rejectedTrivial: number | null; readonly rejectedDuplicate: number | null;
      readonly reason: string | null }[];
  };
  /** Projection of the latest mission.finalized event, if the mission finished. */
  readonly finish: {
    readonly event: number;
    readonly terminalState: string;
    readonly finalizeReason: string | null;
    readonly deferReason: string | null;
    readonly investigationStopReason?: string | null;
    readonly monitoringStopReason?: string | null;
    readonly unmetObligations?: readonly string[];
    readonly unattended: {
      readonly longestContinuousMs: number;
      readonly startUtc: string | null;
      readonly endUtc: string | null;
      readonly usefulActivityCount: number;
      readonly qualifiesSixHours: boolean;
      readonly reachesSevenHourTarget: boolean;
      readonly disqualificationReason: string | null;
      readonly brokenByInterventions: number;
    } | null;
  } | null;
  readonly providerDiagnostic?: ProviderDiagnosticRecord;
  readonly nightWatch?: NightWatchProjection;
}

export interface MorningVerdictArtifacts {
  readonly json: string;
  readonly markdown: string;
  readonly html: string;
  readonly socialDigest: string;
}

export interface RenderMorningVerdictOptions {
  readonly repository?: string;
  readonly generatedAtUtc?: string;
  readonly artifactLinks?: readonly { readonly label: string; readonly href: string }[];
  readonly reportMode?: 'live' | 'fixture';
}

function deriveTerminalStatus(
  ledgerState: string,
  verdict: MorningVerdictSnapshot['verdict'],
): MorningVerdictSnapshot['terminalStatus'] {
  if (ledgerState === 'COMPLETED') return 'completed';
  if (ledgerState === 'STOPPED') return 'stopped';
  if (ledgerState === 'FAILED') return 'failed';
  if (ledgerState === 'PARTIAL') return 'partial';
  if (verdict?.decision === 'blocked') return 'blocked';
  if (verdict?.decision === 'rejected') return 'partial';
  if (verdict?.decision === 'verified') return 'completed';
  return 'unknown';
}

function mapVerdictStatus(decision: string | undefined): ReportVerdictStatus {
  if (decision === 'verified') return 'accepted';
  if (decision === 'rejected') return 'rejected';
  if (decision === 'blocked') return 'blocked';
  return 'unknown';
}

function nextActionForReason(reason: string | undefined, decision: string | undefined, unresolvedOps: number): string {
  if (unresolvedOps > 0) {
    return 'Reconcile unresolved owned external operations against the ledger before any retry or new dispatch.';
  }
  if (decision === 'verified') {
    return 'Human review only: inspect exact candidate SHA, diff, regression, and Sonar gate evidence. Do not auto-merge.';
  }
  switch (reason) {
    case 'scout-mcp-unavailable':
      return 'Hold live retry until external provider availability recovers and operator grants fresh authorization; preserve blocked ledger and reserved attempts.';
    case 'provider-attempt-budget-exceeded':
      return 'Reconcile provider overrun and keep mission paused pending explicit operator decision and budget review.';
    case 'report-exact-gate-evidence-missing':
    case 'exact-gate-unavailable':
      return 'Obtain fresh authoritative Sonar analysis and gate evidence for the exact candidate SHA before reconsidering verification.';
    case 'remote-brokers-unavailable':
      return 'Keep candidate local and unverified; separate remote authorization is required before any push, draft PR, or scanner gate run.';
    case 'no-in-scope-issue':
      return 'Review explored scope and baseline analysis; do not claim the target is bug-free.';
    case 'protected-manifest':
    case 'scope':
      return 'Reject candidate and inspect protected manifest/scope violation before dispatching any new attempt.';
    default:
      if (decision === 'rejected') return 'Review failed verification checks in the case file; candidate is rejected and must not be merged.';
      if (decision === 'blocked') return 'Resolve pending dependencies recorded in the case file before resuming.';
      return 'Inspect latest durable checkpoint and mission status before taking action.';
  }
}

/** Capture a read-only, consistent ledger projection for offline Morning Verdict reporting. */
export function readMorningVerdict(
  ledgerPath: string,
  missionId: string,
  options?: { readonly providerDiagnostic?: ProviderDiagnosticRecord },
): MorningVerdictSnapshot {
  if (!matches(missionId, identifier)) return invalid();
  const diagnostic = options?.providerDiagnostic;
  if (diagnostic && diagnostic.missionId !== missionId) return invalid();
  const db = new DatabaseSync(ledgerPath, { readOnly: true });
  try {
    db.exec('BEGIN');
    const m = db.prepare('SELECT baselineSha,configSha256,state,seq,checkpoint,deadlineUtc FROM missions WHERE id=?').get(missionId);
    if (!m || !matches(m.baselineSha, sha) || !matches(m.configSha256, hex) || !matches(m.deadlineUtc, timestamp) ||
        !MISSION_STATES.some(state => state === m.state) || !count(m.seq, Number.MAX_SAFE_INTEGER)) return invalid();
    const pins = { id: missionId, baselineSha: m.baselineSha, configSha256: m.configSha256, deadlineUtc: m.deadlineUtc };
    // Read every event in pages and check the sequence has no gaps. Heartbeats are validated and
    // counted but not kept: a long mission writes many, and no report fact depends on one.
    const page = db.prepare('SELECT seq,kind,timestampUtc,payload FROM events WHERE missionId=? AND seq>? ORDER BY seq LIMIT ?');
    const events: Record<string, SQLOutputValue>[] = [];
    const kindCounts = new Map<string, number>();
    let total = 0;
    let firstUtc: string | null = null;
    let lastUtc: string | null = null;
    for (;;) {
      const rows = page.all(missionId, total, EVENT_PAGE);
      for (const event of rows) {
        if (event.seq !== ++total || !matches(event.kind, eventName) || !matches(event.timestampUtc, timestamp)) return invalid();
        firstUtc ??= String(event.timestampUtc);
        lastUtc = String(event.timestampUtc);
        kindCounts.set(String(event.kind), (kindCounts.get(String(event.kind)) ?? 0) + 1);
        if (event.kind !== 'mission.heartbeat') events.push(event);
      }
      if (rows.length < EVENT_PAGE) break;
    }
    if (total !== m.seq) return invalid();
    const keyEvents = events.map(event => ({ seq: Number(event.seq), kind: String(event.kind), timeUtc: String(event.timestampUtc) }));
    const timelineOmitted = Math.max(0, keyEvents.length - TIMELINE_HEAD - TIMELINE_TAIL);
    const timeline = timelineOmitted ? [...keyEvents.slice(0, TIMELINE_HEAD), ...keyEvents.slice(-TIMELINE_TAIL)] : keyEvents;
    const eventKindCounts = [...kindCounts].map(([kind, n]) => ({ kind, count: n }))
      .sort((a, b) => b.count - a.count || (a.kind < b.kind ? -1 : 1));
    const proof = (m.checkpoint === null ? null : object(m.checkpoint).baselineProof) as ProductionBaselineProof | null | undefined;
    let baseline: MorningVerdictSnapshot['baseline'] = null;
    if (proof) {
      if (proof.baselineSha !== pins.baselineSha || !count(proof.testsPassed) || !count(proof.testsFailed) ||
          !count(proof.provenance?.testsSkipped) || proof.evidenceSha256 !== hashBaselineEvidence(pins, proof)) return invalid();
      baseline = {
        passed: proof.testsPassed,
        failed: proof.testsFailed,
        skipped: proof.provenance.testsSkipped,
        evidenceSha256: proof.evidenceSha256,
      };
    }
    const latestFirst = events.slice().reverse();
    const admission = latestFirst.find(event => event.kind === 'm2.scout-admitted');
    let scout: MorningVerdictSnapshot['scout'] = null;
    if (admission) {
      const { evidenceSha256, verdict: _initial, ...body } = object(admission.payload);
      if (body.missionId !== pins.id || body.configSha256 !== pins.configSha256 || body.baselineSha !== pins.baselineSha ||
          !matches(evidenceSha256, hex) || digest(body) !== evidenceSha256) return invalid();
      scout = { event: Number(admission.seq), evidenceSha256 };
    }
    const verdictEvents = latestFirst.filter(event =>
      ['m2.verdict', 'm2.scout-continuation', 'm2.scout-blocked'].includes(String(event.kind)));
    const latest = verdictEvents[0];
    let verdict: MorningVerdictSnapshot['verdict'] = null;
    if (latest) {
      const raw = object(latest.payload);
      const v = (latest.kind === 'm2.verdict' ? raw : raw.verdict) as Record<string, unknown>;
      if (!v || !['blocked', 'verified', 'rejected'].some(value => value === v.decision) ||
          !matches(v.reason, eventName) || (v.headSha !== null && !matches(v.headSha, sha)) || typeof v.simulated !== 'boolean') return invalid();
      const gateEvent = latestFirst.find(event => event.kind === 'm2.gate' && Number(event.seq) < Number(latest.seq));
      const gate = gateEvent ? object(gateEvent.payload) : undefined;
      const exactPass = gate?.headSha === v.headSha && v.headSha !== null && gate?.origin === 'live' &&
        gate.status === 'pass' && gate.remediation === 'pass' && v.simulated === false;
      const stale = v.decision === 'verified' && !exactPass;
      verdict = {
        event: Number(latest.seq),
        decision: stale ? 'blocked' : String(v.decision),
        reason: stale ? 'report-exact-gate-evidence-missing' : String(v.reason),
        headSha: v.headSha === null ? null : String(v.headSha),
        simulated: v.simulated,
      };
    }
    const operations = db.prepare('SELECT count(*) AS total, coalesce(sum(resultSeq IS NULL),0) AS unresolved FROM operations WHERE missionId=?')
      .get(missionId)!;
    const modelReceipt = (role: 'blue' | 'challenge') => {
      const event = latestFirst.find(entry => entry.kind === 'm2.model-receipt' && object(entry.payload).role === role);
      if (!event) return null;
      const evidenceSha256 = object(event.payload).sha256;
      if (!matches(evidenceSha256, hex)) return invalid();
      return { event: Number(event.seq), evidenceSha256 };
    };
    const candidateArtifact = latestFirst.find(event => event.kind === 'm2.local-artifact' &&
      verdict?.headSha && object(event.payload).headSha === verdict.headSha);
    const candidate = verdict?.headSha ? {
      sha: verdict.headSha,
      sealed: Boolean(candidateArtifact),
      generator: verdict.simulated ? 'simulated' : modelReceipt('blue') ? 'tirion' : 'unavailable',
    } : null;
    const localEvent = latestFirst.find(event => event.kind === 'm2.local');
    let local: MorningVerdictSnapshot['local'] = null;
    if (localEvent && verdict?.headSha) {
      const localEvidence = object(localEvent.payload);
      if (localEvidence.headSha !== verdict.headSha || localEvidence.origin !== 'live' ||
          typeof localEvidence.integrity !== 'boolean' || typeof localEvidence.scope !== 'boolean') return invalid();
      const regression = localEvidence.candidateRegression as Record<string, unknown>;
      const challenge = localEvidence.challenge as Record<string, unknown>;
      const rule = localEvidence.candidateRule;
      const runStatus = (value: unknown): value is string =>
        ['pass', 'assertion-failure', 'infra-error', 'oracle-unproven'].some(status => status === value);
      if (!regression || regression.revision !== verdict.headSha || !runStatus(regression.status) ||
          !count(regression.tests) || !count(regression.skips, regression.tests) ||
          !challenge || !['pass', 'fail', 'unavailable', 'not-run'].some(status => status === challenge.status) ||
          !Array.isArray(rule) || rule.length !== 2 ||
          !rule.every(run => run?.revision === verdict.headSha && runStatus(run.status))) return invalid();
      local = {
        event: Number(localEvent.seq),
        integrity: localEvidence.integrity,
        scope: localEvidence.scope,
        candidateRule: rule.map(run => String(run.status)),
        candidateRegression: {
          status: regression.status,
          tests: regression.tests,
          skips: regression.skips,
          passed: regression.status === 'pass' ? regression.tests - regression.skips : null,
        },
        challenge: String(challenge.status),
        challengeReceipt: modelReceipt('challenge'),
      };
    }
    const inference = db.prepare(`SELECT
      coalesce(sum(max(reservedRequests,coalesce(reportedRequests,0))),0) AS counted,
      coalesce(sum(reportedRequests),0) AS reported,
      coalesce(sum(CASE WHEN reportedRequests IS NULL THEN reservedRequests ELSE 0 END),0) AS unknownReserved,
      sum(reportedInputTokens) AS inputTokens,
      sum(reportedCachedInputTokens) AS cachedInputTokens,
      sum(reportedOutputTokens) AS outputTokens
      FROM inference_attempts WHERE missionId=?`).get(missionId)!;
    if (![operations.total, operations.unresolved, inference.counted, inference.reported, inference.unknownReserved]
      .every(value => count(value, Number.MAX_SAFE_INTEGER))) return invalid();
    const opsTotal = Number(operations.total);
    const opsUnresolved = Number(operations.unresolved);
    const counted = Number(inference.counted);
    const reported = Number(inference.reported);
    const unknownReserved = Number(inference.unknownReserved);
    const startUtc = firstUtc;
    const endUtc = lastUtc;

    const outcomes = Object.fromEntries(DISCOVERY_OUTCOMES.map(outcome => [outcome, 0])) as Record<DiscoveryOutcome, number>;
    let adjudicated = 0;
    let recorded = false;
    for (const event of events) {
      if (event.kind === 'mission.exploration-configured' || event.kind === 'mission.guided-investigation' ||
          event.kind === 'm3.hypotheses-submitted') recorded = true;
      if (event.kind === 'mission.task-completed') {
        const p = object(event.payload);
        const taskId = typeof p.taskId === 'string' ? p.taskId : '';
        if (p.kind === 'discovery' && p.isManualRestartDrill !== true && !/^contract-[0-9a-f]{32}$/u.test(taskId)) recorded = true;
      }
    }
    let legacyRejected = 0;
    const legacy: Record<string, DiscoveryOutcome> = { verified: 'confirmed', suspected: 'suspected', ambiguity: 'ambiguity', duplicate: 'duplicate' };
    for (const event of events) {
      if (event.kind !== 'mission.discovery-adjudicated') continue;
      const p = object(event.payload);
      if (p.isManualRestartDrill === true) continue;
      recorded = true;
      adjudicated++;
      const outcome = DISCOVERY_OUTCOMES.find(value => value === p.outcome) ??
        (typeof p.classification === 'string' && Object.hasOwn(legacy, p.classification) ? legacy[p.classification] : undefined);
      if (outcome) outcomes[outcome]++;
      else if (p.classification === 'rejected' && p.outcome === undefined) legacyRejected++;
      else return invalid();
    }
    let allocation: MorningVerdictSnapshot['red']['allocation'] = null;
    const rounds: MorningVerdictSnapshot['red']['rounds'][number][] = [];
    const outcomesByKind = {
      'm3.hypotheses-submitted': 'submitted', 'm3.red-round-stopped': 'stopped',
      'm3.red-dispatch-failed': 'dispatch-failed', 'm3.red-blocked': 'blocked',
    } as const;
    for (const event of events) {
      if (event.kind === 'mission.budget-allocation') {
        const p = object(event.payload);
        if (!count(p.requestLimit, Number.MAX_SAFE_INTEGER) || !count(p.repairReserve, Number.MAX_SAFE_INTEGER) ||
          !count(p.redRoundsRequested, 20) || !count(p.redRoundsPerRole, 20) ||
          (p.redSkippedReason !== undefined && !matches(p.redSkippedReason, eventName))) return invalid();
        allocation = { requestLimit: p.requestLimit, repairReserve: p.repairReserve, roundsRequested: p.redRoundsRequested,
          roundsPerRole: p.redRoundsPerRole, skippedReason: p.redSkippedReason ?? null };
        continue;
      }
      const outcome = outcomesByKind[event.kind as keyof typeof outcomesByKind];
      if (!outcome) continue;
      const p = object(event.payload);
      const round = p.round === undefined ? 1 : p.round;
      if ((p.role !== 'white-red' && p.role !== 'black-red') || !count(round, 20) || round < 1) return invalid();
      if (outcome === 'submitted') {
        if (!Array.isArray(p.accepted) || !count(p.rejected, Number.MAX_SAFE_INTEGER)) return invalid();
        const reasons = p.rejectedReasons === undefined ? null : object(JSON.stringify(p.rejectedReasons));
        const reason = (key: 'invalid' | 'trivial' | 'duplicate'): number | null => {
          if (reasons === null) return null;
          const value = reasons[key];
          return count(value, Number.MAX_SAFE_INTEGER) ? value : invalid();
        };
        rounds.push({ role: p.role, round, outcome, accepted: p.accepted.length,
          rejectedInvalid: reason('invalid'), rejectedTrivial: reason('trivial'), rejectedDuplicate: reason('duplicate'), reason: null });
      } else {
        if (!matches(p.reason, eventName)) return invalid();
        rounds.push({ role: p.role, round, outcome, accepted: 0, rejectedInvalid: null, rejectedTrivial: null,
          rejectedDuplicate: null, reason: p.reason });
      }
    }
    const red = { allocation, rounds };
    const recoveryOperations = new Set<string>();
    let recoveryAttempted = false;
    let recoverySuccessful = false;
    let g2Interrupted = false;
    let hostSuspensionRecorded = false;
    for (const event of events) {
      if (event.kind === 'mission.host-suspension' ||
          (event.kind === 'night-watch.gap' && object(event.payload).reason === 'host-suspension')) hostSuspensionRecorded = true;
      if (event.kind === 'mission.task-recovery') {
        const payload = object(event.payload);
        if (typeof payload.operationId === 'string' &&
            (payload.decision === 'restart-deterministic' || payload.decision === 'settle-from-journal' ||
              (payload.decision === 'uncertain' && payload.reason === 'indeterminate-external-effect'))) {
          recoveryAttempted = true;
          recoveryOperations.add(payload.operationId);
        }
      }
      if (event.kind === 'mission.task-completed' && recoveryOperations.size) {
        const payload = object(event.payload);
        if (typeof payload.operationId === 'string' && recoveryOperations.has(payload.operationId)) recoverySuccessful = true;
      }
      if (event.kind === 'g2.reconciled') {
        const { owners } = object(event.payload);
        if (Array.isArray(owners) && owners.length > 0) {
          recoveryAttempted = true;
          g2Interrupted = true;
        }
      }
      if (g2Interrupted && event.kind === 'g2.experiment-run') recoverySuccessful = true;
    }
    const recoveryEvidence: NonNullable<MorningVerdictSnapshot['recovery']['evidence']> = {
      supported: recoveryAttempted || kindCounts.has('mission.task-attempt') || kindCounts.has('g2.adaptive-configured'),
      status: recoverySuccessful ? 'successful' : recoveryAttempted ? 'attempted' : 'not-exercised',
      hostSuspensionRecorded,
    };
    const finalizedEvent = latestFirst.find(event => event.kind === 'mission.finalized');
    let finish: MorningVerdictSnapshot['finish'] = null;
    if (finalizedEvent) {
      const f = object(finalizedEvent.payload);
      const reason = (value: unknown) => value === null || value === undefined ? null : (matches(value, eventName) ? value : invalid());
      if (!MISSION_STATES.some(state => state === f.terminalState)) return invalid();
      let unattended: NonNullable<MorningVerdictSnapshot['finish']>['unattended'] = null;
      if (f.unattendedInterval !== undefined) {
        const u = f.unattendedInterval as Record<string, unknown>;
        const utc = (value: unknown) => value === null ? null : (matches(value, timestamp) ? value : invalid());
        if (!u || typeof u !== 'object' || !count(u.longestContinuousMs, Number.MAX_SAFE_INTEGER) ||
            !count(u.usefulActivityCount, Number.MAX_SAFE_INTEGER) || !count(u.brokenByInterventions, Number.MAX_SAFE_INTEGER) ||
            typeof u.qualifiesSixHours !== 'boolean' || typeof u.reachesSevenHourTarget !== 'boolean' ||
            !(u.disqualificationReason === null || UNATTENDED_REASONS.some(r => r === u.disqualificationReason)) ||
            (u.qualifiesSixHours && (u.disqualificationReason !== null || u.longestContinuousMs < 6 * 3_600_000))) return invalid();
        unattended = {
          longestContinuousMs: u.longestContinuousMs,
          startUtc: utc(u.longestStartUtc),
          endUtc: utc(u.longestEndUtc),
          usefulActivityCount: u.usefulActivityCount,
          qualifiesSixHours: u.qualifiesSixHours,
          reachesSevenHourTarget: u.reachesSevenHourTarget,
          disqualificationReason: u.disqualificationReason as string | null,
          brokenByInterventions: u.brokenByInterventions,
        };
      }
      const g2StopEvent = latestFirst.find(event => event.kind === 'g2.stopped');
      const watchStartEvent = latestFirst.find(event => event.kind === 'night-watch.start');
      const watchStopEvent = latestFirst.find(event => event.kind === 'night-watch.stop');
      const obligation = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,191}$/u;
      const rawObligations = f.unmetObligations ?? [];
      if (!Array.isArray(rawObligations) || !rawObligations.every(value => matches(value, obligation))) return invalid();
      const investigationStopReason = reason(f.investigationStopReason ?? (g2StopEvent ? object(g2StopEvent.payload).reason : null) ?? (watchStartEvent ? object(watchStartEvent.payload).investigationStopReason : null));
      const monitoringStopReason = reason(f.monitoringStopReason ?? (watchStopEvent ? object(watchStopEvent.payload).reason : null));
      finish = {
        event: Number(finalizedEvent.seq),
        terminalState: String(f.terminalState),
        finalizeReason: reason(f.finalizeReason),
        deferReason: reason(f.deferReason),
        ...(investigationStopReason ? { investigationStopReason } : {}),
        ...(monitoringStopReason ? { monitoringStopReason } : {}),
        ...(rawObligations.length ? { unmetObligations: [...new Set(rawObligations)] } : {}),
        unattended,
      };
    }
    const wallElapsedMs = startUtc && endUtc ? Math.max(0, Date.parse(endUtc) - Date.parse(startUtc)) : null;
    const nightWatch = projectNightWatch(events, wallElapsedMs);

    const degradedPeriods: DegradedPeriod[] = [];
    for (const ev of events) {
      const kind = String(ev.kind);
      if (kind === 'm2.scout-blocked' || kind === 'm2.model-budget-blocked' || kind === 'mission.degraded') {
        const raw = ev.payload ? object(ev.payload) : {};
        const vObj = raw.verdict && typeof raw.verdict === 'object' ? raw.verdict as Record<string, unknown> : raw;
        const reason = typeof vObj.reason === 'string' && matches(vObj.reason, eventName) ? vObj.reason : kind;
        degradedPeriods.push({ seq: Number(ev.seq), timeUtc: String(ev.timestampUtc), kind, reason });
      }
    }

    const caseFiles: ReportCaseFile[] = [];
    const mappedStatus = mapVerdictStatus(verdict?.decision);
    const primaryAction = nextActionForReason(verdict?.reason, verdict?.decision, opsUnresolved);
    if (verdict) {
      const evidenceIds: string[] = [];
      if (baseline) evidenceIds.push(`baseline:${baseline.evidenceSha256}`);
      if (scout) evidenceIds.push(`scout:${scout.evidenceSha256}`);
      if (diagnostic) evidenceIds.push(`provider-log:${diagnostic.sourceLogSha256}`);
      if (local?.challengeReceipt) evidenceIds.push(`challenge:${local.challengeReceipt.evidenceSha256}`);
      const pendingDependencies: string[] = [];
      if (!scout) pendingDependencies.push('Scoped Scout Sonar MCP receipt');
      if (!candidate) pendingDependencies.push('Candidate repair and local sealing');
      if (!local) pendingDependencies.push('Candidate static check, Docker regression, and independent challenge');
      if (verdict.decision !== 'verified') pendingDependencies.push('Exact candidate SHA Sonar analysis and quality gate');
      const evidenceChain: { stage: string; status: string; detail: string }[] = [
        {
          stage: 'Baseline reproduction',
          status: baseline ? (baseline.failed === 0 ? 'pass' : 'fail') : 'unknown',
          detail: baseline ? `${baseline.passed} passed, ${baseline.failed} failed, ${baseline.skipped} skipped` : 'Unavailable',
        },
        {
          stage: 'Discovery / Scout',
          status: scout ? 'pass' : (verdict.reason === 'scout-mcp-unavailable' ? 'blocked' : 'unknown'),
          detail: scout
            ? `Admitted at event ${scout.event}`
            : (diagnostic ? `${diagnostic.provider} ${diagnostic.providerStatus} (${diagnostic.providerReason})` : 'Not admitted'),
        },
        {
          stage: 'Repair / Candidate seal',
          status: candidate ? (candidate.sealed ? 'pass' : 'blocked') : 'not-run',
          detail: candidate ? `${candidate.sha} (${candidate.generator})` : 'Not reached',
        },
        {
          stage: 'Local regression / integrity',
          status: local ? (local.scope && local.integrity && local.candidateRegression.status === 'pass' ? 'pass' : 'fail') : 'not-run',
          detail: local ? `scope=${local.scope}, integrity=${local.integrity}, regression=${local.candidateRegression.status}` : 'Not reached',
        },
        {
          stage: 'Independent challenge',
          status: local ? local.challenge : 'not-run',
          detail: local?.challengeReceipt ? `Completed at event ${local.challengeReceipt.event}` : (local ? local.challenge : 'Not reached'),
        },
        {
          stage: 'Exact Sonar gate',
          status: verdict.decision === 'verified' ? 'pass' : 'blocked',
          detail: verdict.decision === 'verified' ? 'Exact candidate SHA passed' : verdict.reason,
        },
      ];
      const caseId = candidate ? `case-${candidate.sha.slice(0, 12)}` : `case-event-${verdict.event}`;
      caseFiles.push({
        id: caseId,
        title: candidate ? `Candidate ${candidate.sha.slice(0, 12)}` : `Mission outcome (${verdict.reason})`,
        category: 'current',
        verdict: mappedStatus,
        reason: verdict.reason,
        headSha: verdict.headSha,
        baselineSha: pins.baselineSha,
        seeded: false,
        evidenceChain,
        evidenceIds,
        pendingDependencies: verdict.decision === 'verified' ? [] : pendingDependencies,
        safeLinks: [],
        nextAction: primaryAction,
      });
    }

    // Separate historical verdict events so they are never double-counted with the latest verdict.
    let historicalAttempts = 0;
    for (const ev of verdictEvents.slice(1)) {
      const raw = object(ev.payload);
      const v = (ev.kind === 'm2.verdict' ? raw : raw.verdict) as Record<string, unknown>;
      if (!v || !['blocked', 'verified', 'rejected'].some(value => value === v.decision) ||
          !matches(v.reason, eventName) || (v.headSha !== null && !matches(v.headSha, sha))) continue;
      historicalAttempts++;
      caseFiles.push({
        id: `history-event-${Number(ev.seq)}`,
        title: `Historical attempt at event ${Number(ev.seq)} (${String(v.reason)})`,
        category: 'historical',
        verdict: mapVerdictStatus(String(v.decision)),
        reason: String(v.reason),
        headSha: v.headSha === null ? null : String(v.headSha),
        baselineSha: pins.baselineSha,
        seeded: false,
        evidenceChain: [{ stage: 'Historical record', status: String(v.decision), detail: `Event ${Number(ev.seq)} (${String(ev.kind)})` }],
        evidenceIds: [`event:${Number(ev.seq)}`],
        pendingDependencies: [],
        safeLinks: [],
        nextAction: 'Retained for audit history only; excluded from current candidate counts.',
      });
    }

    const behavioralEvents = events.filter(ev => ev.kind === 'm3.repair-verdict');
    const hasBehavioral = behavioralEvents.length > 0;
    let accepted = mappedStatus === 'accepted' ? 1 : 0;
    let rejected = mappedStatus === 'rejected' ? 1 : 0;
    let blocked = mappedStatus === 'blocked' ? 1 : 0;
    let verifiedFindings = accepted;
    const behavioralLatest = new Map<string, { ev: Record<string, SQLOutputValue>; p: Record<string, unknown> }>();
    for (const ev of behavioralEvents) {
      const p = object(ev.payload);
      if (typeof p.findingId !== 'string' || !count(p.attempt, 2) || !['blocked', 'rejected'].includes(String(p.decision)) || !matches(p.reason, eventName)) return invalid();
      const prior = behavioralLatest.get(p.findingId);
      if (!prior || Number(ev.seq) > Number(prior.ev.seq)) behavioralLatest.set(p.findingId, { ev, p });
    }
    const behavioralOutcomes = [...behavioralLatest.values()].map(({ ev, p }) => {
      const gateEvent = events.filter(g => g.kind === 'm3.repair-remote-gate' && Number(g.seq) > Number(ev.seq))
        .map(g => ({ ev: g, p: object(g.payload) })).filter(g => g.p.findingId === p.findingId && g.p.attempt === p.attempt).at(-1);
      const gp = gateEvent?.p;
      const status = gp?.decision === 'verified' ? 'accepted' : gp?.decision === 'rejected' ? 'rejected' :
        p.reason === 'remote-gate-not-run' ? 'blocked' : mapVerdictStatus(String(p.decision));
      return { ev, p, gateEvent, status };
    });
    const seededTree = (() => { const seededEvents = events.filter(e => e.kind === 'benchmark.seeded');
      return seededEvents.length === 1 ? object(seededEvents[0]!.payload).seededTree : undefined; })();
    for (const gateRecord of events.filter(e => e.kind === 'm3.repair-remote-gate')) {
      // A gate record must gate a local pass recorded before it and re-verify against it; otherwise the ledger is invalid.
      const g = object(gateRecord.payload);
      const gated = behavioralEvents.filter(v => Number(v.seq) < Number(gateRecord.seq)).map(v => object(v.payload))
        .filter(v => v.findingId === g.findingId && v.attempt === g.attempt).at(-1);
      if (!gated || !remoteGateRecordConsistent(g, gated, seededTree)) return invalid();
    }
    if (hasBehavioral) {
      for (const item of behavioralOutcomes) {
        if (item.status === 'accepted') { accepted++; verifiedFindings++; }
        else if (item.status === 'rejected') rejected++;
        else blocked++;
        const p = item.p;
        const c = p.checks && typeof p.checks === 'object' ? p.checks as Record<string, unknown> : {};
        const pair = (x: unknown) => x && typeof x === 'object' ? x as Record<string, unknown> : {};
        const reg = pair(c.regression), challenge = pair(c.challenge);
        const gate = item.gateEvent?.p;
        const reason = typeof gate?.reason === 'string' ? gate.reason : String(p.reason);
        const gateEvidence = item.gateEvent ? object(item.gateEvent.ev.payload) : null;
        const evIds = [`event:${Number(item.ev.seq)}`];
        if (item.gateEvent) evIds.push(`event:${Number(item.gateEvent.ev.seq)}`);
        caseFiles.push({ id: `behavioural-repair-${String(p.findingId)}`, title: `Behavioural repair of ${String(p.findingId)}`,
          category: 'current', verdict: item.status as ReportVerdictStatus, reason,
          headSha: typeof gate?.candidateSha === 'string' ? gate.candidateSha : null, baselineSha: pins.baselineSha,
          seeded: events.some(e => e.kind === 'benchmark.seeded'), evidenceChain: [
            { stage: 'Local Judge', status: String(p.decision), detail: `${String(p.reason)}; baseline reproduced ${c.baselineReproduced === true ? 'yes' : 'no'}, candidate fixed ${c.candidateFixed === true ? 'yes' : 'no'}, scope ${c.scope === true ? 'yes' : 'no'}, integrity ${c.integrity === true ? 'yes' : 'no'}, pytest ${c.pytest === true ? 'yes' : 'no'}, regression ${String(reg.held ?? 0)}/${String(reg.total ?? 0)}, challenge ${String(challenge.held ?? 0)}/${String(challenge.total ?? 0)}` },
            { stage: 'Repair author', status: typeof p.author === 'string' ? p.author : 'none', detail: `${String(p.author ?? 'none')}${p.author === 'tirion-runtime-blue' ? '; runtime Tirion Blue; Judge verified independently' : ''}` },
            { stage: 'Exact-candidate remote gate', status: gate ? String(gate.decision) : 'not run', detail: gate ? `draft PR #${String(gate.pullRequest)} on ${String(gate.repository)}, candidate ${String(gate.candidateSha)}, Sonar analysis ${String(gate.sonarAnalysisId)}, gate ${String(gateEvidence?.evidence && typeof gateEvidence.evidence === 'object' ? (gateEvidence.evidence as Record<string, unknown>).sonar && ((gateEvidence.evidence as Record<string, unknown>).sonar as Record<string, unknown>).gateStatus : 'unknown')}` : 'Not run' },
          ], evidenceIds: evIds, pendingDependencies: gate ? [] : ['Exact candidate SHA Sonar quality gate and draft PR'], safeLinks: [],
          nextAction: item.status === 'accepted' ? 'Review the draft pull request; a human decides; never auto-merge.' : !gate ? 'Run the exact-candidate remote gate (separate authorization).' : 'Review the failed gate evidence.' });
      }
      const latestSeqs = new Set([...behavioralLatest.values()].map(value => Number(value.ev.seq)));
      for (const ev of behavioralEvents) {
        if (latestSeqs.has(Number(ev.seq))) continue;
        const prior = object(ev.payload);
        historicalAttempts++;
        caseFiles.push({ id: `history-event-${Number(ev.seq)}`, title: `Historical behavioural repair attempt at event ${Number(ev.seq)}`,
          category: 'historical', verdict: mapVerdictStatus(String(prior.decision)), reason: String(prior.reason), headSha: null,
          baselineSha: pins.baselineSha, seeded: events.some(e => e.kind === 'benchmark.seeded'),
          evidenceChain: [{ stage: 'Historical record', status: String(prior.decision), detail: `Event ${Number(ev.seq)} (m3.repair-verdict)` }],
          evidenceIds: [`event:${Number(ev.seq)}`], pendingDependencies: [], safeLinks: [],
          nextAction: 'Retained for audit history only; excluded from current candidate counts.' });
      }
    }

    const queueItems: Omit<HumanReviewItem, 'rank'>[] = [];
    if (opsUnresolved > 0) {
      queueItems.push({
        priority: 1,
        category: 'safety-blocker',
        id: 'blocker-unresolved-ops',
        title: 'Unresolved owned operations require reconciliation',
        reason: `${opsUnresolved} of ${opsTotal} recorded operations lack a terminal result.`,
        evidenceIds: [`ledger-seq:${m.seq}`],
        nextAction: 'Reconcile unresolved operations before dispatching any new work.',
        safeLink: null,
      });
    }
    if (verdict && verdict.reason === 'provider-attempt-budget-exceeded') {
      queueItems.push({
        priority: 1,
        category: 'safety-blocker',
        id: 'blocker-provider-budget',
        title: 'Provider attempt overrun recorded',
        reason: 'Reported provider attempts exceeded the conservative reservation.',
        evidenceIds: [`event:${verdict.event}`],
        nextAction: primaryAction,
        safeLink: null,
      });
    }
    if (verdict?.decision === 'verified' && verdict.headSha) {
      queueItems.push({
        priority: 2,
        category: 'verified-draft',
        id: `review-${verdict.headSha.slice(0, 12)}`,
        title: `Review verified candidate ${verdict.headSha.slice(0, 12)}`,
        reason: 'All mandatory local and exact-revision checks passed. Draft only; human merges.',
        evidenceIds: [`event:${verdict.event}`, ...(baseline ? [`baseline:${baseline.evidenceSha256}`] : [])],
        nextAction: primaryAction,
        safeLink: null,
      });
    } else if (verdict) {
      queueItems.push({
        priority: 3,
        category: 'blocked-investigation',
        id: `investigate-event-${verdict.event}`,
        title: verdict.decision === 'rejected' ? 'Review rejected candidate evidence' : 'Blocked investigation awaits dependency recovery',
        reason: verdict.reason,
        evidenceIds: [
          `event:${verdict.event}`,
          ...(diagnostic ? [`provider-log:${diagnostic.sourceLogSha256}`] : []),
          ...(baseline ? [`baseline:${baseline.evidenceSha256}`] : []),
        ],
        nextAction: primaryAction,
        safeLink: null,
      });
    } else if (!hasBehavioral) {
      queueItems.push({
        priority: 3,
        category: 'blocked-investigation',
        id: 'investigate-pending',
        title: 'Mission has no terminal verdict yet',
        reason: `Ledger state ${String(m.state)} at event ${Number(m.seq)}.`,
        evidenceIds: [`ledger-seq:${Number(m.seq)}`],
        nextAction: primaryAction,
        safeLink: null,
      });
    }
    if (hasBehavioral) for (const item of behavioralOutcomes) {
      const gate = item.gateEvent?.p;
      queueItems.push(item.status === 'accepted' ? { priority: 2, category: 'verified-draft', id: `behavioral-review-${String(item.p.findingId)}`,
        title: `Review verified draft PR #${String(gate?.pullRequest)}`,
        reason: 'All local Judge checks and the exact-candidate Sonar gate passed. Draft only; human merges.',
        evidenceIds: [`event:${Number(item.ev.seq)}`, `event:${Number(item.gateEvent!.ev.seq)}`],
        nextAction: 'Review the draft pull request; a human decides; never auto-merge.', safeLink: null }
        : { priority: 3, category: 'blocked-investigation', id: `behavioral-investigate-${String(item.p.findingId)}`,
          title: 'Behavioural repair requires investigation', reason: item.gateEvent ? String(gate?.reason) : 'remote-gate-not-run',
          evidenceIds: [`event:${Number(item.ev.seq)}`], nextAction: item.gateEvent ? 'Review the failed gate evidence.' : 'Run the exact-candidate remote gate (separate authorization).', safeLink: null });
    }
    queueItems.sort((a, b) => a.priority - b.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const humanReviewQueue: HumanReviewItem[] = queueItems.map((item, idx) => ({ rank: idx + 1, ...item }));

    const exploredScope: string[] = [];
    const unexploredScope: string[] = [];
    if (baseline) exploredScope.push(`Pinned baseline Docker suite (${baseline.passed} passed, ${baseline.failed} failed, ${baseline.skipped} skipped)`);
    else unexploredScope.push('Baseline Docker test execution');
    if (scout) exploredScope.push(`Scoped Sonar MCP admission (event ${scout.event})`);
    else unexploredScope.push('Scoped Sonar MCP issue admission');
    if (hasBehavioral) {
      // Behavioural Judge evidence is projected below; suppress the unrelated M2 repair placeholders.
    } else {
      if (candidate) exploredScope.push(`Candidate sealing (${candidate.sha})`);
      else unexploredScope.push('Candidate repair and sealing');
      if (local) exploredScope.push(`Candidate local checks and challenge (${local.challenge})`);
      else unexploredScope.push('Candidate static check, Docker regression, and independent challenge');
    }
    if (hasBehavioral) {
      const latestRepair = behavioralOutcomes.at(-1)!;
      const checks = latestRepair.p.checks && typeof latestRepair.p.checks === 'object' ? latestRepair.p.checks as Record<string, unknown> : {};
      const reg = checks.regression && typeof checks.regression === 'object' ? checks.regression as Record<string, unknown> : {};
      const chal = checks.challenge && typeof checks.challenge === 'object' ? checks.challenge as Record<string, unknown> : {};
      exploredScope.push(`Behavioural repair: local Judge (regression ${String(reg.held ?? 0)}/${String(reg.total ?? 0)}, challenge ${String(chal.held ?? 0)}/${String(chal.total ?? 0)})`);
      const gate = latestRepair.gateEvent?.p;
      if (gate) exploredScope.push(`Exact candidate SHA Sonar quality gate and draft PR #${String(gate.pullRequest)}`);
      else unexploredScope.push('Exact candidate SHA Sonar quality gate and draft PR');
    } else if (verdict?.decision === 'verified') exploredScope.push('Exact candidate SHA Sonar quality gate');
    else unexploredScope.push('Exact candidate SHA Sonar quality gate and draft PR');

    if (events.some(event => event.kind === 'g2.adaptive-configured')) {
      const g2Events = events.filter(event => String(event.kind).startsWith('g2.'));
      const payloads = (kind: string) => g2Events.filter(event => event.kind === kind).map(event => object(event.payload));
      const runs = new Set(payloads('g2.experiment-run')
        .filter(payload => Number.isSafeInteger(payload.batch) && typeof payload.experimentId === 'string')
        .map(payload => `${String(payload.batch)}\\u0000${payload.experimentId}`));
      const novelty = payloads('g2.novelty');
      const stop = payloads('g2.stopped').at(-1);
      const reason = typeof stop?.reason === 'string' && /^[a-z-]{1,40}$/u.test(stop.reason) ? stop.reason : 'unknown';
      exploredScope.push(`Adaptive G2 investigation: ${payloads('g2.batch-completed').length} batches, ${novelty.length} proposals, ${runs.size} novel experiments executed, ${novelty.filter(payload => payload.verdict === 'exact-duplicate' || payload.verdict === 'behavioural-duplicate').length} duplicates not executed, ${payloads('g2.finding').filter(payload => payload.classification === 'confirmed-defect').length} Judge-confirmed`);
      unexploredScope.push(stop ? `Adaptive G2 stopped: ${reason}` : 'Adaptive G2 stage did not record a stop');
    }

    const limitations = [
      'No claim that the target repository is free of defects.',
      'Accepted for human review never means merged; auto-merge is prohibited.',
      'Actual incremental cash spend is unknown when provider billing is not reported.',
      'Continuous activity is never inferred between recorded ledger events.',
    ...(nightWatch ? ['Night Watch operational time can include evidenced scheduled waiting and does not establish official qualification.'] : []),
      'Hashes detect accidental inconsistency only, not host-administrator tampering.',
    ];
    if (hasBehavioral && events.some(e => e.kind === 'benchmark.seeded')) {
      const seededEvent = events.find(e => e.kind === 'benchmark.seeded')!;
      const seeded = object(seededEvent.payload);
      limitations.push(`Planted behavioural defect (seeded benchmark ${String(seeded.benchmark)}): not an upstream discovery.`);
    }
    if (hasBehavioral && behavioralOutcomes.some(x => x.p.candidateTree === baselineManifests[pins.baselineSha])) {
      limitations.push('The repair candidate is byte-identical to the pinned pre-seed baseline (the exact reversal of the planted defect); the model may recall upstream source, so this is not evidence of novel repair ability.');
    }
    if (baseline && baseline.skipped > 0) {
      limitations.push(`Baseline suite skipped ${baseline.skipped} tests; skip reasons require separate audit.`);
    }
    if (unknownReserved > 0) {
      limitations.push(`${unknownReserved} provider request reservation(s) have unknown actual provider usage and remain conservatively counted.`);
    }
    if (events.some(event => event.kind === 'g2.adaptive-configured')) {
      limitations.push('G2 experiments are AI-generated tests; a confirmed G2 finding rests on an independent model Judge and cited repository evidence, and is never repair-eligible.');
      limitations.push('G2 duplicate detection compares exact digests and a heuristic normalised identity; it does not establish semantic equivalence.');
    }

    const recoveryNote = opsUnresolved > 0
      ? `Last durable checkpoint is event ${Number(m.seq)} (${String(m.state)}). Reconcile ${opsUnresolved} unresolved operation(s) before resuming.`
      : `Last durable checkpoint is event ${Number(m.seq)} (${String(m.state)}). Zero unresolved operations. Do not replay non-idempotent inference attempts without fresh authorization.`;

    const snapshot: MorningVerdictSnapshot = {
      schemaVersion: 1,
      missionId,
      configSha256: String(pins.configSha256),
      deadlineUtc: String(pins.deadlineUtc),
      baselineSha: String(pins.baselineSha),
      ledgerState: String(m.state),
      eventCutoff: Number(m.seq),
      baseline,
      scout,
      verdict,
      candidate,
      local,
      operations: { total: opsTotal, unresolved: opsUnresolved },
      inference: { counted, reported, unknownReserved, actualCashInr: null },
      costBreakdown: {
        countedRequests: counted,
        reportedRequests: reported,
        unknownReservedRequests: unknownReserved,
        inputTokens: inference.inputTokens === null ? null : Number(inference.inputTokens),
        cachedInputTokens: inference.cachedInputTokens === null ? null : Number(inference.cachedInputTokens),
        outputTokens: inference.outputTokens === null ? null : Number(inference.outputTokens),
        actualCashInr: null,
        subscriptionEstimateUsdMicros: null,
      },
      timing: {
        startUtc,
        endUtc,
        wallElapsedMs,
        timezone: 'UTC',
        plannedMaxMs: PLANNED_MAX_MS,
        activeTimeMeasured: false,
        unattendedIntervalMeasured: finish?.unattended != null,
      },
      counts: { accepted, rejected, blocked, verifiedFindings, historicalAttempts },
      terminalStatus: deriveTerminalStatus(String(m.state), verdict),
      caseFiles,
      degradedPeriods,
      humanReviewQueue,
      scopeAndLimits: { exploredScope, unexploredScope, limitations },
      recovery: {
        lastCheckpointSeq: Number(m.seq),
        ledgerState: String(m.state),
        unresolvedOperations: opsUnresolved,
        instructions: recoveryNote,
        evidence: recoveryEvidence,
      },
      timeline,
      timelineOmitted,
      eventKindCounts,
      discovery: { recorded, adjudicated, outcomes, legacyRejected },
      red,
      finish,
      ...(diagnostic ? { providerDiagnostic: diagnostic } : {}),
      ...(nightWatch ? { nightWatch } : {}),
    };
    return snapshot;
  } finally {
    db.close();
  }
}

function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return 'unknown';
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function verdictBadgeClass(status: string): string {
  if (status === 'accepted' || status === 'completed' || status === 'pass') return 'badge-accepted';
  if (status === 'rejected' || status === 'failed' || status === 'fail') return 'badge-rejected';
  if (status === 'blocked' || status === 'partial' || status === 'degraded') return 'badge-blocked';
  return 'badge-unknown';
}

function renderSafeLink(label: string, href: string): string {
  const safe = safeHref(href);
  if (!safe) return `<span class="muted">${escapeHtml(label)} (invalid link suppressed)</span>`;
  const isRemote = safe.startsWith('https://');
  return `<a href="${escapeHtml(safe)}"${isRemote ? ' rel="noopener noreferrer"' : ''}>${escapeHtml(label)}</a>`;
}

/** Generate a minimal honest failure handover when the ledger is missing or unreadable (F15). */
export function renderMissingLedgerHandover(missionId: string, reason: string): MorningVerdictArtifacts {
  const safeMission = redactReportText(missionId, 128);
  const safeReason = redactReportText(reason, 256);
  const payload = {
    schemaVersion: 1,
    missionId: safeMission,
    terminalStatus: 'failed' as const,
    ledgerAvailable: false,
    reason: safeReason,
    metrics: null,
    actualCashInr: null,
    recoveryInstructions: 'Verify ledger path, permissions, and SQLite integrity before attempting recovery. Do not fabricate metrics or verdicts.',
  };
  const markdown = [
    '# The Morning Verdict — Minimal Failure Handover',
    '',
    `- Mission: ${escapeHtml(safeMission)}`,
    '- Status: FAILED (ledger unavailable — no invented metrics)',
    `- Reason: ${escapeHtml(safeReason)}`,
    '- Actual incremental cash cost: unknown',
    `- Recovery: ${payload.recoveryInstructions}`,
    '',
  ].join('\n');
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>The Morning Verdict — Failure Handover</title>` +
    `<style>:root{color-scheme:dark;background:#0B1220;color:#E2E8F0;font:1rem/1.55 system-ui,sans-serif}` +
    `body{margin:0 auto;max-width:68rem;padding:1rem;overflow-wrap:anywhere}` +
    `h1{color:#E8BA83}.card{background:#172131;border:1px solid #2A3950;border-radius:.75rem;padding:1rem;margin:1rem 0}` +
    `.badge-rejected{color:#FCA5A5;font-weight:700}:focus-visible{outline:2px solid #E8BA83}` +
    `@media print{:root{background:#fff;color:#000}h1,.badge-rejected{color:#000}.card{background:#fff;border-color:#999}}</style></head>` +
    `<body><main><h1>The Morning Verdict — Minimal Failure Handover</h1>` +
    `<section class="card"><p><span class="badge-rejected">FAILED — LEDGER UNAVAILABLE</span></p>` +
    `<p>Mission: <strong>${escapeHtml(safeMission)}</strong></p>` +
    `<p>Reason: ${escapeHtml(safeReason)}</p>` +
    `<p>Metrics and cash cost: <strong>unknown</strong> (no fabricated data).</p>` +
    `<p>Recovery: ${escapeHtml(payload.recoveryInstructions)}</p></section></main></body></html>\n`;
  const socialDigest = `# Mission Update (Redacted, Draft — Human Approval Required)\n\n` +
    `- Status: Failed (ledger unavailable)\n- No verified findings or metrics claimed.\n- Requires human review before sharing.\n`;
  return { json: JSON.stringify(payload, null, 2) + '\n', markdown, html, socialDigest };
}

function obligationExplanation(code: string): string {
  if (code.startsWith('observation-incomplete:')) return 'The experiment did not produce an admissible complete observation.';
  if (code.startsWith('experiment-undisposed:')) return 'The accepted experiment lacks a durable disposition.';
  if (code.startsWith('batch-incomplete:')) return 'The adaptive batch has no durable completion.';
  if (code.startsWith('unresolved:')) return 'An external operation still needs reconciliation.';
  if (code === 'g2-not-stopped') return 'Adaptive investigation did not record a stop.';
  if (code === 'g2-stopped-uncertain') return 'Adaptive investigation stopped with unresolved inference evidence.';
  return 'Review the matching durable evidence before retrying.';
}

export function missionFinishLines(snapshot: MorningVerdictSnapshot): readonly string[] {
  const { finish } = snapshot;
  if (!finish) return ['Mission finalization has not been recorded.'];
  const obligations = finish.unmetObligations;
  return [
    `Mission terminal state ${finish.terminalState} at event ${finish.event}.`,
    `Scheduler stop reason ${finish.deferReason ?? finish.finalizeReason ?? 'not recorded'}.`,
    ...(finish.finalizeReason && finish.deferReason ? [`Finalization reason ${finish.finalizeReason}.`] : []),
    `Investigation stop reason ${finish.investigationStopReason ?? 'not recorded'}.`,
    `Monitoring stop reason ${finish.monitoringStopReason ?? 'not recorded'}.`,
    ...(obligations?.length ? obligations.map(code => `Outstanding obligation ${code}. ${obligationExplanation(code)}`) :
      ['No outstanding obligations were recorded in the finalization event.']),
  ];
}

export function missionRecoveryLine(snapshot: MorningVerdictSnapshot): string {
  const evidence = snapshot.recovery.evidence;
  if (!evidence) return 'Recovery evidence was not recorded.';
  const status = evidence.status === 'successful' ? 'successful' :
    evidence.status === 'attempted' ? 'attempted, with success unverified' : 'not exercised';
  return `Recovery ${status}. Recovery support ${evidence.supported ? 'recorded' : 'unverified'}. Host suspension ${evidence.hostSuspensionRecorded ? 'recorded' : 'not established by the ledger'}.`;
}

export function renderMissionOutcome(snapshot: MorningVerdictSnapshot): string {
  return [...missionFinishLines(snapshot), missionRecoveryLine(snapshot)]
    .map(line => '<p>' + escapeHtml(line) + '</p>').join('');
}

export function nightWatchLines(snapshot: MorningVerdictSnapshot): readonly string[] {
  const watch = snapshot.nightWatch;
  if (!watch) return [];
  const durations = [
    ['Wall elapsed', watch.totalWallMs], ['Longest operational interval', watch.longestOperationalMs],
    ['Active investigation', watch.activeInvestigationMs], ['Active monitoring', watch.activeMonitoringMs],
    ['Scheduled waiting', watch.scheduledWaitingMs], ['Ledger finalization', watch.finalizationMs],
  ] as const;
  return [
    'Investigation closed at ' + watch.startedUtc + (watch.investigationStopReason ? ' (' + watch.investigationStopReason + ').' : '.'),
    'Approved watch targets: ' + [
      ...(watch.upstreamBranch ? ['PyTransitions upstream ' + watch.upstreamBranch] : []),
      ...(watch.sonarBranch ? ['Sonar fork analysis on ' + watch.sonarBranch + ' for baseline ' + snapshot.baselineSha] : []),
    ].join('; ') + '. Check interval ' + formatDuration(watch.intervalMs) + '.',
    ...durations.map(([label, value]) => label + ': ' + (value === null ? 'unmeasured' : formatDuration(value)) + '.'),
    'Completed checks ' + watch.completedChecks + '. Changed ' + watch.changedObservations + ', unchanged ' + watch.unchangedObservations +
      ', missed ' + watch.missedChecks + ', provider failures ' + watch.providerFailures + ', human interventions ' + watch.humanInterventions + '.',
    ...watch.gaps.map(gap => gap.occurredUtc + ' · continuity gap (' + (gap.reason ?? 'unexplained') + ').'),
    ...watch.observations.map(row => row.observedUtc + ' · check ' + row.slot + ' · ' +
      [...row.facts.map(fact => fact.lane + ' ' + fact.status + (
        fact.lane === 'github' ? ' ' + (fact.previousHeadSha && fact.status === 'changed' ? fact.previousHeadSha + ' → ' : '') + fact.headSha :
          ' ' + fact.analysisId + ', gate ' + fact.gate
      )), ...row.failures.map(failure => failure.lane + ' ' + failure.reason)].join(', ')),
    ...(watch.endedUtc ? ['Monitoring stopped at ' + watch.endedUtc + ' (' + (watch.stopReason ?? 'reason not recorded') + ').'] : []),
  ];
}

export function renderNightWatch(snapshot: MorningVerdictSnapshot): string {
  if (!snapshot.nightWatch) return '';
  return '<section class="card" aria-label="Night Watch"><h2>Night Watch</h2>' +
    nightWatchLines(snapshot).map(line => '<p>' + escapeHtml(line) + '</p>').join('') + '</section>';
}

export function verdictNextAction(snapshot: MorningVerdictSnapshot): string {
  if (snapshot.recovery.unresolvedOperations > 0) return snapshot.recovery.instructions;
  if (snapshot.finish?.unmetObligations?.length) return 'Review the outstanding obligations and preserve their evidence before authorizing any retry.';
  if (snapshot.nightWatch?.changedObservations) return 'Review changed monitoring evidence. Any new investigation requires its own approved baseline.';
  return snapshot.humanReviewQueue[0]?.nextAction ?? snapshot.recovery.instructions;
}

/** Render the same immutable factual snapshot in JSON, Markdown, self-contained HTML, and redacted social digest. */
export function renderMorningVerdict(
  snapshot: MorningVerdictSnapshot,
  options?: RenderMorningVerdictOptions,
): MorningVerdictArtifacts {
  const {
    baseline, scout, verdict, candidate, local, inference, operations,
    timing, counts, caseFiles, degradedPeriods, humanReviewQueue, scopeAndLimits, recovery,
  } = snapshot;
  const diag = snapshot.providerDiagnostic;
  const hasBehavioral = caseFiles.some(item => item.id.startsWith('behavioural-repair-'));
  const behavioralSummary = caseFiles.filter(item => item.id.startsWith('behavioural-repair-')).map(item =>
    `${item.verdict}${item.reason === 'exact-candidate-gate-passed' ? ' (exact-candidate gate passed)' : item.verdict === 'blocked' ? ` (${item.reason})` : ''}`).join(', ');
  const repoLabel = redactReportText(options?.repository ?? 'not-recorded-in-ledger', 160);
  const topAction = verdictNextAction(snapshot);
  const durationLabel = formatDuration(timing.wallElapsedMs);
  const { discovery, red, finish } = snapshot;
  const o = discovery.outcomes;
  const discoveryLine = `Discovery adjudications: ${discovery.adjudicated}. Confirmed defects: ${o.confirmed}. ` +
    `Suspected (unstable across runs): ${o.suspected}. Rejected hypotheses (approved invariant held): ${o['hypothesis-rejected']}. ` +
    `Ambiguous (no authoritative oracle): ${o.ambiguity}. Infrastructure failures (prove nothing): ${o.infrastructure}. ` +
    `Duplicates: ${o.duplicate}.` +
    (discovery.legacyRejected ? ` Rejected before outcomes were recorded (hypothesis or infrastructure, not separable): ${discovery.legacyRejected}.` : '');
  const submitted = red.rounds.filter(round => round.outcome === 'submitted');
  const stopped = red.rounds.filter(round => round.outcome === 'stopped');
  const failedOrBlocked = red.rounds.filter(round => round.outcome === 'dispatch-failed' || round.outcome === 'blocked');
  const redLine = red.allocation === null && red.rounds.length === 0 ? 'Autonomous Red rounds: none recorded.' :
    `Autonomous Red rounds: ${red.rounds.filter(round => round.role === 'white-red').length} White Red and ` +
    `${red.rounds.filter(round => round.role === 'black-red').length} Black Red rounds recorded ` +
    `(${submitted.length} submitted, ${stopped.length} stopped, ${failedOrBlocked.length} failed or blocked); ` +
    `${submitted.reduce((total, round) => total + round.accepted, 0)} hypotheses accepted.` +
    (red.allocation ? ` Budget: ${red.allocation.roundsPerRole} rounds per role of ${red.allocation.roundsRequested} requested, ` +
      `request limit ${red.allocation.requestLimit} with ${red.allocation.repairReserve} reserved for repair.` : '') +
    (red.allocation?.skippedReason ? ` Red skipped: ${red.allocation.skippedReason}.` : '');
  const unattended = finish?.unattended ?? null;
  const unattendedLine = unattended
    ? `Unattended interval (longest continuous, measured from heartbeats and useful activity): ${formatDuration(unattended.longestContinuousMs)}` +
      `${unattended.startUtc ? ` from ${unattended.startUtc} to ${unattended.endUtc}` : ''}, ${unattended.usefulActivityCount} useful activities. ` +
      (unattended.qualifiesSixHours
        ? `Meets the recorded internal six-hour interval criterion${unattended.reachesSevenHourTarget ? ' and reaches the seven-hour target' : ''}.`
        : `Below the recorded internal interval criterion (${unattended.disqualificationReason ?? 'not qualified'}).`)
    : 'Unattended interval: not measured (no finalization record).';
  const finishLines = missionFinishLines(snapshot);
  const recoveryLine = missionRecoveryLine(snapshot);
  const safeArtifactLinks = (options?.artifactLinks ?? [])
    .map(link => ({ label: redactReportText(link.label, 128), href: safeHref(link.href) }))
    .filter((link): link is { label: string; href: string } => link.href !== null);

  const facts: string[] = [
    `Mission ${snapshot.missionId}. Terminal status: ${snapshot.terminalStatus.toUpperCase()}. Ledger state ${snapshot.ledgerState}, event ${snapshot.eventCutoff}.`,
    `Repository: ${repoLabel}. Baseline SHA: ${snapshot.baselineSha}.`,
    `Repair candidates (latest verdict): accepted=${counts.accepted}, rejected=${counts.rejected}, blocked=${counts.blocked}. Verified repairs: ${counts.verifiedFindings}. Historical attempts (separate): ${counts.historicalAttempts}.`,
    discoveryLine,
    redLine,
    'Accepted for human review does not mean merged. Auto-merge is prohibited.',
    `Timing (UTC): start=${timing.startUtc ?? 'unknown'}, end=${timing.endUtc ?? 'unknown'}, wall elapsed=${durationLabel} (active time not separately measured; planned max 7h).`,
    unattendedLine,
    ...finishLines,
    recoveryLine,
    ...nightWatchLines(snapshot),
    verdict ? `Latest verdict: ${verdict.decision} (${verdict.reason}), candidate ${verdict.headSha ?? 'unavailable'}.` : (hasBehavioral ? `Behavioural repair verdict: ${behavioralSummary}.` : 'Verdict pending.'),
    ...(candidate?.sealed && candidate.generator === 'tirion' ? ['Tirion generated the candidate and the broker sealed it locally.'] : []),
    baseline ? `Baseline Docker: ${baseline.passed} passed, ${baseline.failed} failed, ${baseline.skipped} skipped. Proof ${baseline.evidenceSha256}.` :
      'Baseline Docker evidence unavailable.',
    ...(scout ? [`Scoped Scout admitted at event ${scout.event}. Evidence ${scout.evidenceSha256}.`] : []),
    ...(diag ? [`Provider diagnostic: session ${diag.sessionId}, ${diag.provider} ${diag.providerStatus} (${diag.providerReason}), usage reported=${diag.providerUsageReported}, source log SHA-256 ${diag.sourceLogSha256}.`] : []),
    ...(local ? [
      `Candidate scope ${local.scope ? 'passed' : 'failed'} and integrity ${local.integrity ? 'passed' : 'failed'}.`,
      `Candidate static checks: ${local.candidateRule.join(', ')}.`,
      local.challengeReceipt
        ? `Independent challenge completed at event ${local.challengeReceipt.event} and returned ${local.challenge}.`
        : `Independent challenge: ${local.challenge}.`,
      `Candidate Docker regression: ${local.candidateRegression.status}, ${local.candidateRegression.passed ?? 'unknown'} passed, ${local.candidateRegression.skips} skipped.`,
    ] : []),
    `Provider attempts: ${inference.counted} counted, ${inference.reported} reported, ${inference.unknownReserved} reserved with unknown usage.`,
    `Actual incremental cash cost: unknown. Subscription-covered estimate: unknown. Owned operations unresolved: ${operations.unresolved} of ${operations.total}.`,
    `Top human action: ${topAction}`,
  ];

  const timelineLines = snapshot.timeline.map(event => `${event.timeUtc} · #${event.seq} · ${event.kind}`);
  if (snapshot.timelineOmitted) {
    timelineLines.splice(TIMELINE_HEAD, 0, `… ${snapshot.timelineOmitted} key events omitted here; the ledger holds them all …`);
  }
  const heartbeats = snapshot.eventKindCounts.find(entry => entry.kind === 'mission.heartbeat')?.count ?? 0;
  const timelineNote = `Heartbeats are counted, not listed (${heartbeats}). Event counts by kind: ` +
    snapshot.eventKindCounts.slice(0, 12).map(entry => `${entry.kind}=${entry.count}`).join(', ') +
    (snapshot.eventKindCounts.length > 12 ? `, and ${snapshot.eventKindCounts.length - 12} more kinds` : '') + '.';
  const caseMarkdown = caseFiles.map(cf => {
    const lines = [
      `### ${escapeHtml(cf.title)} [${cf.category.toUpperCase()} · ${cf.verdict.toUpperCase()}]`,
      `- ID: ${escapeHtml(cf.id)}`,
      `- Reason: ${escapeHtml(cf.reason)}`,
      `- Baseline SHA: ${escapeHtml(cf.baselineSha)}`,
      `- Candidate SHA: ${escapeHtml(cf.headSha ?? 'unavailable')}`,
      `- Seeded finding: ${cf.seeded ? 'yes (disclosed benchmark seed)' : 'no'}`,
      `- Evidence IDs: ${cf.evidenceIds.length ? cf.evidenceIds.map(escapeHtml).join(', ') : 'none'}`,
      ...(cf.pendingDependencies.length ? [`- Pending dependencies: ${cf.pendingDependencies.map(escapeHtml).join('; ')}`] : []),
      `- Next action: ${escapeHtml(cf.nextAction)}`,
    ];
    return lines.join('\n');
  });

  const queueMarkdown = humanReviewQueue.map(item =>
    `${item.rank}. [P${item.priority} ${item.category}] ${escapeHtml(item.title)} — ${escapeHtml(item.reason)} | Next: ${escapeHtml(item.nextAction)}`);

  const redRoundLines = red.rounds.length ? red.rounds.map(round =>
    `- ${escapeHtml(round.role)} round ${round.round}: ${escapeHtml(round.outcome)}, accepted ${round.accepted}` +
    (round.rejectedInvalid === null ? ''
      : `, rejected invalid/trivial/duplicate ${round.rejectedInvalid}/${round.rejectedTrivial}/${round.rejectedDuplicate}`) +
    (round.reason ? ` (${escapeHtml(round.reason)})` : '')) : ['- None recorded.'];
  const markdown = [
    '# The Morning Verdict',
    ...(options?.reportMode === 'fixture' ? ['', '> **FIXTURE REPORT** — Deterministic test fixture, not live mission evidence.'] : []),
    ...(options?.generatedAtUtc ? ['', `Snapshot generated (UTC): ${escapeHtml(options.generatedAtUtc)}`] : []),
    '',
    ...facts.map(line => `- ${escapeHtml(line)}`),
    '',
    '## Case files',
    '',
    ...(caseMarkdown.length ? caseMarkdown : ['- No case files recorded.']),
    '',
    '## Human review queue',
    '',
    ...(queueMarkdown.length ? queueMarkdown : ['- Queue empty.']),
    '',
    '## Red rounds',
    '',
    ...redRoundLines,
    '',
    '## Degraded periods',
    '',
    ...(degradedPeriods.length
      ? degradedPeriods.map(d => `- ${escapeHtml(d.timeUtc)} · #${d.seq} · ${escapeHtml(d.kind)} (${escapeHtml(d.reason)})`)
      : ['- None recorded in ledger events.']),
    '',
    '## Scope and limitations',
    '',
    ...scopeAndLimits.exploredScope.map(s => `- Explored: ${escapeHtml(s)}`),
    ...scopeAndLimits.unexploredScope.map(s => `- Unexplored: ${escapeHtml(s)}`),
    ...scopeAndLimits.limitations.map(s => `- Limit: ${escapeHtml(s)}`),
    '',
    '## Recovery handover',
    '',
    `- ${escapeHtml(recovery.instructions)}`,
    '',
    '## Ledger events (UTC)',
    '',
    escapeHtml(timelineNote),
    '',
    ...timelineLines.map(line => `- ${escapeHtml(line)}`),
    '',
  ].join('\n');

  const socialDigest = [
    '# ARIMA Mission Digest (Redacted — Human Approval Required)',
    '',
    options?.reportMode === 'fixture'
      ? 'Status: **Fixture / Test Only** (not live mission evidence).'
      : `Status: **${snapshot.terminalStatus.toUpperCase()}** (partial/blocked outcomes reported honestly).`,
    `- Accepted candidates for human review: ${counts.accepted} (never auto-merged)`,
    `- Rejected candidates: ${counts.rejected}`,
    `- Blocked candidates: ${counts.blocked}`,
    `- Verified repairs: ${counts.verifiedFindings}`,
    `- Confirmed defects: ${discovery.outcomes.confirmed}; rejected hypotheses: ${discovery.outcomes['hypothesis-rejected']}; infrastructure failures: ${discovery.outcomes.infrastructure}`,
    `- Provider attempts counted: ${inference.counted} (${inference.unknownReserved} unknown reserved)`,
    '- Actual incremental cash cost: unknown (default ceiling INR 0)',
    `- Wall elapsed (UTC ledger span): ${durationLabel}`,
    `- Next action: ${redactReportText(topAction, 240)}`,
    '',
    '_Do not publish without explicit human review and approval._',
    '',
  ].join('\n');

  const caseHtml = caseFiles.length
    ? caseFiles.map(cf => `<details class="case"${cf.category === 'current' ? ' open' : ''}>` +
        `<summary><span class="badge ${verdictBadgeClass(cf.verdict)}">${escapeHtml(cf.verdict.toUpperCase())}</span> ` +
        `<span class="tag">${escapeHtml(cf.category)}</span> ${escapeHtml(cf.title)}</summary>` +
        `<div class="case-body"><dl>` +
        `<dt>Case ID</dt><dd><code>${escapeHtml(cf.id)}</code></dd>` +
        `<dt>Reason</dt><dd>${escapeHtml(cf.reason)}</dd>` +
        `<dt>Baseline SHA</dt><dd><code>${escapeHtml(cf.baselineSha)}</code></dd>` +
        `<dt>Candidate SHA</dt><dd><code>${escapeHtml(cf.headSha ?? 'unavailable')}</code></dd>` +
        `<dt>Seeded</dt><dd>${cf.seeded ? 'Yes (disclosed seed)' : 'No'}</dd>` +
        `<dt>Evidence IDs</dt><dd>${cf.evidenceIds.length ? cf.evidenceIds.map(id => `<code>${escapeHtml(id)}</code>`).join(' ') : 'none'}</dd>` +
        `</dl>` +
        `<h3>Evidence chain</h3><ol class="chain">` +
        cf.evidenceChain.map(step => `<li><span class="badge ${verdictBadgeClass(step.status)}">${escapeHtml(step.status.toUpperCase())}</span> <strong>${escapeHtml(step.stage)}:</strong> ${escapeHtml(step.detail)}</li>`).join('') +
        `</ol>` +
        (cf.pendingDependencies.length ? `<h3>Pending dependencies</h3><ul>${cf.pendingDependencies.map(p => `<li>${escapeHtml(p)}</li>`).join('')}</ul>` : '') +
        `<p><strong>Next action:</strong> ${escapeHtml(cf.nextAction)}</p></div></details>`).join('')
    : '<p class="muted">No case files recorded.</p>';

  const queueHtml = humanReviewQueue.length
    ? `<ol class="queue">${humanReviewQueue.map(item =>
        `<li><span class="badge ${item.priority === 1 ? 'badge-rejected' : item.priority === 2 ? 'badge-accepted' : 'badge-blocked'}">` +
        `P${item.priority} ${escapeHtml(item.category)}</span> <strong>${escapeHtml(item.title)}</strong>` +
        `<p>${escapeHtml(item.reason)}</p>` +
        `<p class="muted">Evidence: ${item.evidenceIds.map(id => `<code>${escapeHtml(id)}</code>`).join(' ')}</p>` +
        `<p><strong>Next action:</strong> ${escapeHtml(item.nextAction)}</p></li>`).join('')}</ol>`
    : '<p class="muted">Queue empty.</p>';

  const degradedHtml = degradedPeriods.length
    ? `<ul>${degradedPeriods.map(d => `<li><code>${escapeHtml(d.timeUtc)}</code> · #${d.seq} · <strong>${escapeHtml(d.kind)}</strong> — ${escapeHtml(d.reason)}</li>`).join('')}</ul>`
    : '<p class="muted">No degraded intervals recorded in ledger events.</p>';

  const linksHtml = safeArtifactLinks.length
    ? `<section class="card" id="artifacts"><h2>Referenced artifacts</h2><ul>${safeArtifactLinks.map(l => `<li>${renderSafeLink(l.label, l.href)}</li>`).join('')}</ul></section>`
    : '';

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>The Morning Verdict — ${escapeHtml(snapshot.missionId)}</title>
<style>
:root{color-scheme:dark;--bg:#0B1220;--surface:#172131;--border:#2A3950;--sunrise:#E8BA83;--text:#E2E8F0;--muted:#94A3B8;--accepted:#86EFAC;--rejected:#FCA5A5;--blocked:#FBBF24;--unknown:#94A3B8}
*{box-sizing:border-box}
html,body{margin:0;padding:0;background:var(--bg);color:var(--text);font:1rem/1.55 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;overflow-wrap:anywhere}
body{max-width:72rem;margin:0 auto;padding:1rem}
a{color:var(--sunrise)}
:focus-visible{outline:2px solid var(--sunrise);outline-offset:2px}
nav{display:flex;flex-wrap:wrap;gap:.75rem;margin-bottom:1rem;font-size:.9rem}
.hero{background:linear-gradient(135deg,#0B1220 0%,#172131 68%,#3B2B1E 100%);border:1px solid var(--border);border-radius:.75rem;padding:1.25rem;margin-bottom:1rem}
h1{margin:.25rem 0;color:var(--sunrise);font-size:1.75rem}
h2{margin:0 0 .75rem;color:var(--sunrise);font-size:1.2rem}
h3{margin:.75rem 0 .4rem;font-size:1rem}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(9.5rem,1fr));gap:.65rem;margin:1rem 0}
.kpi{min-width:0;background:rgba(11,18,32,.72);border:1px solid var(--border);border-radius:.5rem;padding:.65rem}
.kpi .label{font-size:.75rem;color:var(--muted);text-transform:uppercase;letter-spacing:.04em}
.kpi .val{font-size:1.15rem;font-weight:700;margin-top:.15rem}
.card{background:var(--surface);border:1px solid var(--border);border-radius:.75rem;padding:1rem;margin-bottom:1rem}
.badge{display:inline-block;padding:.1rem .45rem;border-radius:.35rem;font-size:.75rem;font-weight:700;border:1px solid currentColor;letter-spacing:.03em;margin-right:.35rem}
.badge-accepted{color:var(--accepted)}
.badge-rejected{color:var(--rejected)}
.badge-blocked{color:var(--blocked)}
.badge-unknown{color:var(--unknown)}
.tag{display:inline-block;font-size:.72rem;color:var(--muted);margin-right:.35rem;text-transform:uppercase}
.muted{color:var(--muted)}
.notice{border-left:3px solid var(--sunrise);padding:.5rem .75rem;background:rgba(232,186,131,.08);margin:.75rem 0;font-size:.92rem}
details.case{background:#0F1829;border:1px solid var(--border);border-radius:.5rem;padding:.65rem .85rem;margin-bottom:.65rem}
details.case>summary{cursor:pointer;font-weight:600}
.case-body dl{display:grid;grid-template-columns:minmax(7rem,11rem) 1fr;gap:.25rem .75rem;margin:.6rem 0}
.case-body dt{color:var(--muted);font-size:.85rem}
.case-body dd{margin:0}
code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.85em;word-break:break-all}
ol.chain,ol.queue,ol.timeline{padding-left:1.25rem;margin:.4rem 0}
ol.timeline li{padding:.15rem 0;border-bottom:1px solid rgba(42,57,80,.5)}
button{background:var(--surface);color:var(--sunrise);border:1px solid var(--sunrise);border-radius:.4rem;padding:.45rem .8rem;font:inherit;font-size:.9rem;cursor:pointer;margin-bottom:.5rem}
textarea{width:100%;min-height:11rem;background:#0B1220;color:var(--text);border:1px solid var(--border);border-radius:.4rem;padding:.6rem;font:0.85rem/1.45 ui-monospace,SFMono-Regular,Menlo,monospace}
@media (max-width:480px){.case-body dl{grid-template-columns:1fr}.kpis{grid-template-columns:minmax(0,1fr) minmax(0,1fr)}}
@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important;scroll-behavior:auto!important}}
@media print{
  :root{color-scheme:light;background:#fff;color:#000}
  html,body,.hero,.card,details.case,.kpi{background:#fff!important;color:#000!important;border-color:#999!important}
  h1,h2,a,.badge,.kpi .label,.muted{color:#000!important}
  nav,button,textarea,#copy-status{display:none!important}
  details.case>summary{list-style:none}
  details.case>:not(summary){display:block!important}
}
</style>
</head>
<body>
<nav aria-label="Report sections">
  <a href="#summary">Summary</a>
  <a href="#cases">Case files</a>
  <a href="#queue">Human review queue</a>
  <a href="#timeline">Timeline</a>
  <a href="#scope">Scope &amp; costs</a>
  <a href="#digest">Digest</a>
</nav>
<main>
<header class="hero" id="summary">
  <p class="muted" style="margin:0;font-size:.82rem">ARIMA · Offline deterministic handover · UTC${options?.reportMode === 'fixture' ? ' · <strong>FIXTURE ONLY</strong>' : ''}</p>
  <h1>The Morning Verdict</h1>
  <p style="margin:.25rem 0 .6rem">
    <span class="badge ${verdictBadgeClass(snapshot.terminalStatus)}">${escapeHtml(snapshot.terminalStatus.toUpperCase())}</span>
    Mission <strong><code>${escapeHtml(snapshot.missionId)}</code></strong> · Event cutoff <code>#${snapshot.eventCutoff}</code>
  </p>
  <p style="margin:.2rem 0;font-size:.92rem">Repository: <code>${escapeHtml(repoLabel)}</code> · Baseline: <code>${escapeHtml(snapshot.baselineSha)}</code></p>
  <div class="kpis">
    <div class="kpi"><div class="label">Confirmed defects</div><div class="val">${o.confirmed}</div></div>
    <div class="kpi"><div class="label">Rejected hypotheses</div><div class="val">${o['hypothesis-rejected']}</div></div>
    <div class="kpi"><div class="label">Infra failures</div><div class="val badge-unknown">${o.infrastructure}</div></div>
    <div class="kpi"><div class="label">Unattended</div><div class="val">${escapeHtml(unattended ? formatDuration(unattended.longestContinuousMs) : 'unmeasured')}</div></div>
    <div class="kpi"><div class="label">Repairs accepted (draft)</div><div class="val badge-accepted">${counts.accepted}</div></div>
    <div class="kpi"><div class="label">Rejected</div><div class="val badge-rejected">${counts.rejected}</div></div>
    <div class="kpi"><div class="label">Blocked</div><div class="val badge-blocked">${counts.blocked}</div></div>
    <div class="kpi"><div class="label">Verified repairs</div><div class="val">${counts.verifiedFindings}</div></div>
    <div class="kpi"><div class="label">Historical attempts</div><div class="val badge-unknown">${counts.historicalAttempts}</div></div>
    <div class="kpi"><div class="label">Wall elapsed</div><div class="val">${escapeHtml(durationLabel)}</div></div>
    <div class="kpi"><div class="label">Cash cost (INR)</div><div class="val badge-unknown">unknown</div></div>
    <div class="kpi"><div class="label">Provider requests</div><div class="val">${inference.counted} (${inference.unknownReserved} unk)</div></div>
  </div>
  <div class="notice"><strong>Top human action:</strong> ${escapeHtml(topAction)}<br><span class="muted">Accepted for review never means merged. Auto-merge is prohibited.</span></div>
</header>

<section class="card" id="mission-finish">
  <h2>Mission outcome</h2>
  ${renderMissionOutcome(snapshot)}
</section>

${renderNightWatch(snapshot)}
<section class="card" id="cases">
  <h2>Case files</h2>
  ${caseHtml}
</section>

<section class="card" id="queue">
  <h2>Human review queue</h2>
  <p class="muted" style="margin-top:0;font-size:.88rem">Safety and authorization blockers first, then verified drafts, then blocked investigations. No merge button is provided.</p>
  ${queueHtml}
</section>

<section class="card" id="degraded">
  <h2>Degraded intervals &amp; recovery</h2>
  ${degradedHtml}
  <p><strong>Recovery handover:</strong> ${escapeHtml(recovery.instructions)}</p>
</section>

<section class="card" id="timeline">
  <h2>Overnight timeline (UTC)</h2>
  <p class="muted" style="margin-top:0;font-size:.88rem">Ordered recorded ledger events only; no continuous activity is inferred between events. Start: <code>${escapeHtml(timing.startUtc ?? 'unknown')}</code> · End: <code>${escapeHtml(timing.endUtc ?? 'unknown')}</code></p>
  <details open>
    <summary>Key ledger events (${snapshot.timeline.length} shown of ${snapshot.timeline.length + snapshot.timelineOmitted})</summary>
    <p class="muted">${escapeHtml(timelineNote)}</p>
    <ol class="timeline">${timelineLines.map(line => `<li><code>${escapeHtml(line)}</code></li>`).join('')}</ol>
  </details>
</section>

<section class="card" id="scope">
  <h2>Scope, costs &amp; limitations</h2>
  <h3>Costs &amp; accounting</h3>
  <ul>
    <li>Provider attempts counted: <strong>${inference.counted}</strong> (reported: ${inference.reported}, reserved with unknown usage: ${inference.unknownReserved})</li>
    <li>Actual incremental cash spend: <strong>unknown</strong> (default mission ceiling INR 0)</li>
    <li>Subscription-covered estimate: <strong>unknown</strong></li>
    <li>Owned operations unresolved: <strong>${operations.unresolved}</strong> of ${operations.total}</li>
  </ul>
  <h3>Explored scope</h3>
  <ul>${scopeAndLimits.exploredScope.length ? scopeAndLimits.exploredScope.map(s => `<li>${escapeHtml(s)}</li>`).join('') : '<li class="muted">None recorded.</li>'}</ul>
  <h3>Unexplored scope</h3>
  <ul>${scopeAndLimits.unexploredScope.length ? scopeAndLimits.unexploredScope.map(s => `<li>${escapeHtml(s)}</li>`).join('') : '<li class="muted">None recorded.</li>'}</ul>
  <h3>Limitations</h3>
  <ul>${scopeAndLimits.limitations.map(s => `<li>${escapeHtml(s)}</li>`).join('')}</ul>
</section>

${linksHtml}

<section class="card" id="digest">
  <h2>Copyable Markdown digest</h2>
  <button type="button" id="copy-digest">Copy Markdown digest</button>
  <span id="copy-status" class="muted" role="status" aria-live="polite" style="margin-left:.5rem;font-size:.85rem"></span>
  <label for="digest-text" class="muted" style="display:block;font-size:.85rem;margin-bottom:.25rem">Selectable Markdown fallback (works offline and under file://)</label>
  <textarea id="digest-text" readonly>${escapeHtml(markdown)}</textarea>
</section>
</main>
<script>
(function(){var b=document.getElementById('copy-digest'),t=document.getElementById('digest-text'),s=document.getElementById('copy-status'),closed=[];if(b&&t&&s){b.addEventListener('click',function(){if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(t.value).then(function(){s.textContent='Copied to clipboard.';},function(){t.focus();t.select();s.textContent='Clipboard unavailable; text selected for manual copy.';});}else{t.focus();t.select();s.textContent='Clipboard unavailable; text selected for manual copy.';}});}window.addEventListener('beforeprint',function(){closed=[];var ds=document.querySelectorAll('details');for(var i=0;i<ds.length;i++){if(!ds[i].open){closed.push(ds[i]);ds[i].open=true;}}});window.addEventListener('afterprint',function(){for(var i=0;i<closed.length;i++){closed[i].open=false;}closed=[];});})();
</script>
</body>
</html>
`;

  return { json: JSON.stringify(snapshot, null, 2) + '\n', markdown, html, socialDigest };
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}
