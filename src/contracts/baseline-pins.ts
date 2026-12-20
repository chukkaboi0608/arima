import { isProfileTreeLabel } from '../targets/investigation-profiles.js';

export const upstreamBaselineSha = 'bd42b38f3627e6bca7274fb4d9af2e105f75da7c';
export const scannerBaselineSha = 'a4f4d815ea3cc7715e73e15a26852c22a179794e';

/** ARIMA frozen-tree manifest digests (src/m2/candidate.ts manifest) of pinned revisions, computed from the pinned commit's
 * full tree. Reports use them only to disclose that a repair candidate restores a pinned tree exactly. */
export const baselineManifests: Readonly<Record<string, string>> = Object.freeze({
  'a4f4d815ea3cc7715e73e15a26852c22a179794e': 'f268a7cd476d331a26114dec716cce5d4bda95e33bbfe5ab1f7c90d33c2ad5d2',
});

// Each revision has independent pins for the commit, full tree and staged archive.
export const baselinePins = {
  [upstreamBaselineSha]: {
    repository: 'pytransitions/transitions',
    commitPayloadSha256: '0ab9381d54b1836190ae2964be6c37e1826ac1b0153a623e05ed5e66f4123e17',
    tree: '6c6ca86a938b6ee92345325d831437372528ac2d',
    treeSha256: '36e876eb85adc833d8357f9f6a615f69ff26a09328ec67ee4febaafae1f35004',
    archiveSha256: '03273cd479209ed91ea90231af1e198b290ff9aea66edcfa3cb7392fcf0ba514',
  },
  [scannerBaselineSha]: {
    repository: 'chukkaboi0608/transitions',
    sonar: { organization: 'chukkaboi0608', project: 'chukkaboi0608_transitions' },
    commitPayloadSha256: '652d62a23f3615fecd8dd4dcebf28e2795c24cff89968e071fe72517a47d41ac',
    tree: '5a88ef4c0fee575c2bf2703fd8c660b375fd8a8c',
    treeSha256: 'ed1b0667be2e611e335c4d22e2dd23138e681620b1cc6be85b5e7a3e2e98033f',
    archiveSha256: '7de8311b131992293d684dda0607e165f3970c920fb11513266a783f3b3e18e4',
  },
} as const;

export type BaselineSha = keyof typeof baselinePins;

export function isBaselineSha(value: unknown): value is BaselineSha {
  return typeof value === 'string' && Object.hasOwn(baselinePins, value);
}

export function isBaselineTree(value: unknown): boolean {
  return Object.values(baselinePins).some(pin => pin.tree === value);
}

/** Docker ownership metadata also covers private M2 candidate manifests.
 * Mission proof validation still requires the exact pinned baseline tree. */
export function isStagedSourceTree(value: unknown): boolean {
  return isBaselineTree(value) || (typeof value === 'string' && /^m2:[a-f0-9]{64}(?![\s\S])/.test(value)) ||
    isProfileTreeLabel(value);
}
