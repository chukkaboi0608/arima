import { execFileSync } from 'node:child_process';
import type { DiscoveryInvoker } from '../investigation/discovery-stage.js';
import type { LedgerStore, MissionState, InferenceBudgetLimits } from '../ledger/store.js';
import { eventsOfKinds, intentDescriptorSha256 } from '../ledger/store.js';
import { canTransitionMissionState } from '../m4/scheduler.js';
import { buildG2Environment, removeG2Image } from './environment.js';
import type { G2Docker } from './sandbox.js';
import { G2BudgetError, reconcileG2Containers, runSandboxed } from './sandbox.js';
import type { ExecutionProfile } from './profile.js';
import type { ProfileApproval } from './approval.js';
import { canonicalJson, sha256Hex } from './canonical.js';
import { checkCitation, checkProposal, parseExperimentBatch, type ExperimentProposal, type SourceView } from './experiment.js';
import { classifyRuns, finalClassification, parseJudgeVerdict, type ExperimentStatus, type FindingClass, type RunOutcome } from './adjudication.js';
import { parseTapObservation } from './observation.js';
import { buildInvestigatorPrompt, buildJudgePrompt } from './prompts.js';

export interface G2MissionDeps { readonly docker: G2Docker; readonly investigator: DiscoveryInvoker; readonly judge: DiscoveryInvoker; readonly signal: AbortSignal; readonly nowMs?: () => number }
export interface G2MissionOptions { readonly store: LedgerStore; readonly missionId: string; readonly profile: ExecutionProfile; readonly approval: ProfileApproval; readonly repoPath: string; readonly focus: string; readonly contextPaths: readonly string[]; readonly maxExperiments: number; readonly maxContainers: number; readonly requestsPerCall: number; readonly deadlineUtc: string }
export interface G2MissionResult { readonly missionId: string; readonly terminalState: MissionState; readonly resumed: boolean; readonly findings: readonly { experimentId: string; classification: FindingClass; reason: string }[] }

export function gitSourceView(repoPath: string, commit: string): SourceView {
  const cache = new Map<string, string | null>();
  return { readFile(path) {
    if (!cache.has(path)) {
      try { cache.set(path, execFileSync('/usr/bin/git', ['--no-replace-objects', '-C', repoPath, 'show', `${commit}:${path}`], { encoding: 'utf8', env: {}, maxBuffer: 1024 * 1024 })); }
      catch { cache.set(path, null); }
    }
    return cache.get(path) ?? null;
  } };
}

type Json = Record<string, unknown>;
function data(event: { payload: string | null }): Json { try { const value: unknown = JSON.parse(event.payload ?? '{}'); return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {}; } catch { return {}; } }
function events(store: LedgerStore, id: string, kinds: readonly string[]) { return [...eventsOfKinds(store, id, kinds)]; }
function capped(value: unknown): unknown { if (typeof value === 'string') return value.slice(0, 4000); if (Array.isArray(value)) return value.map(capped); if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, capped(v)])); return value; }
function hasPath(path: string, roots: readonly string[]): boolean { return roots.some(root => path === root || path.startsWith(`${root}/`)); }
function proposalFrom(x: unknown): ExperimentProposal { return JSON.parse(JSON.stringify(x)) as ExperimentProposal; }

export async function runG2Mission(deps: G2MissionDeps, o: G2MissionOptions): Promise<G2MissionResult> {
  if (o.maxContainers > o.approval.scope.maxContainers || o.maxExperiments > o.approval.scope.maxExperiments || o.requestsPerCall * (1 + o.maxExperiments) > o.approval.scope.maxRequests) throw new Error('G2 approval scope exceeded.');
  for (const path of o.contextPaths) if (!hasPath(path, o.profile.source.includePaths)) throw new Error('context-outside-profile');
  const config = { kind: 'g2-investigation', profileSha256: o.approval.profileSha256, approvalSha256: o.approval.fileSha256, focus: o.focus, contextPaths: [...o.contextPaths].sort((a, b) => a < b ? -1 : a > b ? 1 : 0), maxExperiments: o.maxExperiments, maxContainers: o.maxContainers, requestsPerCall: o.requestsPerCall };
  const configHash = sha256Hex(canonicalJson(config));
  const prior = o.store.getMission(o.missionId);
  const resumed = !!prior;
  if (!prior) {
    o.store.createMission({ id: o.missionId, configSha256: configHash, baselineSha: o.profile.source.commit, deadlineUtc: o.deadlineUtc });
    const m = o.store.getMission(o.missionId)!;
    o.store.appendEvent(o.missionId, m.seq, 'g2.configured', JSON.stringify({ ...config, profile: { id: o.profile.id }, approval: { approvedBy: o.approval.approvedBy, basis: o.approval.basis } }), { state: 'CREATED', checkpoint: null });
  } else if (prior.configSha256 !== configHash) throw new Error('G2 configuration differs from recorded mission.');
  const current = () => o.store.getMission(o.missionId)!;
  const all = (kind: string) => events(o.store, o.missionId, [kind]);
  const findings = () => all('g2.finding').map(event => { const x = data(event); return { experimentId: String(x.experimentId ?? ''), classification: x.classification as FindingClass, reason: String(x.reason ?? '') }; }).sort((a, b) => a.experimentId.localeCompare(b.experimentId));
  if (prior && ['COMPLETED', 'PARTIAL', 'FAILED', 'STOPPED'].includes(prior.state)) return { missionId: o.missionId, terminalState: prior.state, resumed: true, findings: findings() };
  // An operation whose outcome is unknown is closed as 'uncertain' so it is never reconciled or replayed again.
  const resolveUncertain = (opId: string): void => {
    if (o.store.listUnresolved(o.missionId).some(item => item.id === opId)) o.store.recordResult(o.missionId, current().seq, opId, 'uncertain');
  };
  const append = (kind: string, payload: unknown, state = current().state) => { const m = current(); o.store.appendEvent(o.missionId, m.seq, kind, JSON.stringify(capped(payload)), { state, checkpoint: null }); };
  const advance = (kind: string, payload: unknown, state: MissionState) => { if (!canTransitionMissionState(current().state, state)) throw new Error('Invalid G2 mission transition.'); append(kind, payload, state); };
  const source = gitSourceView(o.repoPath, o.profile.source.commit);
  let imageTag: string | null = null;
  try {
    // Every run (first or resumed) first removes whatever an interrupted earlier run left behind.
    const owners = await reconcileG2Containers({ store: o.store, missionId: o.missionId }, deps.docker);
    if (!all('g2.reconciled').length || owners.length) append('g2.reconciled', { owners });
    const environment = all('g2.environment')[0];
    if (!environment) {
      if (current().state === 'CREATED') advance('g2.preflight', { profileSha256: o.approval.profileSha256 }, 'PREFLIGHT');
      const env = await buildG2Environment({ store: o.store, missionId: o.missionId }, deps.docker, { profile: o.profile, repoPath: o.repoPath, maxContainers: o.maxContainers, signal: deps.signal });
      imageTag = env.imageTag;
      advance('g2.baselined', { imageId: env.imageId }, 'BASELINED');
    } else {
      imageTag = String(data(environment).imageTag ?? '');
      const inspected = await deps.docker('inspect', ['--type=image', '--format={{json .}}', imageTag], { timeoutMs: 30000, signal: deps.signal, stdoutLimitBytes: 262144 });
      if (!inspected.ok) throw new Error('environment-image-missing');
      if (current().state === 'CREATED') advance('g2.preflight', { profileSha256: o.approval.profileSha256 }, 'PREFLIGHT');
      if (current().state === 'PREFLIGHT') advance('g2.baselined', { imageId: data(environment).imageId }, 'BASELINED');
    }
    const proposals = new Map<string, ExperimentProposal>();
    let investigatorSucceeded = !all('g2.investigator-failed').length && !all('g2.investigator-uncertain').length;
    if (!all('g2.experiments-proposed').length && investigatorSucceeded) {
      const opId = 'g2-investigator';
      const existingIntent = o.store.getIntentDescriptor(o.missionId, opId) !== undefined || o.store.listUnresolved(o.missionId).some(item => item.id === opId);
      if (existingIntent) {
        const attempt = o.store.listInferenceAttempts(o.missionId).find(item => item.id === opId);
        if (attempt?.status === 'reserved') o.store.settleInferenceAttempt(o.missionId, opId, 'unknown');
        resolveUncertain(opId);
        append('g2.investigator-uncertain', {});
        investigatorSucceeded = false;
      } else {
        const files = o.contextPaths.map(path => { const text = source.readFile(path); if (text === null) throw new Error('context-missing'); return { path, text }; });
        const prompt = buildInvestigatorPrompt({ profile: o.profile, files, focus: o.focus, maxExperiments: o.maxExperiments });
        const promptSha256 = sha256Hex(prompt);
        const limits: InferenceBudgetLimits = { requestsPerMinute: 60, tokensPerMinute: 10000000, requestsPerDay: 1000 };
        o.store.reserveInferenceAttempt(o.missionId, opId, 200000, limits, deps.nowMs?.() ?? Date.now(), o.requestsPerCall);
        const descriptor = { purpose: 'investigator', promptSha256 };
        const kind = 'g2.inference';
        let m = current();
        o.store.recordIntent(o.missionId, m.seq, { id: opId, kind, requestSha256: intentDescriptorSha256(o.missionId, { id: opId, kind }, descriptor) }, descriptor);
        let receipt;
        try { receipt = await deps.investigator(prompt, o.requestsPerCall, deps.signal); }
        catch (error) { o.store.settleInferenceAttempt(o.missionId, opId, 'unknown'); throw error; }
        o.store.settleInferenceAttempt(o.missionId, opId, receipt.outcome === 'completed' ? 'succeeded' : receipt.usage ? 'failed' : 'unknown', receipt.usage ?? undefined);
        m = current();
        o.store.recordResult(o.missionId, m.seq, opId, receipt.sessionId ?? `none-${receipt.outcome}`);
        if (receipt.outcome !== 'completed' || receipt.toolCalls !== 0) {
          append('g2.investigator-failed', { outcome: receipt.outcome, toolCalls: receipt.toolCalls });
          investigatorSucceeded = false;
        } else {
          const batch = parseExperimentBatch(receipt.text, o.maxExperiments);
          const accepted: string[] = [], rejected: { index: number; id: string | null; problems: readonly string[] }[] = batch.rejected.map(item => ({ index: item.index, id: item.id, problems: item.problems }));
          for (const item of batch.rejected) if (item.index >= 0 && item.proposal && typeof item.proposal === 'object' && !Array.isArray(item.proposal)) append('g2.experiment-rejected', { index: item.index, id: item.id, problems: item.problems.slice(0,16), proposal: canonicalJson(item.proposal).slice(0,4000) });
          for (const [proposalIndex, candidate] of batch.proposals.entries()) {
            const index = batch.indices[proposalIndex] ?? proposalIndex;
            const problems = checkProposal(candidate, o.profile, source);
            if (problems.length) { rejected.push({ index, id: candidate.id, problems: problems.slice(0,16) }); append('g2.experiment-rejected', { index, id: candidate.id, problems: problems.slice(0,16), proposal: canonicalJson(candidate).slice(0,4000) }); continue; }
            const proposal = proposalFrom(candidate);
            append('g2.experiment', { ...proposal, artifact: { ...proposal.artifact, sha256: proposal.artifact.sha256, claimedSha256: proposal.artifact.claimedSha256 } });
            proposals.set(proposal.id, proposal);
            accepted.push(proposal.id);
          }
          append('g2.experiments-proposed', { sessionId: receipt.sessionId, accepted, rejected });
        }
      }
    }
    if (!all('g2.experiments-proposed').length && investigatorSucceeded) append('g2.experiments-proposed', { sessionId: null, accepted: [], rejected: [] });
    for (const event of all('g2.experiment')) { const p = proposalFrom(data(event)); proposals.set(p.id, p); }
    const skipped = !investigatorSucceeded;
    if (current().state === 'BASELINED') advance('g2.experimenting', skipped ? { skipped: true } : {}, 'DISCOVERING');
    if (!skipped) {
      const classified = new Set(all('g2.experiment-classified').map(event => String(data(event).experimentId)));
      for (const proposal of [...proposals.values()].sort((a, b) => a.id.localeCompare(b.id))) {
        if (classified.has(proposal.id)) continue;
        const runsSoFar = all('g2.experiment-run').map(event => data(event)).filter(x => x.experimentId === proposal.id);
        // Any container ever reserved for this experiment without a recorded run means a run was interrupted: never replay it.
        const reservedRuns = all('g2.container-reserved').filter(event => String(data(event).purpose ?? '').startsWith(`experiment:${proposal.id}:`)).length;
        if (reservedRuns > runsSoFar.length || (runsSoFar.length && runsSoFar.length < o.profile.experiment.runs)) { append('g2.experiment-classified', { experimentId: proposal.id, status: 'infrastructure', reason: 'interrupted', failing: [] }); continue; }
        const outcomes: RunOutcome[] = [];
        try {
          for (let run = 1; run <= o.profile.experiment.runs; run++) {
            const command = { argv: o.profile.experiment.argv, workdir: o.profile.experiment.workdir, timeoutMs: Math.min(o.profile.experiment.timeoutMs, proposal.resources.timeoutMs) };
            const result = await runSandboxed({ store: o.store, missionId: o.missionId }, deps.docker, { profile: o.profile, imageId: String(data(environment ?? all('g2.environment')[0]!).imageId ?? ''), command, stdin: new TextEncoder().encode(proposal.artifact.content), purpose: `experiment:${proposal.id}:${run}`, maxContainers: o.maxContainers, signal: deps.signal });
            const observation = parseTapObservation(result.stdout);
            outcomes.push({ exitCode: result.exitCode, timedOut: result.timedOut, truncated: result.truncated, observation });
            append('g2.experiment-run', { experimentId: proposal.id, run, exitCode: result.exitCode, timedOut: result.timedOut, truncated: result.truncated, oomKilled: result.oomKilled, observation });
          }
        } catch (error) {
          if (!(error instanceof G2BudgetError)) throw error;
          for (const remaining of [...proposals.values()].sort((a, b) => a.id.localeCompare(b.id))) if (!classified.has(remaining.id) && remaining.id >= proposal.id) append('g2.experiment-classified', { experimentId: remaining.id, status: 'infrastructure', reason: 'container-budget', failing: [] });
          break;
        }
        const classification = classifyRuns(outcomes, o.profile.experiment.runs);
        append('g2.experiment-classified', { experimentId: proposal.id, ...classification });
      }
    }
    if (current().state === 'DISCOVERING') advance('g2.adjudicating', skipped ? { skipped: true } : {}, 'ADJUDICATING');
    const sourceFiles = o.contextPaths.map(path => ({ path, text: source.readFile(path) ?? '' }));
    for (const event of all('g2.experiment')) {
      const proposal = proposalFrom(data(event));
      if (all('g2.finding').some(f => data(f).experimentId === proposal.id)) continue;
      const classification = all('g2.experiment-classified').map(data).find(x => x.experimentId === proposal.id);
      if (!classification) continue;
      const status = String(classification.status);
      if (status !== 'suspected') {
        const known: readonly ExperimentStatus[] = ['held', 'nondeterministic', 'infrastructure', 'invalid'];
        const settled = known.find(k => k === status) ?? 'invalid';
        // The executor's own reason (e.g. 'interrupted', 'timeout', 'all-held') is the evidence for a non-suspected finding.
        append('g2.finding', { experimentId: proposal.id, classification: finalClassification(settled, null, []).classification,
          reason: String(classification.reason ?? 'status') });
        continue;
      }
      const opId = `g2-judge-${proposal.id}`;
      const unresolved = o.store.getIntentDescriptor(o.missionId, opId) !== undefined || o.store.listUnresolved(o.missionId).some(item => item.id === opId);
      if (unresolved) {
        const attempt = o.store.listInferenceAttempts(o.missionId).find(item => item.id === opId);
        if (attempt?.status === 'reserved') o.store.settleInferenceAttempt(o.missionId, opId, 'unknown');
        resolveUncertain(opId);
        append('g2.finding', { experimentId: proposal.id, classification: 'suspected-unconfirmed', reason: 'judge-uncertain' });
        continue;
      }
      const run = all('g2.experiment-run').map(data).find(x => x.experimentId === proposal.id && x.run === 1);
      const observation = run?.observation as { results?: readonly { name: string; failure: string | null; ok: boolean; directive: string | null }[] } | undefined;
      const failing = (observation?.results ?? []).filter(item => !item.ok && item.directive === null).map(item => ({ name: item.name, failure: item.failure }));
      const cited = proposal.expected.evidence.map(c => { const text = source.readFile(c.path) ?? ''; return { path: c.path, startLine: c.startLine, endLine: c.endLine, text: text.split(/\r?\n/).slice(c.startLine - 1, c.endLine).join('\n') }; });
      const prompt = buildJudgePrompt({ profile: o.profile, claim: proposal.expected.behaviour, cited, files: sourceFiles, artifact: proposal.artifact.content, failing });
      const promptSha256 = sha256Hex(prompt), limits: InferenceBudgetLimits = { requestsPerMinute: 60, tokensPerMinute: 10000000, requestsPerDay: 1000 };
      o.store.reserveInferenceAttempt(o.missionId, opId, 200000, limits, deps.nowMs?.() ?? Date.now(), o.requestsPerCall);
      const descriptor = { purpose: 'judge', experimentId: proposal.id, promptSha256 }, kind = 'g2.inference';
      let m = current();
      o.store.recordIntent(o.missionId, m.seq, { id: opId, kind, requestSha256: intentDescriptorSha256(o.missionId, { id: opId, kind }, descriptor) }, descriptor);
      let receipt;
      try { receipt = await deps.judge(prompt, o.requestsPerCall, deps.signal); }
      catch (error) { o.store.settleInferenceAttempt(o.missionId, opId, 'unknown'); throw error; }
      o.store.settleInferenceAttempt(o.missionId, opId, receipt.outcome === 'completed' ? 'succeeded' : receipt.usage ? 'failed' : 'unknown', receipt.usage ?? undefined);
      m = current();
      o.store.recordResult(o.missionId, m.seq, opId, receipt.sessionId ?? `none-${receipt.outcome}`);
      const verdict = receipt.outcome === 'completed' && receipt.toolCalls === 0 ? parseJudgeVerdict(receipt.text) : null;
      const problems = verdict?.evidence.map(c => checkCitation(c, o.profile.evidence.citationRoots, source)).filter((x): x is string => x !== null) ?? [];
      append('g2.finding', { experimentId: proposal.id, ...finalClassification('suspected', verdict, problems), judgeSessionId: receipt.sessionId, verdict });
    }
    if (current().state === 'BASELINED') advance('g2.experimenting', { skipped: true }, 'DISCOVERING');
    if (current().state === 'DISCOVERING') advance('g2.adjudicating', { skipped: true }, 'ADJUDICATING');
    advance('g2.reporting', {}, 'REPORTING');
    if (imageTag) { await removeG2Image(deps.docker, imageTag); append('g2.environment-removed', { tag: imageTag }); }
    const resultEvents = findings();
    const classes = all('g2.experiment-classified').map(data);
    const complete = investigatorSucceeded && [...proposals.keys()].every(id => resultEvents.some(f => f.experimentId === id)) && !classes.some(c => c.status === 'infrastructure' || c.status === 'nondeterministic');
    const acceptedCount = proposals.size;
    const terminalState: MissionState = complete && acceptedCount > 0 ? 'COMPLETED' : 'PARTIAL';
    const finalReason = acceptedCount === 0 ? 'no-accepted-experiments' : !investigatorSucceeded ? (all('g2.investigator-uncertain').length ? 'investigator-uncertain' : 'investigator-failed') : classes.some(c => c.status === 'infrastructure' || c.status === 'nondeterministic') ? 'unsettled-experiments' : 'all-experiments-adjudicated';
    const counts = Object.fromEntries((['confirmed-defect', 'suspected-unconfirmed', 'rejected-unsupported', 'held', 'nondeterministic', 'infrastructure', 'invalid'] as FindingClass[]).map(c => [c, resultEvents.filter(f => f.classification === c).length]));
    advance('g2.finalized', { terminalState, counts, reason: finalReason }, terminalState);
    return { missionId: o.missionId, terminalState, resumed, findings: findings() };
  } catch (error) {
    const m = current();
    if (canTransitionMissionState(m.state, 'FAILED')) append('g2.failed', { message: (error instanceof Error ? error.message : 'failure').slice(0, 4000) }, 'FAILED');
    if (!imageTag) imageTag = String(data(all('g2.environment')[0] ?? { payload: '{}' }).imageTag ?? '') || null;
    if (imageTag) { try { await removeG2Image(deps.docker, imageTag); } catch { /* best effort cleanup */ } }
    throw error;
  }
}
