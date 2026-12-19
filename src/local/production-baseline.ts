import { buildBaselineImage } from '../adapters/baseline-image.js';
import { baselineLifetimeOperation, type BaselineJournalBinding } from '../adapters/baseline-lifetime.js';
import {
  cleanupBaselineOwnership, validateBaselineOwnershipDescriptor, type BaselineOwnershipDescriptor,
} from '../adapters/baseline-ownership.js';
import { runBaselinePytest, validateBaselinePytestTimeoutCap } from '../adapters/baseline-pytest-run.js';
import { assertBaselineRecoveryCheckpoint, hashBaselineEvidence, type ProductionBaselineProof } from '../adapters/omega.js';
import { withBaselineCleanup } from '../baseline-cleanup.js';
import { baselinePins, type BaselineSha } from '../contracts/baseline-pins.js';
import { preflightWithPins } from '../contracts/mission.js';
import { effectiveMissionIdentity } from '../contracts/mission-identity.js';
import { acquireBaselineBrokerLease, LedgerStore, type Mission, type MissionPins } from '../ledger/store.js';
import { runMissionBaseline } from '../mission-baseline.js';
import { verifyPinnedCommit } from './git-baseline.js';

type ProductionPins = Readonly<MissionPins & { baselineSha: BaselineSha }>;

async function executeBaseline(workspace: string, pins: ProductionPins, binding: BaselineJournalBinding,
  signal?: AbortSignal, pytestTimeoutCapMs?: number) {
  signal?.throwIfAborted();
  const image = await buildBaselineImage(workspace, signal, binding, pins.baselineSha);
  const result = await withBaselineCleanup(async () => {
    signal?.throwIfAborted();
    return runBaselinePytest(image.imageId, {
      'arima.baseline.base-image': image.baseImageId,
      'arima.baseline.source-tree': image.sourceTreeDigest,
      'arima.baseline.source-archive': image.sourceArchiveSha256,
      'arima.baseline.wheel-manifest': image.wheelManifestDigest,
      'arima.baseline.wheel-archive': image.wheelArchiveSha256,
    }, signal, pytestTimeoutCapMs, binding);
  }, () => image.cleanup(), 'Baseline pytest and image cleanup failed.');
  signal?.throwIfAborted();
  if (result.imageId !== image.imageId) throw new Error('Tested baseline image does not match the staged image.');

  // The builder captures the source tree pinned to this baseline SHA. The broker
  // returns counts only after a clean exit, validated capture, and container cleanup.
  const { baselineSha } = pins;
  const { passed: testsPassed, failed, errors, skipped: testsSkipped } = result;
  const testsFailed = failed + errors;
  const brokerSucceeded = true, exitCode = 0, timedOut = false, oom = false;
  const stdoutTruncated = false, stderrTruncated = false;
  const stagedImage = {
    imageId: image.imageId, baseImageId: image.baseImageId, sourceTreeDigest: image.sourceTreeDigest,
    sourceArchiveSha256: image.sourceArchiveSha256, wheelManifestDigest: image.wheelManifestDigest,
    wheelArchiveSha256: image.wheelArchiveSha256,
  };
  const report = { brokerSucceeded, exitCode, testsPassed, testsFailed, timedOut, oom, stdoutTruncated, stderrTruncated,
    provenance: { ...stagedImage, containerId: result.containerId, testsSkipped } };
  const proof: ProductionBaselineProof = { baselineSha,
    evidenceSha256: hashBaselineEvidence(pins, { baselineSha, ...report }), ...report };
  return { proof, testsSkipped, image: stagedImage };
}

const recoveryOrder = ['pytest', 'installer', 'image'] as const;
const stageKeys = ['baseImageId', 'sourceTreeDigest', 'sourceArchiveSha256', 'wheelManifestDigest', 'wheelArchiveSha256'] as const;

async function reconcileBaseline(store: LedgerStore, pins: ProductionPins, mission: Mission, signal?: AbortSignal) {
  if (!(Date.parse(pins.deadlineUtc) > Date.now())) throw new Error('Mission deadline has expired.');
  assertBaselineRecoveryCheckpoint(store, pins, mission);
  const operations = store.listUnresolved(pins.id, '', recoveryOrder.length + 1);
  const batch = new Map<BaselineOwnershipDescriptor['kind'], { id: string; descriptor: BaselineOwnershipDescriptor }>();
  const invalidBatch = () => new Error('Inconsistent unresolved baseline operations.');
  if (operations.length > recoveryOrder.length) throw invalidBatch();
  for (const operation of operations) {
    const descriptor = validateBaselineOwnershipDescriptor(store.getIntentDescriptor(pins.id, operation.id));
    if (descriptor.sourceTreeDigest !== baselinePins[pins.baselineSha].tree) throw invalidBatch();
    const expected = baselineLifetimeOperation(descriptor);
    if (operation.kind !== expected.kind || operation.id !== expected.id || batch.has(descriptor.kind)) throw invalidBatch();
    batch.set(descriptor.kind, { id: operation.id, descriptor });
  }
  const [first] = batch.values();
  if (first && [...batch.values()].some(({ descriptor }) => stageKeys.some(key => descriptor[key] !== first.descriptor[key]))) {
    throw invalidBatch();
  }
  const installer = batch.get('installer'), image = batch.get('image'), pytest = batch.get('pytest')?.descriptor;
  if (installer && image && installer.descriptor.owner !== image.descriptor.owner) throw invalidBatch();

  let seq = mission.seq;
  const unresolvedOperationIds: string[] = [];
  for (const kind of recoveryOrder) {
    const entry = batch.get(kind);
    if (!entry) continue;
    signal?.throwIfAborted();
    const result = await cleanupBaselineOwnership(entry.descriptor, {
      oneShotRecovery: true,
      ...(kind === 'image' && pytest?.kind === 'pytest' ? { verifiedId: pytest.imageId } : {}),
    });
    if (result.status === 'removed') seq = store.recordResult(pins.id, seq, entry.id, result.id);
    else unresolvedOperationIds.push(entry.id);
  }
  signal?.throwIfAborted();
  return { missionId: pins.id, state: 'PREFLIGHT' as const,
    outcome: unresolvedOperationIds.length ? 'unresolved' as const : 'reconciled' as const, unresolvedOperationIds };
}

/** Trusted operator entry point, not called by the PREFLIGHT CLI. Both branches
 * hold the per-ledger broker lease. The operator still controls staging, the
 * ledger directory, and the daemon, and serializes any external/manual writers.
 * A restart only cleans up; it never resumes the workflow or replays a dispatch.
 * The optional pytest attach cap is supplied by this caller, not the mission.
 * Opt in to the effective identity for new supervised-worker missions and use
 * the same option for recovery. Legacy missions can still recover with raw pins
 * but cannot be upgraded in place to dispatch a worker. */
export async function runProductionBaseline(workspace: string, configPath: string, approvalPath: string,
  ledgerPath: string, missionId: string, signal?: AbortSignal, pytestTimeoutCapMs?: number,
  identity?: 'effective-inference-v1', resumeFromPreflight = false) {
  if (identity !== undefined && identity !== 'effective-inference-v1') throw new Error('Unsupported mission identity.');
  validateBaselinePytestTimeoutCap(pytestTimeoutCapMs);
  signal?.throwIfAborted();
  const { config, configSha256, checkout } = preflightWithPins(configPath, approvalPath, Date.now());
  const { targetRoot, baselineSha, deadlineUtc } = config;
  verifyPinnedCommit(targetRoot, checkout, baselineSha);
  signal?.throwIfAborted();

  const approved = Object.freeze({ configSha256: identity === 'effective-inference-v1' ?
    effectiveMissionIdentity(configSha256, config).configSha256 : configSha256, baselineSha, deadlineUtc });
  const pins = Object.freeze({ id: missionId, ...approved });
  const release = acquireBaselineBrokerLease(ledgerPath);
  return withBaselineCleanup(() => runLeasedBaseline(workspace, ledgerPath, pins, approved, signal, pytestTimeoutCapMs, resumeFromPreflight),
    release, 'Production baseline and broker lease release failed.');
}

async function runLeasedBaseline(workspace: string, ledgerPath: string, pins: ProductionPins,
  approved: Readonly<Omit<MissionPins, 'id'>>, signal?: AbortSignal, pytestTimeoutCapMs?: number,
  resumeFromPreflight = false) {
  const { id: missionId, configSha256, baselineSha, deadlineUtc } = pins;
  const store = new LedgerStore(ledgerPath);
  return withBaselineCleanup(async () => {
    const mission = store.getMission(missionId);
    let resuming = false;
    if (!mission) store.createMission(pins);
    else {
      if (mission.configSha256 !== configSha256 || mission.baselineSha !== baselineSha ||
          mission.deadlineUtc !== deadlineUtc) throw new Error('Mission pins do not match the ledger.');
      if (mission.state === 'PREFLIGHT') {
        const reconciled = await reconcileBaseline(store, pins, mission, signal);
        if (!resumeFromPreflight || reconciled.outcome !== 'reconciled') return reconciled;
        resuming = true;
      } else if (mission.state !== 'CREATED' || mission.seq !== 0 || mission.checkpoint !== null) {
        throw new Error('A fresh mission is required for M1 baseline orchestration.');
      }
    }

    let execution: Awaited<ReturnType<typeof executeBaseline>> | undefined;
    let brokerFailure: { error: unknown } | undefined;
    try {
      await runMissionBaseline(store, pins, {
        requireProductionProof: true,
        preflight: () => approved,
        baseline: async (checked, journal) => {
          try {
            execution = await executeBaseline(workspace, pins, Object.freeze({ missionId: checked.id, journal }),
              signal, pytestTimeoutCapMs);
            signal?.throwIfAborted();
            return execution.proof;
          } catch (error) {
            // Omega may report a failed step without carrying the original error.
            brokerFailure = { error };
            throw error;
          }
        },
      }, signal, resuming);
    } catch (error) {
      if (brokerFailure) throw brokerFailure.error;
      throw error;
    }
    const saved = store.getMission(missionId);
    if (!execution || saved?.state !== 'BASELINED' || !saved.checkpoint) {
      throw new Error('Baseline proof was not durably recorded.');
    }
    const { baselineProof } = JSON.parse(saved.checkpoint);
    if (JSON.stringify(baselineProof) !== JSON.stringify(execution.proof)) {
      throw new Error('Baseline proof was not durably recorded.');
    }
    return { missionId, state: 'BASELINED' as const, ...execution };
  }, () => store.close(), 'Production baseline and ledger close failed.');
}
