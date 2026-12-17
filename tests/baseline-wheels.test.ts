import assert from 'node:assert/strict';
import crypto, { type BinaryToTextEncoding } from 'node:crypto';
import fs, {
  chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync,
  symlinkSync, truncateSync, writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { captureBaselineWheels } from '../src/local/baseline-wheels.js';

const linux = { skip: process.platform !== 'linux' };
const MiB = 1024 * 1024;
const expected = [
  ['iniconfig-2.1.0-py3-none-any.whl', '9deba5723312380e77435581c6bf4935c94cbfab9b1ed33ef8d238ea168eb760'],
  ['packaging-26.0-py3-none-any.whl', 'b36f1fef9334a5588b4166f8bcd26a14e521f2b55e6b9de3aaa80d3ff7a37529'],
  ['pluggy-1.6.0-py3-none-any.whl', 'e920276dd6813095e9377c0bc5566d94c932c33b27a3e3945d8389c374dd4746'],
  ['pycodestyle-2.14.0-py2.py3-none-any.whl', 'dd6bf7cb4ee77f8e016f9c8e74a35ddd9f67e1d5fd4184d86c3b98e07099f42d'],
  ['pygments-2.19.2-py3-none-any.whl', '86540386c03d588bb81d44bc3928634ff26449851e99741617ecb9037ee5ec0b'],
  ['pytest-9.0.2-py3-none-any.whl', '711ffd45bf766d5264d487b917733b453d917afd2b0ad65223959f59089f875b'],
  ['six-1.17.0-py2.py3-none-any.whl', '4721f391ed90541fddacab5acf947aa0d3dc7d27b2e1e8eda2be8970586c3274'],
] as const;
const payloads = expected.map((_, i) => Buffer.alloc(i ? i + 1 : 64 * 1024 + 4, i + 1));

function fixture(t: TestContext, reverse = false) {
  const workspace = mkdtempSync(join(realpathSync(tmpdir()), 'nemesis-wheels-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const wheelhouse = join(workspace, '.nemesis', 'baseline', 'wheels');
  mkdirSync(wheelhouse, { recursive: true });
  const paths = expected.map(([name]) => join(wheelhouse, name));
  for (const i of reverse ? [...paths.keys()].reverse() : paths.keys()) writeFileSync(paths[i], payloads[i]);
  return { workspace, wheelhouse, paths };
}

const realCreateHash = crypto.createHash;

// Translate only the real SHA-256 digests of known synthetic bytes. The filesystem
// reads, incremental hashing, comparison and manifest hash still use the real code.
function withFixtureDigests<T>(t: TestContext, bytes: readonly Buffer[], run: () => T): T {
  const translation = new Map<string, string>(bytes.map((data, i) => [
    realCreateHash('sha256').update(data).digest('hex'), expected[i][1],
  ]));
  const createHash = t.mock.method(crypto, 'createHash', (algorithm: string) => {
    const hash = realCreateHash(algorithm);
    const digest = hash.digest.bind(hash);
    return Object.assign(hash, { digest(encoding?: BinaryToTextEncoding) {
      if (!encoding) return digest();
      const result = digest(encoding);
      return algorithm === 'sha256' && encoding === 'hex' ? translation.get(result) ?? result : result;
    } });
  });
  syncBuiltinESMExports();
  try { return run(); } finally {
    createHash.mock.restore();
    syncBuiltinESMExports();
  }
}

test('captures the pinned manifest in order, with independent bytes and no host rereads', linux, t => {
  const first = fixture(t);
  const second = fixture(t, true);
  assert.throws(() => captureBaselineWheels(first.workspace), /wheel digest mismatch/);
  const [capture, reverse] = withFixtureDigests(t, payloads, () => [
    captureBaselineWheels(first.workspace), captureBaselineWheels(second.workspace),
  ]);
  const digest = realCreateHash('sha256').update(JSON.stringify(['m1-baseline-wheel-manifest-v1', expected])).digest('hex');
  assert.equal(capture.manifestDigest, digest);
  assert.equal(reverse.manifestDigest, digest);
  assert.ok(Object.isFrozen(capture) && Object.isFrozen(capture.wheels));
  assert.deepEqual(capture.wheels.map(({ name, sha256 }) => [name, sha256]), expected);
  rmSync(first.wheelhouse, { recursive: true });
  for (const [i, wheel] of capture.wheels.entries()) {
    assert.ok(Object.isFrozen(wheel));
    assert.equal(wheel.size, payloads[i].length);
    const copy = wheel.readBytes();
    const other = wheel.readBytes();
    assert.deepEqual(copy, payloads[i]);
    new Uint8Array(copy.buffer).fill(0xff);
    assert.deepEqual(other, payloads[i]);
    assert.deepEqual(wheel.readBytes(), payloads[i]);
  }
});

test('rejects missing, extra and same-length changed wheel contents', linux, t => {
  const { workspace, wheelhouse, paths } = fixture(t);
  const capture = () => captureBaselineWheels(workspace);
  rmSync(paths[6]);
  assert.throws(capture, /missing wheel/);
  writeFileSync(paths[6], payloads[6]);
  const extra = join(wheelhouse, '.extra');
  mkdirSync(extra);
  assert.throws(capture, /unexpected entry/);
  rmSync(extra, { recursive: true });
  const changed = Buffer.from(payloads[0]);
  changed[changed.length - 1] ^= 1;
  writeFileSync(paths[0], changed);
  withFixtureDigests(t, payloads, () => assert.throws(capture, /wheel digest mismatch for iniconfig/));
});

test('rejects symlinked wheelhouse ancestors and noncanonical workspaces', linux, t => {
  const { workspace, wheelhouse } = fixture(t);
  assert.throws(() => captureBaselineWheels(`${workspace}/.`), /invalid verification inputs/);
  assert.throws(() => captureBaselineWheels('relative'), /invalid verification inputs/);
  for (const path of [wheelhouse, dirname(wheelhouse), dirname(dirname(wheelhouse)), workspace]) {
    const moved = `${path}-moved`;
    renameSync(path, moved);
    try {
      symlinkSync(moved, path);
      assert.throws(() => captureBaselineWheels(workspace), /could not be read safely/);
    } finally {
      rmSync(path, { force: true });
      renameSync(moved, path);
    }
  }
});

test('rejects symlinked, hard-linked and nonregular wheel entries', linux, t => {
  const { workspace, paths } = fixture(t);
  const outside = join(workspace, 'outside-wheel');
  renameSync(paths[0], outside);
  for (const place of [() => symlinkSync(outside, paths[0]), () => linkSync(outside, paths[0]), () => mkdirSync(paths[0])]) {
    place();
    assert.throws(() => captureBaselineWheels(workspace), /not a singly linked regular file/);
    rmSync(paths[0], { recursive: true });
  }
});

test('enforces per-wheel and aggregate byte limits', linux, t => {
  const { workspace, paths } = fixture(t);
  truncateSync(paths[0], 8 * MiB + 1);
  assert.throws(() => captureBaselineWheels(workspace), /wheel size limit exceeded/);
  const large = Array.from({ length: 4 }, (_, i) => Buffer.alloc(8 * MiB, i + 1));
  for (const [i, bytes] of large.entries()) writeFileSync(paths[i], bytes);
  withFixtureDigests(t, large, () => {
    assert.throws(() => captureBaselineWheels(workspace), /total wheel size limit exceeded/);
  });
});

test('rejects a wheel changed in place while its descriptor is being read', linux, t => {
  const { workspace, paths } = fixture(t);
  const realRead = fs.readSync;
  let changed = false;
  const read = t.mock.method(fs, 'readSync', (...args: unknown[]): number => {
    const n: number = Reflect.apply(realRead, fs, args);
    if (!changed) {
      changed = true;
      chmodSync(paths[0], 0o400);
    }
    return n;
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => captureBaselineWheels(workspace), /unstable entry/);
    assert.ok(changed);
  } finally {
    read.mock.restore();
    syncBuiltinESMExports();
  }
});
