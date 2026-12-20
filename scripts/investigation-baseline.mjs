#!/usr/bin/env node
// Operator driver: build ONE baseline image for a registered investigation profile and run its pinned pytest suite.
// The first passing run establishes the inventory (counts and sorted test-identity digests). Every later run must match it
// exactly. Writes private receipts; prints a summary. No network inside containers. Never publishes or pushes anything.
//
//   node scripts/investigation-baseline.mjs <profile-id> <runs 1..3> <private-receipts-dir> [--keep-image]
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const [profileId, runsText, receipts, ...flags] = process.argv.slice(2);
const runs = Number(runsText);
if (!profileId || !Number.isInteger(runs) || runs < 1 || runs > 3 || !receipts?.startsWith('/') ||
    flags.some(flag => flag !== '--keep-image')) {
  console.error('usage: investigation-baseline.mjs <profile-id> <runs 1..3> <absolute receipts dir> [--keep-image]');
  process.exit(2);
}
const keepImage = flags.includes('--keep-image');
const { INVESTIGATION_PROFILES } = await import(join(root, 'dist/src/targets/investigation-profiles.js'));
const { buildProfileImage } = await import(join(root, 'dist/src/adapters/baseline-image.js'));
const { runProfilePytest } = await import(join(root, 'dist/src/adapters/baseline-pytest-run.js'));
const profile = INVESTIGATION_PROFILES.find(item => item.id === profileId);
if (!profile) { console.error(`unknown profile ${profileId}`); process.exit(2); }

mkdirSync(receipts, { recursive: true, mode: 0o700 });
const now = () => new Date().toISOString();
// Owned ARIMA containers are labelled arima.baseline.owner (installer/pytest) or arima.invoke-owner (invocation runner).
const ownedContainers = () => execFileSync('docker', ['ps', '-a', '--filter', 'label=arima.baseline.owner', '--format', '{{.ID}}'],
  { encoding: 'utf8' }).split('\n').filter(Boolean).length;
const receipt = { profile: profile.id, repository: profile.repository, commitSha: profile.commitSha, gitTree: profile.gitTree,
  treeSha256: profile.treeSha256, archiveSha256: profile.archiveSha256, pytest: profile.pytest, outOfScope: profile.outOfScope,
  ownedContainersBefore: ownedContainers(), startUtc: now(), image: null, runs: [], inventory: null, verdict: null,
  cleanup: null, endUtc: null };
const write = () => writeFileSync(join(receipts, 'baseline-receipt.json'), `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });

let image;
try {
  const started = Date.now();
  image = await buildProfileImage(root, profile);
  receipt.image = { imageId: image.imageId, imageTag: image.imageTag, baseImageId: image.baseImageId,
    sourceTreeDigest: image.sourceTreeDigest, sourceArchiveSha256: image.sourceArchiveSha256,
    wheelManifestDigest: image.wheelManifestDigest, wheelArchiveSha256: image.wheelArchiveSha256,
    installed: image.installed, buildMs: Date.now() - started };
  write();
  const labels = {
    'arima.baseline.base-image': image.baseImageId, 'arima.baseline.source-tree': image.sourceTreeDigest,
    'arima.baseline.source-archive': image.sourceArchiveSha256, 'arima.baseline.wheel-manifest': image.wheelManifestDigest,
    'arima.baseline.wheel-archive': image.wheelArchiveSha256,
  };
  for (let index = 0; index < runs; index++) {
    const runStarted = Date.now();
    const result = await runProfilePytest(profile, image.imageId, labels);
    const identity = { passed: result.passed, failed: result.failed, errors: result.errors, skipped: result.skipped,
      passedSha256: result.passedSha256, skippedSha256: result.skippedSha256, failedSha256: result.failedSha256 };
    receipt.runs.push({ index, startUtc: new Date(runStarted).toISOString(), durationMs: Date.now() - runStarted,
      containerId: result.containerId, ...identity });
    if (index === 0) receipt.inventory = identity;
    else if (JSON.stringify(identity) !== JSON.stringify(receipt.inventory)) {
      receipt.verdict = `STOP: run ${index} identity differs from the established inventory`;
      write();
      break;
    }
    write();
  }
  receipt.verdict ??= `baseline established and confirmed by ${runs} identical run(s)`;
} catch (error) {
  receipt.verdict = `STOP: ${error instanceof Error ? error.message : String(error)}`;
} finally {
  try {
    if (image && !keepImage) await image.cleanup();
    receipt.cleanup = { imageRemoved: !!image && !keepImage, imageKept: !!image && keepImage,
      ownedContainersAfter: ownedContainers() };
    if (receipt.cleanup.ownedContainersAfter !== receipt.ownedContainersBefore) receipt.verdict = `STOP: owned container leak; ${receipt.verdict}`;
  } catch (error) {
    receipt.cleanup = { error: error instanceof Error ? error.message : String(error) };
    receipt.verdict = `STOP: cleanup failure; ${receipt.verdict}`;
  }
  receipt.endUtc = now();
  write();
  console.log(JSON.stringify({ verdict: receipt.verdict, image: receipt.image?.imageId ?? null, inventory: receipt.inventory,
    runs: receipt.runs.map(run => ({ durationMs: run.durationMs, passed: run.passed, skipped: run.skipped, failed: run.failed })),
    cleanup: receipt.cleanup }, null, 2));
  if (receipt.verdict.startsWith('STOP')) process.exitCode = 1;
}
