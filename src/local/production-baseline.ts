import { buildBaselineImage } from '../adapters/baseline-image.js';
import type { BaselineJournalBinding } from '../adapters/baseline-lifetime.js';
import { runBaselinePytest, validateBaselinePytestTimeoutCap } from '../adapters/baseline-pytest-run.js';
import { hashBaselineEvidence, type ProductionBaselineProof } from '../adapters/omega.js';
import { withBaselineCleanup } from '../baseline-cleanup.js';
import { preflightWithPins } from '../contracts/mission.js';
import { LedgerStore, type MissionPins } from '../ledger/store.js';
import { runMissionBaseline } from '../mission-baseline.js';
import { verifyPinnedCommit } from './git-baseline.js';

async function executeBaseline(workspace: string, pins: Readonly<MissionPins>, binding: BaselineJournalBinding,
  signal?: AbortSignal, pytestTimeoutCapMs?: number) {
  signal?.throwIfAborted();
  const image = await buildBaselineImage(workspace, signal, binding);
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

/** Trusted operator entry point. The staging workspace, local daemon, and ledger
 * location must be operator-controlled. A single operator must serialize live
 * broker and manual recovery activity on these resources; CAS does not lock the
 * Docker daemon. This entry point takes only fresh missions and never adopts or
 * replays unresolved ownership intents. The optional pytest attach cap is supplied
 * by this caller, not the mission. This is not called by the PREFLIGHT CLI. */
export async function runProductionBaseline(workspace: string, configPath: string, approvalPath: string,
  ledgerPath: string, missionId: string, signal?: AbortSignal, pytestTimeoutCapMs?: number) {
  validateBaselinePytestTimeoutCap(pytestTimeoutCapMs);
  signal?.throwIfAborted();
  const { config, configSha256, checkout } = preflightWithPins(configPath, approvalPath, Date.now());
  const { targetRoot, baselineSha, deadlineUtc } = config;
  verifyPinnedCommit(targetRoot, checkout, baselineSha);
  signal?.throwIfAborted();

  const approved = Object.freeze({ configSha256, baselineSha, deadlineUtc });
  const pins = Object.freeze({ id: missionId, ...approved });
  const store = new LedgerStore(ledgerPath);
  return withBaselineCleanup(async () => {
    const mission = store.getMission(missionId);
    if (!mission) store.createMission(pins);
    else {
      if (mission.configSha256 !== configSha256 || mission.baselineSha !== baselineSha ||
          mission.deadlineUtc !== deadlineUtc) throw new Error('Mission pins do not match the ledger.');
      if (mission.state !== 'CREATED' || mission.seq !== 0 || mission.checkpoint !== null) {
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
            execution = await executeBaseline(workspace, checked, Object.freeze({ missionId: checked.id, journal }),
              signal, pytestTimeoutCapMs);
            signal?.throwIfAborted();
            return execution.proof;
          } catch (error) {
            // Omega may report a failed step without carrying the original error.
            brokerFailure = { error };
            throw error;
          }
        },
      }, signal);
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
