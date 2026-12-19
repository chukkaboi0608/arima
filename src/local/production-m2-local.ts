import { fstatSync } from 'node:fs';
import { buildBaselineImage, buildCandidateTestImage } from '../adapters/baseline-image.js';
import { BASELINE_PYTHON_IMAGE } from '../adapters/baseline-install.js';
import type { BaselineJournalBinding } from '../adapters/baseline-lifetime.js';
import { runBaselinePytest, runCandidatePytest } from '../adapters/baseline-pytest-run.js';
import { withBaselineCleanup } from '../baseline-cleanup.js';
import { scannerBaselineSha } from '../contracts/baseline-pins.js';
import type { MissionConfig } from '../contracts/mission.js';
import type { LedgerStore } from '../ledger/store.js';
import { freezeFiles, manifest } from '../m2/candidate.js';
import { digest, hash, invalid } from '../m2/contracts.js';
import type { RunInput } from '../m2/coordinator.js';
import { captureBaselineWheels } from './baseline-wheels.js';
import { withDirectory } from './files.js';
import { readPinnedCommit, type CheckoutIdentity } from './git-baseline.js';
import { sealM2Candidate } from './m2-seal.js';
import { checkStaticS8520, staticOracleId, staticRuleContract, staticRulePath } from './m2-static-s8520.js';
import type { M2ProductionContinuation } from './production-m2.js';
import { captureApprovedSnapshot } from './snapshot-baseline.js';

const regressionContract = 'Run the protected pinned PyTransitions pytest suite in the immutable credentialless Docker runner.';

export function prepareLocalM2(options: Readonly<{
  workspace: string; scratch: string; config: MissionConfig; checkout: CheckoutIdentity;
  store: LedgerStore; missionId: string;
}>): M2ProductionContinuation {
  const { workspace, scratch, config, checkout, store, missionId } = options;
  if (config.dataClassification !== 'public' || config.baselineSha !== scannerBaselineSha ||
      config.allowedPaths.length !== 1 || config.allowedPaths[0] !== staticRulePath ||
      config.publicContractPaths.includes(staticRulePath) || config.publish !== false) invalid();
  withDirectory(scratch, fd => {
    const stat = fstatSync(fd);
    if (stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o700) invalid();
  });
  const source = captureApprovedSnapshot(workspace, config.baselineSha);
  const baselineManifest = manifest(freezeFiles(source.files));
  const baselineContent = source.files.find(file => file.path === staticRulePath)?.readBytes() ?? invalid();
  const parent = readPinnedCommit(config.targetRoot, checkout, config.baselineSha);
  const wheels = captureBaselineWheels(workspace);
  const profile = digest(['m2-static-pytest-v1', BASELINE_PYTHON_IMAGE, wheels.manifestDigest, staticOracleId]);
  const protectedSuite = manifest(source.files.filter(file => file.path !== staticRulePath));
  const origin = 'live' as const;
  const sequence = () => store.getMission(missionId)?.seq ?? invalid();
  const binding: BaselineJournalBinding = { missionId, journal: {
    recordIntent: (intent, descriptor) => { store.recordIntent(missionId, sequence(), intent, descriptor); },
    recordResult: (id, reference) => { store.recordResult(missionId, sequence(), id, reference); },
  } };
  let sealed: { headSha: string; manifest: string } | undefined;

  async function run(input: RunInput, signal: AbortSignal) {
    signal.throwIfAborted();
    const files = freezeFiles(input.snapshot.files), snapshotDigest = manifest(files);
    const { kind, revision, testHash, trustedTest } = input;
    const baseline = revision === config.baselineSha;
    const expectedTest = kind === 'rule' ? staticRuleContract : regressionContract;
    if (trustedTest !== expectedTest || testHash !== hash(expectedTest) ||
        (baseline ? snapshotDigest !== baselineManifest :
          revision !== sealed?.headSha || snapshotDigest !== sealed.manifest || input.snapshot.treeDigest !== snapshotDigest) ||
        manifest(files.filter(file => file.path !== staticRulePath)) !== protectedSuite) invalid();
    const common = { origin, revision, testHash, environment: profile };
    if (kind === 'rule') {
      const content = files.find(file => file.path === staticRulePath)?.readBytes() ?? invalid();
      const status = checkStaticS8520(baselineContent, content, signal);
      return { ...common, suite: hash(staticRuleContract), status, tests: 1, skips: 0,
        artifactId: digest([revision, testHash, status, hash(content)]) };
    }
    const image = baseline ? await buildBaselineImage(workspace, signal, binding, config.baselineSha) :
      await buildCandidateTestImage(workspace, { files, treeDigest: snapshotDigest }, signal, binding);
    return withBaselineCleanup(async () => {
      if (image.wheelManifestDigest !== wheels.manifestDigest) invalid();
      const labels = {
        'arima.baseline.base-image': image.baseImageId, 'arima.baseline.source-tree': image.sourceTreeDigest,
        'arima.baseline.source-archive': image.sourceArchiveSha256, 'arima.baseline.wheel-manifest': image.wheelManifestDigest,
        'arima.baseline.wheel-archive': image.wheelArchiveSha256,
      };
      const r = baseline ? await runBaselinePytest(image.imageId, labels, signal, undefined, binding) :
        await runCandidatePytest(image.imageId, labels, signal, binding);
      if (r.imageId !== image.imageId) invalid();
      return { ...common, suite: protectedSuite, status: r.failed ? 'assertion-failure' : 'pass', skips: r.skipped,
        tests: r.passed + r.failed + r.skipped,
        artifactId: digest([revision, testHash, image.sourceArchiveSha256, r]) };
    }, image.cleanup, 'M2 regression image and test cleanup failed.');
  }

  return {
    plan: { base: 'm1-baseline', baseline: source, scratch, oracleId: staticOracleId,
      ruleTest: staticRuleContract, regressionTest: regressionContract, requiredRule: 'python:S8520' },
    ports: { run, seal: async ({ baselineSha, snapshot }, signal) => {
      if (baselineSha !== config.baselineSha || sealed) invalid();
      const { headSha, directory } = sealM2Candidate(scratch, baselineSha, source, parent, snapshot, signal);
      sealed = { headSha, manifest: snapshot.treeDigest };
      const mission = store.getMission(missionId) ?? invalid();
      store.appendEvent(missionId, mission.seq, 'm2.local-artifact',
        JSON.stringify({ headSha, tree: snapshot.treeDigest, directory }), mission);
      return { origin, baselineSha, headSha, tree: snapshot.treeDigest };
    } },
  };
}
