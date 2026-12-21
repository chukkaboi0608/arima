import type { ScheduledMissionTask } from '../adapters/omega.js';
import type { LedgerStore } from '../ledger/store.js';
import type { ProfileApproval } from './approval.js';
import { adjudicateG2Batch, data, events, runG2Batch } from './batch.js';
import { canonicalJson } from './canonical.js';
import { buildG2Environment, removeG2Image } from './environment.js';
import { investigationMemory, consecutiveNonNovelBatches } from './novelty.js';
import { executionProfileDigest, type ExecutionProfile } from './profile.js';
import { reconcileG2Containers } from './sandbox.js';
import { gitSourceView, type G2MissionDeps } from './mission.js';
import type { G2BatchContext } from './batch.js';

export interface G2AdaptiveLimits {
  readonly maxBatches: number;
  readonly maxExperimentsPerBatch: number;
  readonly maxContainers: number;
  readonly maxDockerMs: number;
  readonly requestsPerCall: number;
  readonly batchEstimateMs: number;
}
export interface G2AdaptiveConfig {
  readonly store: LedgerStore;
  readonly missionId: string;
  readonly profile: ExecutionProfile;
  readonly approval: ProfileApproval;
  readonly repoPath: string;
  readonly contextPaths: readonly string[];
  readonly focus: string;
  readonly limits: G2AdaptiveLimits;
  readonly deps: G2MissionDeps;
  readonly deadlineMs: number;
  readonly reserveMs: number;
  readonly nowMs: () => number;
}
export interface G2AdaptiveSource {
  prepare(): Promise<void>;
  next(): readonly ScheduledMissionTask[];
  obligations(): readonly string[];
  close(): Promise<void>;
}
export const NON_NOVEL_BATCH_LIMIT = 3;

const cmp = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const inside = (path: string, roots: readonly string[]) => roots.some(root => path === root || path.startsWith(`${root}/`));

/** Lines in a text file; a final line break does not start another line. */
function lineCount(content: string | null | undefined): number {
  if (!content) return 0;
  return content.split(/\r?\n/u).length - (/\r?\n$/u.test(content) ? 1 : 0);
}

export function g2AdaptiveSource(c: G2AdaptiveConfig): G2AdaptiveSource {
  const l = c.limits;
  if (!Number.isInteger(l.maxBatches) || l.maxBatches < 1 || l.maxBatches > 400 ||
      !Number.isInteger(l.maxExperimentsPerBatch) || l.maxExperimentsPerBatch < 1 || l.maxExperimentsPerBatch > 8 ||
      !Number.isInteger(l.maxContainers) || l.maxContainers < 1 || !Number.isFinite(l.maxDockerMs) || l.maxDockerMs < 1 ||
      !Number.isInteger(l.requestsPerCall) || l.requestsPerCall < 1 || l.requestsPerCall > 16 ||
      !Number.isFinite(l.batchEstimateMs) || l.batchEstimateMs < 1) throw new Error('Invalid G2 adaptive limits.');
  if (l.maxExperimentsPerBatch > c.approval.scope.maxExperiments || l.maxContainers > c.approval.scope.maxContainers ||
      l.requestsPerCall * (1 + l.maxExperimentsPerBatch) > c.approval.scope.maxRequests) throw new Error('G2 approval scope exceeded.');
  for (const path of c.contextPaths) if (!inside(path, c.profile.source.includePaths)) throw new Error('context-outside-profile');
  const identity = { profileSha256: executionProfileDigest(c.profile), approvalSha256: c.approval.fileSha256,
    contextPaths: [...c.contextPaths].sort(cmp),
    contextLineCounts: Object.fromEntries([...c.contextPaths].sort(cmp).map(path => [path, lineCount(gitSourceView(c.repoPath, c.profile.source.commit).readFile(path))])),
    focus: c.focus, limits: l };
  const all = (kind: string) => events(c.store, c.missionId, [kind]);
  const offered = new Set<number>();
  let imageId = '';
  let imageTag = '';
  const append = (kind: string, payload: unknown) => {
    const mission = c.store.getMission(c.missionId);
    if (!mission) throw new Error('mission missing');
    c.store.appendEvent(c.missionId, mission.seq, kind, JSON.stringify(payload), { state: mission.state, checkpoint: mission.checkpoint });
  };
  const prepare = async (): Promise<void> => {
    const configured = all('g2.adaptive-configured');
    if (configured.length && canonicalJson(data(configured[0]!)) !== canonicalJson(identity)) {
      throw new Error('G2 adaptive configuration differs from the recorded mission.');
    }
    if (!configured.length) append('g2.adaptive-configured', identity);
    if (!all('mission.adaptive-configured').length) append('mission.adaptive-configured', identity);
    const owners = await reconcileG2Containers({ store: c.store, missionId: c.missionId }, c.deps.docker);
    if (owners.length) append('g2.reconciled', { owners });
    const environment = all('g2.environment')[0];
    if (!environment) {
      const built = await buildG2Environment({ store: c.store, missionId: c.missionId }, c.deps.docker,
        { profile: c.profile, repoPath: c.repoPath, maxContainers: l.maxContainers, signal: c.deps.signal });
      imageId = built.imageId;
      imageTag = built.imageTag;
    } else {
      const recorded = data(environment);
      imageId = String(recorded.imageId ?? '');
      imageTag = String(recorded.imageTag ?? '');
      const inspected = await c.deps.docker('inspect', ['--type=image', '--format={{json .}}', imageTag],
        { timeoutMs: 30000, signal: c.deps.signal, stdoutLimitBytes: 262144 });
      if (!inspected.ok) throw new Error('environment-image-missing');
    }
  };
  const next = (): readonly ScheduledMissionTask[] => {
    if (all('g2.stopped').length) return [];
    const completed = all('g2.batch-completed').map(event => Number(data(event).batch)).filter(Number.isInteger);
    const completedSet = new Set(completed);
    const startedSet = new Set<number>();
    for (const event of [...all('g2.novelty'), ...all('g2.experiments-proposed'), ...all('g2.investigator-failed'),
      ...all('g2.investigator-uncertain'), ...all('g2.investigator-succeeded')]) {
      const batch = Number(data(event).batch);
      if (Number.isInteger(batch)) startedSet.add(batch);
    }
    for (const attempt of c.store.listInferenceAttempts(c.missionId)) {
      const match = /^g2-investigator-b(\d+)$/.exec(attempt.id);
      if (match) startedSet.add(Number(match[1]));
    }
    const pending = [...startedSet].sort((a, b) => a - b).find(batch => !completedSet.has(batch));
    // A started batch is offered again only by a new process (resume). Offered again in the same process means its task
    // ended uncertain: stop the stage rather than re-dispatch it.
    if (pending !== undefined && offered.has(pending)) {
      append('g2.stopped', { reason: 'batch-uncertain', completedBatches: completed.length, details: { batch: pending } });
      return [];
    }
    if (pending !== undefined) return [task(pending)];
    let reason: string | undefined;
    let details: Record<string, unknown> = {};
    if (consecutiveNonNovelBatches(c.store, c.missionId) >= NON_NOVEL_BATCH_LIMIT) reason = 'novelty-exhausted';
    else if (completed.length >= l.maxBatches) reason = 'batch-limit';
    else if (all('g2.container-reserved').length + l.maxExperimentsPerBatch * c.profile.experiment.runs > l.maxContainers) reason = 'container-budget';
    else if (all('g2.container-finished').reduce((sum, event) => sum + Number(data(event).dockerMs ?? 0), 0) >= l.maxDockerMs) reason = 'docker-time-budget';
    else if (c.nowMs() + l.batchEstimateMs > c.deadlineMs - c.reserveMs) reason = 'deadline';
    if (reason) {
      append('g2.stopped', { reason, completedBatches: completed.length, details });
      return [];
    }
    return [task(completed.length ? Math.max(...completed) + 1 : 1)];
  };
  const task = (n: number): ScheduledMissionTask => {
    offered.add(n);
    const source = gitSourceView(c.repoPath, c.profile.source.commit);
    const ctx: G2BatchContext = { store: c.store, missionId: c.missionId, profile: c.profile, approval: c.approval,
      source, contextPaths: c.contextPaths, imageId, maxContainers: l.maxContainers, requestsPerCall: l.requestsPerCall, deps: c.deps };
    const opts = { batch: n, focus: c.focus, maxExperiments: l.maxExperimentsPerBatch,
      memory: investigationMemory(c.store, c.missionId, source, c.contextPaths) };
    return { id: `g2-batch-${n}`, operationId: `g2-batch-${n}`, kind: 'discovery', requiresAi: true,
      deterministic: false, novel: true, estimatedRequests: l.requestsPerCall * (1 + l.maxExperimentsPerBatch),
      estimatedDurationMs: l.batchEstimateMs,
      priority: { impact: 1, evidenceConfidence: 1, novelty: 3, riskRelevance: 1, estimatedEffort: 2, repeatPenalty: 0,
        rationale: 'adaptive G2 batch' },
      reconcileIndeterminate: () => all('g2.batch-completed').some(event => Number(data(event).batch) === n) ? 'completed' : 'not-started',
      execute: async () => { await runG2Batch(ctx, opts); await adjudicateG2Batch(ctx, opts); return { status: 'completed' }; } };
  };
  const obligations = (): readonly string[] => {
    const result: string[] = [];
    const stopped = all('g2.stopped');
    if (!stopped.length) result.push('g2-not-stopped');
    if (stopped.some(event => data(event).reason === 'batch-uncertain')) result.push('g2-stopped-uncertain');
    const completed = new Set(all('g2.batch-completed').map(event => Number(data(event).batch)).filter(Number.isInteger));
    const started = new Set<number>();
    for (const event of [...all('g2.novelty'), ...all('g2.experiments-proposed'), ...all('g2.investigator-failed'),
      ...all('g2.investigator-uncertain'), ...all('g2.investigator-succeeded')]) {
      const batch = Number(data(event).batch);
      if (Number.isInteger(batch)) started.add(batch);
    }
    for (const attempt of c.store.listInferenceAttempts(c.missionId)) {
      const match = /^g2-investigator-b(\d+)$/u.exec(attempt.id);
      if (match) started.add(Number(match[1]));
    }
    for (const batch of started) if (!completed.has(batch)) result.push(`batch-incomplete:${batch}`);
    const findings = all('g2.finding');
    for (const event of all('g2.experiment')) {
      const item = data(event);
      const id = String(item.id ?? '');
      if (!findings.some(f => Number(data(f).batch) === Number(item.batch) && String(data(f).experimentId) === id)) {
        result.push(`experiment-undisposed:${id}`);
      }
    }
    for (const event of findings) {
      const item = data(event);
      if (item.classification === 'infrastructure') result.push(`observation-incomplete:${String(item.experimentId)}`);
    }
    for (const row of c.store.listUnresolved(c.missionId)) if (row.kind.startsWith('g2.')) result.push(`unresolved:${row.id}`);
    return result.sort(cmp);
  };
  const close = async (): Promise<void> => {
    await reconcileG2Containers({ store: c.store, missionId: c.missionId }, c.deps.docker);
    if (all('g2.environment').length && !all('g2.environment-removed').length) {
      if (!imageTag) imageTag = String(data(all('g2.environment')[0]!).imageTag ?? '');
      await removeG2Image(c.deps.docker, imageTag);
      append('g2.environment-removed', { tag: imageTag });
    }
  };
  return { prepare, next, obligations, close };
}
