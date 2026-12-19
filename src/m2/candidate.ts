import { constants, closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, opendirSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { CapturedSnapshot, CapturedSnapshotFile } from '../local/snapshot-baseline.js';
import { fdPath, READ_LOCAL, withDirectory } from '../local/files.js';
import { compare, digest, hash, invalid, safePath } from './contracts.js';

const maxBytes = 32 * 1024 * 1024;
type File = CapturedSnapshotFile;
const identity = (file: File) => [file.path, file.mode, file.size, hash(file.readBytes())] as const;
export const manifest = (files: readonly File[]) => digest(files.map(identity));

// Frozen Git snapshots can contain spaces in protected tracked names.
// Keep the stricter path contract for findings, edit grants and new entries.
const safeSnapshotPath = (path: string) => typeof path === 'string' && safePath(path.replaceAll(' ', '_'));

function frozenFile(path: string, mode: File['mode'], bytes: Buffer): File {
  return Object.freeze({ path, mode, size: bytes.length, readBytes: () => Buffer.from(bytes) });
}

export function freezeFiles(files: readonly File[]): readonly File[] {
  let remaining = maxBytes;
  if (files.length === 0 || files.length > 4096) invalid();
  const names = new Set<string>();
  const frozen = files.map(file => {
    const bytes = file.readBytes();
    if (!safeSnapshotPath(file.path) || names.has(file.path) || (file.mode !== 0o644 && file.mode !== 0o755) ||
        !Buffer.isBuffer(bytes) || bytes.length > 8 * 1024 * 1024 || bytes.length !== file.size ||
        (remaining -= bytes.length) < 0) invalid();
    names.add(file.path);
    return frozenFile(file.path, file.mode, Buffer.from(bytes));
  });
  return Object.freeze(frozen.sort((a, b) => compare(a.path, b.path)));
}

// Source-only edits of already tracked files, with exact approval, not glob/prefix grants.
// Also exclude modules used for tests or runtime/test discovery (e.g. __init__.py).
export function editableSource(path: string, approved: readonly string[], contractPaths: readonly string[]) {
  return approved.includes(path) && !contractPaths.includes(path) &&
    /^transitions\/(?:[A-Za-z0-9]+\/)*[A-Za-z][A-Za-z0-9_]*\.py$/u.test(path) &&
    !path.split('/').some(part => /^(?:tests?(?:[_.]|$)|conftest\.|setup\.|sitecustomize\.|usercustomize\.)/iu.test(part));
}

class CandidateIntegrityError extends Error {}
export const integrityFailure = (error: unknown) => error instanceof CandidateIntegrityError;

function capture(root: string, tracked: readonly File[]): readonly File[] {
  const files: File[] = [];
  const trackedPaths = new Set<string>();
  for (const file of tracked) {
    if (!file.path.includes(' ')) continue;
    for (let path = file.path; path.includes(' '); path = dirname(path)) trackedPaths.add(path);
  }
  let budget = maxBytes, nodes = 4096;
  const reject = () => { throw new CandidateIntegrityError('Invalid candidate tree.'); };
  function visit(fd: number, prefix: string, depth: number) {
    if (depth > 32) reject();
    const listing = opendirSync(fdPath(fd));
    let entries = 0;
    try {
      for (let entry = listing.readSync(); entry; entry = listing.readSync()) {
        ++entries;
        const path = prefix + entry.name;
        if (--nodes < 0 || (!safePath(path) && !trackedPaths.has(path))) reject();
        const pathname = `${fdPath(fd)}/${entry.name}`;
        const listed = lstatSync(pathname, { bigint: true });
        if (!(listed.isFile() || listed.isDirectory())) reject();
        const child = openSync(pathname, READ_LOCAL | (listed.isDirectory() ? constants.O_DIRECTORY : 0));
        try {
          const stat = fstatSync(child, { bigint: true });
          if (stat.dev !== listed.dev || stat.ino !== listed.ino || stat.mode !== listed.mode ||
              stat.dev !== fstatSync(fd, { bigint: true }).dev || (stat.mode & 0o7022n) !== 0n) reject();
          if (stat.isDirectory()) visit(child, `${path}/`, depth + 1);
          else {
            if (!stat.isFile() || stat.nlink !== 1n || stat.size > 8n * 1024n * 1024n ||
                (budget -= Number(stat.size)) < 0) reject();
            const bytes = Buffer.alloc(Number(stat.size));
            for (let pos = 0; pos < bytes.length;) {
              const n = readSync(child, bytes, pos, bytes.length - pos, pos);
              if (!n) reject();
              pos += n;
            }
            files.push(frozenFile(path, (stat.mode & 0o100n) !== 0n ? 0o755 : 0o644, bytes));
          }
          const after = lstatSync(pathname, { bigint: true });
          if (after.dev !== stat.dev || after.ino !== stat.ino || after.ctimeNs !== stat.ctimeNs ||
              after.mtimeNs !== stat.mtimeNs || after.size !== stat.size) reject();
        } finally { closeSync(child); }
      }
    } finally { listing.closeSync(); }
    if (entries === 0) reject();
  }
  withDirectory(root, fd => visit(fd, '', 0));
  return Object.freeze(files.sort((a, b) => compare(a.path, b.path)));
}

/** A private materialized worktree without Git metadata. Only the trusted launcher
 * can enforce runtime isolation; a directory alone does not constitute a sandbox. */
export async function buildCandidate(scratch: string, baseline: CapturedSnapshot, approved: readonly string[],
  contractPaths: readonly string[], author: (worktree: string, originals: readonly File[]) => Promise<void>) {
  const stat = withDirectory(scratch, fd => fstatSync(fd));
  if (stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o700) invalid();
  const before = freezeFiles(baseline.files);
  const root = mkdtempSync(join(scratch, 'm2-candidate-'));
  const rootStat = lstatSync(root);
  try {
    for (const file of before) {
      const path = join(root, file.path);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, file.readBytes(), { flag: 'wx', mode: file.mode === 0o755 ? 0o700 : 0o600 });
    }
    await author(root, Object.freeze(before.filter(file => editableSource(file.path, approved, contractPaths))));
    const named = lstatSync(root);
    if (!named.isDirectory() || named.ino !== rootStat.ino || named.dev !== rootStat.dev ||
        (named.mode & 0o7777) !== 0o700) throw new CandidateIntegrityError('Candidate worktree replaced.');
    const files = capture(root, before);
    const protectedBefore = before.filter(file => !editableSource(file.path, approved, contractPaths));
    const protectedAfter = files.filter(file => !editableSource(file.path, approved, contractPaths));
    const protectedDigest = manifest(protectedBefore);
    const integrity = protectedDigest === manifest(protectedAfter);
    const changedPaths = before.filter((file, i) => files[i] && digest(identity(file)) !== digest(identity(files[i])))
      .map(file => file.path);
    const scope = files.length === before.length && before.every((file, i) => file.path === files[i].path && file.mode === files[i].mode) &&
      changedPaths.length > 0 && changedPaths.every(path => editableSource(path, approved, contractPaths));
    return Object.freeze({ files, protectedDigest, integrity, scope, changedPaths: Object.freeze(changedPaths), tree: manifest(files) });
  } finally {
    const named = lstatSync(root, { throwIfNoEntry: false });
    if (named?.isDirectory() && named.ino === rootStat.ino && named.dev === rootStat.dev) rmSync(root, { recursive: true });
  }
}
