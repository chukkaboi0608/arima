import { createHash } from 'node:crypto';

/** Morning Verdict brand tokens (operator-approved palette). Presentation only: never carries mission data. */
export const BRAND_PALETTE = Object.freeze({
  background: '#F5F6F8', surface: '#FFFFFF', border: '#DDE1E6', text: '#181B20', accent: '#A71930',
  success: '#16784C', warning: '#A66B14', muted: '#626B78', banner: '#111317', bannerText: '#E6E8EC',
});
export const BRAND_TAGLINE = 'You sleep. I investigate.';
/** The intended verification standard, not a claim about any particular mission's result. */
export const BRAND_STANDARD = 'Every finding challenged. Every repair proven.';
export const FONT_STACKS = Object.freeze({
  display: "'Iowan Old Style', 'Palatino Linotype', Palatino, Georgia, serif",
  sans: "Inter, Geist, 'Segoe UI', system-ui, -apple-system, sans-serif",
  mono: "'IBM Plex Mono', 'JetBrains Mono', ui-monospace, 'SFMono-Regular', Menlo, Consolas, monospace",
});

/** The Investigator Sigil: a fine geometric triangle with internal intersecting lines, concentric circles and one thin
 * horizontal crimson line. Original geometry; self-contained (no external references, no scripts). */
export function investigatorSigil(options: { readonly size?: number; readonly stroke?: string; readonly accent?: string;
  readonly title?: string } = {}): string {
  const size = Number.isSafeInteger(options.size) && options.size! > 0 && options.size! <= 1024 ? options.size! : 64;
  const stroke = hexColor(options.stroke) ?? BRAND_PALETTE.text;
  const accent = hexColor(options.accent) ?? BRAND_PALETTE.accent;
  const title = options.title === undefined ? 'ARIMA Investigator Sigil' : options.title.replace(/[<>&"']/gu, '');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="${size}" height="${size}" role="img" ` +
    `aria-label="${title}"><title>${title}</title><g fill="none" stroke="${stroke}" stroke-width="1.4" stroke-linejoin="round">` +
    '<path class="sigil-line" d="M50 8 L92 84 L8 84 Z"/>' +
    '<path class="sigil-line" d="M50 8 L50 84 M8 84 L71 46 M92 84 L29 46"/>' +
    '<circle class="sigil-line" cx="50" cy="58.7" r="17"/><circle class="sigil-line" cx="50" cy="58.7" r="9"/>' +
    '<circle cx="50" cy="58.7" r="1.8" fill="' + stroke + '" stroke="none"/></g>' +
    `<line class="sigil-accent" x1="4" y1="58.7" x2="96" y2="58.7" stroke="${accent}" stroke-width="1.2"/></svg>`;
}

function hexColor(value: string | undefined): string | null {
  return value !== undefined && /^#[0-9A-Fa-f]{6}$/u.test(value) ? value : null;
}

/** Hero artwork is operator-supplied only. ARIMA never generates or substitutes character art: without an approved asset
 * the banner renders text-only and the report says the asset is pending. */
export interface ApprovedArtwork {
  readonly mediaType: 'image/png' | 'image/jpeg' | 'image/webp';
  readonly bytes: Buffer;
  readonly alt: string;
  /** Operator-recorded provenance and licensing note; shown in the evidence section, never inferred. */
  readonly provenance: string;
  readonly approvedForPublicDistribution: boolean;
}
export type ArtworkSlot =
  | { readonly state: 'approved'; readonly dataUri: string; readonly alt: string; readonly provenance: string;
    readonly sha256: string; readonly publicDistribution: boolean }
  | { readonly state: 'pending'; readonly reason: 'no-approved-asset' | 'invalid-asset' };

const MAX_ARTWORK_BYTES = 2 * 1024 * 1024;
const MAGIC: Readonly<Record<ApprovedArtwork['mediaType'], (b: Buffer) => boolean>> = {
  'image/png': b => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  'image/jpeg': b => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/webp': b => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP',
};

/** Validates an operator-supplied artwork asset: declared type must match the file's magic bytes, size is bounded, and
 * alt text and provenance are required. Anything else leaves the slot pending; nothing is substituted. */
export function artworkSlot(asset: ApprovedArtwork | undefined): ArtworkSlot {
  if (asset === undefined) return { state: 'pending', reason: 'no-approved-asset' };
  const check = MAGIC[asset.mediaType];
  const alt = asset.alt.trim();
  const provenance = asset.provenance.trim();
  if (!check || !Buffer.isBuffer(asset.bytes) || asset.bytes.length === 0 || asset.bytes.length > MAX_ARTWORK_BYTES ||
      !check(asset.bytes) || alt.length === 0 || alt.length > 200 || provenance.length === 0 || provenance.length > 500) {
    return { state: 'pending', reason: 'invalid-asset' };
  }
  return Object.freeze({ state: 'approved', dataUri: `data:${asset.mediaType};base64,${asset.bytes.toString('base64')}`,
    alt, provenance, sha256: createHash('sha256').update(asset.bytes).digest('hex'),
    publicDistribution: asset.approvedForPublicDistribution === true });
}
