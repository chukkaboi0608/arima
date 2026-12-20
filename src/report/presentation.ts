import { createHash } from 'node:crypto';
import type { MorningVerdictSnapshot } from './morning-verdict.js';
import { redactReportText, safeHref } from './morning-verdict.js';

export const PRESENTATION_SCHEMA_VERSION = 2;
export type Availability<T> =
  | { readonly state: 'value'; readonly value: T }
  | { readonly state: 'unknown' | 'not-evaluated' | 'not-applicable' | 'not-recorded' };
export type MissionOutcome = 'verified-repair' | 'rejected-repair' | 'no-confirmed-defects' | 'defects-unrepaired'
  | 'partial' | 'failed' | 'recovered';
export interface PresentationOptions {
  readonly repository?: string;
  readonly operationCodename?: string;
  readonly reportUrl?: string;
  readonly draftPrUrl?: string;
  readonly generatedAtUtc: string;
}
export interface PresentationMetric {
  readonly id: string;
  readonly label: string;
  readonly value: Availability<number | string | boolean>;
}
export interface MorningVerdictPresentation {
  readonly schemaVersion: 2;
  readonly missionId: string;
  readonly operationCodename: string | null;
  readonly generatedAtUtc: string;
  readonly outcome: MissionOutcome;
  readonly headline: string;
  readonly subtitle: string;
  readonly executionMode: 'live' | 'simulated' | 'unknown';
  readonly target: { readonly repository: Availability<string>; readonly baselineSha: string };
  readonly terminalStatus: MorningVerdictSnapshot['terminalStatus'];
  readonly unattended: Availability<{ readonly longestContinuousMs: number; readonly qualifiesSixHours: boolean;
    readonly reachesSevenHourTarget: boolean; readonly disqualificationReason: string | null }>;
  readonly metrics: readonly PresentationMetric[];
  readonly nextAction: string;
  readonly reportUrl: string | null;
  readonly draftPrUrl: string | null;
  readonly limitations: readonly string[];
}

export const OUTCOME_COPY: Readonly<Record<MissionOutcome, { readonly headline: string; readonly subtitle: string }>> = {
  'verified-repair': { headline: 'The investigation is complete.', subtitle: 'A verified repair awaits your judgment.' },
  'rejected-repair': { headline: 'The investigation is complete.', subtitle: 'The proposed repair did not survive independent verification.' },
  'no-confirmed-defects': { headline: 'The investigation is complete.', subtitle: 'No defects were confirmed within the explored scope.' },
  'defects-unrepaired': { headline: 'The investigation is complete.', subtitle: 'Confirmed defects await repair and human review.' },
  partial: { headline: 'The investigation remains unfinished.', subtitle: 'The evidence has been preserved.' },
  failed: { headline: 'The mission did not complete.', subtitle: 'The evidence has been preserved for diagnosis.' },
  recovered: { headline: 'Interrupted. Recovered. Investigation resumed.', subtitle: 'Recovery events are recorded in the timeline.' },
};

export const SIMULATED_NEXT_ACTION = 'Simulated evidence only: there is no live repair to verify, and a fresh Sonar gate cannot ' +
  'make a simulated repair verified. Treat this run as a rehearsal; any verification claim requires a new, operator-authorized ' +
  'live mission.';
export const RECONCILE_NEXT_ACTION = 'Reconcile unresolved owned external operations against the ledger before any retry or new dispatch.';

/** Precedence: unresolved external operations (safety) first, then simulated evidence (which no gate can promote), then the
 * ledger's own review queue and recovery instructions. */
export function canonicalNextAction(snapshot: MorningVerdictSnapshot): string {
  if (snapshot.recovery.unresolvedOperations > 0) return RECONCILE_NEXT_ACTION;
  if (snapshot.verdict?.simulated === true) return SIMULATED_NEXT_ACTION;
  return snapshot.humanReviewQueue[0]?.nextAction ?? snapshot.recovery.instructions;
}

export function deriveOutcome(snapshot: MorningVerdictSnapshot): MissionOutcome {
  if (snapshot.terminalStatus === 'failed') return 'failed';
  if (['partial', 'stopped', 'blocked', 'unknown'].includes(snapshot.terminalStatus)) return 'partial';
  // A simulated verdict is not a mission result in either direction: never headline it as verified, rejected or "no defects".
  if (snapshot.verdict?.simulated === true) return 'partial';
  if (snapshot.verdict?.decision === 'verified' && snapshot.verdict.simulated === false) return 'verified-repair';
  if (snapshot.verdict?.decision === 'rejected') return 'rejected-repair';
  if (snapshot.discovery.outcomes.confirmed > 0) return 'defects-unrepaired';
  if (snapshot.degradedPeriods.length > 0) return 'recovered';
  return 'no-confirmed-defects';
}

const val = <T,>(value: T): Availability<T> => ({ state: 'value', value });
const deepFreeze = <T>(value: T): T => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
};

export function buildPresentation(snapshot: MorningVerdictSnapshot, options: PresentationOptions): MorningVerdictPresentation {
  const outcome = deriveOutcome(snapshot);
  const executionMode = snapshot.verdict ? (snapshot.verdict.simulated ? 'simulated' : 'live') : 'unknown';
  const rawRepository = options.repository;
  const unattended = snapshot.finish?.unattended;
  const metrics: PresentationMetric[] = [
    { id: 'distinct-behaviours', label: 'Distinct behaviours adjudicated', value: snapshot.discovery.recorded ? val(snapshot.discovery.adjudicated) : { state: 'not-recorded' } },
    { id: 'confirmed-defects', label: 'Confirmed defects', value: snapshot.discovery.recorded ? val(snapshot.discovery.outcomes.confirmed) : { state: 'not-recorded' } },
    { id: 'rejected-hypotheses', label: 'Rejected hypotheses', value: snapshot.discovery.recorded ? val(snapshot.discovery.outcomes['hypothesis-rejected']) : { state: 'not-recorded' } },
    { id: 'ambiguous', label: 'Ambiguous findings', value: snapshot.discovery.recorded ? val(snapshot.discovery.outcomes.ambiguity) : { state: 'not-recorded' } },
    { id: 'infrastructure', label: 'Infrastructure failures', value: snapshot.discovery.recorded ? val(snapshot.discovery.outcomes.infrastructure) : { state: 'not-recorded' } },
    { id: 'verified-repairs', label: 'Verified repairs', value: snapshot.verdict ? val(outcome === 'verified-repair' ? 1 : 0) : { state: 'not-evaluated' } },
    { id: 'baseline-tests', label: 'Baseline tests passed', value: snapshot.baseline ? val(snapshot.baseline.passed) : { state: 'not-recorded' } },
    { id: 'unresolved-operations', label: 'Unresolved external operations', value: val(snapshot.operations.unresolved) },
    { id: 'counted-requests', label: 'Counted model requests', value: val(snapshot.inference.counted) },
    { id: 'wall-elapsed', label: 'Wall-clock elapsed (ms)', value: snapshot.timing.wallElapsedMs === null ? { state: 'not-recorded' } : val(snapshot.timing.wallElapsedMs) },
  ];
  const copy = OUTCOME_COPY[outcome];
  const limitations = snapshot.scopeAndLimits.limitations.map(item => redactReportText(item, 512));
  if (executionMode === 'simulated') limitations.push('Simulated evidence: not a live mission result.');
  return deepFreeze({
    schemaVersion: PRESENTATION_SCHEMA_VERSION,
    missionId: redactReportText(snapshot.missionId, 512),
    operationCodename: options.operationCodename && /^[A-Za-z0-9 -]{1,40}$/u.test(options.operationCodename)
      ? redactReportText(options.operationCodename, 512) : null,
    generatedAtUtc: redactReportText(options.generatedAtUtc, 512), outcome,
    headline: copy.headline, subtitle: copy.subtitle, executionMode,
    target: { repository: rawRepository === undefined ? { state: 'unknown' } : val(redactReportText(rawRepository, 512)),
      baselineSha: redactReportText(snapshot.baselineSha, 512) },
    terminalStatus: snapshot.terminalStatus,
    unattended: unattended === null || unattended === undefined ? { state: 'not-evaluated' } : val({
      longestContinuousMs: unattended.longestContinuousMs, qualifiesSixHours: unattended.qualifiesSixHours,
      reachesSevenHourTarget: unattended.reachesSevenHourTarget,
      disqualificationReason: unattended.disqualificationReason === null ? null : redactReportText(unattended.disqualificationReason, 512),
    }),
    metrics, nextAction: redactReportText(canonicalNextAction(snapshot), 512),
    reportUrl: safeHref(options.reportUrl) ?? null, draftPrUrl: safeHref(options.draftPrUrl) ?? null,
    limitations,
  });
}

/** Locale-independent ordering, so the canonical digest is identical on every host. */
const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort(byCodeUnit).map(key => `${JSON.stringify(key)}:${canonical(object[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function presentationDigest(presentation: MorningVerdictPresentation): string {
  return createHash('sha256').update(canonical(presentation)).digest('hex');
}
