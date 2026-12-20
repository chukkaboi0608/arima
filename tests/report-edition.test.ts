import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runReportCli, writeMorningVerdictBundle } from '../src/cli/report.js';
import { LedgerStore } from '../src/ledger/store.js';
import { EDITION_FILES, EDITION_RENDERER, writeInvestigatorEdition, verifyInvestigatorEdition } from '../src/report/edition.js';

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
  const verified = verifyInvestigatorEdition(ledger, missionId, dir);
  assert.equal(verified.ok, true);
  assert.equal(verified.integrity, 'intact');
  assert.equal(verified.reproduction, 'reproduced');
  assert.deepEqual(verified.renderer.recorded, EDITION_RENDERER);
  const firstBytes = readFileSync(join(dir, 'investigator-verdict.html'));
  assert.throws(() => writeInvestigatorEdition(ledger, missionId, dir, options),
    /Edition directory already contains an edition; choose a new directory\./u);
  assert.deepEqual(readFileSync(join(dir, 'investigator-verdict.html')), firstBytes);
  const manifest = JSON.parse(readFileSync(join(dir, 'edition-manifest.json'), 'utf8')) as Record<string, unknown>;
  assert.equal(manifest.offline, true);
  assert.equal(manifest.published, false);
  assert.equal(manifest.notificationsSent, 0);
  assert.equal(statSync(join(dir, 'channels', 'discord.json')).mode & 0o777, 0o600);
  writeFileSync(join(dir, 'channels', 'discord.json'), 'tampered');
  const tampered = verifyInvestigatorEdition(ledger, missionId, dir);
  assert.equal(tampered.integrity, 'altered');
  assert.equal(tampered.reproduction, 'differs');
  assert.ok(tampered.mismatches.includes('altered:channels/discord.json'));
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
  assert.equal(verifyInvestigatorEdition(ledger, missionId, dir, art).ok, true);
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
  assert.ok(verifyInvestigatorEdition(ledger, missionId, dir).mismatches.includes('altered:investigation-sections.json'));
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
  assert.ok(verifyInvestigatorEdition(ledger, missionId, dir).mismatches.includes('altered:channels/webhook.json'));
});

const sha = (value: string): string => createHash('sha256').update(value).digest('hex');
function rewriteManifest(dir: string, change: (manifest: Record<string, unknown>) => void): void {
  const path = join(dir, 'edition-manifest.json');
  const manifest = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  change(manifest);
  writeFileSync(path, JSON.stringify(manifest, null, 2) + '\n');
}
function rewriteFile(dir: string, name: string, bytes: string): void {
  writeFileSync(join(dir, name), bytes);
  rewriteManifest(dir, manifest => { (manifest.files as Record<string, string>)[name] = sha(bytes); });
}

test('a historical edition from an older renderer is intact but renderer-incompatible, never reported as tampered', t => {
  const { root, ledger, missionId } = setup(t);
  const dir = join(root, 'historical');
  writeInvestigatorEdition(ledger, missionId, dir, options);
  // Older renderer output: different bytes, consistently hashed, in a schema-1 manifest with no renderer recorded.
  const older = readFileSync(join(dir, 'investigator-verdict.html'), 'utf8').replace('Not recorded', 'Unknown');
  rewriteFile(dir, 'investigator-verdict.html', older + '\n<!-- renderer 1 -->');
  rewriteManifest(dir, manifest => { manifest.schemaVersion = 1; delete manifest.renderer; });
  const result = verifyInvestigatorEdition(ledger, missionId, dir);
  assert.equal(result.ok, false);
  assert.equal(result.integrity, 'intact');
  assert.equal(result.reproduction, 'renderer-incompatible');
  assert.deepEqual(result.mismatches, ['renderer-incompatible:1']);
  assert.equal(result.renderer.recorded, null);
  assert.deepEqual(result.renderer.current, EDITION_RENDERER);
  // Tampering with that historical edition is still caught by the manifest hashes alone.
  writeFileSync(join(dir, 'channels', 'email.txt'), 'tampered');
  const tampered = verifyInvestigatorEdition(ledger, missionId, dir);
  assert.equal(tampered.integrity, 'altered');
  assert.equal(tampered.reproduction, 'differs');
  assert.ok(tampered.mismatches.includes('altered:channels/email.txt'));
});

test('a consistently re-hashed forgery under the current renderer is a mismatch, not an incompatibility', t => {
  const { root, ledger, missionId } = setup(t);
  const dir = join(root, 'forged');
  writeInvestigatorEdition(ledger, missionId, dir, options);
  rewriteFile(dir, 'channels/webhook.json', '{"forged":true}');
  const result = verifyInvestigatorEdition(ledger, missionId, dir);
  assert.equal(result.integrity, 'intact');
  assert.equal(result.reproduction, 'differs');
  assert.deepEqual(result.mismatches, ['mismatch:channels/webhook.json']);
  // Claiming an older renderer in a current-schema manifest does excuse different bytes, but only as incompatibility:
  // ok stays false, so such an edition is never accepted.
  rewriteManifest(dir, manifest => { manifest.renderer = { id: EDITION_RENDERER.id, version: 1 }; });
  const claimed = verifyInvestigatorEdition(ledger, missionId, dir);
  assert.equal(claimed.ok, false);
  assert.equal(claimed.reproduction, 'renderer-incompatible');
});

test('a manifest naming an invalid renderer is refused', t => {
  const { root, ledger, missionId } = setup(t);
  for (const [index, renderer] of [{ id: 'Bad Id', version: 2 }, { id: EDITION_RENDERER.id, version: 0 },
    { id: EDITION_RENDERER.id, version: 1.5 }, { id: EDITION_RENDERER.id }, null].entries()) {
    const dir = join(root, `invalid-${index}`);
    writeInvestigatorEdition(ledger, missionId, dir, options);
    rewriteManifest(dir, manifest => { manifest.renderer = renderer; });
    assert.throws(() => verifyInvestigatorEdition(ledger, missionId, dir), /Invalid edition manifest/u);
  }
});

test('missing discovery and baseline metrics render as "Not recorded" in the HTML and every channel, never as zero', t => {
  const { root, ledger, missionId } = setup(t);
  const dir = join(root, 'not-recorded');
  writeInvestigatorEdition(ledger, missionId, dir, options);
  const html = readFileSync(join(dir, 'investigator-verdict.html'), 'utf8');
  for (const label of ['Distinct behaviours adjudicated', 'Confirmed defects', 'Baseline tests passed']) {
    const at = html.indexOf(label);
    assert.ok(at >= 0, label);
    const after = html.slice(at, at + 200);
    assert.match(after, /Not recorded/u, label);
    assert.doesNotMatch(after.replace(/Not recorded[\s\S]*/u, ''), />0</u, label);
  }
  for (const name of ['channels/discord.json', 'channels/google-chat.json', 'channels/email.txt', 'channels/email.html']) {
    const text = readFileSync(join(dir, name), 'utf8');
    assert.match(text, /Not recorded/u, name);
  }
  // The machine-readable webhook carries the state itself, never a substituted zero.
  const webhook = JSON.parse(readFileSync(join(dir, 'channels/webhook.json'), 'utf8')) as
    { metrics: { id: string; state: string; value?: unknown }[] };
  const confirmed = webhook.metrics.find(item => item.id === 'confirmed-defects');
  assert.equal(confirmed?.state, 'not-recorded');
  assert.equal(confirmed?.value ?? null, null);
});

test('with discovery evidence the overview counts are numbers', t => {
  const { root, ledger, missionId } = setup(t);
  const store = new LedgerStore(ledger);
  try {
    const mission = store.getMission(missionId)!;
    store.appendEvent(missionId, mission.seq, 'mission.exploration-configured', JSON.stringify({}),
      { state: mission.state, checkpoint: mission.checkpoint });
  } finally { store.close(); }
  const dir = join(root, 'recorded');
  writeInvestigatorEdition(ledger, missionId, dir, options);
  const webhook = JSON.parse(readFileSync(join(dir, 'channels/webhook.json'), 'utf8')) as
    { metrics: { id: string; state: string; value?: unknown }[] };
  const confirmed = webhook.metrics.find(item => item.id === 'confirmed-defects');
  assert.equal(confirmed?.state, 'value');
  assert.equal(confirmed?.value, 0, 'discovery ran and confirmed nothing: a real zero');
  const html = readFileSync(join(dir, 'investigator-verdict.html'), 'utf8');
  const at = html.indexOf('Distinct behaviours adjudicated');
  assert.doesNotMatch(html.slice(at, at + 200), /Not recorded/u);
});
