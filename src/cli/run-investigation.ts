import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { openMissionTaskJournal } from '../adapters/omega-durable.js';
import { runScheduledMissionWorkflow, type ScheduledMissionTask } from '../adapters/omega.js';
import { buildProfileImage } from '../adapters/baseline-image.js';
import { createProfileContractRunner } from '../investigation/contract-runner.js';
import { contractExplorationSource } from '../investigation/contract-exploration.js';
import { contractDigest, type ContractRunner } from '../investigation/contracts.js';
import { execBaselineDocker } from '../adapters/baseline-docker-exec.js';
import { LedgerStore } from '../ledger/store.js';
import type { ResourceSnapshot } from '../m4/scheduler.js';
import { absoluteLocalPath } from '../local/files.js';
import { captureProfileSnapshot } from '../local/snapshot-baseline.js';
import { INVESTIGATION_PROFILES, type InvestigationTargetProfile } from '../targets/investigation-profiles.js';
import { loadReviewedContracts } from '../investigation/reviewed-contracts.js';

export interface InvestigationDeps {
  readonly captureSnapshot: (workspace: string, profile: InvestigationTargetProfile) => unknown;
  readonly buildImage: (workspace: string, profile: InvestigationTargetProfile, signal: AbortSignal) =>
    Promise<{ readonly imageId: string; cleanup(): Promise<void> }>;
  readonly createRunner: (o: { profile: InvestigationTargetProfile; imageId: string;
    budget: { readonly maxContainers: number; used: number };
    onDispatch: (e: { runIndex: 0 | 1; owner: string }) => void;
    onExecution: (e: { runIndex: 0 | 1; owner: string; status: string; runnerVersion: string }) => void }) => Promise<ContractRunner>;
  /** Removes the named mission-owned container if it exists: 'removed', 'absent', or throws on any cleanup failure. */
  readonly removeOwnedContainer?: (name: string) => Promise<'removed' | 'absent'>;
  readonly origin?: 'live' | 'simulated';
  /** Tests only: a resource snapshot in place of the host's (the production gate reads the ledger's real filesystem). */
  readonly resources?: () => ResourceSnapshot;
  readonly boundaryProbe?: (boundary: 'before-step' | 'after-step' | 'after-adjudication', operationId: string) => void;
}
export interface InvestigationResult {
  readonly missionId: string;
  readonly stopReason: 'saturated' | 'max-experiments' | 'container-budget-exhausted' | 'aborted' | 'stopped';
  readonly terminalState: string;
  readonly finalizeReason: string | null;
  /** True when the mission had already ended before this call: nothing was built or dispatched. */
  readonly alreadyTerminal?: boolean;
  readonly planned: number;
  readonly executed: number;
  readonly containerExecutions: number;
  readonly leads: number;
  readonly selectionPolicy: 1 | 2;
  readonly resumed: boolean;
  readonly reportPath: string;
}
const DOCKER_SMALL = { timeoutMs: 10_000, stdoutLimitBytes: 4096, stderrLimitBytes: 4096 } as const;
// Only the container's state is printed: a full inspect document (about 8 KB) would exceed the output limit and be
// reported as a failed call, which is what stopped the first acceptance resume.
const STATE_ONLY = ['--type', 'container', '--format', '{{.State.Status}}'];
type OwnedContainerDocker = (command: 'inspect' | 'rm', args: readonly string[], options: typeof DOCKER_SMALL) =>
  Promise<{ ok: boolean; exitCode: number | null; stdout: { bytes: Buffer; truncated: boolean }; stderr: { bytes: Buffer } }>;
const missing = (result: Awaited<ReturnType<OwnedContainerDocker>>): boolean =>
  !result.ok && result.exitCode === 1 && result.stderr.bytes.toString('utf8').includes('No such');
const present = (result: Awaited<ReturnType<OwnedContainerDocker>>): boolean =>
  result.ok && !result.stdout.truncated && /^[a-z]+\n?$/u.test(result.stdout.bytes.toString('utf8'));
/** Inspect, force-remove, inspect again: the container must be gone afterwards, or cleanup has failed (fail closed). */
export async function removeOwnedContainer(name: string, docker: OwnedContainerDocker = execBaselineDocker): Promise<'removed' | 'absent'> {
  if (!/^arima-invoke-[a-f0-9]{32}$/u.test(name)) throw new Error('Owned container cleanup failed.');
  const before = await docker('inspect', [...STATE_ONLY, name], DOCKER_SMALL);
  if (missing(before)) return 'absent';
  if (!present(before)) throw new Error('Owned container cleanup failed.');
  await docker('rm', ['--force', name], DOCKER_SMALL);
  if (!missing(await docker('inspect', [...STATE_ONLY, name], DOCKER_SMALL))) throw new Error('Owned container cleanup failed.');
  return 'removed';
}
const required = ['--profile', '--workspace', '--ledger', '--mission-id', '--reviewed-contracts', '--operator-root', '--seed',
  '--max-experiments', '--max-containers', '--report-dir'];
function invalid(): never { throw new Error('Invalid investigate arguments.'); }
function integer(value: string, min: number, max: number): boolean {
  return /^(0|[1-9][0-9]*)$/u.test(value) && Number(value) >= min && Number(value) <= max;
}
export async function runInvestigationCli(args: readonly string[], options: { signal?: AbortSignal; deps?: InvestigationDeps } = {}): Promise<InvestigationResult> {
  const values = new Map<string, string>();
  if (args.length % 2 !== 0) invalid();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]!;
    if (![...required, '--image'].includes(key) || values.has(key) || args[i + 1] === undefined) invalid();
    values.set(key, args[i + 1]!);
  }
  if (required.some(key => !values.has(key))) invalid();
  const get = (key: string) => values.get(key)!;
  for (const key of ['--workspace', '--ledger', '--reviewed-contracts', '--operator-root', '--report-dir']) {
    if (!absoluteLocalPath(get(key))) invalid();
  }
  if (!integer(get('--seed'), 0, 0x7fffffff) || !integer(get('--max-experiments'), 1, 10_000) ||
      !integer(get('--max-containers'), 1, 64) || !/^[a-z0-9][a-z0-9-]{2,63}$/u.test(get('--mission-id'))) invalid();
  if (values.has('--image') && !/^sha256:[a-f0-9]{64}$/u.test(get('--image'))) invalid();
  const profile = INVESTIGATION_PROFILES.find(item => item.id === get('--profile'));
  if (!profile) invalid();
  const signal = options.signal ?? new AbortController().signal;
  const deps: InvestigationDeps = options.deps ?? {
    captureSnapshot: captureProfileSnapshot,
    buildImage: (workspace: string, selected: InvestigationTargetProfile, abort: AbortSignal) => buildProfileImage(workspace, selected, abort),
    createRunner: createProfileContractRunner,
  };
  deps.captureSnapshot(get('--workspace'), profile);
  const reviewed = loadReviewedContracts(get('--reviewed-contracts'), get('--operator-root'), profile);
  const configV1 = { schemaVersion: 1, profile: profile.id, commitSha: profile.commitSha, treeSha256: profile.treeSha256,
    reviewedContractsSha256: reviewed.fileSha256, seed: Number(get('--seed')), maxExperiments: Number(get('--max-experiments')),
    maxContainers: Number(get('--max-containers')) };
  const configV2 = { ...configV1, selectionPolicy: 2 };
  const digestV1 = createHash('sha256').update(JSON.stringify(configV1)).digest('hex');
  const digestV2 = createHash('sha256').update(JSON.stringify(configV2)).digest('hex');
  const store = new LedgerStore(get('--ledger'));
  const ledgerPath = get('--ledger');
  const journalPath = `${ledgerPath.replace(/\.sqlite$/u, '')}.omega-journal.sqlite`;
  let taskJournal: Awaited<ReturnType<typeof openMissionTaskJournal>> | undefined;
  let image: { readonly imageId: string; cleanup(): Promise<void> } | undefined;
  try {
    let mission = store.getMission(get('--mission-id'));
    let resumed = !!mission;
    let selectionPolicy: 1 | 2 = 2;
    if (!mission) {
      const config = configV2;
      const configSha256 = digestV2;
      const deadlineUtc = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().replace('.000Z', 'Z');
      store.createMission({ id: get('--mission-id'), configSha256, baselineSha: profile.commitSha, deadlineUtc });
      mission = store.getMission(get('--mission-id'))!;
      store.appendEvent(mission.id, mission.seq, 'investigation-mission.configured', JSON.stringify(config),
        { state: 'BASELINED', checkpoint: null });
      const configured = store.getMission(mission.id)!;
      store.appendEvent(configured.id, configured.seq, 'investigation-mission.contracts', JSON.stringify({
        reviewedContractsSha256: reviewed.fileSha256,
        approved: reviewed.approved.map(p => ({ id: p.id, contractSha256: contractDigest(p), examples: p.examples.length })), rejected: reviewed.rejected,
      }), { state: configured.state, checkpoint: configured.checkpoint });
    } else {
      if (mission.configSha256 === digestV2) selectionPolicy = 2;
      else if (mission.configSha256 === digestV1) selectionPolicy = 1;
      else throw new Error("Investigation configuration differs from the mission's recorded configuration.");
      if (mission.baselineSha !== profile.commitSha) throw new Error("Investigation configuration differs from the mission's recorded configuration.");
    }
    // A mission that already reached a terminal state (completed, partial, failed, or stopped by the operator) is final in the
    // Omega model: report its recorded outcome without building an image or dispatching anything.
    if (['COMPLETED', 'PARTIAL', 'FAILED', 'STOPPED'].includes(mission.state)) {
      const stopped = store.listEventsOfKinds(mission.id, ['investigation-mission.stopped']).at(-1);
      const recorded = stopped?.payload ? JSON.parse(stopped.payload) as {
        stopReason?: InvestigationResult['stopReason']; finalizeReason?: string | null; selectionPolicy?: 1 | 2;
        summary?: { planned?: number; executed?: number }; leads?: number } : {};
      return { missionId: mission.id, stopReason: recorded.stopReason ?? 'stopped', planned: recorded.summary?.planned ?? 0,
        executed: recorded.summary?.executed ?? 0,
        containerExecutions: store.listEventsOfKinds(mission.id, ['investigation-mission.container-dispatched'], 0, 100).length,
        leads: recorded.leads ?? 0, resumed: true, reportPath: `${get('--report-dir')}/investigation-leads.json`,
        terminalState: mission.state, finalizeReason: recorded.finalizeReason ?? null, selectionPolicy: recorded.selectionPolicy ?? selectionPolicy,
        alreadyTerminal: true };
    }
    const journalEnabled = store.listEventsOfKinds(mission.id, ['mission.task-attempt']).length > 0;
    if (journalEnabled && !existsSync(journalPath)) throw new Error('Omega task journal is missing for a journal-enabled mission.');
    taskJournal = await openMissionTaskJournal(journalPath);
    chmodSync(journalPath, 0o600);
    if (values.has('--image')) image = { imageId: get('--image'), cleanup: async () => {} };
    else image = await deps.buildImage(get('--workspace'), profile, signal);
    mission = store.getMission(get('--mission-id'))!;
    store.appendEvent(mission.id, mission.seq, 'investigation-mission.image', JSON.stringify({ imageId: image.imageId }),
      { state: mission.state, checkpoint: mission.checkpoint });
    // The durable container count is the number of DISPATCH reservations, recorded before each container starts, so a
    // container that crashed (or whose process died) before reporting still counts against the operator's cap on resume.
    const prior = store.listEventsOfKinds(mission.id, ['investigation-mission.container-dispatched']);
    const budget = { maxContainers: Number(get('--max-containers')), used: Math.min(prior.length, Number(get('--max-containers'))) };
    // Reconcile containers a crashed process left behind: every reservation with no recorded execution names a container
    // (arima-invoke-<owner>) that may still exist. Remove each one before anything new is dispatched; it stays counted.
    const executedOwners = new Set(store.listEventsOfKinds(mission.id, ['investigation-mission.container'])
      .map(event => (JSON.parse(event.payload ?? '{}') as { owner?: unknown }).owner).filter(owner => typeof owner === 'string'));
    const reconciled = new Set(store.listEventsOfKinds(mission.id, ['investigation-mission.container-reconciled'])
      .map(event => (JSON.parse(event.payload ?? '{}') as { owner?: unknown }).owner));
    for (const event of prior) {
      const owner = (JSON.parse(event.payload ?? '{}') as { owner?: unknown }).owner;
      if (typeof owner !== 'string' || !/^[a-f0-9]{32}$/u.test(owner) || executedOwners.has(owner) || reconciled.has(owner)) continue;
      signal.throwIfAborted();
      const result = await (deps.removeOwnedContainer ?? removeOwnedContainer)(`arima-invoke-${owner}`);
      const current = store.getMission(mission.id)!;
      store.appendEvent(current.id, current.seq, 'investigation-mission.container-reconciled', JSON.stringify({ owner, result }),
        { state: current.state, checkpoint: current.checkpoint });
    }
    const onDispatch = (event: { runIndex: 0 | 1; owner: string }): void => {
      const current = store.getMission(mission!.id)!;
      store.appendEvent(current.id, current.seq, 'investigation-mission.container-dispatched', JSON.stringify(event),
        { state: current.state, checkpoint: current.checkpoint });
    };
    const onExecution = (event: { runIndex: 0 | 1; owner: string; status: string; runnerVersion: string }): void => {
      const current = store.getMission(mission!.id)!;
      store.appendEvent(current.id, current.seq, 'investigation-mission.container', JSON.stringify(event),
        { state: current.state, checkpoint: current.checkpoint });
    };
    const runner = await deps.createRunner({ profile, imageId: image.imageId, budget, onDispatch, onExecution });
    const origin = deps.origin ?? 'live';
    const source = contractExplorationSource({ store, missionId: mission.id, origin, contracts: reviewed.approved, run: runner,
      policy: { saturationMisses: 8, explorationFloor: 0.1 }, selectionPolicy, seed: Number(get('--seed')), maxExperiments: Number(get('--max-experiments')) });
    const offered = new Set<string>();
    const refill = (limit: number): ScheduledMissionTask[] => {
      const pairs = Math.floor((budget.maxContainers - budget.used) / 2) - offered.size;
      if (pairs <= 0) return [];
      return source.refill(Math.min(limit, pairs)).map(task => {
        offered.add(task.id);
        const inner = task.execute!;
        return { ...task, execute: async context => { offered.delete(task.id); return inner(context); } };
      });
    };
    const bytes = () => ['', '-wal', '-shm'].reduce((sum, suffix) => {
      try { return sum + statSync(ledgerPath + suffix).size; } catch { return sum; }
    }, 0) + ['', '-wal', '-shm'].reduce((sum, suffix) => {
      try { return sum + statSync(journalPath + suffix).size; } catch { return sum; }
    }, 0);
    const scheduled = await runScheduledMissionWorkflow(store,
      { id: mission.id, configSha256: mission.configSha256, baselineSha: mission.baselineSha, deadlineUtc: mission.deadlineUtc },
      { requestLimit: 0, deadlineUtc: mission.deadlineUtc, dataClassification: 'private' }, {
        origin, tasks: [], taskJournal: taskJournal!, signal, exploration: { refill },
        resources: deps.resources ?? (() => {
          const disk = statfsSync(dirname(ledgerPath));
          return { activeExperimentContainers: 0, activeRepairWorkers: 0, missionStorageBytes: bytes(),
            freeDiskBytes: Number(disk.bavail) * Number(disk.bsize) };
        }),
        ...(deps.boundaryProbe ? { boundaryProbe: deps.boundaryProbe } : {}),
      });
    const summary = source.summary();
    const leads = source.leads();
    const remaining = budget.maxContainers - budget.used;
    const stopReason: InvestigationResult['stopReason'] = signal.aborted ? 'aborted' : remaining < 2 ? 'container-budget-exhausted' :
      summary.saturated ? 'saturated' : summary.planned >= Number(get('--max-experiments')) ? 'max-experiments' : 'stopped';
    mission = store.getMission(mission.id)!;
    store.appendEvent(mission.id, mission.seq, 'investigation-mission.stopped', JSON.stringify({ stopReason, terminalState: scheduled.terminalState,
      finalizeReason: scheduled.finalizeReason, summary, leads: leads.length, containersRemaining: remaining,
      basis: 'derived-from-durable-counts', selectionPolicy }),
      { state: mission.state, checkpoint: mission.checkpoint });
    const reportPath = `${get('--report-dir')}/investigation-leads.json`;
    mkdirSync(dirname(reportPath), { recursive: true, mode: 0o700 });
    chmodSync(dirname(reportPath), 0o700);
    writeFileSync(reportPath, JSON.stringify({ missionId: mission.id, profile: profile.id, commitSha: profile.commitSha,
      reviewedContractsSha256: reviewed.fileSha256, stopReason, terminalState: scheduled.terminalState, summary, leads, selectionPolicy,
      containersRemaining: remaining,
      note: 'Leads for operator review. Not findings, not defects, never sent to repair.' }), { mode: 0o600 });
    chmodSync(reportPath, 0o600);
    return { missionId: mission.id, stopReason, planned: summary.planned, executed: summary.executed,
      containerExecutions: budget.used, leads: leads.length, resumed, reportPath, terminalState: scheduled.terminalState,
      finalizeReason: scheduled.finalizeReason, selectionPolicy };
  } finally {
    try { await image?.cleanup(); } finally { try { await taskJournal?.close(); } finally { store.close(); } }
  }
}
