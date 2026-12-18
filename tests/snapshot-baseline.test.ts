import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync,
  symlinkSync, truncateSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  APPROVED_BASELINE_TREE, captureApprovedSnapshot, captureSnapshotTree, verifyApprovedSnapshot, verifySnapshotTree,
} from '../src/local/snapshot-baseline.js';

const linux = { skip: process.platform !== 'linux' };
// Cross the walker's read boundary with distinct bytes in the second chunk.
const binary = Buffer.concat([Buffer.alloc(64 * 1024, 0x61), Buffer.from([0xff, 0x00, 0x0d, 0x0a])]);

function gitObject(type: string, payload: Buffer) {
  return createHash('sha256').update(Buffer.concat([Buffer.from(`${type} ${payload.length}\0`), payload])).digest();
}

function gitEntry(prefix: string, oid: Buffer) {
  return Buffer.concat([Buffer.from(`${prefix}\0`), oid]);
}

// Explicit Git SHA-256 serialization in on-disk tree order, independent of the walker.
// In particular dir.txt sorts before dir/, and UTF-8 é sorts after ASCII z.
const nested = gitObject('tree', gitEntry('100755 run', gitObject('blob', binary)));
const syntheticTree = gitObject('tree', Buffer.concat([
  gitEntry('100644 .hidden', gitObject('blob', Buffer.from('hidden\n'))),
  gitEntry('100644 dir.txt', gitObject('blob', Buffer.from('abcd'))),
  gitEntry('40000 dir', nested),
  gitEntry('100644 z', gitObject('blob', Buffer.alloc(0))),
  gitEntry('100644 é', gitObject('blob', Buffer.from('utf8\n'))),
])).toString('hex');

type Fixture = ReturnType<typeof fixture>;
function fixture(t: TestContext) {
  const workspace = mkdtempSync(join(realpathSync(tmpdir()), 'nemesis-snapshot-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const source = join(workspace, '.nemesis', 'baseline', 'source');
  mkdirSync(join(source, 'dir'), { recursive: true });
  writeFileSync(join(source, 'dir', 'run'), binary);
  chmodSync(join(source, 'dir', 'run'), 0o755);
  writeFileSync(join(source, 'dir.txt'), 'abcd');
  writeFileSync(join(source, 'é'), 'utf8\n');
  writeFileSync(join(source, 'z'), '');
  writeFileSync(join(source, '.hidden'), 'hidden\n');
  return { workspace, source };
}

test('checks the Git SHA-256 tree digest including modes, raw bytes, dotfiles and Git ordering', linux, t => {
  const { workspace } = fixture(t);
  assert.doesNotThrow(() => verifySnapshotTree(workspace, syntheticTree));
  assert.equal(APPROVED_BASELINE_TREE, '6c6ca86a938b6ee92345325d831437372528ac2d');
  assert.throws(() => verifyApprovedSnapshot(workspace), /tree digest mismatch/);
  assert.throws(() => captureApprovedSnapshot(workspace), /tree digest mismatch/);
  assert.throws(() => verifySnapshotTree(workspace, APPROVED_BASELINE_TREE), /invalid verification inputs/);
  assert.throws(() => captureSnapshotTree(workspace, APPROVED_BASELINE_TREE), /invalid verification inputs/);
  assert.throws(() => verifySnapshotTree(workspace, `${syntheticTree}\n`), /invalid verification inputs/);
});

test('captures a normalized manifest whose bytes survive host edits and replacement', linux, t => {
  const { workspace, source } = fixture(t);
  chmodSync(join(source, 'dir', 'run'), 0o700);
  chmodSync(join(source, 'dir.txt'), 0o664);
  const snapshot = captureSnapshotTree(workspace, syntheticTree);

  writeFileSync(join(source, 'dir', 'run'), 'changed in place');
  writeFileSync(join(source, 'replacement'), 'replacement bytes');
  renameSync(join(source, 'replacement'), join(source, 'dir.txt'));
  assert.throws(() => captureSnapshotTree(workspace, syntheticTree), /tree digest mismatch/);

  assert.equal(snapshot.treeDigest, syntheticTree);
  assert.deepEqual(snapshot.files.map(({ path, mode, size, readBytes }) => [path, mode, size, readBytes()]), [
    ['.hidden', 0o644, 7, Buffer.from('hidden\n')],
    ['dir.txt', 0o644, 4, Buffer.from('abcd')],
    ['dir/run', 0o755, binary.length, binary],
    ['z', 0o644, 0, Buffer.alloc(0)],
    ['é', 0o644, 5, Buffer.from('utf8\n')],
  ]);
});

test('returns byte copies that cannot mutate the capture or each other', linux, t => {
  const { workspace } = fixture(t);
  const snapshot = captureSnapshotTree(workspace, syntheticTree);
  const file = snapshot.files.find(entry => entry.path === 'dir.txt');
  assert.ok(file);
  const first = file.readBytes();
  const second = file.readBytes();
  first.fill(0);
  new Uint8Array(first.buffer).fill(0xff);
  assert.deepEqual(second, Buffer.from('abcd'));
  assert.deepEqual(file.readBytes(), Buffer.from('abcd'));
});

test('rejects content and membership changes', linux, async t => {
  const mutations: [string, (f: Fixture) => void, RegExp][] = [
    ['same-length change', ({ source }) => writeFileSync(join(source, 'dir.txt'), 'abce'), /tree digest mismatch/],
    ['removed file', ({ source }) => rmSync(join(source, 'z')), /tree digest mismatch/],
    ['added file', ({ source }) => writeFileSync(join(source, 'extra'), ''), /tree digest mismatch/],
    ['changed mode', ({ source }) => chmodSync(join(source, 'dir', 'run'), 0o644), /tree digest mismatch/],
    ['empty directory', ({ source }) => mkdirSync(join(source, 'extra')), /empty directory/],
  ];
  for (const [name, mutate, error] of mutations) {
    await t.test(name, t => {
      const f = fixture(t);
      mutate(f);
      assert.throws(() => captureSnapshotTree(f.workspace, syntheticTree), error);
    });
  }
});

test('rejects symlinked entries and staging ancestors even with matching content', linux, async t => {
  for (const scope of ['file', 'directory', 'source', 'baseline', 'private', 'workspace']) {
    await t.test(scope, t => {
      const f = fixture(t);
      const paths: Record<string, string> = {
        file: join(f.source, 'dir.txt'), directory: join(f.source, 'dir'), source: f.source,
        baseline: dirname(f.source), private: dirname(dirname(f.source)), workspace: f.workspace,
      };
      const path = paths[scope];
      const moved = `${path}-moved`;
      t.after(() => rmSync(moved, { recursive: true, force: true }));
      renameSync(path, moved);
      symlinkSync(moved, path);
      assert.throws(() => captureSnapshotTree(f.workspace, syntheticTree), /verification failed/);
    });
  }
});

test('rejects noncanonical workspaces, linked files and unsafe or undecodable names', linux, async t => {
  const { workspace } = fixture(t);
  assert.throws(() => captureSnapshotTree(`${workspace}/../${workspace.split('/').pop()}`, syntheticTree),
    /invalid verification inputs/);
  await t.test('hard link to same bytes', t => {
    const { workspace, source } = fixture(t);
    const outside = join(workspace, 'outside');
    renameSync(join(source, 'dir.txt'), outside);
    linkSync(outside, join(source, 'dir.txt'));
    assert.throws(() => captureSnapshotTree(workspace, syntheticTree), /invalid or unstable source entry/);
  });
  for (const [name, suffix] of [['backslash', Buffer.from('..\\escape')], ['invalid UTF-8', Buffer.from([0xff])]] as const) {
    await t.test(name, t => {
      const { workspace, source } = fixture(t);
      writeFileSync(Buffer.concat([Buffer.from(`${source}/`), suffix]), '');
      assert.throws(() => captureSnapshotTree(workspace, syntheticTree), /invalid or unstable source entry/);
    });
  }
});

test('enforces resource bounds before accepting a digest', linux, async t => {
  const MiB = 1024 * 1024;
  const cases: [string, (source: string) => void][] = [
    ['file size', source => truncateSync(join(source, 'dir.txt'), 8 * MiB + 1)],
    ['total file size', source => {
      for (let i = 0; i < 5; i++) {
        const path = join(source, `large-${i}`);
        writeFileSync(path, '');
        truncateSync(path, 8 * MiB);
      }
    }],
    ['entry count', source => {
      for (let i = 0; i <= 4096; i++) writeFileSync(join(source, `file-${i}`), '');
    }],
    ['directory depth', source => mkdirSync(join(source, ...Array<string>(33).fill('d')), { recursive: true })],
  ];
  for (const [bound, exceed] of cases) {
    await t.test(bound, t => {
      const { workspace, source } = fixture(t);
      exceed(source);
      assert.throws(() => captureSnapshotTree(workspace, syntheticTree), new RegExp(`${bound} limit exceeded`));
    });
  }
});
