import { createHash } from 'node:crypto';

export interface DiscoveryImageInputs {
  readonly baseImageId: string;
  readonly sourceTreeDigest: string;
  readonly sourceArchiveSha256: string;
  readonly wheelManifestDigest: string;
  readonly wheelArchiveSha256: string;
  readonly installed: { readonly files: number; readonly sha256: string };
}

/** Hash the canonical JSON of the seven content fields in their prescribed order. */
export function imageContentIdentity(image: DiscoveryImageInputs): string {
  return createHash('sha256').update(JSON.stringify([
    image.baseImageId,
    image.sourceTreeDigest,
    image.sourceArchiveSha256,
    image.wheelManifestDigest,
    image.wheelArchiveSha256,
    image.installed.files,
    image.installed.sha256,
  ])).digest('hex');
}

export interface RecordedDiscoveryImage {
  readonly imageId: string;
  readonly contentIdentity: string;
}

/** Pin the first image for the mission and only permit content-identical rebuilds. */
export function discoveryImageDecision(recorded: readonly RecordedDiscoveryImage[], imageId: string,
  contentIdentity: string): { readonly rebuiltFrom: string | null } {
  if (recorded.length === 0) return { rebuiltFrom: null };
  if (contentIdentity !== recorded[0]!.contentIdentity) {
    throw new Error('Rebuilt discovery image content differs from the mission image.');
  }
  return { rebuiltFrom: recorded[0]!.imageId };
}
