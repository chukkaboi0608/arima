import assert from 'node:assert/strict';
import { test } from 'node:test';
import { discoveryImageDecision, imageContentIdentity, type DiscoveryImageInputs } from '../src/adapters/discovery-image-identity.js';

test('discovery image content identity is canonical and covers every content field', () => {
  const image: DiscoveryImageInputs = {
    baseImageId: 'base', sourceTreeDigest: 'tree', sourceArchiveSha256: 'archive',
    wheelManifestDigest: 'manifest', wheelArchiveSha256: 'wheel', installed: { files: 3, sha256: 'installed' },
  };
  const reordered: DiscoveryImageInputs = {
    installed: { sha256: 'installed', files: 3 }, wheelArchiveSha256: 'wheel', wheelManifestDigest: 'manifest',
    sourceArchiveSha256: 'archive', sourceTreeDigest: 'tree', baseImageId: 'base',
  };
  const identity = imageContentIdentity(image);
  assert.match(identity, /^[a-f0-9]{64}$/u);
  assert.equal(imageContentIdentity(reordered), identity);
  const changes: DiscoveryImageInputs[] = [
    { ...image, baseImageId: 'other' }, { ...image, sourceTreeDigest: 'other' },
    { ...image, sourceArchiveSha256: 'other' }, { ...image, wheelManifestDigest: 'other' },
    { ...image, wheelArchiveSha256: 'other' }, { ...image, installed: { ...image.installed, files: 4 } },
    { ...image, installed: { ...image.installed, sha256: 'other' } },
  ];
  for (const changed of changes) assert.notEqual(imageContentIdentity(changed), identity);
});

test('discovery image decision pins the first image and permits only identical rebuilds', () => {
  const identity = 'a'.repeat(64);
  assert.deepEqual(discoveryImageDecision([], 'sha256:a', identity), { rebuiltFrom: null });
  assert.deepEqual(discoveryImageDecision([{ imageId: 'sha256:a', contentIdentity: identity }], 'sha256:b', identity),
    { rebuiltFrom: 'sha256:a' });
  assert.throws(() => discoveryImageDecision([{ imageId: 'sha256:a', contentIdentity: identity }], 'sha256:b', 'b'.repeat(64)),
    /differs from the mission image/u);
});
