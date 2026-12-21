import { createHash } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fstatSync, openSync, readFileSync, statfsSync, statSync, constants } from 'node:fs';
import { dirname } from 'node:path';
import { buildBaselineImage, type BaselineImage } from '../adapters/baseline-image.js';
import { discoveryImageDecision, imageContentIdentity } from '../adapters/discovery-image-identity.js';
import { openMissionTaskJournal } from '../adapters/omega-durable.js';
import { PYTRANSITIONS_ADAPTER } from '../targets/pytransitions.js';
import { behavioralRepairContext, simulatedMissionFault } from './mission-stage-ports.js';
import { explorationSource, type ExplorationSource, type RunPair } from '../m3/exploration-tasks.js';
import { repairSource, type ConfirmedFinding } from '../m3/repair-tasks.js';
import { loadPropertyApproval, type PropertyApproval } from '../m3/property-adjudication.js';
import { catalogueDigest } from '../m3/property-oracle.js';
import { baselineLifetimeOperation, type BaselineJournalBinding } from '../adapters/baseline-lifetime.js';
import { cleanupBaselineOwnership, validateBaselineOwnershipDescriptor } from '../adapters/baseline-ownership.js';
import {
  runScheduledMissionWorkflow,
  type BaselineJournal,
  type ScheduledMissionResult,
  type ScheduledMissionTask,
} from '../adapters/omega.js';
import { isBaselineSha } from '../contracts/baseline-pins.js';
import { effectiveMissionIdentity } from '../contracts/mission-identity.js';
import { preflightWithPins } from '../contracts/mission.js';
import { acquireBaselineBrokerLease, eventsOfKinds, LedgerStore, type MissionPins, type MissionState } from '../ledger/store.js';
import { absoluteLocalPath } from '../local/files.js';
import { verifyPinnedCommit } from '../local/git-baseline.js';
import { runProductionBaseline } from '../local/production-baseline.js';
import { runProductionM2, type M2ScoutInstallation } from '../local/production-m2.js';
import { productionM2Models, simulatedM2ModelLaunch } from '../local/production-m2-models.js';
import { captureApprovedSnapshot, type CapturedSnapshot } from '../local/snapshot-baseline.js';
import { IndependentSubmissionStore } from '../m3/adjudication.js';
import { ExplorationCoverage } from '../m3/interaction.js';
import {
  discoveryTask, hydrateRedCorroborations, hydrateRedSubmissions, MAX_RED_ROUNDS, planMissionBudget, redRoleTask,
} from '../m3/red-roles.js';
import { identifier, matches } from '../m2/contracts.js';
import type { Verdict } from '../m2/judge.js';
import { validateHypothesis, validateInvariant, type Hypothesis, type Invariant } from '../m3/contracts.js';
import type { OvernightReadinessInput } from '../m4/overnight-readiness.js';
import { FINALIZATION_RESERVE_MS, M1_WORKER_STATES } from '../m4/scheduler.js';
import { execBaselineDocker } from '../adapters/baseline-docker-exec.js';
import { loadApprovedProfile } from '../g2/approval.js';
import { g2AdaptiveSource, type G2AdaptiveLimits } from '../g2/omega-source.js';
import { reconcileG2Containers } from '../g2/sandbox.js';
import { preflightDiscoveryTirion, productionDiscoveryInvoker, type DiscoveryTirionInstallation } from '../local/production-discovery-tirion.js';
import { hasNightWatchStarted, runNightWatch } from '../m4/night-watch.js';
import { writeMorningVerdictBundle } from './report.js';

const compareText = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const requiredFlags = ['--config', '--approval', '--ledger', '--mission-id', '--baseline-workspace', '--report-dir'] as const;
const m2Flags = ['--role-root', '--omega', '--tirion', '--model-auth-root', '--scratch'] as const;
const optionalFlags = ['--hypotheses', '--black-red-root', '--readiness', '--red-rounds', '--explore-seed', '--property-approval', '--explore-properties',
  '--g2-profile', '--g2-approval', '--g2-operator-root', '--g2-repo', '--g2-tirion-installation', '--g2-auth-source', '--g2-limits'] as const;
const allFlags: readonly string[] = [...requiredFlags, ...m2Flags, ...optionalFlags];
const TERMINAL: ReadonlySet<MissionState> = new Set<MissionState>(['COMPLETED', 'PARTIAL', 'FAILED', 'STOPPED']);
const READINESS_KEYS = ['scoutMcpVerified', 'providerAvailable', 'roleIsolationVerified', 'judgeGateVerified',
  'restartDrillPassedSeparately', 'morningVerdictVerified'] as const;
const MAX_INPUT_BYTES = 256 * 1024;
const within = (path: string, root: string) => path === root || path.startsWith(`${root}/`);
const overlaps = (a: string, b: string) => within(a, b) || within(b, a);

function invalidArgs(): never {
  throw new Error('Invalid run-mission arguments.');
}

/** Read a small operator-owned regular file without following links. */
function readPrivateJson(path: string): { value: unknown; sha256: string } {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0 || stat.size > MAX_INPUT_BYTES) {
      throw new Error('Operator input must be a private regular file.');
    }
    const raw = readFileSync(fd);
    return { value: JSON.parse(raw.toString('utf8')), sha256: createHash('sha256').update(raw).digest('hex') };
  } finally { closeSync(fd); }
}

export interface GuidedInvestigation {
  readonly sha256: string;
  readonly invariants: readonly Invariant[];
  readonly hypotheses: readonly Hypothesis[];
}

/** Optional operator-guided investigation input. Entries are validated with the
 * existing M3 schemas; session IDs must declare operator provenance so guided
 * hypotheses are never attributed to an autonomous Red role. */
export function parseGuidedInvestigation(value: unknown, sha256: string, baselineSha: string): GuidedInvestigation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid hypotheses file.');
  const { schemaVersion, invariants, hypotheses, ...rest } = value as Record<string, unknown>;
  if (schemaVersion !== 1 || Object.keys(rest).length || !Array.isArray(invariants) || !Array.isArray(hypotheses) ||
      invariants.length > 64 || hypotheses.length > 64 || invariants.length + hypotheses.length === 0) {
    throw new Error('Invalid hypotheses file.');
  }
  const parsedInvariants = invariants.map(validateInvariant);
  const parsedHypotheses = hypotheses.map(validateHypothesis);
  const ids = new Set<string>();
  for (const h of parsedHypotheses) {
    if (!h.sessionId.startsWith('operator-') || ids.has(h.id)) throw new Error('Invalid guided hypothesis provenance.');
    ids.add(h.id);
  }
  if (parsedInvariants.some(i => i.applicableSha !== baselineSha)) throw new Error('Guided invariant is not pinned to the baseline.');
  return Object.freeze({ sha256, invariants: Object.freeze(parsedInvariants), hypotheses: Object.freeze(parsedHypotheses) });
}

function parseArgs(args: readonly string[]) {
  if (args.length % 2 !== 0) invalidArgs();
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const [flag, value] = [args[i], args[i + 1]];
    if (!allFlags.includes(flag) || values.has(flag) ||
        !(flag === '--mission-id' ? matches(value, identifier)
          : flag === '--red-rounds' ? /^[1-9]\d?$/u.test(value) && Number(value) <= MAX_RED_ROUNDS
            : flag === '--explore-seed' ? /^(0|[1-9]\d{0,9})$/u.test(value) && Number(value) <= 0xffffffff
            : flag === '--explore-properties' ? value.length > 0 && value.split(',').every(id => /^[A-Za-z0-9-]+$/u.test(id))
              : flag === '--g2-auth-source' ? /^[A-Za-z][A-Za-z0-9 ()._-]{0,63}$/u.test(value)
                : absoluteLocalPath(value))) invalidArgs();
    values.set(flag, value);
  }
  if (requiredFlags.some(flag => !values.has(flag))) invalidArgs();
  const m2Count = m2Flags.filter(flag => values.has(flag)).length;
  if (m2Count !== 0 && m2Count !== m2Flags.length) invalidArgs();
  if (values.has('--hypotheses') && !values.has('--black-red-root')) invalidArgs();
  if (values.has('--red-rounds') && m2Count === 0) invalidArgs();
  if (values.has('--property-approval') && !values.has('--explore-seed')) invalidArgs();
  if (values.has('--explore-properties') && !values.has('--explore-seed')) invalidArgs();
  const g2Flags = ['--g2-profile', '--g2-approval', '--g2-operator-root', '--g2-repo', '--g2-tirion-installation', '--g2-auth-source', '--g2-limits'];
  const g2Count = g2Flags.filter(flag => values.has(flag)).length;
  if (g2Count !== 0 && g2Count !== g2Flags.length) invalidArgs();
  const chosen = values.get('--explore-properties');
  if (chosen !== undefined && (chosen.split(',').length < 1 || chosen.split(',').length > 32 || new Set(chosen.split(',')).size !== chosen.split(',').length ||
      chosen.split(',').some(id => !/^[A-Za-z0-9-]+$/u.test(id)))) invalidArgs();
  return values;
}

/** Consecutive non-novel generation attempts after which a property is treated as saturated (observed, not proven). */
export const EXPLORATION_SATURATION_ATTEMPTS = 2000;

export interface RunMissionResult {
  readonly missionId: string;
  readonly origin: 'live' | 'simulated';
  readonly phase: 'baseline-unresolved' | 'scheduled' | 'already-terminal';
  readonly state: MissionState;
  readonly scheduled: Omit<ScheduledMissionResult, 'readiness' | 'findings' | 'degradedIntervals' | 'providerFailureDecisions'> & {
    readonly adjudications: number; readonly readinessBlockers: readonly string[];
  } | null;
  readonly repairVerdict: Verdict | null;
  readonly report: Readonly<{ outDir: string; eventCutoff: number; hashes: Record<string, string> }>;
}

/** Run every cleanup step even when an earlier one fails, then rethrow the first failure. */
export function closeAll(steps: readonly (() => void)[]): void {
  let failure: { error: unknown } | undefined;
  for (const step of steps) {
    try { step(); } catch (error) { failure ??= { error }; }
  }
  if (failure) throw failure.error;
}

/** Operator production entry point: baseline (or same-mission PREFLIGHT recovery), then the
 * integrated Omega scheduled mission workflow with discovery and the M2 repair/Judge path,
 * then Morning Verdict finalization. Restarting with the same arguments continues the same
 * mission from its ledger; completed operations are never replayed. */
export async function runMissionCli(args: readonly string[], signal?: AbortSignal): Promise<RunMissionResult> {
  const values = parseArgs(args);
  const get = (flag: string) => values.get(flag)!;
  const configPath = get('--config'), approvalPath = get('--approval'), ledgerPath = get('--ledger');
  const journalPath = `${ledgerPath.replace(/\.sqlite$/u, '')}.omega-journal.sqlite`;
  const missionId = get('--mission-id'), workspace = get('--baseline-workspace'), reportDir = get('--report-dir');
  const { config, configSha256, checkout } = preflightWithPins(configPath, approvalPath, Date.now());
  verifyPinnedCommit(config.targetRoot, checkout, config.baselineSha);
  const identity = effectiveMissionIdentity(configSha256, config);
  const origin = config.dataClassification === 'synthetic' ? 'simulated' as const : 'live' as const;
  const pinnedSha = config.baselineSha;
  if (!isBaselineSha(pinnedSha)) throw new Error('Mission baseline is not a pinned baseline.');
  const pins: MissionPins = { id: missionId, configSha256: identity.configSha256, baselineSha: config.baselineSha,
    deadlineUtc: config.deadlineUtc };
  const scratch = values.get('--scratch'), blackRedRoot = values.get('--black-red-root');
  const protectedPaths = [config.targetRoot, ledgerPath, journalPath, configPath, approvalPath, workspace, reportDir,
    ...m2Flags.flatMap(flag => values.has(flag) ? [get(flag)] : [])];
  if ([ledgerPath, reportDir, workspace, ...(scratch ? [scratch] : [])].some(path => overlaps(path, config.targetRoot)) ||
      overlaps(reportDir, workspace) || (scratch && overlaps(scratch, reportDir)) ||
      (blackRedRoot && protectedPaths.some(path => overlaps(blackRedRoot, path)))) {
    throw new Error('run-mission paths overlap protected mission paths.');
  }
  if (origin === 'live' && !values.has('--role-root')) throw new Error('Live run-mission requires the M2 role installation.');
  if (origin === 'live' && !blackRedRoot) throw new Error('Live run-mission requires an isolated Black Red root for discovery.');
  const guided = values.has('--hypotheses')
    ? (() => { const { value, sha256 } = readPrivateJson(get('--hypotheses'));
      return parseGuidedInvestigation(value, sha256, config.baselineSha); })()
    : undefined;
  const readinessFlags = values.has('--readiness') ? readPrivateJson(get('--readiness')).value : undefined;
  if (readinessFlags !== undefined) {
    const r = readinessFlags as Record<string, unknown>;
    if (!r || typeof r !== 'object' || Array.isArray(r) || Object.keys(r).length !== READINESS_KEYS.length ||
        READINESS_KEYS.some(key => typeof r[key] !== 'boolean')) throw new Error('Invalid readiness file.');
  }
  const report = () => writeMorningVerdictBundle(ledgerPath, missionId, reportDir,
    { repository: config.repository, reportMode: origin === 'live' ? 'live' : 'fixture' });

  // Phase 1: durable baseline, or same-mission reconciliation and continuation from PREFLIGHT.
  const peek = () => {
    let store: LedgerStore | undefined;
    try { store = new LedgerStore(ledgerPath); return store.getMission(missionId); }
    finally { store?.close(); }
  };
  let mission = peek();
  if (mission && TERMINAL.has(mission.state)) {
    return { missionId, origin, phase: 'already-terminal', state: mission.state, scheduled: null, repairVerdict: null, report: report() };
  }
  if (!mission || mission.state === 'CREATED' || mission.state === 'PREFLIGHT') {
    const baseline = await runProductionBaseline(workspace, configPath, approvalPath, ledgerPath, missionId, signal,
      undefined, 'effective-inference-v1', mission?.state === 'PREFLIGHT');
    if (baseline.state !== 'BASELINED') {
      return { missionId, origin, phase: 'baseline-unresolved', state: baseline.state, scheduled: null, repairVerdict: null, report: report() };
    }
    mission = peek();
  }
  if (!mission || !M1_WORKER_STATES.has(mission.state)) throw new Error('Mission is not in a schedulable post-baseline state.');

  // Phase 2: integrated Omega scheduled mission workflow.
  let release: (() => void) | undefined = acquireBaselineBrokerLease(ledgerPath);
  const store = new LedgerStore(ledgerPath);
  let taskJournal: Awaited<ReturnType<typeof openMissionTaskJournal>> | undefined;
  try {
    // A mission that has journaled steps must find its journal: recreating it empty would erase Omega's half of recovery.
    // Only a legacy mission, with no recorded attempt, starts a new journal.
    const journalEnabled = eventsOfKinds(store, missionId, ['mission.task-attempt']).next().done !== true;
    if (journalEnabled && !existsSync(journalPath)) throw new Error('Omega task journal is missing for a journal-enabled mission.');
    taskJournal = await openMissionTaskJournal(journalPath);
    chmodSync(journalPath, 0o600);
  } catch (error) {
    closeAll([() => taskJournal?.close(), () => store.close(), () => release?.()]);
    throw error;
  }
  let image: BaselineImage | undefined;
  let adaptive: ReturnType<typeof g2AdaptiveSource> | undefined;
  let repairVerdict: Verdict | null = null;
  try {
    if (config.nightWatch && hasNightWatchStarted(store, missionId)) {
      const watchLedgerBytes = () => ['', '-wal', '-shm'].reduce((sum, suffix) => {
        try { return sum + statSync(ledgerPath + suffix).size; } catch { return sum; }
      }, 0) + ['', '-wal', '-shm'].reduce((sum, suffix) => {
        try { return sum + statSync(journalPath + suffix).size; } catch { return sum; }
      }, 0);
      const watchFreeDisk = () => { const s = statfsSync(dirname(ledgerPath)); return Number(s.bavail) * Number(s.bsize); };
      const watchResources = () => ({ activeExperimentContainers: 0, activeRepairWorkers: 0,
        missionStorageBytes: watchLedgerBytes(), freeDiskBytes: watchFreeDisk() });
      const scheduled = await runScheduledMissionWorkflow(store, pins, config, {
        origin, tasks: [], taskJournal, signal: signal ?? new AbortController().signal,
        resources: watchResources,
        nightWatch: ({ priorObligations, investigationStopReason }) => runNightWatch({
          store, missionId, config, resources: watchResources, priorObligations, investigationStopReason,
          signal: signal ?? new AbortController().signal,
        }),
      });
      const { readiness: _watchReadiness, findings: watchFindings, degradedIntervals: _watchDegraded,
        providerFailureDecisions: _watchProviderFailures, ...watchSummary } = scheduled;
      return { missionId, origin, phase: 'scheduled', state: scheduled.terminalState,
        scheduled: { ...watchSummary, adjudications: watchFindings.length, readinessBlockers: scheduled.readiness?.blockers ?? [] },
        repairVerdict: null, report: report() };
    }
    await reconcileOwnedImageLifetimes(store, missionId, signal);
    const journal: BaselineJournalBinding = Object.freeze({ missionId, journal: Object.freeze<BaselineJournal>({
      recordIntent(operation, descriptor) { store.recordIntent(missionId, store.getMission(missionId)!.seq, operation, descriptor); },
      recordResult(id, reference) { store.recordResult(missionId, store.getMission(missionId)!.seq, id, reference); },
    }) });
    const releaseImage = async () => { const owned = image; image = undefined; await owned?.cleanup(); };
    const tasks: ScheduledMissionTask[] = [];
    let heldImageOperationIds: string[] = [];
    const invariants = guided?.invariants ?? [];
    const submissions = new IndependentSubmissionStore();
    // Every experiment that will run counts as explored, so Red roles are steered away from repeats.
    const coverage = new ExplorationCoverage();
    // Accepted Red submissions from an earlier run are rebuilt from the ledger, never regenerated.
    for (const hypothesis of hydrateRedSubmissions(store, missionId, submissions)) {
      coverage.record(hypothesis, { source: hypothesis.role, hypothesisId: hypothesis.id });
      tasks.push(discoveryTask(hypothesis, invariants, `${hypothesis.role} hypothesis`));
    }
    hydrateRedCorroborations(store, missionId, coverage);
    if (guided) {
      const m = store.getMission(missionId)!;
      store.appendEvent(missionId, m.seq, 'mission.guided-investigation', JSON.stringify({ source: 'operator-file',
        sha256: guided.sha256, hypotheses: guided.hypotheses.length, invariants: guided.invariants.length, origin }),
      { state: m.state, checkpoint: m.checkpoint });
      for (const hypothesis of guided.hypotheses) {
        submissions.submit(hypothesis);
        coverage.record(hypothesis, { source: 'operator', hypothesisId: hypothesis.id });
        tasks.push(discoveryTask(hypothesis, guided.invariants, 'operator-guided hypothesis'));
      }
    }
    const redEnabled = values.has('--role-root');
    const requested = Number(values.get('--red-rounds') ?? '1');
    const budget = planMissionBudget(requested, config.requestLimit, redEnabled);
    const exploreSeed = values.has('--explore-seed') ? Number(values.get('--explore-seed')) : null;
    const requestedPropertyIds = values.get('--explore-properties')?.split(',');
    const approvalPathForProperties = values.get('--property-approval');
    let propertyApproval: PropertyApproval | null = null;
    let propertyApprovalFileSha256: string | null = null;
    let propertyOracles: readonly Invariant[] = [];
    const target = PYTRANSITIONS_ADAPTER;
    if (requestedPropertyIds?.some(id => !target.propertyIds.includes(id as (typeof target.propertyIds)[number]))) invalidArgs();
    const chosenPropertyIds = requestedPropertyIds === undefined ? target.propertyIds : target.propertyIds.filter(id => requestedPropertyIds.includes(id));
    if (approvalPathForProperties !== undefined) {
      // The operator root is the directory holding the mission approval, never the property file's own directory.
      const loaded = loadPropertyApproval(approvalPathForProperties, dirname(approvalPath));
      propertyApproval = loaded.approval;
      propertyApprovalFileSha256 = loaded.fileSha256;
      // run-mission only investigates the pinned upstream target: a seeded-benchmark approval is refused here.
      propertyOracles = target.approvedOracles(loaded.approval, loaded.fileSha256, { kind: 'upstream' });
      if (loaded.approval.baselineSha !== pinnedSha) throw new Error('Property approval is not pinned to the mission baseline.');
    }
    const priorPropertyApproval = [...eventsOfKinds(store, missionId, ['mission.property-approval'])];
    if ((priorPropertyApproval.length > 0 && (propertyApprovalFileSha256 === null ||
        (JSON.parse(priorPropertyApproval[0]!.payload ?? 'null') as { fileSha256?: unknown }).fileSha256 !== propertyApprovalFileSha256)) ||
        (propertyApprovalFileSha256 !== null && priorPropertyApproval.length === 0 &&
          eventsOfKinds(store, missionId, ['mission.task-attempt']).next().done !== true)) {
      throw new Error('Property approval differs from the mission\'s recorded approval.');
    }
    if (origin === 'live' && (redEnabled || tasks.length || exploreSeed !== null)) {
      if (values.has('--g2-profile')) await reconcileG2Containers({ store, missionId }, execBaselineDocker);
      const before = store.listUnresolved(missionId, '', 100);
      if (before.length) throw new Error('Mission has unresolved operations before discovery image staging.');
      image = await buildBaselineImage(workspace, signal, journal, pinnedSha);
      const recorded = [...eventsOfKinds(store, missionId, ['mission.discovery-image'])].flatMap(event => {
        const payload = event.payload ? JSON.parse(event.payload) as { imageId: string; contentIdentity: string } : null;
        return payload ? [{ imageId: payload.imageId, contentIdentity: payload.contentIdentity }] : [];
      });
      const contentIdentity = imageContentIdentity(image);
      const { rebuiltFrom } = discoveryImageDecision(recorded, image.imageId, contentIdentity);
      const current = store.getMission(missionId)!;
      store.appendEvent(missionId, current.seq, 'mission.discovery-image', JSON.stringify({
        imageId: image.imageId, contentIdentity, baseImageId: image.baseImageId, sourceTreeDigest: image.sourceTreeDigest,
        sourceArchiveSha256: image.sourceArchiveSha256, wheelManifestDigest: image.wheelManifestDigest,
        wheelArchiveSha256: image.wheelArchiveSha256, installed: image.installed, rebuiltFrom, origin,
      }), { state: current.state, checkpoint: current.checkpoint });
      heldImageOperationIds = store.listUnresolved(missionId, '', 100).filter(op => op.kind === 'baseline.image').map(op => op.id);
    }
    if (redEnabled) {
      const install = { roleRoot: get('--role-root'), omega: get('--omega'), tirion: get('--tirion') };
      let snapshot: CapturedSnapshot | undefined;
      const red = { store, pins, config, origin, invariants, submissions, coverage,
        snapshot: () => snapshot ??= captureApprovedSnapshot(workspace, pinnedSha),
        models: () => origin === 'live'
          ? productionM2Models({ ...install, modelAuthRoot: get('--model-auth-root') }, config, get('--scratch'))
          : simulatedM2ModelLaunch(install, config, get('--scratch')) };
      const rounds = budget.redRoundsPerRole;
      const m = store.getMission(missionId)!;
      store.appendEvent(missionId, m.seq, 'mission.budget-allocation', JSON.stringify({ requestLimit: config.requestLimit,
        repairReserve: budget.repairReserve, redRoundsRequested: requested, redRoundsPerRole: rounds, origin,
        ...(rounds === 0 && budget.repairReserve > 0 ? { redSkippedReason: 'repair-reserve' } : {}),
        ...(rounds === 0 ? { deferred: budget.deferred } : {}) }),
      { state: m.state, checkpoint: m.checkpoint });
      for (let round = 1; round <= rounds; round++) {
        tasks.push(redRoleTask('white-red', { ...red, round }), redRoleTask('black-red', { ...red, round }));
      }
    }
    const alreadyDeferred = new Set([...eventsOfKinds(store, missionId, ['mission.stage-deferred'])].map(e => (JSON.parse(e.payload ?? '{}') as { stage?: string }).stage));
    for (const deferral of budget.deferred) {
      if (alreadyDeferred.has(deferral.stage)) continue;
      const m = store.getMission(missionId)!;
      store.appendEvent(missionId, m.seq, 'mission.stage-deferred', JSON.stringify({ ...deferral, origin }),
        { state: m.state, checkpoint: m.checkpoint });
    }
    const scout: M2ScoutInstallation | undefined = values.has('--role-root') ? {
      ledgerPath, missionId,
      tirion: { roleRoot: get('--role-root'), omega: get('--omega'), tirion: get('--tirion'), modelAuthRoot: get('--model-auth-root') },
      local: { workspace, scratch: get('--scratch') },
    } : undefined;
    // With exploration configured, M2 is held back and offered last (see the composed refill below): its first act removes the
    // discovery image, which exploration and behavioural repair still need. Without exploration it is an ordinary task.
    let heldM2Task: ScheduledMissionTask | undefined;
    if (budget.repairReserve > 0) (exploreSeed !== null ? (task: ScheduledMissionTask) => { heldM2Task = task; }
      : (task: ScheduledMissionTask) => { tasks.push(task); })({ id: 'm2-repair', operationId: `m2-repair-${missionId}`, kind: 'repair', role: 'blue', requiresAi: origin === 'live',
      estimatedDurationMs: 15 * 60_000, novel: false, estimatedRequests: 1,
      priority: { impact: 1, evidenceConfidence: 1, novelty: 0, riskRelevance: 1, estimatedEffort: 3, repeatPenalty: 0,
        rationale: 'M2 Scout, Blue, challenge and Judge on the approved scope' },
      execute: async ({ signal: taskSignal }) => {
        // The repair gate refuses unresolved owned operations, so the discovery image is released first.
        await releaseImage();
        release?.(); release = undefined; // M2 acquires the per-ledger broker lease itself.
        try { repairVerdict = await runProductionM2(configPath, approvalPath, scout, taskSignal); }
        catch (error) { return { status: 'uncertain', reason: error instanceof Error ? error.message.slice(0, 200) : 'm2-error' }; }
        finally { release = acquireBaselineBrokerLease(ledgerPath); }
        return { status: 'completed' };
      } });

    const ledgerBytes = () => ['', '-wal', '-shm'].reduce((sum, suffix) => {
      try { return sum + statSync(ledgerPath + suffix).size; } catch { return sum; }
    }, 0) + ['', '-wal', '-shm'].reduce((sum, suffix) => {
      try { return sum + statSync(journalPath + suffix).size; } catch { return sum; }
    }, 0);
    const freeDisk = () => { const s = statfsSync(dirname(ledgerPath)); return Number(s.bavail) * Number(s.bsize); };
    let readiness: OvernightReadinessInput | undefined;
    if (readinessFlags !== undefined) {
      const r = readinessFlags as Record<(typeof READINESS_KEYS)[number], boolean>;
      readiness = { ...r, baselineVerified: true, unresolvedOperations: store.listUnresolved(missionId, '', 100)
        .filter(op => !heldImageOperationIds.includes(op.id)).length,
        providerBudgetOverrun: false, paidInr: config.paidInr, freeDiskBytes: freeDisk(), missionStorageBytes: ledgerBytes(),
        plannedDurationMs: Date.parse(config.deadlineUtc) - Date.now(), finalizationReserveMs: FINALIZATION_RESERVE_MS,
        unapprovedFallbackEnabled: false };
    }
    // Deterministic exploration (opt-in): lazily planned, ledger-durable property instances on the mission's pinned image.
    // Until the operator approves the catalogue every adjudication is an ambiguity: measurement, never a finding.
    let exploration: ExplorationSource | undefined;
    // Exploration identity is part of the mission: a restart must repeat it exactly (seed and saturation), and may neither
    // drop exploration that has started nor add exploration to a mission that ran without it.
    const priorExploration = [...eventsOfKinds(store, missionId, ['mission.exploration-configured'])]
      .map(event => JSON.parse(event.payload ?? 'null') as { seed?: unknown; saturationAttempts?: unknown; propertyIds?: unknown } | null);
    const explorationStarted = priorExploration.length > 0 ||
      eventsOfKinds(store, missionId, ['m3.exploration-planned']).next().done !== true;
    if (priorExploration.some(prior => prior?.seed !== exploreSeed || prior?.saturationAttempts !== EXPLORATION_SATURATION_ATTEMPTS ||
        (prior?.propertyIds === undefined ? requestedPropertyIds !== undefined
          : JSON.stringify(prior.propertyIds) !== JSON.stringify(chosenPropertyIds))) ||
        (explorationStarted && exploreSeed === null) ||
        (exploreSeed !== null && !explorationStarted && eventsOfKinds(store, missionId, ['mission.task-attempt']).next().done !== true)) {
      throw new Error('Exploration configuration differs from the mission\'s recorded exploration.');
    }
    if (exploreSeed !== null) {
      const discoveryImage = image;
      if (origin === 'live' && !discoveryImage) throw new Error('Live exploration requires the mission discovery image.');
      // Production injects no fault; tests replace mission-stage-ports to exercise discovery-to-repair. Never applied live.
      const simulatedFault = origin === 'simulated' ? simulatedMissionFault() : undefined;
      const runPair: RunPair = async (instance, seeds, runSignal) => {
        const run = (seed: number, runIndex: 0 | 1) => origin === 'live'
          ? target.runLive({ imageId: discoveryImage!.imageId, targetSha: pinnedSha, spec: instance.spec, seed,
            ...(runSignal ? { signal: runSignal } : {}) })
          : Promise.resolve(target.runSimulated(instance.spec, { targetSha: pinnedSha, seed, runIndex,
            ...(simulatedFault ? { fault: simulatedFault } : {}) }));
        return [await run(seeds[0], 0), await run(seeds[1], 1)] as const;
      };
      const planner = { propertyIds: chosenPropertyIds, seed: exploreSeed, exhaustAfter: EXPLORATION_SATURATION_ATTEMPTS };
      const missionImageIds = new Set<string>();
      for (const event of eventsOfKinds(store, missionId, ['mission.discovery-image'])) {
        const imageId = (JSON.parse(event.payload ?? 'null') as { imageId?: unknown } | null)?.imageId;
        if (typeof imageId === 'string' && imageId.length > 0) missionImageIds.add(imageId);
      }
      exploration = explorationSource({ store, missionId, baselineSha: pinnedSha, origin, planner, runPair, approval: propertyApproval,
        missionImageIds,
        oracles: [...invariants, ...propertyOracles], evidenceMode: origin === 'live' ? 'production' : 'fixture' });
      if (priorPropertyApproval.length === 0 && propertyApproval !== null) {
        const current = store.getMission(missionId)!;
        store.appendEvent(missionId, current.seq, 'mission.property-approval', JSON.stringify({ fileSha256: propertyApprovalFileSha256,
          catalogueSha256: catalogueDigest(), approved: [...propertyApproval.approved.entries()], target: propertyApproval.target,
          origin }),
        { state: current.state, checkpoint: current.checkpoint });
      }
      const m = store.getMission(missionId)!;
      if (priorExploration.length === 0) store.appendEvent(missionId, m.seq, 'mission.exploration-configured', JSON.stringify({ seed: exploreSeed,
        saturationAttempts: EXPLORATION_SATURATION_ATTEMPTS, propertyIds: chosenPropertyIds,
        plannerDigest: exploration.summary().plannerDigest, recovered: exploration.summary().recovered,
        approval: propertyApprovalFileSha256 ?? 'none', origin }), { state: m.state, checkpoint: m.checkpoint });
    }
    if (!values.has('--g2-profile') && eventsOfKinds(store, missionId, ['g2.adaptive-configured']).next().done !== true) {
      throw new Error('G2 adaptive configuration differs from the recorded mission.');
    }
    if (values.has('--g2-profile')) {
      const loaded = loadApprovedProfile(get('--g2-profile'), get('--g2-approval'), get('--g2-operator-root'));
      if (loaded.profile.source.commit !== pinnedSha) throw new Error('G2 profile is not pinned to the mission baseline.');
      let raw: unknown;
      try { raw = readPrivateJson(get('--g2-limits')).value; } catch { throw new Error('Invalid G2 limits file.'); }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid G2 limits file.');
      const input = raw as Record<string, unknown>;
      const keys = ['maxBatches', 'maxExperimentsPerBatch', 'maxContainers', 'maxDockerMs', 'requestsPerCall', 'batchEstimateMs', 'focus', 'contextPaths'];
      if (Object.keys(input).sort(compareText).join('|') !== [...keys].sort(compareText).join('|') || typeof input.focus !== 'string' || !input.focus ||
          !Array.isArray(input.contextPaths) || input.contextPaths.some(path => typeof path !== 'string' || path.startsWith('/') || path.split('/').includes('..')) ||
          keys.slice(0, 6).some(key => typeof input[key] !== 'number' || !Number.isFinite(input[key]))) throw new Error('Invalid G2 limits file.');
      const limits: G2AdaptiveLimits = { maxBatches: input.maxBatches as number, maxExperimentsPerBatch: input.maxExperimentsPerBatch as number,
        maxContainers: input.maxContainers as number, maxDockerMs: input.maxDockerMs as number, requestsPerCall: input.requestsPerCall as number,
        batchEstimateMs: input.batchEstimateMs as number };
      let installationRaw: unknown;
      try { installationRaw = JSON.parse(readFileSync(get('--g2-tirion-installation'), 'utf8')) as unknown; } catch { invalidArgs(); }
      if (!installationRaw || typeof installationRaw !== 'object' || Array.isArray(installationRaw)) invalidArgs();
      const installation = installationRaw as Record<string, unknown>;
      const fields = ['tirion', 'home', 'configSet', 'providerProfile', 'receiptProvider', 'model', 'scratch', 'timeoutSeconds'];
      if (Object.keys(installation).length !== fields.length || fields.some(key => !Object.hasOwn(installation, key)) ||
          fields.slice(0, 7).some(key => typeof installation[key] !== 'string') || typeof installation.timeoutSeconds !== 'number') invalidArgs();
      const inst = installation as unknown as DiscoveryTirionInstallation;
      preflightDiscoveryTirion(inst, get('--g2-auth-source'));
      adaptive = g2AdaptiveSource({ store, missionId, profile: loaded.profile, approval: loaded.approval,
        repoPath: get('--g2-repo'), contextPaths: input.contextPaths as string[], focus: input.focus, limits,
        deps: { docker: execBaselineDocker, investigator: productionDiscoveryInvoker(inst), judge: productionDiscoveryInvoker(inst),
          signal: signal ?? new AbortController().signal }, deadlineMs: Date.parse(config.deadlineUtc), reserveMs: FINALIZATION_RESERVE_MS,
        nowMs: Date.now });
      await adaptive.prepare();
    }
    const source = exploration;
    const confirmed = (): readonly ConfirmedFinding[] => source?.authoritativeFindings() ?? [];
    const repairs = source ? repairSource({ store, missionId, approval: propertyApproval, oracles: propertyOracles, confirmed,
      evidenceMode: origin === 'live' ? 'production' : 'fixture', context: behavioralRepairContext }) : null;
    const scheduled = await runScheduledMissionWorkflow(store, pins, config, {
      origin, tasks, taskJournal, signal: signal ?? new AbortController().signal,
      // Strict stage order: exploration until saturation, then behavioural repair of confirmed findings, then M2 (once).
      ...(source ? { exploration: { refill: (limit: number) => source.refill(limit), afterExploration: () => {
        const repair = repairs!.refill(4);
        if (repair.length) return repair;
        const m2 = heldM2Task;
        heldM2Task = undefined;
        return m2 ? [m2] : [];
      } } } : {}),
      ...(adaptive ? { adaptive: { next: () => adaptive!.next(), obligations: () => adaptive!.obligations() } } : {}),
      resources: () => ({ activeExperimentContainers: 0, activeRepairWorkers: 0, missionStorageBytes: ledgerBytes(),
        freeDiskBytes: freeDisk() }),
      ...(config.nightWatch ? { nightWatch: ({ priorObligations, investigationStopReason }: { priorObligations: readonly string[]; investigationStopReason: string }) =>
        runNightWatch({ store, missionId, config, resources: () => ({ activeExperimentContainers: 0, activeRepairWorkers: 0,
          missionStorageBytes: ledgerBytes(), freeDiskBytes: freeDisk() }), priorObligations, investigationStopReason,
          signal: signal ?? new AbortController().signal }) } : {}),
      ...(readiness ? { readiness, requireOvernightReadiness: true } : {}),
      ...(guided ? { memory: { schemaVersion: 1, invariants: guided.invariants, knownFindingFingerprints: [], rejectedPaths: [] } } : {}),
      ...(image && heldImageOperationIds.length ? { heldImageOperationIds, releaseHeldImages: releaseImage } : {}),
      ...(blackRedRoot && image ? { blackRedIsolation: { blackRedRoot, protectedPaths, imageId: image.imageId } } : {}),
    });
    await releaseImage();
    const { readiness: readinessReport, findings, degradedIntervals: _d, providerFailureDecisions: _p, ...summary } = scheduled;
    void readinessReport;
    return { missionId, origin, phase: 'scheduled', state: scheduled.terminalState,
      scheduled: { ...summary, adjudications: findings.length, readinessBlockers: scheduled.readiness?.blockers ?? [] },
      repairVerdict, report: report() };
  } finally {
    try { await adaptive?.close(); } finally {
      try { await image?.cleanup(); } finally {
        closeAll([() => taskJournal?.close(), () => store.close(), () => release?.()]);
      }
    }
  }
}

/** A restarted mission may hold the owned discovery image or installer from a killed run.
 * Remove exactly those owned lifetimes (never other operations) before scheduling. */
async function reconcileOwnedImageLifetimes(store: LedgerStore, missionId: string, signal?: AbortSignal) {
  for (const operation of store.listUnresolved(missionId, '', 100)) {
    if (operation.kind !== 'baseline.image' && operation.kind !== 'baseline.installer') continue;
    signal?.throwIfAborted();
    const descriptor = validateBaselineOwnershipDescriptor(store.getIntentDescriptor(missionId, operation.id));
    const expected = baselineLifetimeOperation(descriptor);
    if (expected.id !== operation.id || expected.kind !== operation.kind) throw new Error('Inconsistent owned image lifetime.');
    const result = await cleanupBaselineOwnership(descriptor, { oneShotRecovery: true });
    const reference = result.status === 'removed' ? result.id
      : result.status === 'absent' && descriptor.kind === 'image' ? `arima-baseline:${descriptor.owner}` : undefined;
    if (reference) store.recordResult(missionId, store.getMission(missionId)!.seq, operation.id, reference);
  }
}
