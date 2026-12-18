import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { buildInstallBootstrapArchive, buildSnapshotArchive, buildWheelArchive } from '../src/local/snapshot-archive.js';
import type { CapturedBaselineWheel, CapturedBaselineWheels } from '../src/local/baseline-wheels.js';
import type { CapturedSnapshot, CapturedSnapshotFile } from '../src/local/snapshot-baseline.js';

function snapshot(...files: CapturedSnapshotFile[]): CapturedSnapshot {
  return { treeDigest: 'a'.repeat(40), files };
}

function file(path: string, data = Buffer.alloc(0), mode: CapturedSnapshotFile['mode'] = 0o644): CapturedSnapshotFile {
  return { path, mode, size: data.length, readBytes: () => Buffer.from(data) };
}

function knownHeader(name: string, mode: string, size: string, checksum: string, type: string, owner = '0000000'): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0);
  header.write(`${mode}\0${owner}\0${owner}\0${size}\0` + '00000000000\0', 100);
  header.write(`${checksum}\0 ${type}`, 148);
  header.write('ustar\0' + '00', 257);
  header.write('0000000\0'.repeat(2), 329);
  return header;
}

const workHeader = knownHeader('work', '0000755', '00000000000', '010110', '5');

test('bootstraps only the private install directory with deterministic USTAR bytes', () => {
  const header = knownHeader('arima-install', '0000700', '00000000000', '011757', '5', '0177776');
  const expected = Buffer.concat([header, Buffer.alloc(1024)]);
  const archive = buildInstallBootstrapArchive();
  assert.deepEqual(archive, expected);
  archive.fill(0);
  assert.deepEqual(buildInstallBootstrapArchive(), expected);
});

test('writes exact USTAR header bytes, binary data, padding and end markers', () => {
  const data = Buffer.from([0xff, 0x00, 0x0a]);
  const captured = snapshot(file('a', data));
  const expected = Buffer.concat([
    workHeader, knownHeader('work/a', '0000644', '00000000003', '010323', '0'),
    data, Buffer.alloc(509 + 1024),
  ]);
  const archive = buildSnapshotArchive(captured);
  assert.deepEqual(archive.buffer, expected);
  assert.equal(archive.sha256, createHash('sha256').update(expected).digest('hex'));
  archive.buffer.fill(0);
  assert.deepEqual(captured.files[0].readBytes(), data);
  assert.deepEqual(buildSnapshotArchive(captured).buffer, expected);
});

test('an empty snapshot contains only the root directory and two zero blocks', () => {
  assert.deepEqual(buildSnapshotArchive(snapshot()).buffer, Buffer.concat([workHeader, Buffer.alloc(1024)]));
});

function field(block: Buffer, start: number, length: number): string {
  return block.toString('utf8', start, start + length).replace(/\0.*$/s, '');
}

test('emits each parent once, with parents before children and UTF-8 bytewise ordering', () => {
  const payload = Buffer.alloc(513, 0x7f);
  const files = [file('é'), file('d/run', payload, 0o755), file('z'), file('d/.x')];
  const { buffer, sha256 } = buildSnapshotArchive(snapshot(...files));
  assert.deepEqual(buildSnapshotArchive(snapshot(...files.reverse())), { buffer, sha256 });
  const header = (block: number) => buffer.subarray(block * 512, (block + 1) * 512);
  assert.deepEqual([0, 1, 2, 3, 6, 7].map(i => [field(header(i), 0, 100), field(header(i), 156, 1)]), [
    ['work', '5'], ['work/d', '5'], ['work/d/.x', '0'], ['work/d/run', '0'], ['work/z', '0'], ['work/é', '0'],
  ]);
  assert.equal(field(header(1), 100, 8), '0000755');
  assert.equal(field(header(3), 100, 8), '0000755');
  assert.equal(field(header(3), 124, 12), '00000001001');
  assert.deepEqual(buffer.subarray(4 * 512, 4 * 512 + payload.length), payload);
  assert.deepEqual(buffer.subarray(4 * 512 + payload.length, 6 * 512), Buffer.alloc(511));
  assert.deepEqual(buffer.subarray(8 * 512), Buffer.alloc(1024));
});

test('uses the full USTAR prefix and name fields at the byte limit', () => {
  const parent = `${'a'.repeat(75)}/${'b'.repeat(74)}`;
  const leaf = 'é'.repeat(50);
  const { buffer } = buildSnapshotArchive(snapshot(file(`${parent}/${leaf}`)));
  const block = buffer.subarray(3 * 512, 4 * 512);
  assert.deepEqual(block.subarray(0, 100), Buffer.from(leaf));
  assert.deepEqual(block.subarray(345, 500), Buffer.from(`work/${parent}`));
  assert.throws(() => buildSnapshotArchive(snapshot(file(`${parent}/${leaf}x`))), /USTAR path length/);
  assert.throws(() => buildSnapshotArchive(snapshot(file(`${'a'.repeat(76)}/${'b'.repeat(74)}/${leaf}`))), /USTAR path length/);
  assert.throws(() => buildSnapshotArchive(snapshot(file(`${leaf}x/child`))), /USTAR path length/);
  assert.doesNotThrow(() => buildSnapshotArchive(snapshot(file(leaf))));
});

test('rejects unsafe and noncanonical path strings', () => {
  for (const path of [
    '', '/', '/file', '//server/file', 'C:/file', 'C:file', '.', '..', './file', '../file', 'a/../file',
    'a/./file', 'a//file', 'a/', 'a\\file', 'a\0b', 'a\nb', 'a\x1fb', 'a\x7fb', 'a\u0085b',
    'a\ud800b', 'a\ufffdb', 'a/.GiT/config',
  ]) {
    assert.throws(() => buildSnapshotArchive(snapshot(file(path))), /invalid path/, JSON.stringify(path));
  }
});

test('rejects duplicates and file-directory collisions in either order', () => {
  assert.throws(() => buildSnapshotArchive(snapshot(file('a'), file('a'))), /duplicate file name/);
  for (const paths of [['a', 'a/b/c'], ['a/b/c', 'a']]) {
    assert.throws(() => buildSnapshotArchive(snapshot(...paths.map(path => file(path)))), /file-directory collision/);
  }
});

test('rejects invalid permission bits, size declarations and byte reads', () => {
  const empty = file('a');
  for (const mode of [0, 0o600, 0o4755, 0o100644, 0o120000]) {
    const invalid = { ...empty, mode } as CapturedSnapshotFile;
    assert.throws(() => buildSnapshotArchive(snapshot(invalid)), /invalid file mode/);
  }
  for (const size of [-1, 0.5, NaN, Infinity, 8 * 1024 * 1024 + 1]) {
    assert.throws(() => buildSnapshotArchive(snapshot({ ...empty, size })), /file size out of bounds/);
  }
  assert.throws(() => buildSnapshotArchive(snapshot({ ...empty, size: 1 })), /file size mismatch/);
  assert.throws(() => buildSnapshotArchive(snapshot({ ...file('a', Buffer.from('x')), size: 0 })), /file size mismatch/);
  const notBuffer = { ...empty, readBytes: () => new Uint8Array(0) } as unknown as CapturedSnapshotFile;
  assert.throws(() => buildSnapshotArchive(snapshot(notBuffer)), /invalid bytes/);
});

test('enforces aggregate, entry and depth bounds before reading file data', () => {
  const unread = (path: string, size = 0): CapturedSnapshotFile => ({
    ...file(path), size, readBytes: () => assert.fail('must reject before reading content'),
  });
  const large = Array.from({ length: 5 }, (_, i) => unread(`large-${i}`, i < 4 ? 8 * 1024 * 1024 : 1));
  assert.throws(() => buildSnapshotArchive(snapshot(...large)), /total file size limit exceeded/);
  const entries = Array.from({ length: 4097 }, (_, i) => unread(`d/file-${i}`));
  assert.throws(() => buildSnapshotArchive(snapshot(...entries)), /entry count limit exceeded/);
  assert.throws(() => buildSnapshotArchive(snapshot(...entries.slice(1))), /entry count limit exceeded/);
  assert.throws(() => buildSnapshotArchive(snapshot(unread(`${'d/'.repeat(33)}file`))), /depth limit exceeded/);
  assert.doesNotThrow(() => buildSnapshotArchive(snapshot(file(`${'d/'.repeat(32)}file`))));
});

function wheelCapture(...wheels: CapturedBaselineWheel[]): CapturedBaselineWheels {
  return { manifestDigest: 'a'.repeat(64), wheels };
}

function wheel(name: string, data = Buffer.alloc(0)): CapturedBaselineWheel {
  return { name, sha256: createHash('sha256').update(data).digest('hex'), size: data.length,
    readBytes: () => Buffer.from(data) };
}

const wheelhouseHeader = knownHeader('wheelhouse', '0000755', '00000000000', '011276', '5');

test('writes only flat regular wheels with normalized permissions and a deterministic digest', () => {
  const data = Buffer.from([0xff, 0x00, 0x0a]);
  // Unrelated fields cannot turn a captured wheel into a link or executable entry.
  const a = { ...wheel('a.whl', data), mode: 0o755, type: '2', linkname: '../outside' };
  const z = wheel('z.whl');
  const expected = Buffer.concat([
    wheelhouseHeader,
    knownHeader('wheelhouse/a.whl', '0000644', '00000000003', '012302', '0'),
    data, Buffer.alloc(509),
    knownHeader('wheelhouse/z.whl', '0000644', '00000000000', '012330', '0'),
    Buffer.alloc(1024),
  ]);
  const archive = buildWheelArchive(wheelCapture(z, a));
  assert.deepEqual(archive.buffer, expected);
  assert.equal(archive.sha256, createHash('sha256').update(expected).digest('hex'));
  assert.deepEqual(buildWheelArchive(wheelCapture(a, z)), archive);
  archive.buffer.fill(0);
  assert.deepEqual(a.readBytes(), data);
  assert.deepEqual(buildWheelArchive(wheelCapture(z, a)).buffer, expected);
  assert.deepEqual(buildWheelArchive(wheelCapture()).buffer, Buffer.concat([wheelhouseHeader, Buffer.alloc(1024)]));
});

test('rehashes every wheel and rejects changed bytes, wrong lengths and non-Buffer reads', () => {
  const a = wheel('a.whl', Buffer.from('abc'));
  const z = wheel('z.whl', Buffer.from('xyz'));
  assert.throws(() => buildWheelArchive(wheelCapture(a, { ...z, readBytes: () => Buffer.from('xyZ') })), /wheel digest mismatch/);
  assert.throws(() => buildWheelArchive(wheelCapture({ ...a, size: 2 })), /file size mismatch/);
  const notBuffer = { ...a, readBytes: () => new Uint8Array(3) } as unknown as CapturedBaselineWheel;
  assert.throws(() => buildWheelArchive(wheelCapture(notBuffer)), /invalid bytes/);
});

test('rejects unsafe or duplicate wheel names, invalid hashes and oversize wheels before reading bytes', () => {
  const a = { ...wheel('a.whl'), readBytes: () => assert.fail('must reject before reading content') };
  for (const name of ['a.zip', '.whl', '../a.whl', '/a.whl', 'sub/a.whl', 'sub\\a.whl', 'C:a.whl', 'a\n.whl']) {
    assert.throws(() => buildWheelArchive(wheelCapture(a, { ...a, name })), /invalid (wheel name|path)/);
  }
  assert.throws(() => buildWheelArchive(wheelCapture({ ...a, name: `${'x'.repeat(97)}.whl` })), /USTAR path length/);
  assert.throws(() => buildWheelArchive(wheelCapture(a, a)), /duplicate file name/);
  for (const sha256 of ['a'.repeat(63), 'Z'.repeat(64), `${a.sha256}\n`]) {
    assert.throws(() => buildWheelArchive(wheelCapture(a, { ...a, name: 'b.whl', sha256 })), /invalid wheel digest/);
  }
  assert.throws(() => buildWheelArchive(wheelCapture({ ...a, size: 8 * 1024 * 1024 + 1 })), /file size out of bounds/);
});
