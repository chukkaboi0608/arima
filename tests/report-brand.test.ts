import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { artworkSlot, BRAND_PALETTE, investigatorSigil } from '../src/report/brand.js';

test('the Investigator Sigil is self-contained, accessible SVG with the crimson accent line', () => {
  const svg = investigatorSigil();
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"[^>]*role="img"[^>]*aria-label="ARIMA Investigator Sigil"/u);
  assert.match(svg, /<title>ARIMA Investigator Sigil<\/title>/u);
  assert.equal((svg.match(/<circle /gu) ?? []).length, 3); // two concentric rings and a centre point
  assert.match(svg, new RegExp(`<line class="sigil-accent"[^>]*stroke="${BRAND_PALETTE.accent}"`, 'u'));
  // No scripts, event handlers, external references or foreign objects.
  assert.doesNotMatch(svg, /<script|on[a-z]+=|href=|url\(|foreignObject|@import/iu);
  // Untrusted options cannot inject markup or colors.
  const hostile = investigatorSigil({ title: '"><script>x</script>', stroke: 'red;" onload="x', size: 1e9 });
  assert.doesNotMatch(hostile, /<script|onload/iu);
  assert.match(hostile, /width="64"/u);
  assert.match(hostile, new RegExp(`stroke="${BRAND_PALETTE.text}"`, 'u'));
});

test('hero artwork is operator-supplied only: invalid or missing assets leave the slot pending, never substituted', () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);
  const good = { mediaType: 'image/png' as const, bytes: png, alt: 'Operator-approved banner portrait',
    provenance: 'Commissioned original artwork; licence recorded by operator', approvedForPublicDistribution: false };
  const slot = artworkSlot(good);
  assert.equal(slot.state, 'approved');
  assert.ok(slot.state === 'approved' && slot.dataUri.startsWith('data:image/png;base64,') && slot.publicDistribution === false);
  assert.deepEqual(artworkSlot(undefined), { state: 'pending', reason: 'no-approved-asset' });
  for (const bad of [
    { ...good, mediaType: 'image/jpeg' as const }, // declared type does not match the bytes
    { ...good, bytes: Buffer.alloc(0) },
    { ...good, bytes: Buffer.concat([png, Buffer.alloc(2 * 1024 * 1024)]) },
    { ...good, alt: '  ' },
    { ...good, provenance: '' },
  ]) assert.deepEqual(artworkSlot(bad), { state: 'pending', reason: 'invalid-asset' });
});

test('the committed README sigil asset is exactly the generated sigil (no drift, no hand edits)', () => {
  const path = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'assets', 'brand', 'investigator-sigil.svg');
  assert.equal(readFileSync(path, 'utf8'), `${investigatorSigil({ size: 96 })}\n`);
});
