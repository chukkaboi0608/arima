import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { absoluteLocalPath } from '../local/files.js';
import { identifier, matches } from '../m2/contracts.js';
import { artworkSlot, type ArtworkSlot } from './brand.js';
import { discordPayload, emailMessage, googleChatPayload, webhookPayload } from './channels.js';
import { buildPresentation, presentationDigest } from './presentation.js';
import { readMorningVerdict, renderMissionOutcome, renderNightWatch } from './morning-verdict.js';
import { readInvestigationSections, type InvestigationSections } from './investigation-sections.js';
import { renderInvestigationSectionsHtml } from './investigation-html.js';
import { renderVerdictHtml } from './verdict-html.js';

export interface EditionOptions {
  readonly generatedAtUtc: string;
  readonly repository?: string;
  readonly operationCodename?: string;
  readonly artworkPath?: string;
  readonly artworkAlt?: string;
  readonly artworkProvenance?: string;
  readonly reviewedContractsPath?: string;
}

export const EDITION_RENDERER = Object.freeze({ id: 'arima-investigator-edition', version: 4 });

export const EDITION_FILES = ['investigator-verdict.html', 'channels/discord.json', 'channels/google-chat.json',
  'channels/email.txt', 'channels/email.html', 'channels/webhook.json', 'investigation-sections.json'] as const;

const hash = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');
type Manifest = {
  schemaVersion: 1 | 2; renderer: { id: string; version: number } | null; missionId: string; eventCutoff: number; generatedAtUtc: string; repository: string | null;
  operationCodename: string | null; presentationSha256: string; artwork: { state: 'approved' | 'pending'; sha256: string | null };
  files: Record<string, string>; offline: true; published: false; notificationsSent: 0;
};

function validOptions(ledgerPath: string, missionId: string, dir: string, options: EditionOptions): boolean {
  return absoluteLocalPath(ledgerPath) && absoluteLocalPath(dir) && matches(missionId, identifier) &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/u.test(options.generatedAtUtc) &&
    !Number.isNaN(Date.parse(options.generatedAtUtc)) &&
    new Date(options.generatedAtUtc).toISOString().replace('.000Z', 'Z') === options.generatedAtUtc &&
    (!options.operationCodename || /^[A-Z0-9][A-Z0-9 -]{0,39}$/u.test(options.operationCodename)) &&
    (!options.artworkPath || (absoluteLocalPath(options.artworkPath) && !!options.artworkAlt && !!options.artworkProvenance)) &&
    (!options.reviewedContractsPath || absoluteLocalPath(options.reviewedContractsPath));
}

type RenderOptions = { readonly generatedAtUtc: string; readonly repository?: string | null; readonly operationCodename?: string | null };
function render(snapshot: ReturnType<typeof readMorningVerdict>, options: RenderOptions, artwork: ArtworkSlot, sections: InvestigationSections) {
  const p = buildPresentation(snapshot, { generatedAtUtc: options.generatedAtUtc,
    ...(options.repository ? { repository: options.repository } : {}),
    ...(options.operationCodename ? { operationCodename: options.operationCodename } : {}) });
  const metric = p.metrics.find(m => m.id === 'distinct-behaviours');
  const overviewRecorded = metric ? metric.value.state !== 'not-recorded' : null;
  const assets = { bannerUrl: null, avatarUrl: null };
  const email = emailMessage(p, assets);
  return { p, files: {
    'investigator-verdict.html': renderVerdictHtml(p, { artwork, sections: `<section aria-labelledby="mission-outcome"><h2 id="mission-outcome">Mission outcome</h2>${renderMissionOutcome(snapshot)}</section>` + renderNightWatch(snapshot) + renderInvestigationSectionsHtml(sections, { overviewRecorded }) }),
    'investigation-sections.json': JSON.stringify(sections, null, 2) + '\n',
    'channels/discord.json': JSON.stringify(discordPayload(p, assets), null, 2) + '\n',
    'channels/google-chat.json': JSON.stringify(googleChatPayload(p, assets), null, 2) + '\n',
    'channels/email.txt': email.text + '\n', 'channels/email.html': email.html + '\n',
    'channels/webhook.json': JSON.stringify(webhookPayload(p, `offline-${presentationDigest(p).slice(0, 24)}`), null, 2) + '\n',
  } };
}

/** Artwork options as given to write (and, to re-verify an approved banner, to verify). */
export type ArtworkOptions = Pick<EditionOptions, 'artworkPath' | 'artworkAlt' | 'artworkProvenance'>;
function loadArtwork(options: ArtworkOptions): ArtworkSlot {
  if (!options.artworkPath) return artworkSlot(undefined);
  if (!absoluteLocalPath(options.artworkPath) || !options.artworkAlt || !options.artworkProvenance) throw new Error('Invalid edition arguments.');
  const ext = extname(options.artworkPath).toLowerCase();
  const mediaType = ext === '.png' ? 'image/png' : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : undefined;
  if (!mediaType) throw new Error('Invalid edition arguments.');
  // Public distribution is never granted here; it needs its own operator decision. Invalid assets leave the slot pending.
  return artworkSlot({ mediaType, bytes: readFileSync(options.artworkPath), alt: options.artworkAlt,
    provenance: options.artworkProvenance, approvedForPublicDistribution: false });
}

const SHA256 = /^[0-9a-f]{64}$/u;
const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const MANIFEST_KEYS_V1 = ['schemaVersion', 'missionId', 'eventCutoff', 'generatedAtUtc', 'repository', 'operationCodename',
  'presentationSha256', 'artwork', 'files', 'offline', 'published', 'notificationsSent'].sort(byCodeUnit).join('|');
const MANIFEST_KEYS_V2 = [...MANIFEST_KEYS_V1.split('|'), 'renderer'].sort(byCodeUnit).join('|');
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
function parseManifest(raw: string, missionId: string): Manifest {
  const obj: unknown = JSON.parse(raw);
  if (!isRecord(obj) || !((obj.schemaVersion === 1 && Object.keys(obj).sort(byCodeUnit).join('|') === MANIFEST_KEYS_V1) ||
      (obj.schemaVersion === 2 && Object.keys(obj).sort(byCodeUnit).join('|') === MANIFEST_KEYS_V2)) ||
      (obj.schemaVersion === 2 && (!isRecord(obj.renderer) || Object.keys(obj.renderer).sort(byCodeUnit).join('|') !== 'id|version' ||
        typeof obj.renderer.id !== 'string' || !/^[a-z0-9-]{1,64}$/u.test(obj.renderer.id) ||
        !Number.isInteger(obj.renderer.version) || Number(obj.renderer.version) < 1 || Number(obj.renderer.version) > 1000)) ||
      obj.missionId !== missionId || !Number.isInteger(obj.eventCutoff) || typeof obj.generatedAtUtc !== 'string' ||
      !(obj.repository === null || typeof obj.repository === 'string') ||
      !(obj.operationCodename === null || typeof obj.operationCodename === 'string') ||
      typeof obj.presentationSha256 !== 'string' || !SHA256.test(obj.presentationSha256) ||
      obj.offline !== true || obj.published !== false || obj.notificationsSent !== 0) throw new Error('manifest');
  const art = obj.artwork, files = obj.files;
  if (!isRecord(art) || Object.keys(art).sort(byCodeUnit).join('|') !== 'sha256|state' ||
      !((art.state === 'pending' && art.sha256 === null) || (art.state === 'approved' && typeof art.sha256 === 'string' && SHA256.test(art.sha256))) ||
      !isRecord(files) || Object.keys(files).sort(byCodeUnit).join('|') !== [...EDITION_FILES].sort(byCodeUnit).join('|') ||
      !Object.values(files).every(v => typeof v === 'string' && SHA256.test(v))) throw new Error('manifest');
  return { ...obj, renderer: obj.schemaVersion === 1 ? null : obj.renderer } as unknown as Manifest;
}

export function writeInvestigatorEdition(ledgerPath: string, missionId: string, outDir: string, options: EditionOptions) {
  if (!validOptions(ledgerPath, missionId, outDir, options)) throw new Error('Invalid edition arguments.');
  if (existsSync(join(outDir, 'edition-manifest.json'))) throw new Error('Edition directory already contains an edition; choose a new directory.');
  const snapshot = readMorningVerdict(ledgerPath, missionId);
  const artwork = loadArtwork(options);
  const sections = readInvestigationSections(ledgerPath, missionId, snapshot.eventCutoff,
    options.reviewedContractsPath ? { reviewedContractsRaw: readFileSync(options.reviewedContractsPath) } : {});
  const { p, files } = render(snapshot, options, artwork, sections);
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const hashes: Record<string, string> = {};
  for (const name of EDITION_FILES) {
    const path = join(outDir, name);
    mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 });
    writeFileSync(path, files[name], { mode: 0o600, flag: 'wx' });
    hashes[name] = hash(files[name]);
  }
  const manifest: Manifest = { schemaVersion: 2, renderer: EDITION_RENDERER, missionId, eventCutoff: snapshot.eventCutoff,
    generatedAtUtc: options.generatedAtUtc, repository: options.repository ?? null,
    operationCodename: options.operationCodename ?? null, presentationSha256: presentationDigest(p),
    artwork: { state: artwork.state, sha256: artwork.state === 'approved' ? artwork.sha256 : null }, files: hashes,
    offline: true, published: false, notificationsSent: 0 };
  writeFileSync(join(outDir, 'edition-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  return { missionId, outcome: p.outcome, presentationSha256: manifest.presentationSha256,
    artwork: artwork.state, hashes };
}

/** Re-renders the edition from the ledger and compares every file byte-for-byte. An approved banner can be re-verified
 * only when the same artwork is supplied again: without it the HTML cannot be re-rendered, so verification fails closed
 * with 'artwork-not-reverifiable' instead of trusting the bundle's own manifest hash. */
export type VerifyEditionOptions = ArtworkOptions & Pick<EditionOptions, 'reviewedContractsPath'>;
export function verifyInvestigatorEdition(ledgerPath: string, missionId: string, dir: string, artworkOptions: VerifyEditionOptions = {}) {
  if (!absoluteLocalPath(ledgerPath) || !absoluteLocalPath(dir) || !matches(missionId, identifier) ||
      (artworkOptions.reviewedContractsPath !== undefined && !absoluteLocalPath(artworkOptions.reviewedContractsPath))) {
    throw new Error('Invalid edition arguments.');
  }
  let manifest: Manifest;
  try { manifest = parseManifest(readFileSync(join(dir, 'edition-manifest.json'), 'utf8'), missionId); }
  catch { throw new Error('Invalid edition manifest.'); }
  const mismatches: string[] = [];
  const integrityMismatches: string[] = [];
  const currentRenderer = EDITION_RENDERER;
  const recordedRenderer = manifest.renderer;
  const renderer = { recorded: recordedRenderer, current: currentRenderer };
  let art = artworkSlot(undefined);
  if (manifest.artwork.state === 'approved') {
    if (artworkOptions.artworkPath) art = loadArtwork(artworkOptions);
    if (art.state !== 'approved' || art.sha256 !== manifest.artwork.sha256) mismatches.push('artwork-not-reverifiable');
  } else if (artworkOptions.artworkPath) mismatches.push('mismatch:artwork');
  const snapshot = readMorningVerdict(ledgerPath, missionId);
  const ownSections = JSON.parse(readFileSync(join(dir, 'investigation-sections.json'), 'utf8')) as InvestigationSections;
  if (ownSections.contractExploration?.approved.source === 'reviewed-contracts-file' && !artworkOptions.reviewedContractsPath) {
    const integrityMismatches: string[] = [];
    for (const name of EDITION_FILES) {
      const path = join(dir, name);
      if (!existsSync(path)) integrityMismatches.push(`missing:${name}`);
      else if (hash(readFileSync(path, 'utf8')) !== manifest.files[name]) integrityMismatches.push(`altered:${name}`);
    }
    return { ok: false, mismatches: ['reviewed-contracts-not-reverifiable', ...integrityMismatches],
      integrity: integrityMismatches.length === 0 ? 'intact' : 'altered', reproduction: 'differs',
      renderer: { recorded: manifest.renderer, current: EDITION_RENDERER } };
  }
  const sections = readInvestigationSections(ledgerPath, missionId, snapshot.eventCutoff,
    artworkOptions.reviewedContractsPath ? { reviewedContractsRaw: readFileSync(artworkOptions.reviewedContractsPath) } : {});
  const { p, files } = render(snapshot, manifest, art, sections);
  const different: string[] = [];
  for (const name of EDITION_FILES) {
    const path = join(dir, name);
    if (!existsSync(path)) {
      integrityMismatches.push(`missing:${name}`);
      continue;
    }
    const actual = readFileSync(path, 'utf8');
    if (hash(actual) !== manifest.files[name]) integrityMismatches.push(`altered:${name}`);
    if (actual !== files[name]) different.push(name);
  }
  mismatches.push(...integrityMismatches);
  const presentationDiffers = manifest.presentationSha256 !== presentationDigest(p);
  const cutoffDiffers = manifest.eventCutoff !== snapshot.eventCutoff;
  const integrity = integrityMismatches.length === 0 ? 'intact' : 'altered';
  const rendererDiffers = (recordedRenderer?.id ?? EDITION_RENDERER.id) !== currentRenderer.id ||
    (recordedRenderer?.version ?? 1) !== currentRenderer.version;
  let reproduction: 'reproduced' | 'renderer-incompatible' | 'differs';
  if (different.length === 0 && !presentationDiffers && !cutoffDiffers) reproduction = 'reproduced';
  else if (integrity === 'intact' && rendererDiffers) {
    reproduction = 'renderer-incompatible';
    mismatches.push(`renderer-incompatible:${recordedRenderer?.version ?? 1}`);
  } else {
    reproduction = 'differs';
    for (const name of different) mismatches.push(`mismatch:${name}`);
    if (presentationDiffers) mismatches.push('mismatch:presentation');
    if (cutoffDiffers) mismatches.push('mismatch:event-cutoff');
  }
  return { ok: mismatches.length === 0, mismatches, integrity, reproduction, renderer };
}
