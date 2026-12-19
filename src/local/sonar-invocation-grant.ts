import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { sonarQuery, sonarTools, type SonarOperation } from '../adapters/sonar-receipt.js';
import { withBaselineCleanup } from '../baseline-cleanup.js';
import { fdPath, READ_LOCAL } from './files.js';
import { sonarProxyClaimFile, sonarProxyClaimSeed, sonarProxyGrantFile, sonarProxyLock, withPrivateTirionRoleRoot } from './hosted-sonar-stdio.js';

/** The callback must not return until the trusted supervisor and proxy exit.
 * A stale lock is never reused or blindly removed on startup. */
export async function withSonarInvocationGrant<T>(root: string,
  grant: Readonly<{ operation: SonarOperation; projectKey: string; deadlineMs: number; componentPath?: string; organization?: string }>,
  run: (lease: string) => Promise<T>): Promise<T> {
  const { operation, projectKey, deadlineMs, componentPath, organization } = grant;
  if (!Object.hasOwn(sonarTools, operation) || !/^[A-Za-z0-9_.:-]{1,400}(?![\s\S])/.test(projectKey) ||
      !Number.isSafeInteger(deadlineMs) || deadlineMs <= Date.now()) throw new Error('Invalid hosted Sonar grant.');
  sonarQuery(operation, projectKey, componentPath);
  const rootStat = withPrivateTirionRoleRoot(root, fd => fstatSync(fd, { bigint: true }));
  const directory = (fd: number) => `${fdPath(fd)}/${sonarProxyLock}`;
  const same = (a: ReturnType<typeof statGrant>, b: ReturnType<typeof statGrant>) =>
    a.dev === b.dev && a.ino === b.ino && a.uid === b.uid && a.mode === b.mode && a.birthtimeNs === b.birthtimeNs;
  const sameVersion = (a: ReturnType<typeof statGrant>, b: ReturnType<typeof statGrant>) =>
    same(a, b) && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs;
  const verifyRoot = (fd: number) => {
    if (!same(rootStat, fstatSync(fd, { bigint: true }))) throw new Error('Role root changed during Sonar dispatch.');
  };
  const owner = withPrivateTirionRoleRoot(root, fd => {
    verifyRoot(fd);
    mkdirSync(directory(fd), { mode: 0o700 });
    return lstatSync(directory(fd), { bigint: true });
  });
  function withOwnedLock<R>(fn: (path: string) => R): R {
    return withPrivateTirionRoleRoot(root, rootFd => {
      verifyRoot(rootFd);
      const dir = directory(rootFd);
      const lock = openSync(dir, READ_LOCAL | constants.O_DIRECTORY);
      try {
        const stat = fstatSync(lock, { bigint: true });
        if (!same(owner, stat) || stat.uid !== BigInt(process.getuid!()) || (stat.mode & 0o7777n) !== 0o700n) {
          throw new Error('Sonar grant directory changed during dispatch.');
        }
        return fn(fdPath(lock));
      } finally { closeSync(lock); }
    });
  }
  let ownGrant: ReturnType<typeof statGrant> | undefined, ownSeed: ReturnType<typeof statGrant> | undefined;
  function statGrant(fd: number) { return fstatSync(fd, { bigint: true }); }
  return withBaselineCleanup(async () => {
    withOwnedLock(path => {
      const file = openSync(`${path}/${sonarProxyGrantFile}`, 'wx', 0o600);
      try {
        const initial = statGrant(file);
        if ((initial.mode & 0o7777n) !== 0o600n) throw new Error('Unsupported umask for Sonar grant.');
        writeFileSync(file, JSON.stringify({ operation, projectKey, deadlineMs, componentPath, organization }));
        ownGrant = statGrant(file);
        ownGrant = statGrant(file);
      } finally { closeSync(file); }
      const seed = openSync(`${path}/${sonarProxyClaimSeed}`, 'wx', 0o600);
      try {
        ownSeed = statGrant(seed);
        if ((ownSeed.mode & 0o7777n) !== 0o600n) throw new Error('Unsupported umask for Sonar claim.');
      } finally { closeSync(seed); }
    });
    if (!ownGrant) throw new Error('Missing Sonar invocation grant.');
    return run(`${owner.dev}-${owner.ino}-${ownGrant.ino}-${ownGrant.ctimeNs}`);
  }, () => {
    try {
      withOwnedLock(path => {
        if (ownGrant) {
          const target = `${path}/${sonarProxyGrantFile}`;
          if (!sameVersion(ownGrant, lstatSync(target, { bigint: true }))) throw new Error('Sonar grant changed during dispatch.');
          unlinkSync(target);
        }
        const claimPath = `${path}/${sonarProxyClaimFile}`;
        const claim = lstatSync(claimPath, { throwIfNoEntry: false, bigint: true });
        if (claim) {
          if (!ownSeed || !same(ownSeed, claim)) throw new Error('Invalid Sonar claim marker.');
          unlinkSync(claimPath);
        }
        if (ownSeed) {
          const seed = `${path}/${sonarProxyClaimSeed}`;
          if (!same(ownSeed, lstatSync(seed, { bigint: true }))) throw new Error('Sonar claim seed changed.');
          unlinkSync(seed);
        }
      });
      withPrivateTirionRoleRoot(root, fd => {
        verifyRoot(fd);
        if (!same(owner, lstatSync(directory(fd), { bigint: true }))) throw new Error('Sonar grant directory changed.');
        rmdirSync(directory(fd)); // Unexpected entries are never removed recursively.
      });
    } catch {
      withPrivateTirionRoleRoot(root, fd => {
        verifyRoot(fd);
        const log = openSync(`${fdPath(fd)}/m1-cleanup-failures.jsonl`,
          constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
        try {
          const stat = fstatSync(log);
          if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o600) {
            throw new Error('Invalid Sonar cleanup journal.');
          }
          writeFileSync(log, '{"event":"sonar-grant-cleanup-failed"}\n');
        } finally { closeSync(log); }
      });
      throw new Error('Hosted Sonar grant cleanup failed.');
    }
  }, 'Hosted Sonar invocation and grant cleanup failed.');
}
