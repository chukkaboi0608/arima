import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runReportCli, writeMorningVerdictBundle } from '../src/cli/report.js';
import { LedgerStore } from '../src/ledger/store.js';
import { EDITION_FILES, writeInvestigatorEdition, verifyInvestigatorEdition } from '../src/report/edition.js';

function setup(t: import('node:test').TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'arima-edition-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledger = join(root, 'ledger.sqlite');
  const missionId = 'edition-test';
  const store = new LedgerStore(ledger);
  store.createMission({ id: missionId, baselineSha: 'a'.repeat(40), configSha256: 'b'.repeat(64),
    deadlineUtc: '2099-01-01T00:00:00Z' });
  store.appendEvent(missionId, 0, 'm2.gate', JSON.stringify({ origin: 'live', headSha: 'c'.repeat(40), status: 'pass',
    remediation: 'pass' }), { state: 'CREATED', checkpoint: null });
  store.appendEvent(missionId, 1, 'm2.verdict', JSON.stringify({ headSha: 'c'.repeat(40), decision: 'verified',
    reason: 'fixture', simulated: false }), { state: 'COMPLETED', checkpoint: null });
  store.close();
  return { root, ledger, missionId };
}
const options = { generatedAtUtc: '2025-01-01T00:00:00Z' };

test('writes and verifies offline edition; detects channel tampering and missing files', t => {
  const { root, ledger, missionId } = setup(t);
  const dir = join(root, 'edition');
  const result = writeInvestigatorEdition(ledger, missionId, dir, options);
  assert.equal(result.artwork, 'pending');
  assert.equal(verifyInvestigatorEdition(ledger, missionId, dir).ok, true);
  const manifest = JSON.parse(readFileSync(join(dir, 'edition-manifest.json'), 'utf8')) as Record<string, unknown>;
  assert.equal(manifest.offline, true);
  assert.equal(manifest.published, false);
  assert.equal(manifest.notificationsSent, 0);
  assert.equal(statSync(join(dir, 'channels', 'discord.json')).mode & 0o777, 0o600);
  writeFileSync(join(dir, 'channels', 'discord.json'), 'tampered');
  assert.ok(verifyInvestigatorEdition(ledger, missionId, dir).mismatches.includes('mismatch:channels/discord.json'));
  rmSync(join(dir, 'channels', 'email.txt'));
  assert.ok(verifyInvestigatorEdition(ledger, missionId, dir).mismatches.includes('missing:channels/email.txt'));
});

test('handles artwork and CLI; leaves original bundle at four files', t => {
  const { root, ledger, missionId } = setup(t);
  const png = join(root, 'art.png');
  writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const artDir = join(root, 'art-edition');
  assert.equal(writeInvestigatorEdition(ledger, missionId, artDir, { ...options, artworkPath: png,
    artworkAlt: 'Asset', artworkProvenance: 'Operator supplied' }).artwork, 'approved');
  assert.match(readFileSync(join(artDir, 'investigator-verdict.html'), 'utf8'), /data:image\/png;base64,/u);
  assert.throws(() => writeInvestigatorEdition(ledger, missionId, join(root, 'bad'),
    { ...options, artworkPath: png }), /Invalid edition arguments/u);
  assert.throws(() => writeInvestigatorEdition(ledger, missionId, join(root, 'gif'),
    { ...options, artworkPath: join(root, 'art.gif'), artworkAlt: 'a', artworkProvenance: 'p' }), /Invalid edition arguments/u);
  const cliDir = join(root, 'cli');
  assert.equal(runReportCli(['edition', '--ledger', ledger, '--mission-id', missionId, '--out', cliDir,
    '--generated-at', options.generatedAtUtc]).ok, true);
  assert.equal(runReportCli(['edition', 'verify', '--ledger', ledger, '--mission-id', missionId, '--dir', cliDir]).ok, true);
  const oldDir = join(root, 'old');
  writeMorningVerdictBundle(ledger, missionId, oldDir);
  assert.equal(readdirSync(oldDir).length, 4);
});

test('rejects invalid timestamp and bad PNG bytes as pending artwork', t => {
  const { root, ledger, missionId } = setup(t);
  assert.throws(() => writeInvestigatorEdition(ledger, missionId, join(root, 'bad-time'),
    { generatedAtUtc: 'not-a-date' }), /Invalid edition arguments/u);
  const bad = join(root, 'bad.png');
  writeFileSync(bad, Buffer.from('not png'));
  const dir = join(root, 'pending');
  assert.equal(writeInvestigatorEdition(ledger, missionId, dir, { ...options, artworkPath: bad,
    artworkAlt: 'Asset', artworkProvenance: 'Operator supplied' }).artwork, 'pending');
  assert.match(readFileSync(join(dir, 'investigator-verdict.html'), 'utf8'), /Banner artwork pending/u);
});

test('ledger advancement invalidates pinned edition', t => {
  const { root, ledger, missionId } = setup(t);
  const dir = join(root, 'edition');
  writeInvestigatorEdition(ledger, missionId, dir, options);
  const store = new LedgerStore(ledger);
  store.appendEvent(missionId, 2, 'test.event', '{}', { state: 'COMPLETED', checkpoint: null });
  store.close();
  assert.equal(verifyInvestigatorEdition(ledger, missionId, dir).ok, false);
});


test('approved artwork re-verifies only with the same asset; otherwise fails closed', t => {
  const { root, ledger, missionId } = setup(t);
  const png = join(root, 'art.png');
  writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]));
  const art = { artworkPath: png, artworkAlt: 'Asset', artworkProvenance: 'Operator supplied' };
  const dir = join(root, 'art-edition');
  writeInvestigatorEdition(ledger, missionId, dir, { ...options, ...art });
  assert.deepEqual(verifyInvestigatorEdition(ledger, missionId, dir, art), { ok: true, mismatches: [] });
  const without = verifyInvestigatorEdition(ledger, missionId, dir);
  assert.equal(without.ok, false);
  assert.ok(without.mismatches.includes('artwork-not-reverifiable'));
  const other = join(root, 'other.png');
  writeFileSync(other, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9]));
  assert.ok(verifyInvestigatorEdition(ledger, missionId, dir, { ...art, artworkPath: other }).mismatches.includes('artwork-not-reverifiable'));
  // The CLI carries the artwork flags through to verification.
  assert.equal(runReportCli(['edition', 'verify', '--ledger', ledger, '--mission-id', missionId, '--dir', dir,
    '--artwork', png, '--artwork-alt', 'Asset', '--artwork-provenance', 'Operator supplied']).ok, true);
});

test('investigation sections are included and verified', t => {
  const { root, ledger, missionId } = setup(t);
  const dir = join(root, 'verified-edition');
  writeInvestigatorEdition(ledger, missionId, dir, options);
  assert.equal(verifyInvestigatorEdition(ledger, missionId, dir).ok, true);
  assert.ok(EDITION_FILES.includes('investigation-sections.json'));
  assert.match(readFileSync(join(dir, 'investigator-verdict.html'), 'utf8'), /id="dossiers"/u);
  const sectionsPath = join(dir, 'investigation-sections.json');
  writeFileSync(sectionsPath, readFileSync(sectionsPath, 'utf8') + ' ');
  assert.ok(verifyInvestigatorEdition(ledger, missionId, dir).mismatches.includes('mismatch:investigation-sections.json'));
});

test('a malformed or forged manifest is refused', t => {
  const { root, ledger, missionId } = setup(t);
  const dir = join(root, 'edition');
  writeInvestigatorEdition(ledger, missionId, dir, options);
  const path = join(dir, 'edition-manifest.json');
  const original = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  for (const forged of [{ ...original, artwork: 'approved' }, { ...original, published: true }, { ...original, notificationsSent: 3 },
    { ...original, missionId: 'someone-else' }, { ...original, extra: 1 }, { ...original, files: {} }]) {
    writeFileSync(path, JSON.stringify(forged));
    assert.throws(() => verifyInvestigatorEdition(ledger, missionId, dir), /Invalid edition manifest/u);
  }
  // A manifest whose file hash disagrees with the (unchanged) file is a mismatch, not a pass.
  const files = { ...(original.files as Record<string, string>), 'channels/webhook.json': '0'.repeat(64) };
  writeFileSync(path, JSON.stringify({ ...original, files }));
  assert.ok(verifyInvestigatorEdition(ledger, missionId, dir).mismatches.includes('mismatch:channels/webhook.json'));
});
