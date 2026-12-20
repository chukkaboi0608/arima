import { createHash } from 'node:crypto';
import {
  closeSync, constants, fstatSync, lstatSync, opendirSync, openSync, readlinkSync, readSync,
  type BigIntStats,
} from 'node:fs';
import { absoluteLocalPath, fdPath, READ_LOCAL, withDirectory } from './files.js';
import { baselinePins, upstreamBaselineSha, type BaselineSha } from '../contracts/baseline-pins.js';
import { profileTreeLabel, type InvestigationTargetProfile } from '../targets/investigation-profiles.js';

export const APPROVED_BASELINE_TREE = baselinePins[upstreamBaselineSha].tree;
const MiB = 1024 * 1024;
const maxEntries = 4096;
const maxDepth = 32;
const maxFileBytes = 8 * MiB;
const maxTotalBytes = 32 * MiB;
const slash = Buffer.from('/');

class SnapshotError extends Error {}

function reject(reason = 'invalid or unstable source entry'): never {
  throw new SnapshotError(`Baseline snapshot verification failed: ${reason}.`);
}

function objectHash(type: 'blob' | 'tree', size: number) {
  return createHash('sha256').update(`${type} ${size}\0`);
}

function requireUnchanged(before: BigIntStats, after: BigIntStats): void {
  if (before.dev !== after.dev || before.ino !== after.ino || before.mode !== after.mode ||
      before.nlink !== after.nlink || before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) reject();
}

export interface CapturedSnapshotFile {
  /** Slash-separated path relative to the source root. */
  readonly path: string;
  /** Normalized permissions: Git records only the owner executable bit. */
  readonly mode: 0o644 | 0o755;
  readonly size: number;
  /** Returns an independent copy of the bytes hashed during capture. */
  readBytes(): Buffer;
}

export interface CapturedSnapshot {
  /** SHA-256 for generic captures; upstream Git OID for approved captures. */
  readonly treeDigest: string;
  /** Regular files in bytewise path order; directories are implicit. */
  readonly files: readonly CapturedSnapshotFile[];
}

function capturedFile(path: string, mode: CapturedSnapshotFile['mode'], bytes: Buffer): CapturedSnapshotFile {
  return Object.freeze({ path, mode, size: bytes.length, readBytes() {
    const copy = Buffer.alloc(bytes.length);
    bytes.copy(copy);
    return copy;
  } });
}

/** Verify only the existing private source tree, without running Git or the workload. */
export function verifyApprovedSnapshot(workspace: string, sha: BaselineSha = upstreamBaselineSha): void {
  verifySnapshotTree(workspace, baselinePins[sha].treeSha256);
}

/** The expected digest must be trusted, never taken from the snapshot. The operator must
 * keep the staging tree private and immutable through verification and any later use of that tree. */
export function verifySnapshotTree(workspace: string, expectedTree: string, sourceRelative = '.nemesis/baseline/source'): void {
  walkSnapshot(workspace, expectedTree, undefined, sourceRelative);
}

/** Capture against the pinned SHA-256 digest, then label with the upstream Git OID. */
export function captureApprovedSnapshot(workspace: string, sha: BaselineSha = upstreamBaselineSha): CapturedSnapshot {
  const pin = baselinePins[sha];
  const snapshot = captureSnapshotTree(workspace, pin.treeSha256);
  return Object.freeze({ ...snapshot, treeDigest: pin.tree });
}

export function captureProfileSnapshot(workspace: string, profile: InvestigationTargetProfile): CapturedSnapshot {
  const snapshot = captureSnapshotTree(workspace, profile.treeSha256, profile.sourceRelative);
  return Object.freeze({ ...snapshot, treeDigest: profileTreeLabel(profile) });
}

/** Keep the staging tree private and immutable during capture. Use only a trusted expected
 * digest. After capture, consumers can package the returned bytes without using the host tree. */
export function captureSnapshotTree(workspace: string, expectedTree: string, sourceRelative = '.nemesis/baseline/source'): CapturedSnapshot {
  const files: CapturedSnapshotFile[] = [];
  const treeDigest = walkSnapshot(workspace, expectedTree, files, sourceRelative);
  const ordered = files.map(file => ({ file, key: Buffer.from(file.path) }));
  ordered.sort((a, b) => Buffer.compare(a.key, b.key));
  return Object.freeze({ treeDigest, files: Object.freeze(ordered.map(entry => entry.file)) });
}

function walkSnapshot(workspace: string, expectedTree: string, capture?: CapturedSnapshotFile[],
  sourceRelative = '.nemesis/baseline/source'): string {
  if (!/^\.nemesis\/(?:baseline\/source|targets\/[a-z0-9][a-z0-9-]{0,62}\/source)$/.test(sourceRelative)) reject('invalid source location');
  if (process.platform !== 'linux' || !absoluteLocalPath(workspace) ||
      !/^[0-9a-f]{64}(?![\s\S])/.test(expectedTree)) reject('invalid verification inputs');
  const source = `${workspace}/${sourceRelative}`;
  const chunk = Buffer.alloc(64 * 1024);
  let entriesLeft = maxEntries;
  let bytesLeft = maxTotalBytes;

  function blob(fd: number, stat: BigIntStats, path: string, mode: CapturedSnapshotFile['mode']): Buffer {
    if (!stat.isFile() || stat.nlink !== 1n) reject();
    if (stat.size > BigInt(maxFileBytes)) reject('file size limit exceeded');
    const size = Number(stat.size);
    bytesLeft -= size;
    if (bytesLeft < 0) reject('total file size limit exceeded');
    const hash = objectHash('blob', size);
    const bytes = capture ? Buffer.alloc(size) : chunk;
    for (let pos = 0; pos < size;) {
      const offset = capture ? pos : 0;
      const n = readSync(fd, bytes, offset, Math.min(chunk.length, size - pos), pos);
      if (!n) reject();
      hash.update(bytes.subarray(offset, offset + n));
      pos += n;
    }
    capture?.push(capturedFile(path, mode, bytes));
    return hash.digest();
  }

  function tree(fd: number, stat: BigIntStats, depth: number, prefix: string): Buffer {
    if (depth > maxDepth) reject('directory depth limit exceeded');
    const entries: { sortKey: Buffer; data: Buffer }[] = [];
    const dir = opendirSync(fdPath(fd), { encoding: 'utf8' });
    try {
      for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
        if (--entriesLeft < 0) reject('entry count limit exceeded');
        const name = entry.name;
        // Reject lossy UTF-8 decoding before using the name in a filesystem lookup.
        if (!name || name === '.' || name === '..' || name.toLowerCase() === '.git' ||
            /[/\\\x00-\x1f\x7f\ufffd]/.test(name) || Buffer.byteLength(name) > 255) reject();
        const path = `${fdPath(fd)}/${name}`;
        const listed = lstatSync(path, { bigint: true });
        const directory = listed.isDirectory();
        if (listed.dev !== stat.dev || (!directory && !listed.isFile())) reject();
        const child = openSync(path, READ_LOCAL | (directory ? constants.O_DIRECTORY : 0));
        try {
          const opened = fstatSync(child, { bigint: true });
          requireUnchanged(listed, opened);
          const relative = `${prefix}${name}`;
          const permissions = (opened.mode & 0o100n) !== 0n ? 0o755 : 0o644;
          const digest = directory ? tree(child, opened, depth + 1, `${relative}/`) :
            blob(child, opened, relative, permissions);
          requireUnchanged(opened, fstatSync(child, { bigint: true }));
          requireUnchanged(opened, lstatSync(path, { bigint: true }));
          const mode = directory ? '40000' : permissions === 0o755 ? '100755' : '100644';
          const bytes = Buffer.from(name);
          // Git orders a directory as though its name ends in a slash.
          entries.push({ sortKey: directory ? Buffer.concat([bytes, slash]) : bytes,
            data: Buffer.concat([Buffer.from(`${mode} `), bytes, Buffer.from([0]), digest]) });
        } finally { closeSync(child); }
      }
    } finally { dir.closeSync(); }
    if (depth !== 0 && entries.length === 0) reject('empty directory');
    entries.sort((a, b) => Buffer.compare(a.sortKey, b.sortKey));
    const payload = Buffer.concat(entries.map(entry => entry.data));
    return objectHash('tree', payload.length).update(payload).digest();
  }

  try {
    return withDirectory(source, fd => {
      const before = fstatSync(fd, { bigint: true });
      const digest = tree(fd, before, 0, '').toString('hex');
      requireUnchanged(before, fstatSync(fd, { bigint: true }));
      if (readlinkSync(fdPath(fd)) !== source) reject();
      if (digest !== expectedTree) reject('tree digest mismatch');
      return digest;
    });
  } catch (error) {
    if (error instanceof SnapshotError) throw error;
    reject('source could not be read safely');
  }
}
