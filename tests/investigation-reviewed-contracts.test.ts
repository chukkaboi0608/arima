import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contractDigest, parseContractProposal } from '../src/investigation/contracts.js';
import { loadReviewedContracts, parseReviewedContracts } from '../src/investigation/reviewed-contracts.js';
import { PYTHON_SEMVER_PROFILE } from '../src/targets/investigation-profiles.js';

const proposal = parseContractProposal(JSON.stringify({ schemaVersion: 1, id: 'roundtrip-contract', statement: 'Roundtrip preserves strings.',
  citations: [{ path: 'src/example.py', line: 1, quote: 'def roundtrip(x):' }], modules: ['pkg'],
  steps: [{ call: 'pkg.roundtrip', args: [{ input: 'v' }] }], assertions: [{ kind: 'value-equals', step: 0, expected: { input: 'v' } }],
  examples: [{ inputs: { v: '1.2.3' }, cited: true }] }));
const target = { profile: PYTHON_SEMVER_PROFILE.id, repository: PYTHON_SEMVER_PROFILE.repository,
  commitSha: PYTHON_SEMVER_PROFILE.commitSha, gitTree: PYTHON_SEMVER_PROFILE.gitTree, treeSha256: PYTHON_SEMVER_PROFILE.treeSha256,
  adapter: PYTHON_SEMVER_PROFILE.adapter };
function raw(contracts = [{ decision: 'approved', contractSha256: contractDigest(proposal), proposal, note: '' }], editedTarget = target): string {
  return JSON.stringify({ schemaVersion: 1, kind: 'arima-reviewed-contracts', target: editedTarget, reviewer: 'operator',
    reviewedUtc: '2025-01-02T03:04:05Z', contracts });
}

test('loads approved and rejected contracts with the exact file digest', () => {
  const bytes = raw([{ decision: 'approved', contractSha256: contractDigest(proposal), proposal, note: '' },
    { decision: 'rejected', contractSha256: contractDigest(parseContractProposal(JSON.stringify({ ...proposal, id: 'other-contract' }))),
      proposal: { ...proposal, id: 'other-contract' }, note: 'no' }]);
  const dir = mkdtempSync(join(tmpdir(), 'reviewed-contracts-'));
  try {
    chmodSync(dir, 0o700); const operator = join(dir, 'operator');
    mkdirSync(operator, { mode: 0o700 });
    const path = join(operator, 'reviewed.json'); writeFileSync(path, bytes, { mode: 0o600 });
    const loaded = loadReviewedContracts(path, operator, PYTHON_SEMVER_PROFILE);
    assert.equal(loaded.approved.length, 1); assert.equal(loaded.rejected, 1);
    assert.equal(loaded.fileSha256, createHash('sha256').update(bytes).digest('hex'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('rejects changed digest, target/adapter mismatch and zero approvals', () => {
  assert.throws(() => parseReviewedContracts(raw([{ decision: 'approved', contractSha256: contractDigest(proposal),
    proposal: { ...proposal, statement: 'edited' }, note: '' }]), PYTHON_SEMVER_PROFILE), /Invalid reviewed/u);
  assert.throws(() => parseReviewedContracts(raw(undefined, { ...target, commitSha: 'a'.repeat(40) }), PYTHON_SEMVER_PROFILE), /Invalid reviewed/u);
  assert.throws(() => parseReviewedContracts(raw(undefined, { ...target, adapter: { id: 'other', version: '1' } }), PYTHON_SEMVER_PROFILE), /Invalid reviewed/u);
  assert.throws(() => parseReviewedContracts(raw([{ decision: 'rejected', contractSha256: contractDigest(proposal), proposal, note: '' }]),
    PYTHON_SEMVER_PROFILE), /Invalid reviewed/u);
});
test('rejects symlink, writable and outside-root reviewed files; exports no writers', async () => {
  const mod = await import('../src/investigation/reviewed-contracts.js');
  assert.equal(Object.keys(mod).some(name => /^(write|save)/u.test(name)), false);
  const dir = mkdtempSync(join(tmpdir(), 'reviewed-storage-'));
  try {
    const operator = join(dir, 'operator'); mkdirSync(operator, { mode: 0o700 });
    const path = join(operator, 'reviewed.json'); writeFileSync(path, raw(), { mode: 0o600 });
    const link = join(operator, 'link.json'); symlinkSync(path, link);
    assert.throws(() => loadReviewedContracts(link, operator, PYTHON_SEMVER_PROFILE), /Untrusted/u);
    chmodSync(path, 0o660); assert.throws(() => loadReviewedContracts(path, operator, PYTHON_SEMVER_PROFILE), /Untrusted/u);
    const outside = join(dir, 'outside.json'); writeFileSync(outside, raw(), { mode: 0o600 });
    assert.throws(() => loadReviewedContracts(outside, operator, PYTHON_SEMVER_PROFILE), /Untrusted/u);
    const bad = join(operator, 'bad.json'); writeFileSync(bad, raw(undefined, { ...target, gitTree: 'b'.repeat(40) }), { mode: 0o600 });
    assert.throws(() => loadReviewedContracts(bad, operator, PYTHON_SEMVER_PROFILE), /Invalid reviewed contracts/u,
      'a content problem in trusted storage is reported as content, not storage');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
