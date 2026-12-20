import { execFileSync } from 'node:child_process';
import type { DiscoveryInvoker } from '../investigation/discovery-stage.js';
import type { LedgerStore, MissionState } from '../ledger/store.js';
import { canTransitionMissionState } from '../m4/scheduler.js';
import { buildG2Environment, removeG2Image } from './environment.js';
import type { G2Docker } from './sandbox.js';
import { reconcileG2Containers } from './sandbox.js';
import type { ExecutionProfile } from './profile.js';
import type { ProfileApproval } from './approval.js';
import { canonicalJson, sha256Hex } from './canonical.js';
import type { ExperimentProposal, SourceView } from './experiment.js';
import type { FindingClass } from './adjudication.js';
import { data, events, capped, proposalFrom, runG2Batch, adjudicateG2Batch } from './batch.js';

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
function hasPath(path: string, roots: readonly string[]): boolean { return roots.some(root => path === root || path.startsWith(`${root}/`)); }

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
    const legacyOpts = { batch: null, focus: o.focus, maxExperiments: o.maxExperiments, memory: null } as const;
    const ctx = { store: o.store, missionId: o.missionId, profile: o.profile, approval: o.approval, source, contextPaths: o.contextPaths, imageId: String(data(environment ?? all('g2.environment')[0]!).imageId ?? ''), maxContainers: o.maxContainers, requestsPerCall: o.requestsPerCall, deps };
    const result = await runG2Batch(ctx, legacyOpts);
    if (current().state === 'BASELINED') advance('g2.experimenting', result.investigator !== 'succeeded' ? { skipped: true } : {}, 'DISCOVERING');
    if (current().state === 'DISCOVERING') advance('g2.adjudicating', result.investigator !== 'succeeded' ? { skipped: true } : {}, 'ADJUDICATING');
    await adjudicateG2Batch(ctx, legacyOpts);
    const proposals = new Map<string, ExperimentProposal>();
    for (const event of all('g2.experiment')) { const p = proposalFrom(data(event)); proposals.set(p.id, p); }
    const investigatorSucceeded = result.investigator === 'succeeded';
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
