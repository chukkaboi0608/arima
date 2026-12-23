import type { LedgerStore, Mission } from '../ledger/store.js';
import type { MissionConfig } from '../contracts/mission.js';
import { FINALIZATION_RESERVE_MS, DEFAULT_RESOURCE_LIMITS, type ResourceSnapshot } from './scheduler.js';
import { publicSonarRevisionReader } from '../m2/sonar-scout.js';
import { scannerBaselineSha, baselinePins } from '../contracts/baseline-pins.js';
import { setTimeout as sleep } from 'node:timers/promises';

type Lane = 'github' | 'sonar';
type Observation = { lane: Lane; status: 'initial' | 'changed' | 'unchanged'; headSha?: string; previousHeadSha?: string; analysisId?: string; previousAnalysisId?: string; gate?: string };
type Failure = { lane: Lane; reason: string };
export type WatchResult = { reason: string; obligations: readonly string[] };
type Event = { seq: number; kind: string; payload: string | null; timestampUtc: string };
type Clock = { now: () => number; mono: () => number; wait: (ms: number, signal?: AbortSignal) => Promise<void> };
const defaultClock: Clock = { now: Date.now, mono: () => performance.now(), wait: async (ms, signal) => { await sleep(ms, undefined, { signal }); } };
const PREFIX = 'night-watch.';
const validSha = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{40}$/.test(s);
const json = (e: Event): any => { try { return e.payload ? JSON.parse(e.payload) : null; } catch { return null; } };

async function append(store: LedgerStore, mission: Mission, kind: string, payload: unknown): Promise<void> {
  const fresh = store.getMission(mission.id);
  if (!fresh || fresh.seq !== mission.seq || fresh.baselineSha !== mission.baselineSha || fresh.deadlineUtc !== mission.deadlineUtc || fresh.configSha256 !== mission.configSha256) throw new Error('mission scope changed');
  mission.seq = store.appendEvent(mission.id, mission.seq, kind, JSON.stringify(payload), { state: mission.state, checkpoint: mission.checkpoint });
}

export function hasNightWatchStarted(store: LedgerStore, id: string): boolean {
  return store.listEventsOfKinds(id, [PREFIX + 'start'], 0, 1).length > 0;
}

async function boundedGet(url: string, send: typeof fetch, signal: AbortSignal, deadlineMs: number, clock: Clock): Promise<any> {
  if (signal.aborted || clock.now() >= deadlineMs) throw new Error('deadline');
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, Math.min(10_000, Math.max(0, deadlineMs - clock.now())));
  let response: Response;
  try { response = await send(url, { method: 'GET', redirect: 'error', credentials: 'omit', signal: controller.signal, headers: { accept: 'application/json', 'user-agent': 'Night-Watch' } }); } finally { clearTimeout(timer); signal.removeEventListener('abort', abort); }
  if (!response.ok || response.redirected) throw new Error(`http-${response.status}`);
  const length = Number(response.headers.get('content-length'));
  if (Number.isFinite(length) && length > 65536) throw new Error('response-too-large');
  if (!response.body) throw new Error('empty-response');
  const reader = response.body.getReader(); let size = 0; const chunks: Uint8Array[] = [];
  try { while (true) { const { done, value } = await reader.read(); if (done) break; size += value.byteLength; if (size > 65536) { await reader.cancel(); throw new Error('response-too-large'); } chunks.push(value); } } finally { reader.releaseLock(); }
  try { return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks))); } catch { throw new Error('invalid-json'); }
}

export async function runNightWatch(input: { store: LedgerStore; missionId: string; config: MissionConfig; resources: () => ResourceSnapshot; priorObligations: readonly string[]; investigationStopReason: string | null; signal?: AbortSignal; clock?: Clock; send?: typeof fetch }): Promise<WatchResult> {
  const { store, missionId, config } = input; const clock = input.clock ?? defaultClock; const send = input.send ?? fetch;
  let mission = store.getMission(missionId); const obligations = [...new Set(input.priorObligations)];
  if (!mission) return { reason: 'mission-missing', obligations: [...obligations, 'night-watch:mission-missing'] };
  const kinds = [PREFIX + 'start', PREFIX + 'intent', PREFIX + 'complete', PREFIX + 'missed', PREFIX + 'stop', PREFIX + 'gap', PREFIX + 'pulse', PREFIX + 'wait'];
  const events = store.listEventsOfKinds(missionId, kinds, 0, 1000);
  const priorStop = [...events].reverse().find(e => e.kind === PREFIX + 'stop');
  if (priorStop) { const p = json(priorStop); return { reason: p?.reason ?? 'stopped', obligations: Array.isArray(p?.obligations) ? p.obligations : ['night-watch:invalid-stop'] }; }
  const watch = config.nightWatch;
  const sonarApproved = config.baselineSha === scannerBaselineSha && baselinePins[scannerBaselineSha]?.sonar?.project === config.sonarProjectKey;
  const hasObjective = Boolean(watch?.upstreamBranch || (watch?.sonarBranch && sonarApproved));
  if (watch?.sonarBranch && !sonarApproved) return stop('invalid-scope', 'night-watch:invalid-scope');
  async function stop(reason: string, obligation?: string): Promise<WatchResult> { if (obligation) obligations.push(obligation); const result = [...new Set(obligations)]; await append(store, mission!, PREFIX + 'stop', { reason, obligations: result, endedAtMs: clock.now() }); return { reason, obligations: result }; }
  if (!watch || !hasObjective || !input.investigationStopReason) return stop('invalid-scope', 'night-watch:invalid-scope');
  if (mission.baselineSha !== config.baselineSha || !Number.isFinite(Date.parse(mission.deadlineUtc))) return stop('scope-mismatch', 'night-watch:scope-mismatch');
  const cadence = watch.intervalMinutes ?? 15;
  if (!Number.isInteger(cadence) || cadence < 5 || cadence > 60) return stop('invalid-cadence', 'night-watch:invalid-cadence');
  const intervalMs = cadence * 60_000;
  const startEvent = events.find(e => e.kind === PREFIX + 'start');
  let cursor = startEvent ? json(startEvent) : null;
  if (!cursor || !Number.isFinite(cursor.nextDueMs)) { const startedAtMs = clock.now(); cursor = { nextDueMs: startedAtMs, slot: 0, investigationStopReason: input.investigationStopReason, priorObligations: [...input.priorObligations], upstreamBranch: watch.upstreamBranch ?? null, sonarBranch: watch.sonarBranch ?? null, intervalMs, startedAtMs }; await append(store, mission, PREFIX + 'start', cursor); }
  let slot = Number(cursor.slot) || 0; let nextDueMs = Number(cursor.nextDueMs);
  obligations.push(...(Array.isArray(cursor.priorObligations) ? cursor.priorObligations : []));
  const limit = Date.parse(mission.deadlineUtc) - FINALIZATION_RESERVE_MS;
  const completionEvents = events.filter(e => e.kind === PREFIX + 'complete');
  const missedRawEvents = events.filter(e => e.kind === PREFIX + 'missed');
  const pulseEvents = events.filter(e => e.kind === PREFIX + 'pulse');
  const intentEvents = events.filter(e => e.kind === PREFIX + 'intent');
  const completions = completionEvents.map(json).filter(Boolean);
  const missedEvents = missedRawEvents.map(json).filter(Boolean);
  const checkpoints = [...pulseEvents, ...missedRawEvents]
    .map(e => ({ seq: e.seq, payload: json(e) }))
    .filter((c): c is { seq: number; payload: { slot: unknown; nextDueMs: unknown } } => c.payload !== null);
  const lastCheckpoint = checkpoints.reduce<typeof checkpoints[number] | null>(
    (best, c) => (!best || c.seq > best.seq) ? c : best, null);
  if (lastCheckpoint && Number.isFinite(lastCheckpoint.payload.slot) && Number.isFinite(lastCheckpoint.payload.nextDueMs)) {
    slot = Number(lastCheckpoint.payload.slot); nextDueMs = Number(lastCheckpoint.payload.nextDueMs);
  }
  const lastIntentEvent = intentEvents.at(-1);
  const lastSettledSeq = Math.max(0, ...completionEvents.map(e => e.seq), ...missedRawEvents.map(e => e.seq));
  if (lastIntentEvent && lastIntentEvent.seq > lastSettledSeq) {
    const p = json(lastIntentEvent);
    if (p && Number.isFinite(p.slot) && Number.isFinite(p.dueMs)) {
      slot = Number(p.slot); nextDueMs = Number(p.dueMs) + intervalMs;
      await append(store, mission, PREFIX + 'missed', { slot, count: 1, nextDueMs, reason: 'orphan-intent' });
      obligations.push('night-watch:missed-polls');
    }
  }
  const previous: Partial<Record<Lane, Observation>> = {};
  for (const c of completions) for (const o of Array.isArray(c.observations) ? c.observations : []) if ((o.lane === 'github' || o.lane === 'sonar') && (o.headSha === undefined || validSha(o.headSha)) && (o.analysisId === undefined || typeof o.analysisId === 'string')) previous[o.lane as Lane] = o;
  if (events.some(e => e.kind === PREFIX + 'missed')) obligations.push('night-watch:missed-polls');
  let consecutiveFailures = 0;
  while (slot < 84 && clock.now() < limit && !input.signal?.aborted) {
    let now = clock.now();
    if (now < nextDueMs) {
      const waitMs = Math.min(nextDueMs - now, limit - now, 60_000); if (waitMs <= 0) break;
      const fromMs = now, monoStart = clock.mono();
      try { await clock.wait(waitMs, input.signal); } catch { break; }
      now = clock.now(); const activeMs = clock.mono() - monoStart; const utcElapsed = now - fromMs;
      const gap = utcElapsed < 0 || activeMs < 0 || Math.abs(utcElapsed - activeMs) >= 30_000 || utcElapsed > waitMs + 30_000 || activeMs > waitMs + 30_000;
      if (gap) { await append(store, mission, PREFIX + 'gap', { fromMs, toMs: now, reason: 'possible-suspension-or-clock-change' }); obligations.push('night-watch:continuity-gap'); }
      else {
        await append(store, mission, PREFIX + 'wait', { fromMs, toMs: now, waitingMs: activeMs });
        await append(store, mission, 'mission.heartbeat', { utcMs: now, monotonicMs: clock.mono() });
      }
      continue;
    }
    if (now - nextDueMs >= intervalMs) { const count = Math.floor((now - nextDueMs) / intervalMs); const firstSlot = slot; slot += count; nextDueMs += count * intervalMs; await append(store, mission, PREFIX + 'missed', { firstSlot, count, slot, nextDueMs, reason: 'overdue' }); obligations.push('night-watch:missed-polls'); }
    if (slot >= 84) break;
    const resource = input.resources();
    if (resource.missionStorageBytes >= DEFAULT_RESOURCE_LIMITS.maxMissionStorageBytes || resource.freeDiskBytes < DEFAULT_RESOURCE_LIMITS.minFreeDiskBytes || store.listUnresolved(missionId, '', 1).length) return stop('resource-or-unresolved', 'night-watch:resource-or-unresolved');
    slot++; const dueMs = nextDueMs; const startedAtMs = clock.now(); await append(store, mission, PREFIX + 'intent', { slot, dueMs, startedAtMs });
    const controller = new AbortController(); const abort = () => controller.abort(); input.signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => controller.abort(), Math.max(0, limit - clock.now()));
    const observations: Observation[] = []; const failures: Failure[] = []; const monoStart = clock.mono();
    const attempt = async (lane: Lane, fn: () => Promise<Observation>) => { try { observations.push(await fn()); } catch (e) { failures.push({ lane, reason: e instanceof Error && e.name === 'AbortError' ? 'aborted' : 'read-failed' }); } };
    try {
      if (watch.upstreamBranch) await attempt('github', async () => { const d = await boundedGet(`https://api.github.com/repos/pytransitions/transitions/branches/${encodeURIComponent(watch.upstreamBranch!)}`, send, controller.signal, limit, clock); if (d?.name !== watch.upstreamBranch || !validSha(d?.commit?.sha)) throw new Error('invalid-upstream-scope'); const old = previous.github?.headSha; return { lane: 'github', status: !old ? 'initial' : old === d.commit.sha ? 'unchanged' : 'changed', headSha: d.commit.sha, ...(old ? { previousHeadSha: old } : {}) }; });
      if (watch.sonarBranch && sonarApproved) await attempt('sonar', async () => { const snap = await publicSonarRevisionReader(config.sonarProjectKey!, mission!.deadlineUtc, send).snapshot(controller.signal); if (snap.branch !== watch.sonarBranch || snap.revision !== config.baselineSha || typeof snap.analysisId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(snap.analysisId)) throw new Error('invalid-sonar-scope'); const gate = await boundedGet(`https://sonarqube.us/api/qualitygates/project_status?analysisId=${encodeURIComponent(snap.analysisId)}`, send, controller.signal, limit, clock); const status = gate?.projectStatus?.status; if (!['OK', 'WARN', 'ERROR', 'NONE'].includes(status)) throw new Error('invalid-quality-gate'); const old = previous.sonar?.analysisId; return { lane: 'sonar', status: !old ? 'initial' : old === snap.analysisId ? 'unchanged' : 'changed', analysisId: snap.analysisId, ...(old ? { previousAnalysisId: old } : {}), gate: status }; });
    } finally { clearTimeout(timer); input.signal?.removeEventListener('abort', abort); }
    const endedAtMs = clock.now(); await append(store, mission, PREFIX + 'complete', { slot, nextDueMs: dueMs + intervalMs, observations, failures, startedAtMs, endedAtMs, activeMs: Math.max(0, clock.mono() - monoStart) });
    await append(store, mission, 'mission.heartbeat', { utcMs: endedAtMs, monotonicMs: clock.mono() });
    for (const o of observations) previous[o.lane as Lane] = o;
    if (failures.length && observations.length === 0) { consecutiveFailures++; obligations.push('night-watch:poll-failed'); } else consecutiveFailures = 0;
    if (consecutiveFailures >= 3) return stop('consecutive-read-failures');
    nextDueMs = dueMs + intervalMs;
    cursor.slot = slot; cursor.nextDueMs = nextDueMs; await append(store, mission, PREFIX + 'pulse', { slot, nextDueMs });
  }
  if (input.signal?.aborted) return stop('operator-stop', 'night-watch:interrupted');
  if (slot >= 84) obligations.push('night-watch:slot-limit');
  if (!completions.length && slot > 0) obligations.push('night-watch:no-observation');
  return stop(slot >= 84 ? 'slot-limit' : 'deadline');
}
