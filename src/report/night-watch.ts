/** Project only clock spans and normalized watch facts actually recorded by the mission. */
import type { SQLOutputValue } from 'node:sqlite';

type Event = Readonly<Record<string, SQLOutputValue>>;
type Span = { startMs: number; endMs: number; durationMs: number };
type Observation = {
  lane: 'github' | 'sonar';
  status: 'initial' | 'changed' | 'unchanged';
  headSha?: string;
  previousHeadSha?: string;
  analysisId?: string;
  previousAnalysisId?: string;
  gate?: string;
};
const UTC_MAX_MS = 8_640_000_000_000_000;
const label = (value: unknown): string | null =>
  typeof value === 'string' && /^[A-Za-z0-9_.:/-]{1,160}$/u.test(value) ? value : null;
const sha = (v: unknown): v is string => typeof v === 'string' && v.length === 40 && /^[a-f0-9]+$/u.test(v);
const id = (v: unknown): v is string => typeof v === 'string' && v.length <= 128 && /^[A-Za-z0-9_-]+$/u.test(v);
function record(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
}

function payload(event: Event): Record<string, unknown> | undefined {
  try { return typeof event.payload === 'string' ? record(JSON.parse(event.payload)) : undefined; }
  catch { return undefined; }
}

function ms(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= UTC_MAX_MS ? v : null;
}

function span(start: unknown, end: unknown, duration: unknown): Span | null {
  const startMs = ms(start), endMs = ms(end), durationMs = ms(duration);
  if (startMs === null || endMs === null || durationMs === null || endMs < startMs || durationMs > endMs - startMs + 1000) return null;
  return { startMs, endMs, durationMs: Math.min(durationMs, endMs - startMs) };
}

function readObservation(value: unknown): Observation[] {
  const p = record(value);
  if (!p || (p.status !== 'initial' && p.status !== 'changed' && p.status !== 'unchanged')) return [];
  if (p.lane === 'github' && sha(p.headSha)) return [{ lane: 'github', status: p.status, headSha: p.headSha,
    ...(sha(p.previousHeadSha) ? { previousHeadSha: p.previousHeadSha } : {}) }];
  if (p.lane === 'sonar' && id(p.analysisId) && typeof p.gate === 'string' && ['OK', 'WARN', 'ERROR', 'NONE'].includes(p.gate)) {
    return [{ lane: 'sonar', status: p.status, analysisId: p.analysisId, gate: p.gate,
      ...(id(p.previousAnalysisId) ? { previousAnalysisId: p.previousAnalysisId } : {}) }];
  }
  return [];
}

export function projectNightWatch(events: readonly Event[], totalWallMs: number | null) {
  const startEvent = events.find(event => event.kind === 'night-watch.start');
  if (!startEvent) return undefined;
  const start = payload(startEvent);
  if (!start) return undefined;
  const stopEvent = [...events].reverse().find(event => event.kind === 'night-watch.stop');
  const observations = [];
  const gaps = [];
  let missedChecks = 0, scheduledWaitingMs = 0, activeMonitoringMs = 0, providerFailures = 0, humanInterventions = 0;
  let activeInvestigationMs: number | null = null, finalizationMs: number | null = null;
  let longestOperationalMs = 0, currentOperationalMs = 0, lastSpan: Span | null = null;
  let seenOperationalWork = false;
  function segmentBreak(): void { currentOperationalMs = 0; seenOperationalWork = false; lastSpan = null; }
  function activity(value: Span, useful: boolean): void {
    if (lastSpan && value.startMs - lastSpan.endMs > 2000) segmentBreak();
    const overlap = lastSpan ? Math.max(0, lastSpan.endMs - value.startMs) : 0;
    currentOperationalMs += Math.max(0, value.durationMs - overlap);
    if (!lastSpan || value.endMs >= lastSpan.endMs) lastSpan = value;
    seenOperationalWork ||= useful;
    if (seenOperationalWork) longestOperationalMs = Math.max(longestOperationalMs, currentOperationalMs);
  }
  for (const event of events) {
    if (event.kind === 'mission.intervention') {
      humanInterventions++;
      segmentBreak();
      continue;
    }
    if (!(typeof event.kind === 'string' && event.kind.startsWith('night-watch.'))) continue;
    const p = payload(event);
    if (!p) continue;
    if (event.kind === 'night-watch.investigation-span') {
      const value = span(p.startedAtMs, p.endedAtMs, p.activeMs);
      if (value) { activeInvestigationMs = (activeInvestigationMs ?? 0) + value.durationMs; activity(value, true); }
    } else if (event.kind === 'night-watch.wait') {
      const value = span(p.fromMs, p.toMs, p.waitingMs);
      if (value) { scheduledWaitingMs += value.durationMs; activity(value, false); }
    } else if (event.kind === 'night-watch.complete') {
      if (typeof p.slot !== 'number' || !Number.isSafeInteger(p.slot) || p.slot < 1 || p.slot > 84) continue;
      const facts = Array.isArray(p.observations) ? p.observations.slice(0, 2).flatMap(readObservation) : [];
      const failures = Array.isArray(p.failures) ? p.failures.slice(0, 2).flatMap(value => {
        const entry = record(value);
        const reason = label(entry?.reason);
        return reason && (entry?.lane === 'github' || entry?.lane === 'sonar') ? [{ lane: entry.lane, reason }] : [];
      }) : [];
      const value = span(p.startedAtMs, p.endedAtMs, p.activeMs);
      if (value) { activeMonitoringMs += value.durationMs; activity(value, facts.length > 0); }
      providerFailures += failures.length;
      observations.push({ slot: p.slot, observedUtc: String(event.timestampUtc), facts, failures });
    } else if (event.kind === 'night-watch.gap' || event.kind === 'night-watch.missed') {
      segmentBreak();
      if (event.kind === 'night-watch.missed') {
        if (typeof p.count === 'number' && Number.isSafeInteger(p.count) && p.count >= 1 && p.count <= 84) missedChecks += p.count;
      } else {
        gaps.push({ occurredUtc: String(event.timestampUtc), fromMs: ms(p.fromMs), toMs: ms(p.toMs), reason: label(p.reason) });
      }
    } else if (event.kind === 'night-watch.finalization') {
      finalizationMs = span(p.startedAtMs, p.endedAtMs, p.activeMs)?.durationMs ?? null;
    }
  }
  const stopReason = stopEvent ? label(payload(stopEvent)?.reason) : null;
  if (stopReason === 'operator-stop' && humanInterventions === 0) humanInterventions++;
  const facts = observations.flatMap(row => row.facts);
  return {
    startedUtc: String(startEvent.timestampUtc),
    endedUtc: stopEvent ? String(stopEvent.timestampUtc) : null,
    investigationStopReason: label(start.investigationStopReason),
    upstreamBranch: label(start.upstreamBranch),
    sonarBranch: label(start.sonarBranch),
    intervalMs: ms(start.intervalMs),
    stopReason,
    totalWallMs,
    longestOperationalMs,
    activeInvestigationMs,
    activeMonitoringMs,
    scheduledWaitingMs,
    finalizationMs,
    completedChecks: observations.length,
    changedObservations: facts.filter(value => value.status === 'changed').length,
    unchangedObservations: facts.filter(value => value.status === 'unchanged').length,
    missedChecks,
    providerFailures,
    humanInterventions,
    gaps,
    observations,
  };
}

export type NightWatchProjection = NonNullable<ReturnType<typeof projectNightWatch>>;
