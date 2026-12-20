import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { buildProfileImage } from '../adapters/baseline-image.js';
import { ContractBudgetExhausted, createProfileContractRunner } from '../investigation/contract-runner.js';
import { contractExplorationSource } from '../investigation/contract-exploration.js';
import type { ContractRunner } from '../investigation/contracts.js';
import { LedgerStore } from '../ledger/store.js';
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
    onDispatch: (e: { runIndex: 0 | 1 }) => void;
    onExecution: (e: { runIndex: 0 | 1; status: string; runnerVersion: string }) => void }) => Promise<ContractRunner>;
}
export interface InvestigationResult {
  readonly missionId: string;
  readonly stopReason: 'saturated' | 'max-experiments' | 'container-budget-exhausted' | 'aborted';
  readonly planned: number;
  readonly executed: number;
  readonly containerExecutions: number;
  readonly leads: number;
  readonly resumed: boolean;
  readonly reportPath: string;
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
  const deps = options.deps ?? {
    captureSnapshot: captureProfileSnapshot,
    buildImage: (workspace: string, selected: InvestigationTargetProfile, abort: AbortSignal) => buildProfileImage(workspace, selected, abort),
    createRunner: createProfileContractRunner,
  };
  deps.captureSnapshot(get('--workspace'), profile);
  const reviewed = loadReviewedContracts(get('--reviewed-contracts'), get('--operator-root'), profile);
  const config = { schemaVersion: 1, profile: profile.id, commitSha: profile.commitSha, treeSha256: profile.treeSha256,
    reviewedContractsSha256: reviewed.fileSha256, seed: Number(get('--seed')), maxExperiments: Number(get('--max-experiments')),
    maxContainers: Number(get('--max-containers')) };
  const configSha256 = createHash('sha256').update(JSON.stringify(config)).digest('hex');
  const store = new LedgerStore(get('--ledger'));
  let image: { readonly imageId: string; cleanup(): Promise<void> } | undefined;
  try {
    let mission = store.getMission(get('--mission-id'));
    let resumed = !!mission;
    if (!mission) {
      const deadlineUtc = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().replace('.000Z', 'Z');
      store.createMission({ id: get('--mission-id'), configSha256, baselineSha: profile.commitSha, deadlineUtc });
      mission = store.getMission(get('--mission-id'))!;
      store.appendEvent(mission.id, mission.seq, 'investigation-mission.configured', JSON.stringify(config),
        { state: 'BASELINED', checkpoint: null });
    } else if (mission.configSha256 !== configSha256 || mission.baselineSha !== profile.commitSha) {
      throw new Error("Investigation configuration differs from the mission's recorded configuration.");
    }
    if (values.has('--image')) image = { imageId: get('--image'), cleanup: async () => {} };
    else image = await deps.buildImage(get('--workspace'), profile, signal);
    mission = store.getMission(get('--mission-id'))!;
    store.appendEvent(mission.id, mission.seq, 'investigation-mission.image', JSON.stringify({ imageId: image.imageId }),
      { state: mission.state, checkpoint: mission.checkpoint });
    // The durable container count is the number of DISPATCH reservations, recorded before each container starts, so a
    // container that crashed (or whose process died) before reporting still counts against the operator's cap on resume.
    const prior = store.listEventsOfKinds(mission.id, ['investigation-mission.container-dispatched']);
    const budget = { maxContainers: Number(get('--max-containers')), used: Math.min(prior.length, Number(get('--max-containers'))) };
    const onDispatch = (event: { runIndex: 0 | 1 }): void => {
      const current = store.getMission(mission!.id)!;
      store.appendEvent(current.id, current.seq, 'investigation-mission.container-dispatched', JSON.stringify(event),
        { state: current.state, checkpoint: current.checkpoint });
    };
    const onExecution = (event: { runIndex: 0 | 1; status: string; runnerVersion: string }): void => {
      const current = store.getMission(mission!.id)!;
      store.appendEvent(current.id, current.seq, 'investigation-mission.container', JSON.stringify(event),
        { state: current.state, checkpoint: current.checkpoint });
    };
    const runner = await deps.createRunner({ profile, imageId: image.imageId, budget, onDispatch, onExecution });
    const source = contractExplorationSource({ store, missionId: mission.id, origin: 'live', contracts: reviewed.approved, run: runner,
      policy: { saturationMisses: 8, explorationFloor: 0.1 }, seed: Number(get('--seed')), maxExperiments: Number(get('--max-experiments')) });
    let stopReason: InvestigationResult['stopReason'] = 'max-experiments';
    outer: while (true) {
      if (signal.aborted) { stopReason = 'aborted'; break; }
      const tasks = source.refill(4);
      if (tasks.length === 0) { stopReason = source.summary().saturated ? 'saturated' : 'max-experiments'; break; }
      for (const task of tasks) {
        // Each experiment runs as a pair of containers: never start a pair the remaining budget cannot finish.
        if (budget.maxContainers - budget.used < 2) { stopReason = 'container-budget-exhausted'; break outer; }
        try {
          await task.execute!({ mode: 'normal', origin: 'live', omegaRunId: `investigate-${mission.id}`, activeInvariants: [], signal });
        } catch (error) {
          if (signal.aborted) { stopReason = 'aborted'; break outer; }
          if (error instanceof ContractBudgetExhausted) { stopReason = 'container-budget-exhausted'; break outer; }
          throw error;
        }
      }
    }
    const summary = source.summary();
    const leads = source.leads();
    mission = store.getMission(mission.id)!;
    store.appendEvent(mission.id, mission.seq, 'investigation-mission.stopped', JSON.stringify({ stopReason, summary, leads: leads.length }),
      { state: mission.state, checkpoint: mission.checkpoint });
    const reportPath = `${get('--report-dir')}/investigation-leads.json`;
    mkdirSync(dirname(reportPath), { recursive: true, mode: 0o700 });
    chmodSync(dirname(reportPath), 0o700);
    writeFileSync(reportPath, JSON.stringify({ missionId: mission.id, profile: profile.id, commitSha: profile.commitSha,
      reviewedContractsSha256: reviewed.fileSha256, stopReason, summary, leads,
      note: 'Leads for operator review. Not findings, not defects, never sent to repair.' }), { mode: 0o600 });
    chmodSync(reportPath, 0o600);
    return { missionId: mission.id, stopReason, planned: summary.planned, executed: summary.executed,
      containerExecutions: budget.used, leads: leads.length, resumed, reportPath };
  } finally {
    try { await image?.cleanup(); } finally { store.close(); }
  }
}
