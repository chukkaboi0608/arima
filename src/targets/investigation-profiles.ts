export interface InvestigationTargetProfile {
  readonly id: string;
  readonly repository: string;
  readonly commitSha: string;
  readonly commitPayloadSha256: string;
  readonly gitTree: string;
  readonly treeSha256: string;
  readonly archiveSha256: string;
  readonly sourceRelative: string;
  readonly materializedSymlinks: readonly { readonly path: string; readonly target: string }[];
  readonly importRoots: readonly string[];
  readonly pytest: {
    readonly paths: readonly string[];
    readonly upstreamAddopts: readonly string[];
    readonly removedAddopts: readonly string[];
    readonly addopts: string;
  };
  readonly outOfScope: readonly string[];
  readonly adapter: { readonly id: string; readonly version: string };
}

function freezeProfile(profile: InvestigationTargetProfile): InvestigationTargetProfile {
  for (const link of profile.materializedSymlinks) Object.freeze(link);
  Object.freeze(profile.materializedSymlinks);
  Object.freeze(profile.importRoots);
  Object.freeze(profile.pytest.paths);
  Object.freeze(profile.pytest.upstreamAddopts);
  Object.freeze(profile.pytest.removedAddopts);
  Object.freeze(profile.pytest);
  Object.freeze(profile.outOfScope);
  Object.freeze(profile.adapter);
  return Object.freeze(profile);
}

export function profileTreeLabel(profile: InvestigationTargetProfile): string { return `inv:${profile.treeSha256}`; }

export function isProfileTreeLabel(value: unknown): boolean {
  return typeof value === 'string' && INVESTIGATION_PROFILES.some(profile => profileTreeLabel(profile) === value);
}

export const PYTHON_SEMVER_PROFILE = freezeProfile({
  id: 'python-semver',
  repository: 'python-semver/python-semver',
  commitSha: 'c2735a3ad93bb5740260cb9c32618c4b128b7bd8',
  commitPayloadSha256: '1d2ad98fbf300519dab6e00ddb1b58af572d1ce3cf01389d331b31e82ac76f4f',
  gitTree: 'b41a8f903534118537eece58c399447e3b63d36c',
  treeSha256: '4be0e5b821a353a7b0c4777a11179b8976df3ec1796b6c17de519ea5de8684f1',
  // Pinned from the staged snapshot after ARIMA's walker reproduced the independently computed (git sha256) tree digest.
  archiveSha256: 'ea9746941caf12eca13961267628c391e0aae55dff387746ffae3c7064f0c64b',
  sourceRelative: '.nemesis/targets/python-semver/source',
  materializedSymlinks: [
    { path: 'tests/coerce.py', target: '../docs/advanced/coerce.py' },
    { path: 'tests/convert2semver.py', target: '../docs/advanced/convert2semver.py' },
    { path: 'tests/get_version.py', target: '../docs/advanced/get_version.py' },
    { path: 'tests/semverwithvprefix.py', target: '../docs/advanced/semverwithvprefix.py' },
  ],
  importRoots: ['/work/src'],
  pytest: {
    paths: ['tests', 'docs'],
    upstreamAddopts: ['--import-mode=importlib', '--no-cov-on-fail', '--cov=semver', '--cov-report=term-missing',
      '--doctest-glob=*.rst', '--doctest-modules', '--doctest-report', 'ndiff'],
    removedAddopts: ['--no-cov-on-fail', '--cov=semver', '--cov-report=term-missing'],
    addopts: '--import-mode=importlib --doctest-glob=*.rst --doctest-modules --doctest-report ndiff',
  },
  outOfScope: ['Optional native backend (extra "native": fast-semver-rs-backend) is not installed and not investigated.',
    'Packaging, CLI entry-point installation and documentation build are not investigated.'],
  adapter: { id: 'python-generic-invocation', version: '1' },
});

export const INVESTIGATION_PROFILES: readonly InvestigationTargetProfile[] = Object.freeze([PYTHON_SEMVER_PROFILE]);
