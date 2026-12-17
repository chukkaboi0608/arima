import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, opendirSync, openSync, readlinkSync, readSync, type BigIntStats } from 'node:fs';
import { absoluteLocalPath, fdPath, READ_LOCAL, withDirectory } from './files.js';

// Bytewise filename order is part of the manifest digest format.
const pins = [
  ['iniconfig-2.1.0-py3-none-any.whl', '9deba5723312380e77435581c6bf4935c94cbfab9b1ed33ef8d238ea168eb760'],
  ['packaging-26.0-py3-none-any.whl', 'b36f1fef9334a5588b4166f8bcd26a14e521f2b55e6b9de3aaa80d3ff7a37529'],
  ['pluggy-1.6.0-py3-none-any.whl', 'e920276dd6813095e9377c0bc5566d94c932c33b27a3e3945d8389c374dd4746'],
  ['pycodestyle-2.14.0-py2.py3-none-any.whl', 'dd6bf7cb4ee77f8e016f9c8e74a35ddd9f67e1d5fd4184d86c3b98e07099f42d'],
  ['pygments-2.19.2-py3-none-any.whl', '86540386c03d588bb81d44bc3928634ff26449851e99741617ecb9037ee5ec0b'],
  ['pytest-9.0.2-py3-none-any.whl', '711ffd45bf766d5264d487b917733b453d917afd2b0ad65223959f59089f875b'],
  ['six-1.17.0-py2.py3-none-any.whl', '4721f391ed90541fddacab5acf947aa0d3dc7d27b2e1e8eda2be8970586c3274'],
] as const;

const MiB = 1024 * 1024;
const maxWheelBytes = 8 * MiB;
const maxTotalBytes = 32 * MiB;
const chunkBytes = 64 * 1024;

class WheelhouseError extends Error {}

function reject(reason: string): never {
  throw new WheelhouseError(`Baseline wheelhouse verification failed: ${reason}.`);
}

function requireUnchanged(before: BigIntStats, after: BigIntStats): void {
  if (before.dev !== after.dev || before.ino !== after.ino || before.mode !== after.mode ||
      before.nlink !== after.nlink || before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) reject('unstable entry');
}

function requireExactNames(fd: number): void {
  const remaining = new Set<string>(pins.map(([name]) => name));
  const dir = opendirSync(fdPath(fd), { bufferSize: pins.length + 1 });
  try {
    for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
      if (!remaining.delete(entry.name)) reject('unexpected entry');
    }
    if (remaining.size) reject('missing wheel');
  } finally { dir.closeSync(); }
}

export interface CapturedBaselineWheel {
  readonly name: string;
  readonly sha256: string;
  readonly size: number;
  /** Returns an independent copy of the bytes hashed during capture. */
  readBytes(): Buffer;
}

export interface CapturedBaselineWheels {
  /** SHA-256 of the versioned JSON manifest of ordered [name, sha256] pairs. */
  readonly manifestDigest: string;
  readonly wheels: readonly CapturedBaselineWheel[];
}

/** Capture the pinned wheels from the operator's private staging tree. Keep that tree
 * private and immutable during capture; consumers need only the returned bytes thereafter. */
export function captureBaselineWheels(workspace: string): CapturedBaselineWheels {
  if (process.platform !== 'linux' || !absoluteLocalPath(workspace)) reject('invalid verification inputs');
  const wheelhouse = `${workspace}/.nemesis/baseline/wheels`;
  try {
    return withDirectory(wheelhouse, fd => {
      const before = fstatSync(fd, { bigint: true });
      requireExactNames(fd);
      const seen = new Set<string>();
      let bytesLeft = maxTotalBytes;
      const captured = pins.map(([name, sha256]) => {
        const path = `${fdPath(fd)}/${name}`;
        const listed = lstatSync(path, { bigint: true });
        if (!listed.isFile() || listed.nlink !== 1n) reject('wheel is not a singly linked regular file');
        const child = openSync(path, READ_LOCAL);
        try {
          const opened = fstatSync(child, { bigint: true });
          requireUnchanged(listed, opened);
          const key = `${opened.dev}:${opened.ino}`;
          if (seen.has(key)) reject('duplicate wheel inode');
          seen.add(key);
          if (opened.size < 0n || opened.size > BigInt(maxWheelBytes)) reject('wheel size limit exceeded');
          const size = Number(opened.size);
          if (size > bytesLeft) reject('total wheel size limit exceeded');
          bytesLeft -= size;
          const bytes = Buffer.alloc(size);
          const hash = createHash('sha256');
          for (let pos = 0; pos < size;) {
            const n = readSync(child, bytes, pos, Math.min(chunkBytes, size - pos), pos);
            if (!n) reject('unstable entry');
            hash.update(bytes.subarray(pos, pos + n));
            pos += n;
          }
          requireUnchanged(opened, fstatSync(child, { bigint: true }));
          if (hash.digest('hex') !== sha256) reject(`wheel digest mismatch for ${name}`);
          const wheel: CapturedBaselineWheel = Object.freeze({ name, sha256, size, readBytes() {
            const copy = Buffer.alloc(size);
            bytes.copy(copy);
            return copy;
          } });
          return { path, opened, wheel };
        } finally { closeSync(child); }
      });
      for (const { path, opened } of captured) requireUnchanged(opened, lstatSync(path, { bigint: true }));
      requireUnchanged(before, fstatSync(fd, { bigint: true }));
      if (readlinkSync(fdPath(fd)) !== wheelhouse) reject('unstable wheelhouse');
      const manifestDigest = createHash('sha256').update(JSON.stringify(['m1-baseline-wheel-manifest-v1', pins])).digest('hex');
      return Object.freeze({ manifestDigest, wheels: Object.freeze(captured.map(({ wheel }) => wheel)) });
    });
  } catch (error) {
    if (error instanceof WheelhouseError) throw error;
    reject('wheelhouse could not be read safely');
  }
}
