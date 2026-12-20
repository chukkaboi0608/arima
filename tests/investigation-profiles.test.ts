import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { buildBaselinePytestPlan, buildProfilePytestPlan } from '../src/adapters/baseline-pytest-plan.js';
import { buildBaselineInstallPlan } from '../src/adapters/baseline-install.js';
import { isBaselineTree, isStagedSourceTree } from '../src/contracts/baseline-pins.js';
import { captureSnapshotTree } from '../src/local/snapshot-baseline.js';
import {
  INVESTIGATION_PROFILES, PYTHON_SEMVER_PROFILE as profile, profileTreeLabel,
} from '../src/targets/investigation-profiles.js';

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

test('PyTransitions plans retain their recorded byte fingerprints', () => {
  const baseline = buildBaselinePytestPlan(`sha256:${'0'.repeat(64)}`);
  assert.equal(sha256(baseline.stdin), '81b7d1256bf7d0bd12ec85862059b909afdd60c7ff41b421082fd5905af5ef0e');
  assert.equal(sha256(JSON.stringify(baseline.create)), '20cd73130e69946069aeb2202a858824c020e2c104ba7d0b3125684e68707f3d');
  assert.equal(sha256(JSON.stringify(buildBaselineInstallPlan().create)),
    '99fa2281ee4950e6041c3d4e54e80680fba118e20f1f970e348cbe34845dc67d');
});

test('profile pytest plan changes only the pytest invocation', () => {
  const image = `sha256:${'0'.repeat(64)}`;
  const baseline = buildBaselinePytestPlan(image);
  const plan = buildProfilePytestPlan(image, profile);
  assert.deepEqual(plan.create, baseline.create);
  const original = baseline.stdin.match(/code = int\(pytest\.main\([\s\S]*?plugins=\[counts\]\)\)/)?.[0];
  const updated = plan.stdin.match(/code = int\(pytest\.main\([\s\S]*?plugins=\[counts\]\)\)/)?.[0];
  assert.ok(original && updated);
  assert.equal(baseline.stdin.replace(original, ''), plan.stdin.replace(updated, ''));
  assert.match(updated, /'-o',\s*"addopts=--import-mode=importlib --doctest-glob=\*\.rst --doctest-modules --doctest-report ndiff"/);
  assert.match(updated, /'--rootdir', "\/work"/);
  assert.ok(updated.includes('os.path.join(work, "tests"), os.path.join(work, "docs")'));
  assert.equal(plan.stdin.includes('--cov'), false);
});

test('profile addopts preserve all non-coverage tokens', () => {
  // Every removed token really occurs upstream, and removal keeps the remaining tokens in their upstream order.
  assert.ok(profile.pytest.removedAddopts.every(token => profile.pytest.upstreamAddopts.includes(token)));
  const kept = profile.pytest.upstreamAddopts.filter(token => !profile.pytest.removedAddopts.includes(token));
  assert.deepEqual(kept, profile.pytest.addopts.split(' '));
  assert.ok(profile.pytest.removedAddopts.every(token => token.startsWith('--cov') || token.startsWith('--no-cov')));
  assert.ok(kept.every(token => !token.includes('cov')));
});

test('profile labels, source location and deep freezing are constrained', () => {
  const label = profileTreeLabel(profile);
  assert.equal(isStagedSourceTree(label), true);
  assert.equal(isStagedSourceTree(`inv:${'f'.repeat(64)}`), false);
  assert.equal(isBaselineTree(label), false);
  assert.ok(isBaselineTree('6c6ca86a938b6ee92345325d831437372528ac2d'));
  assert.ok(isBaselineTree('5a88ef4c0fee575c2bf2703fd8c660b375fd8a8c'));
  assert.throws(() => captureSnapshotTree('/tmp/work', 'a'.repeat(64), '../x'), /invalid source location/);
  assert.ok(Object.isFrozen(INVESTIGATION_PROFILES));
  assert.ok(Object.isFrozen(profile) && Object.isFrozen(profile.pytest) && Object.isFrozen(profile.adapter));
  assert.ok(Object.isFrozen(profile.materializedSymlinks) && profile.materializedSymlinks.every(Object.isFrozen));
  assert.ok(profile.importRoots.every(root => root.startsWith('/work/')));
});

test('the semver profile pins are complete hex digests (no placeholder)', () => {
  for (const value of [profile.commitPayloadSha256, profile.treeSha256, profile.archiveSha256]) assert.match(value, /^[0-9a-f]{64}$/u);
  assert.notEqual(profile.archiveSha256, '0'.repeat(64));
  assert.match(profile.commitSha, /^[0-9a-f]{40}$/u);
  assert.match(profile.gitTree, /^[0-9a-f]{40}$/u);
});
