import assert from 'node:assert/strict';
import childProcess, { type SpawnSyncOptions } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import { verifyPinnedCommit } from '../src/local/git-baseline.js';

const git = '/usr/bin/git';
test('a valid Git SHA-1 commit still needs the raw SHA-256 pin; Git scratch is private and cleaned',
  { skip: process.platform !== 'linux' || !existsSync(git) }, t => {
    const root = mkdtempSync('/tmp/arima-checkout-test-');
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const payload = Buffer.from(`tree ${'a'.repeat(40)}\nauthor A <a@example.com> 1 +0000\ncommitter A <a@example.com> 1 +0000\n\nfixture\n`);
    const object = Buffer.concat([Buffer.from(`commit ${payload.length}\0`), payload]);
    const sha = createHash('sha1').update(object).digest('hex');
    const relative = `objects/${sha.slice(0, 2)}/${sha.slice(2)}`;
    const gitDir = join(root, '.git');
    const loose = join(gitDir, relative);
    mkdirSync(join(gitDir, 'objects', sha.slice(0, 2)), { recursive: true });
    writeFileSync(join(gitDir, 'HEAD'), `${sha}\n`);
    writeFileSync(loose, deflateSync(object));
    const spawn = childProcess.spawnSync;
    let cwd: string | undefined;
    const mock = t.mock.method(childProcess, 'spawnSync', (file: string, args: string[], options: SpawnSyncOptions) => {
      assert.equal(file, git);
      assert.equal(options.shell, false);
      assert.equal(typeof options.cwd, 'string');
      cwd = options.cwd as string;
      const scratch = lstatSync(cwd);
      assert.ok(scratch.isDirectory());
      assert.equal(scratch.uid, process.geteuid?.());
      assert.equal(scratch.mode & 0o7777, 0o700);
      for (const dir of ['refs', 'objects', 'objects/pack', `objects/${sha.slice(0, 2)}`]) {
        assert.equal(lstatSync(join(cwd, dir)).mode & 0o077, 0);
      }
      for (const file of ['HEAD', 'config']) assert.equal(lstatSync(join(cwd, file)).mode & 0o077, 0);
      assert.equal(readlinkSync(join(cwd, relative)), '/proc/self/fd/3');
      assert.ok(Array.isArray(options.stdio));
      assert.equal(fstatSync(options.stdio[4] as number).ino, scratch.ino);
      const result = spawn(file, args, options);
      assert.equal(result.status, 0, String(result.stderr));
      assert.deepEqual(result.stdout, payload);
      return result;
    });
    syncBuiltinESMExports();
    try {
      assert.throws(() => verifyPinnedCommit(root, statSync(root, { bigint: true }), sha), /commit could not be verified/);
      assert.ok(cwd);
      assert.ok(!existsSync(cwd));
      assert.ok(existsSync(loose));
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
  });
