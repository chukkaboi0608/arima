import { createHash } from 'node:crypto';
import { baselineInstallDirectory } from '../baseline-install-layout.js';
import type { CapturedBaselineWheels } from './baseline-wheels.js';
import type { CapturedSnapshot } from './snapshot-baseline.js';

// Match the capture limits. The entry budget includes inferred directories, but not the root.
const maxEntries = 4096;
const maxDepth = 32;
const maxFileBytes = 8 * 1024 * 1024;
const maxTotalBytes = 32 * 1024 * 1024;
const blockSize = 512;
type ArchiveRoot = 'work' | 'wheelhouse';
const nameBytes = 100;
const prefixBytes = 155;
const maxPathBytes = prefixBytes + 1 + nameBytes;

type FileMetadata = { readonly path: string; readonly mode: 0o644 | 0o755; readonly sha256?: string };

type Entry = { readonly key: Buffer; readonly name: Buffer; readonly prefix?: Buffer } & (
  { readonly mode: 0o700 | 0o755; readonly size: 0; readonly read?: undefined; readonly sha256?: undefined } |
  { readonly mode: FileMetadata['mode']; readonly size: number; readonly read: () => Buffer; readonly sha256?: string }
);

export interface SnapshotArchive {
  /** Owned by the trusted broker; the digest covers these exact bytes at return. */
  readonly buffer: Buffer;
  readonly sha256: string;
}

function reject(reason: string): never {
  throw new Error(`Snapshot archive rejected: ${reason}.`);
}

function ustarPath(path: string): Pick<Entry, 'key' | 'name' | 'prefix'> {
  const key = Buffer.from(path, 'utf8');
  if (key.length <= nameBytes) return { key, name: key };
  if (key.length <= maxPathBytes) {
    // Split only at a slash, choosing the longest eligible prefix in bytes.
    const split = key.lastIndexOf(0x2f, prefixBytes);
    if (split > 0 && key.length - split - 1 <= nameBytes) {
      return { key, name: key.subarray(split + 1), prefix: key.subarray(0, split) };
    }
  }
  reject('unsupported USTAR path length');
}

function pathParts(root: ArchiveRoot, path: string): string[] {
  if (typeof path !== 'string') reject('invalid path');
  if (path.length > maxPathBytes - root.length - 1) reject('unsupported USTAR path length');
  if (/^[a-z]:/i.test(path) || /[\\\p{Cc}\p{Cs}\ufffd]/u.test(path)) reject('invalid path');
  const parts = path.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) {
    reject('invalid path');
  }
  if (parts.length - 1 > maxDepth) reject('directory depth limit exceeded');
  return parts;
}

function writeOctal(header: Buffer, offset: number, width: number, value: number): void {
  header.write(value.toString(8).padStart(width - 1, '0'), offset, width - 1, 'ascii');
}

function writeHeader(header: Buffer, entry: Entry, uid = 0, gid = 0): void {
  entry.name.copy(header);
  writeOctal(header, 100, 8, entry.mode);
  writeOctal(header, 108, 8, uid);
  writeOctal(header, 116, 8, gid);
  writeOctal(header, 124, 12, entry.size);
  writeOctal(header, 136, 12, 0); // mtime
  header.fill(0x20, 148, 156); // The checksum is calculated with eight spaces here.
  header[156] = entry.read ? 0x30 : 0x35;
  header.write('ustar\0' + '00', 257, 8, 'ascii');
  writeOctal(header, 329, 8, 0); // devmajor
  writeOctal(header, 337, 8, 0); // devminor
  entry.prefix?.copy(header, 345);
  let checksum = 0;
  for (const byte of header) checksum += byte;
  writeOctal(header, 148, 7, checksum);
  header[154] = 0;
}

/** The only entry is the private install parent; copy with Docker's --archive to preserve ownership. */
export function buildInstallBootstrapArchive(): Buffer {
  const buffer = Buffer.alloc(3 * blockSize);
  writeHeader(buffer.subarray(0, blockSize), { ...ustarPath(baselineInstallDirectory), mode: 0o700, size: 0 }, 65534, 65534);
  return buffer;
}

/** Package verified capture bytes without consulting the host tree. */
export function buildSnapshotArchive(snapshot: CapturedSnapshot): SnapshotArchive {
  return buildArchive('work', snapshot.files, ({ path, mode }) => ({ path, mode }));
}

/** Package the captured wheels as regular, non-executable files under wheelhouse/. */
export function buildWheelArchive(capture: CapturedBaselineWheels): SnapshotArchive {
  return buildArchive('wheelhouse', capture.wheels, ({ name, sha256 }) => {
    if (typeof name !== 'string' || name.length <= 4 || !name.endsWith('.whl') || name.includes('/')) {
      reject('invalid wheel name');
    }
    if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}(?![\s\S])/.test(sha256)) reject('invalid wheel digest');
    return { path: name, mode: 0o644, sha256 };
  });
}

function buildArchive<T extends { readonly size: number; readBytes(): Buffer }>(
  root: ArchiveRoot, files: readonly T[], metadata: (file: T) => FileMetadata,
): SnapshotArchive {
  if (!Array.isArray(files)) reject('invalid file manifest');
  const count = files.length;
  if (count > maxEntries) reject('entry count limit exceeded');
  const entries = new Map<string, Entry>();
  entries.set(root, { ...ustarPath(root), mode: 0o755, size: 0 });
  function add(path: string, entry: Entry): void {
    if (entries.size >= maxEntries + 1) reject('entry count limit exceeded');
    entries.set(path, entry);
  }

  let fileBytes = 0;
  let dataBlocks = 0;
  // Validate all metadata and calculate the exact output size before requesting content.
  for (let i = 0; i < count; i++) {
    const file = files[i];
    if (!file || typeof file !== 'object') reject('invalid file entry');
    const { path, mode, sha256 } = metadata(file);
    const { size, readBytes } = file;
    const parts = pathParts(root, path);
    if (mode !== 0o644 && mode !== 0o755) reject('invalid file mode');
    if (!Number.isSafeInteger(size) || size < 0 || size > maxFileBytes) reject('file size out of bounds');
    if (typeof readBytes !== 'function') reject('invalid file reader');
    fileBytes += size;
    if (fileBytes > maxTotalBytes) reject('total file size limit exceeded');
    dataBlocks += Math.ceil(size / blockSize);

    let parent = root;
    for (const part of parts.slice(0, -1)) {
      parent += `/${part}`;
      const existing = entries.get(parent);
      if (existing?.read) reject('file-directory collision');
      if (!existing) add(parent, { ...ustarPath(parent), mode: 0o755, size: 0 });
    }
    const fullPath = `${root}/${path}`;
    const existing = entries.get(fullPath);
    if (existing) reject(existing.read ? 'duplicate file name' : 'file-directory collision');
    add(fullPath, { ...ustarPath(fullPath), mode, size, sha256, read: () => readBytes.call(file) });
  }

  const ordered = [...entries.values()].sort((a, b) => Buffer.compare(a.key, b.key));
  const buffer = Buffer.alloc((entries.size + dataBlocks + 2) * blockSize);
  let offset = 0;
  for (const entry of ordered) {
    writeHeader(buffer.subarray(offset, offset + blockSize), entry);
    offset += blockSize;
    if (entry.read) {
      const bytes = entry.read();
      if (!Buffer.isBuffer(bytes) || bytes.length !== entry.size) reject('file size mismatch or invalid bytes');
      buffer.set(bytes, offset);
      // Verify the archive-owned copy so the digest check covers exactly what is returned.
      if (entry.sha256 !== undefined &&
          createHash('sha256').update(buffer.subarray(offset, offset + entry.size)).digest('hex') !== entry.sha256) {
        reject('wheel digest mismatch');
      }
      offset += Math.ceil(entry.size / blockSize) * blockSize;
    }
  }
  return { buffer, sha256: createHash('sha256').update(buffer).digest('hex') };
}
