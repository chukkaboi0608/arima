import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { test } from 'node:test';
import { execBaselineDocker, type BaselineDockerSpawn } from '../src/adapters/baseline-docker-exec.js';
import { buildBaselineInstallPlan } from '../src/adapters/baseline-install.js';

function fixture() {
  const signals: NodeJS.Signals[] = [];
  const calls: Parameters<BaselineDockerSpawn>[] = [];
  const input: Buffer[] = [];
  const child = Object.assign(new ChildProcess(), {
    stdin: new Writable({ write(chunk: Buffer, _encoding, done) { input.push(chunk); done(); } }),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill(signal: NodeJS.Signals) { signals.push(signal); return true; },
    unref() {},
  });
  const spawn: BaselineDockerSpawn = (...args) => { calls.push(args); return child; };
  function exit(code: number | null, signal: NodeJS.Signals | null = null) {
    child.emit('exit', code, signal);
    child.emit('close', code, signal);
  }
  return { child, calls, input, signals, spawn, exit };
}

const timing = { timeoutMs: 100, killGraceMs: 10 };
const MiB = 1024 * 1024;

test('uses the fixed binary, socket and environment, with byte input and no shell', async () => {
  const f = fixture();
  const stdin = new Uint8Array([0, 255, 3]);
  const result = execBaselineDocker('cp', ['-', 'name:/a; echo literal'], { ...timing, stdin }, f.spawn);
  assert.deepEqual(f.calls, [[
    '/usr/bin/docker', ['--host=unix:///var/run/docker.sock', 'cp', '-', 'name:/a; echo literal'],
    { shell: false, env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent' }, stdio: ['pipe', 'pipe', 'pipe'] },
  ]]);
  await once(f.child.stdin, 'finish');
  assert.deepEqual(Buffer.concat(f.input), Buffer.from(stdin));
  f.exit(0);
  assert.equal((await result).ok, true);
});

test('rejects connection overrides and invalid limits without spawning', async () => {
  const f = fixture();
  for (const arg of ['--host', '--host=tcp://remote', '--context=other', '--config=/tmp', '-Hremote', '-icother', 'a\0b']) {
    await assert.rejects(execBaselineDocker('inspect', [arg], timing, f.spawn), /argument or Docker connection/);
  }
  for (const options of [
    { timeoutMs: 0 }, { timeoutMs: 2 ** 31 }, { killGraceMs: NaN },
    { stdoutLimitBytes: -1 }, { stderrLimitBytes: 64 * MiB + 1 }, { stdin: new Uint8Array(64 * MiB + 1) },
  ]) {
    await assert.rejects(execBaselineDocker('cp', [], { ...timing, ...options }, f.spawn), RangeError);
  }
  assert.equal(f.calls.length, 0);
});

test('allows Python -c only in the exact pinned installer create tail', async () => {
  const f = fixture();
  const args = ['--name', 'installer', ...buildBaselineInstallPlan().create.slice(1)];
  const result = execBaselineDocker('create', args, timing, f.spawn);
  assert.deepEqual(f.calls[0]?.[1], ['--host=unix:///var/run/docker.sock', 'create', ...args]);
  f.exit(0);
  assert.equal((await result).ok, true);

  for (const rejected of [
    ['-c', 'other', ...args],
    ['--context=other', ...args],
    [...args.slice(0, -1), `${args.at(-1)}\n`],
    [...args.slice(0, -5), 'python:latest', ...args.slice(-4)],
    [...args, 'extra'],
  ]) {
    await assert.rejects(execBaselineDocker('create', rejected, timing, f.spawn), /argument or Docker connection/);
  }
  await assert.rejects(execBaselineDocker('inspect', args, timing, f.spawn), /argument or Docker connection/);
  assert.equal(f.calls.length, 1);
});

test('drains late output, bounds the streams independently, and preserves the CLI exit', async () => {
  const f = fixture();
  const result = execBaselineDocker('inspect', [], { ...timing, stdoutLimitBytes: 3, stderrLimitBytes: 2 }, f.spawn);
  f.child.stdout.write(Buffer.from([0, 255]));
  f.child.emit('exit', 0, null);
  f.child.stdout.write(Buffer.from([1, 2]));
  f.child.stderr.write(Buffer.from('ab'));
  f.child.emit('close', 0, null);
  const { ok, exitCode, stdout, stderr } = await result;
  assert.equal(ok, false);
  assert.equal(exitCode, 0);
  assert.deepEqual(stdout, { bytes: Buffer.from([0, 255, 1]), truncated: true });
  assert.deepEqual(stderr, { bytes: Buffer.from('ab'), truncated: false });
});

test('timeout escalates TERM to KILL and still returns if the child never closes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  const result = execBaselineDocker('start', [], timing, f.spawn);
  t.mock.timers.tick(timing.timeoutMs);
  assert.deepEqual(f.signals, ['SIGTERM']);
  t.mock.timers.tick(timing.killGraceMs);
  assert.deepEqual(f.signals, ['SIGTERM', 'SIGKILL']);
  t.mock.timers.tick(timing.killGraceMs);
  const { ok, timedOut, exitCode, exitSignal } = await result;
  assert.deepEqual({ ok, timedOut, exitCode, exitSignal }, { ok: false, timedOut: true, exitCode: null, exitSignal: null });
  assert.ok(f.child.stdin.destroyed && f.child.stdout.destroyed && f.child.stderr.destroyed);
});

test('abort before spawn or during execution never reports success', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  const controller = new AbortController();
  const pre = await execBaselineDocker('start', [], { ...timing, signal: AbortSignal.abort() }, f.spawn);
  assert.equal(pre.aborted, true);
  assert.equal(f.calls.length, 0);
  const result = execBaselineDocker('start', [], { ...timing, signal: controller.signal }, f.spawn);
  controller.abort();
  f.exit(0);
  t.mock.timers.tick(timing.timeoutMs);
  const { ok, aborted, timedOut, exitCode } = await result;
  assert.deepEqual({ ok, aborted, timedOut, exitCode }, { ok: false, aborted: true, timedOut: false, exitCode: 0 });
  assert.deepEqual(f.signals, ['SIGTERM']);
});

test('does not report success if the CLI closes before stdin finishes', async () => {
  const f = fixture();
  const pending = new Writable({ write(_chunk, _encoding, _done) {} });
  f.child.stdin = pending;
  const result = execBaselineDocker('cp', [], { ...timing, stdin: Buffer.from('payload') }, f.spawn);
  f.exit(0);
  assert.equal((await result).ok, false);
  pending.destroy();
});

test('missing exit, nonzero exit, signal, and spawn or pipe errors cannot pass', async () => {
  const failure = new Error('test failure');
  const thrown = await execBaselineDocker('start', [], timing, () => { throw failure; });
  assert.equal(thrown.ok, false);
  assert.equal(thrown.error, failure);
  for (const complete of [
    (f: ReturnType<typeof fixture>) => f.child.emit('close', 0, null),
    (f: ReturnType<typeof fixture>) => f.exit(125),
    (f: ReturnType<typeof fixture>) => f.exit(null, 'SIGKILL'),
    (f: ReturnType<typeof fixture>) => { f.child.emit('error', failure); f.exit(0); },
    (f: ReturnType<typeof fixture>) => { f.child.stdin.emit('error', failure); f.exit(0); },
  ]) {
    const f = fixture();
    const result = execBaselineDocker('start', [], timing, f.spawn);
    complete(f);
    assert.equal((await result).ok, false);
  }
});
