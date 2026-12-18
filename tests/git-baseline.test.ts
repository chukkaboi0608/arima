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
    const childDir = '/proc/self/fd/4';
    let cwd: string | undefined;
    let descriptors: unknown[] | undefined;
    let calls = 0;
    const mock = t.mock.method(childProcess, 'spawnSync', (file: string, args: string[], options: SpawnSyncOptions) => {
      const reading = calls++ === 0;
      assert.equal(file, git);
      assert.deepEqual(args, ['--no-replace-objects', `--git-dir=${childDir}`, ...(reading
        ? ['cat-file', 'commit', sha] : ['hash-object', '-t', 'commit', '--stdin'])]);
      assert.equal(options.shell, false);
      assert.equal(options.timeout, 3000);
      assert.equal(options.killSignal, 'SIGKILL');
      assert.equal(options.maxBuffer, 1024 * 1024);
      assert.deepEqual(options.env, {
        HOME: childDir, XDG_CONFIG_HOME: childDir, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1',
        GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_ALLOC_LIMIT: String(128 * 1024 * 1024),
      });
      assert.deepEqual(options.input, reading ? undefined : payload);
      assert.equal(typeof options.cwd, 'string');
      if (reading) cwd = options.cwd as string;
      else assert.equal(options.cwd, cwd);
      assert.ok(cwd);
      assert.notEqual(cwd, root);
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
      assert.equal(options.stdio.length, 5);
      assert.deepEqual(options.stdio.slice(0, 3), [reading ? 'ignore' : 'pipe', 'pipe', 'pipe']);
      if (reading) descriptors = options.stdio.slice(3);
      else assert.deepEqual(options.stdio.slice(3), descriptors);
      assert.equal(fstatSync(options.stdio[4] as number).ino, scratch.ino);
      const result = spawn(file, args, options);
      assert.equal(result.status, 0, String(result.stderr));
      assert.deepEqual(result.stdout, reading ? payload : Buffer.from(`${sha}\n`));
      return result;
    });
    syncBuiltinESMExports();
    try {
      assert.throws(() => verifyPinnedCommit(root, statSync(root, { bigint: true }), sha), /commit could not be verified/);
      assert.equal(calls, 2);
      assert.ok(cwd);
      assert.ok(!existsSync(cwd));
      assert.ok(existsSync(loose));
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
  });
