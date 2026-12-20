import type { InferenceBudgetLimits } from '../ledger/store.js';
import { intentDescriptorSha256 } from '../ledger/store.js';
import { G2BudgetError, runSandboxed } from './sandbox.js';
import type { ExecutionProfile } from './profile.js';
import type { ProfileApproval } from './approval.js';
import { canonicalJson, sha256Hex } from './canonical.js';
import { checkCitation, checkProposal, parseExperimentBatch, type ExperimentProposal, type SourceView } from './experiment.js';
import { classifyRuns, finalClassification, parseJudgeVerdict, type ExperimentStatus, type FindingClass, type RunOutcome } from './adjudication.js';
import { parseTapObservation } from './observation.js';
import { buildInvestigatorPrompt, buildJudgePrompt } from './prompts.js';
import { experimentIdentity } from './novelty.js';
import type { G2MissionDeps } from './mission.js';
import type { LedgerStore } from '../ledger/store.js';

export interface G2BatchContext {
  readonly store: LedgerStore; readonly missionId: string; readonly profile: ExecutionProfile;
  readonly approval: ProfileApproval; readonly source: SourceView; readonly contextPaths: readonly string[];
  readonly imageId: string; readonly maxContainers: number; readonly requestsPerCall: number;
  readonly deps: G2MissionDeps;
}
export interface G2BatchOptions { readonly batch: number | null; readonly focus: string; readonly maxExperiments: number; readonly memory: string | null }
export interface G2BatchResult {
  readonly investigator: 'succeeded' | 'failed' | 'uncertain'; readonly failedOutcome: string | null;
  readonly proposed: number; readonly rejected: number; readonly accepted: readonly string[];
  readonly novel: readonly string[]; readonly exactDuplicates: readonly string[]; readonly behaviouralDuplicates: readonly string[];
}

type Json = Record<string, unknown>;
export function data(event: { payload: string | null }): Json { try { const value: unknown = JSON.parse(event.payload ?? '{}'); return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {}; } catch { return {}; } }
export function events(store: LedgerStore, id: string, kinds: readonly string[]) { return [...eventsOfKinds(store, id, kinds)]; }
export function capped(value: unknown): unknown { if (typeof value === 'string') return value.slice(0, 4000); if (Array.isArray(value)) return value.map(capped); if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, capped(v)])); return value; }
export function proposalFrom(x: unknown): ExperimentProposal { return JSON.parse(JSON.stringify(x)) as ExperimentProposal; }

import { eventsOfKinds } from '../ledger/store.js';
export async function runG2Batch(ctx: G2BatchContext, opts: G2BatchOptions): Promise<G2BatchResult> {
  const { store, missionId, profile, source, contextPaths, maxContainers, requestsPerCall, deps } = ctx;
  const current = () => store.getMission(missionId)!;
  const all = (kind: string) => events(store, missionId, [kind]);
  const mine = (kind: string) => all(kind).filter(e => data(e).batch === (opts.batch === null ? undefined : opts.batch));
  const append = (kind: string, payload: unknown) => { const m = current(); store.appendEvent(missionId, m.seq, kind, JSON.stringify(capped(opts.batch === null ? payload : { batch: opts.batch, ...(payload as Json) })), { state: m.state, checkpoint: null }); };
  const resolveUncertain = (opId: string): void => { if (store.listUnresolved(missionId).some(item => item.id === opId)) store.recordResult(missionId, current().seq, opId, 'uncertain'); };
  const batch = opts.batch;
  const completed = batch === null ? undefined : mine('g2.batch-completed')[0];
  if (completed) { const x = data(completed); return { investigator: x.investigator as G2BatchResult['investigator'], failedOutcome: typeof x.failedOutcome === 'string' ? x.failedOutcome : null, proposed: Number(x.proposed ?? 0), rejected: Number(x.rejected ?? 0), accepted: Array.isArray(x.accepted) ? x.accepted.map(String) : [], novel: Array.isArray(x.novel) ? x.novel.map(String) : [], exactDuplicates: Array.isArray(x.exactDuplicates) ? x.exactDuplicates.map(String) : [], behaviouralDuplicates: Array.isArray(x.behaviouralDuplicates) ? x.behaviouralDuplicates.map(String) : [] }; }
  const opId = batch === null ? 'g2-investigator' : `g2-investigator-b${batch}`;
  let investigator: G2BatchResult['investigator'] = mine('g2.investigator-failed').length ? 'failed' : mine('g2.investigator-uncertain').length ? 'uncertain' : 'succeeded';
  let failedOutcome: string | null = mine('g2.investigator-failed').length ? String(data(mine('g2.investigator-failed')[0]!).outcome ?? 'unknown') : null;
  if (!mine('g2.experiments-proposed').length && investigator === 'succeeded') {
    const existingIntent = store.getIntentDescriptor(missionId, opId) !== undefined || store.listUnresolved(missionId).some(item => item.id === opId);
    if (existingIntent) {
      const attempt = store.listInferenceAttempts(missionId).find(item => item.id === opId);
      if (attempt?.status === 'reserved') store.settleInferenceAttempt(missionId, opId, 'unknown');
      resolveUncertain(opId);
      append('g2.investigator-uncertain', {});
      investigator = 'uncertain';
    } else {
      const files = contextPaths.map(path => { const text = source.readFile(path); if (text === null) throw new Error('context-missing'); return { path, text }; });
      const prompt = buildInvestigatorPrompt({ profile, files, focus: opts.focus, maxExperiments: opts.maxExperiments, memory: opts.batch === null ? null : opts.memory });
      const promptSha256 = sha256Hex(prompt), limits: InferenceBudgetLimits = { requestsPerMinute: 60, tokensPerMinute: 10000000, requestsPerDay: 1000 };
      store.reserveInferenceAttempt(missionId, opId, 200000, limits, deps.nowMs?.() ?? Date.now(), requestsPerCall);
      const descriptor = { purpose: 'investigator', promptSha256 }, kind = 'g2.inference'; let m = current();
      store.recordIntent(missionId, m.seq, { id: opId, kind, requestSha256: intentDescriptorSha256(missionId, { id: opId, kind }, descriptor) }, descriptor);
      let receipt;
      try { receipt = await deps.investigator(prompt, requestsPerCall, deps.signal); }
      catch (error) { store.settleInferenceAttempt(missionId, opId, 'unknown'); throw error; }
      store.settleInferenceAttempt(missionId, opId, receipt.outcome === 'completed' ? 'succeeded' : receipt.usage ? 'failed' : 'unknown', receipt.usage ?? undefined);
      m = current(); store.recordResult(missionId, m.seq, opId, receipt.sessionId ?? `none-${receipt.outcome}`);
      if (receipt.outcome !== 'completed' || receipt.toolCalls !== 0) { failedOutcome = receipt.outcome; investigator = 'failed'; append('g2.investigator-failed', { outcome: receipt.outcome, toolCalls: receipt.toolCalls }); }
      else {
        const parsed = parseExperimentBatch(receipt.text, opts.maxExperiments);
        const accepted: string[] = [], rejected: { index: number; id: string | null; problems: readonly string[] }[] = parsed.rejected.map(item => ({ index: item.index, id: item.id, problems: item.problems }));
        const novel: string[] = [], exactDuplicates: string[] = [], behaviouralDuplicates: string[] = [];
        for (const item of parsed.rejected) if (item.index >= 0 && item.proposal && typeof item.proposal === 'object' && !Array.isArray(item.proposal)) append('g2.experiment-rejected', { index: item.index, id: item.id, problems: item.problems.slice(0,16), proposal: canonicalJson(item.proposal).slice(0,4000) });
        for (const [proposalIndex, candidate] of parsed.proposals.entries()) {
          const index = parsed.indices[proposalIndex] ?? proposalIndex, problems = checkProposal(candidate, profile, source);
          if (problems.length) { rejected.push({ index, id: candidate.id, problems: problems.slice(0,16) }); append('g2.experiment-rejected', { index, id: candidate.id, problems: problems.slice(0,16), proposal: canonicalJson(candidate).slice(0,4000) }); if (batch !== null) append('g2.novelty', { experimentId: candidate.id, exact: experimentIdentity(candidate).exact, behavioural: experimentIdentity(candidate).behavioural, verdict: 'rejected' }); continue; }
          const proposal = proposalFrom(candidate);
          let verdict: string = 'novel';
          if (batch !== null) {
            const identity = experimentIdentity(proposal), prior = [...eventsOfKinds(store, missionId, ['g2.novelty'])].map(data);
            if (prior.some(x => x.exact === identity.exact)) verdict = 'exact-duplicate'; else if (prior.some(x => x.behavioural === identity.behavioural)) verdict = 'behavioural-duplicate';
            append('g2.novelty', { experimentId: proposal.id, exact: identity.exact, behavioural: identity.behavioural, verdict });
          }
          if (verdict === 'novel') { append('g2.experiment', { ...proposal, artifact: { ...proposal.artifact, sha256: proposal.artifact.sha256, claimedSha256: proposal.artifact.claimedSha256 } }); accepted.push(proposal.id); novel.push(proposal.id); }
          else if (verdict === 'exact-duplicate') exactDuplicates.push(proposal.id); else behaviouralDuplicates.push(proposal.id);
        }
        append('g2.experiments-proposed', { sessionId: receipt.sessionId, accepted, rejected });
      }
    }
  }
  if (!mine('g2.experiments-proposed').length && investigator === 'succeeded') append('g2.experiments-proposed', { sessionId: null, accepted: [], rejected: [] });
  const proposals = mine('g2.experiment').map(event => proposalFrom(data(event)));
  if (batch === null) return { investigator, failedOutcome, proposed: proposals.length, rejected: 0, accepted: proposals.map(p => p.id), novel: proposals.map(p => p.id), exactDuplicates: [], behaviouralDuplicates: [] };
  const novelty = mine('g2.novelty').map(data);
  return { investigator, failedOutcome, proposed: mine('g2.experiments-proposed').reduce((n,e) => n + (Array.isArray(data(e).accepted) ? (data(e).accepted as unknown[]).length : 0) + (Array.isArray(data(e).rejected) ? (data(e).rejected as unknown[]).length : 0), 0), rejected: novelty.filter(x => x.verdict === 'rejected').length, accepted: proposals.map(p => p.id), novel: novelty.filter(x => x.verdict === 'novel').map(x => String(x.experimentId)), exactDuplicates: novelty.filter(x => x.verdict === 'exact-duplicate').map(x => String(x.experimentId)), behaviouralDuplicates: novelty.filter(x => x.verdict === 'behavioural-duplicate').map(x => String(x.experimentId)) };
}

export async function adjudicateG2Batch(ctx: G2BatchContext, opts: G2BatchOptions): Promise<void> {
  const { store, missionId, profile, source, contextPaths, maxContainers, requestsPerCall, deps } = ctx;
  const current = () => store.getMission(missionId)!;
  const all = (kind: string) => events(store, missionId, [kind]);
  const mine = (kind: string) => all(kind).filter(e => data(e).batch === (opts.batch === null ? undefined : opts.batch));
  const append = (kind: string, payload: unknown) => { const m = current(); store.appendEvent(missionId, m.seq, kind, JSON.stringify(capped(opts.batch === null ? payload : { batch: opts.batch, ...(payload as Json) })), { state: m.state, checkpoint: null }); };
  const resolveUncertain = (opId: string): void => { if (store.listUnresolved(missionId).some(item => item.id === opId)) store.recordResult(missionId, current().seq, opId, 'uncertain'); };
  const proposals = new Map<string, ExperimentProposal>();
  for (const event of mine('g2.experiment')) { const p = proposalFrom(data(event)); proposals.set(p.id, p); }
  const classified = new Set(mine('g2.experiment-classified').map(event => String(data(event).experimentId)));
  for (const proposal of [...proposals.values()].sort((a, b) => a.id.localeCompare(b.id))) {
    if (classified.has(proposal.id)) continue;
    const runsSoFar = mine('g2.experiment-run').map(event => data(event)).filter(x => x.experimentId === proposal.id);
    const prefix = opts.batch === null ? `experiment:${proposal.id}:` : `experiment:b${opts.batch}:${proposal.id}:`;
    // Container reservations are written by the sandbox without a batch field; the purpose prefix scopes them to this batch.
    const reservedRuns = all('g2.container-reserved').filter(event => String(data(event).purpose ?? '').startsWith(prefix)).length;
    if (reservedRuns > runsSoFar.length || (runsSoFar.length && runsSoFar.length < profile.experiment.runs)) { append('g2.experiment-classified', { experimentId: proposal.id, status: 'infrastructure', reason: 'interrupted', failing: [] }); continue; }
    const outcomes: RunOutcome[] = [];
    try {
      for (let run = 1; run <= profile.experiment.runs; run++) {
        const command = { argv: profile.experiment.argv, workdir: profile.experiment.workdir, timeoutMs: Math.min(profile.experiment.timeoutMs, proposal.resources.timeoutMs) };
        const purpose = opts.batch === null ? `experiment:${proposal.id}:${run}` : `experiment:b${opts.batch}:${proposal.id}:${run}`;
        const result = await runSandboxed({ store, missionId }, deps.docker, { profile, imageId: ctx.imageId, command, stdin: new TextEncoder().encode(proposal.artifact.content), purpose, maxContainers, signal: deps.signal });
        const observation = parseTapObservation(result.stdout); outcomes.push({ exitCode: result.exitCode, timedOut: result.timedOut, truncated: result.truncated, observation });
        append('g2.experiment-run', { experimentId: proposal.id, run, exitCode: result.exitCode, timedOut: result.timedOut, truncated: result.truncated, oomKilled: result.oomKilled, observation });
      }
    } catch (error) {
      if (!(error instanceof G2BudgetError)) throw error;
      for (const remaining of [...proposals.values()].sort((a, b) => a.id.localeCompare(b.id))) if (!classified.has(remaining.id) && remaining.id >= proposal.id) append('g2.experiment-classified', { experimentId: remaining.id, status: 'infrastructure', reason: 'container-budget', failing: [] });
      break;
    }
    append('g2.experiment-classified', { experimentId: proposal.id, ...classifyRuns(outcomes, profile.experiment.runs) });
  }
  const sourceFiles = contextPaths.map(path => ({ path, text: source.readFile(path) ?? '' }));
  for (const event of mine('g2.experiment')) {
    const proposal = proposalFrom(data(event));
    if (mine('g2.finding').some(f => data(f).experimentId === proposal.id)) continue;
    const classification = mine('g2.experiment-classified').map(data).find(x => x.experimentId === proposal.id);
    if (!classification) continue;
    const status = String(classification.status);
    if (status !== 'suspected') {
      const known: readonly ExperimentStatus[] = ['held', 'nondeterministic', 'infrastructure', 'invalid'];
      const settled = known.find(k => k === status) ?? 'invalid';
      append('g2.finding', { experimentId: proposal.id, classification: finalClassification(settled, null, []).classification, reason: String(classification.reason ?? 'status') }); continue;
    }
    const opId = opts.batch === null ? `g2-judge-${proposal.id}` : `g2-judge-b${opts.batch}-${proposal.id}`;
    const unresolved = store.getIntentDescriptor(missionId, opId) !== undefined || store.listUnresolved(missionId).some(item => item.id === opId);
    if (unresolved) {
      const attempt = store.listInferenceAttempts(missionId).find(item => item.id === opId);
      if (attempt?.status === 'reserved') store.settleInferenceAttempt(missionId, opId, 'unknown');
      resolveUncertain(opId); append('g2.finding', { experimentId: proposal.id, classification: 'suspected-unconfirmed', reason: 'judge-uncertain' }); continue;
    }
    const run = mine('g2.experiment-run').map(data).find(x => x.experimentId === proposal.id && x.run === 1);
    const observation = run?.observation as { results?: readonly { name: string; failure: string | null; ok: boolean; directive: string | null }[] } | undefined;
    const failing = (observation?.results ?? []).filter(item => !item.ok && item.directive === null).map(item => ({ name: item.name, failure: item.failure }));
    const cited = proposal.expected.evidence.map(c => { const text = source.readFile(c.path) ?? ''; return { path: c.path, startLine: c.startLine, endLine: c.endLine, text: text.split(/\r?\n/).slice(c.startLine - 1, c.endLine).join('\n') }; });
    const prompt = buildJudgePrompt({ profile, claim: proposal.expected.behaviour, cited, files: sourceFiles, artifact: proposal.artifact.content, failing });
    const promptSha256 = sha256Hex(prompt), limits: InferenceBudgetLimits = { requestsPerMinute: 60, tokensPerMinute: 10000000, requestsPerDay: 1000 };
    store.reserveInferenceAttempt(missionId, opId, 200000, limits, deps.nowMs?.() ?? Date.now(), requestsPerCall);
    const descriptor = { purpose: 'judge', experimentId: proposal.id, promptSha256 }, kind = 'g2.inference'; let m = current();
    store.recordIntent(missionId, m.seq, { id: opId, kind, requestSha256: intentDescriptorSha256(missionId, { id: opId, kind }, descriptor) }, descriptor);
    let receipt;
    try { receipt = await deps.judge(prompt, requestsPerCall, deps.signal); }
    catch (error) { store.settleInferenceAttempt(missionId, opId, 'unknown'); throw error; }
    store.settleInferenceAttempt(missionId, opId, receipt.outcome === 'completed' ? 'succeeded' : receipt.usage ? 'failed' : 'unknown', receipt.usage ?? undefined);
    m = current(); store.recordResult(missionId, m.seq, opId, receipt.sessionId ?? `none-${receipt.outcome}`);
    const verdict = receipt.outcome === 'completed' && receipt.toolCalls === 0 ? parseJudgeVerdict(receipt.text) : null;
    const problems = verdict?.evidence.map(c => checkCitation(c, profile.evidence.citationRoots, source)).filter((x): x is string => x !== null) ?? [];
    append('g2.finding', { experimentId: proposal.id, ...finalClassification('suspected', verdict, problems), judgeSessionId: receipt.sessionId, verdict });
  }
  if (opts.batch !== null && !mine('g2.batch-completed').length) {
    const proposed = mine('g2.experiments-proposed').reduce((n,e) => n + (Array.isArray(data(e).accepted) ? (data(e).accepted as unknown[]).length : 0) + (Array.isArray(data(e).rejected) ? (data(e).rejected as unknown[]).length : 0), 0);
    const novelty = mine('g2.novelty').map(data), accepted = novelty.filter(x => x.verdict !== 'rejected').map(x => String(x.experimentId));
    const result = { investigator: mine('g2.investigator-failed').length ? 'failed' : mine('g2.investigator-uncertain').length ? 'uncertain' : 'succeeded', proposed, rejected: novelty.filter(x => x.verdict === 'rejected').length, accepted, novel: novelty.filter(x => x.verdict === 'novel').map(x => String(x.experimentId)), exactDuplicates: novelty.filter(x => x.verdict === 'exact-duplicate').map(x => String(x.experimentId)), behaviouralDuplicates: novelty.filter(x => x.verdict === 'behavioural-duplicate').map(x => String(x.experimentId)) };
    append('g2.batch-completed', result);
  }
}
