import { intentDescriptorSha256, type LedgerStore } from '../ledger/store.js';
import { count, digest, exact, hex, identifier, invalid, isOrigin, matches, type Finding, type Origin } from './contracts.js';
import type { GateCheck } from './judge.js';

export interface DraftRequest {
  readonly repository: string;
  readonly base: string;
  readonly branch: string;
  readonly baselineSha: string;
  readonly headSha: string;
  readonly marker: string;
  readonly label: 'UNVERIFIED';
}
export interface GitHubBroker {
  readonly origin: Origin;
  /** Search all PR states by repository/base/branch/marker. Null is authoritative absence; errors throw. */
  lookup(request: DraftRequest, signal: AbortSignal): Promise<unknown>;
  /** Only a simulated broker may be dispatched by this no-publish slice. No merge capability. */
  createUnverifiedDraft(request: DraftRequest, signal: AbortSignal): Promise<unknown>;
}
export interface SonarBroker {
  readonly origin: Origin;
  /** Read-only Judge surface, independent of engineering MCP. No main gate fallback. */
  prTask(query: Readonly<{ project: string; pr: number; headSha: string }>, signal: AbortSignal): Promise<unknown>;
  analysis(analysisId: string, signal: AbortSignal): Promise<unknown>;
  gate(analysisId: string, signal: AbortSignal): Promise<unknown>;
  fullRuleScan(query: RuleQuery, signal: AbortSignal): Promise<unknown>;
}
interface RuleQuery {
  readonly project: string;
  readonly revision: string;
  readonly rule: string;
  readonly path: string;
  readonly originalKey: string;
}

function draft(value: unknown, request: DraftRequest, origin: Origin) {
  const p = exact(value, 'origin', 'repository', 'base', 'branch', 'baselineSha', 'headSha', 'marker', 'number', 'draft', 'state');
  if (!count(p.number, Number.MAX_SAFE_INTEGER) || p.number < 1 || p.origin !== origin || p.draft !== true || p.state !== 'open' ||
      p.repository !== request.repository || p.base !== request.base || p.branch !== request.branch ||
      p.baselineSha !== request.baselineSha || p.headSha !== request.headSha || p.marker !== request.marker) invalid();
  return p.number;
}

export async function draftNumber(store: LedgerStore, missionId: string, nextSeq: () => number,
  github: GitHubBroker, request: DraftRequest, signal: AbortSignal): Promise<number | undefined> {
  const kind = 'm2.github.draft';
  const id = request.marker;
  const descriptor = { ...request, origin: github.origin };
  const intent = { id, kind, requestSha256: intentDescriptorSha256(missionId, { id, kind }, descriptor) };
  const previous = store.getIntentDescriptor(missionId, id);
  if (previous && digest(previous) !== digest(descriptor)) invalid();
  signal.throwIfAborted();
  const found = await github.lookup(request, signal);
  signal.throwIfAborted();
  let number: number;
  if (found !== null) {
    number = draft(found, request, github.origin);
    if (!previous) return; // Never adopt an unowned draft.
    const unresolved = store.listUnresolved(missionId, '', 100).find(op => op.id === id);
    if (unresolved) store.recordResult(missionId, nextSeq(), id, String(number));
    else {
      // Scan bounded mission history; completed operation must keep the same PR identity.
      let cursor = 0;
      let seen = false;
      for (let page = 0; page < 10 && !seen; page++) {
        const events = store.listEvents(missionId, cursor);
        for (const event of events) {
          cursor = event.seq;
          if (event.kind !== 'operation-result' || !event.payload) continue;
          const result = JSON.parse(event.payload) as { id: string; remoteId: string };
          if (result.id === id) { if (result.remoteId !== String(number)) invalid(); seen = true; break; }
        }
        if (events.length < 100) break;
      }
      if (!seen) invalid();
    }
  } else {
    // Even an apparent absence after ambiguity does not prove that a lost request
    // cannot still create a PR. M1 ledger semantics never redispatch an unresolved ID.
    if (previous || github.origin !== 'simulated') return;
    store.recordIntent(missionId, nextSeq(), intent, descriptor);
    signal.throwIfAborted();
    number = draft(await github.createUnverifiedDraft(request, signal), request, github.origin);
    store.recordResult(missionId, nextSeq(), id, String(number));
  }
  return number;
}

async function ruleScan(sonar: SonarBroker, query: RuleQuery, freshAfter: number, policy: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const r = exact(await sonar.fullRuleScan(query, signal), 'origin', 'project', 'revision', 'analysisId', 'taskId',
    'rule', 'path', 'originalKey', 'policy', 'scope', 'observedAt', 'result', 'artifactId');
  if (r.origin !== sonar.origin || r.project !== query.project || r.revision !== query.revision || r.rule !== query.rule ||
      r.path !== query.path || r.originalKey !== query.originalKey || r.policy !== policy || r.scope !== 'full-code' ||
      !matches(r.analysisId, identifier) || !matches(r.taskId, identifier) || !matches(r.artifactId, hex) ||
      typeof r.observedAt !== 'string' || r.observedAt.length !== 24 || !Number.isFinite(Date.parse(r.observedAt)) ||
      new Date(r.observedAt).toISOString() !== r.observedAt || Date.parse(r.observedAt) < freshAfter ||
      Date.parse(r.observedAt) > Date.now() || (r.result !== 'present' && r.result !== 'absent')) invalid();
  return { analysisId: r.analysisId, taskId: r.taskId, result: r.result, artifactId: r.artifactId };
}

/** At most one poll per run: pending or ambiguous evidence blocks, later runs reconcile. */
export async function exactGate(sonar: SonarBroker, pins: { project: string; pr: number; headSha: string;
  baselineSha: string; finding: Finding; freshAfter: number; policy: string }, signal: AbortSignal): Promise<GateCheck | undefined> {
  const query = Object.freeze({ project: pins.project, pr: pins.pr, headSha: pins.headSha });
  signal.throwIfAborted();
  const t = exact(await sonar.prTask(query, signal), 'origin', 'project', 'pr', 'revision', 'taskId', 'analysisId', 'status');
  if (!isOrigin(sonar.origin) || t.origin !== sonar.origin || t.project !== query.project || t.pr !== query.pr ||
      t.revision !== query.headSha || t.status !== 'SUCCESS' || !matches(t.taskId, identifier) || !matches(t.analysisId, identifier)) return;
  signal.throwIfAborted();
  const a = exact(await sonar.analysis(t.analysisId, signal), 'origin', 'project', 'pr', 'revision', 'taskId', 'analysisId', 'policy');
  if (a.origin !== sonar.origin || a.project !== query.project || a.pr !== query.pr || a.revision !== query.headSha ||
      a.taskId !== t.taskId || a.analysisId !== t.analysisId || a.policy !== pins.policy) return;
  signal.throwIfAborted();
  const g = exact(await sonar.gate(t.analysisId, signal), 'origin', 'analysisId', 'status', 'artifactId');
  if (g.origin !== sonar.origin || g.analysisId !== t.analysisId || (g.status !== 'OK' && g.status !== 'ERROR') ||
      !matches(g.artifactId, hex)) return;
  const rule = { project: pins.project, rule: pins.finding.rule, path: pins.finding.path, originalKey: pins.finding.key };
  const base = await ruleScan(sonar, Object.freeze({ ...rule, revision: pins.baselineSha }), pins.freshAfter, pins.policy, signal);
  const candidate = await ruleScan(sonar, Object.freeze({ ...rule, revision: pins.headSha }), pins.freshAfter, pins.policy, signal);
  if (base.result !== 'present' || candidate.analysisId === base.analysisId || candidate.taskId === base.taskId) return;
  return Object.freeze({ ...query, origin: sonar.origin, status: g.status === 'OK' ? 'pass' : 'fail',
    remediation: candidate.result === 'absent' ? 'pass' : 'fail', analysisId: t.analysisId, taskId: t.taskId,
    baseAnalysisId: base.analysisId, evidenceIds: Object.freeze([g.artifactId, base.artifactId, candidate.artifactId]) });
}
