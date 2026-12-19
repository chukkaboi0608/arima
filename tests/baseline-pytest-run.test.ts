import assert from 'node:assert/strict';
import childProcess, { ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { runBaselinePytest, runCandidatePytest } from '../src/adapters/baseline-pytest-run.js';
import { runProductionBaseline } from '../src/local/production-baseline.js';
import { APPROVED_BASELINE_TREE } from '../src/local/snapshot-baseline.js';

import { EMPTY_SHA256 } from '../src/adapters/baseline-pytest-plan.js';

const pytestMarker = (passed: number, failed: number, skipped: number, exit: number, failedSha256 = EMPTY_SHA256) =>
  `ARIMA_BASELINE_PYTEST_V2 ${JSON.stringify({ passed, failed, errors: 0, skipped, passedSha256: 'a'.repeat(64),
    skippedSha256: 'a'.repeat(64), failedSha256, exit })}\n`;

const imageId = `sha256:${'a'.repeat(64)}`;
const containerId = 'b'.repeat(64);
const stageLabels = {
  'arima.baseline.base-image': `sha256:${'c'.repeat(64)}`,
  'arima.baseline.source-tree': APPROVED_BASELINE_TREE,
  'arima.baseline.source-archive': 'd'.repeat(64),
  'arima.baseline.wheel-manifest': 'e'.repeat(64),
  'arima.baseline.wheel-archive': 'f'.repeat(64),
};

function fakeDocker(t: TestContext, options: { startExitCode?: number; rmExitCode?: number; onRemove?: () => void;
  candidateFailure?: boolean } = {}) {
  const calls: string[][] = [];
  const signals: NodeJS.Signals[] = [];
  let attached!: () => void;
  const attaching = new Promise<void>(resolve => { attached = resolve; });
  let container: { Id: string; Name: string; State: Record<string, unknown>; [key: string]: unknown } | undefined;
  const labels = options.candidateFailure ? { ...stageLabels, 'arima.baseline.source-tree': `m2:${'a'.repeat(64)}` } : stageLabels;
  const spawn = (_file: string, [, command, ...args]: readonly string[]) => {
    calls.push([command, ...args]);
    const child = Object.assign(new ChildProcess(), {
      stdin: new Writable({ write(_chunk, _encoding, done) { done(); } }),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill(signal: NodeJS.Signals) { signals.push(signal); queueMicrotask(close); return true; },
    });
    let exitCode = 0;
    function close() {
      child.emit('exit', exitCode, null);
      child.emit('close', exitCode, null);
    }
    let stdout = '', stderr = '';
    if (command === 'inspect') {
      const ref = args.at(-1);
      if (args[0] === '--type=image') {
        stdout = JSON.stringify({ Id: imageId, Config: { Labels: labels } });
      } else if (container && (ref === container.Id || container.Name === `/${ref}`)) {
        stdout = JSON.stringify(container);
      } else {
        exitCode = 1;
        stderr = `Error: No such container: ${ref}\n`;
      }
    } else if (command === 'create') {
      const owner = args.find(arg => arg.startsWith('--label=arima.baseline.pytest-owner='))!.split('=').at(-1);
      const name = args.find(arg => arg.startsWith('--name='))!.slice('--name='.length);
      const entry = '/usr/local/bin/python';
      const cmd = ['-I', '-B', '-S', '-'];
      container = {
        Id: containerId, Name: `/${name}`, Image: imageId, Path: entry, Args: cmd, Mounts: [],
        Config: { Labels: { ...labels, 'arima.baseline.pytest-owner': owner }, User: '65534:65534',
          WorkingDir: '/work', OpenStdin: true, Tty: false, Entrypoint: [entry], Cmd: cmd },
        State: { Status: 'created', Running: false, Paused: false, Restarting: false, Dead: false,
          ExitCode: 0, OOMKilled: false, Error: '' },
        HostConfig: { ReadonlyRootfs: true, NetworkMode: 'none', Privileged: false, IpcMode: 'none',
          PidMode: '', UTSMode: '', AutoRemove: false, CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges'],
          NanoCpus: 2_000_000_000, Memory: 256 * 1024 * 1024, MemorySwap: 256 * 1024 * 1024, PidsLimit: 64,
          Tmpfs: { '/scratch': 'rw,nosuid,nodev,noexec,size=16m,uid=65534,gid=65534,mode=0700' } },
      };
      stdout = `${containerId}\n`;
    } else if (command === 'start') {
      // Even valid-looking evidence and exit 0 must not turn a timeout into success.
      const evidence = pytestMarker(1, 0, 0, 0);
      if (options.startExitCode === undefined) {
        child.stdout.write(evidence);
        child.stdin.once('finish', attached);
        return child;
      }
      stdout = options.candidateFailure
        ? pytestMarker(1, 1, 0, 1, 'b'.repeat(64)) : evidence;
      exitCode = options.startExitCode;
      assert.ok(container);
      container.State.Status = 'exited';
      if (options.candidateFailure) container.State.ExitCode = exitCode;
    } else if (command === 'rm') {
      assert.deepEqual(args, ['--force', containerId]);
      exitCode = options.rmExitCode ?? 0;
    }
    child.stdin.once('finish', () => queueMicrotask(() => {
      if (command === 'rm') {
        if (exitCode === 0) container = undefined;
        options.onRemove?.();
      }
      child.stdout.write(stdout);
      child.stderr.write(stderr);
      close();
    }));
    return child;
  };
  t.mock.method(childProcess, 'spawn', spawn as unknown as typeof childProcess.spawn);
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  return { calls, signals, attaching };
}

test('M2 captures a real pytest assertion failure shape as failure evidence and cleans its owned container', async t => {
  const docker = fakeDocker(t, { startExitCode: 1, candidateFailure: true });
  const events: string[] = [];
  const result = await runCandidatePytest(imageId, { ...stageLabels, 'arima.baseline.source-tree': `m2:${'a'.repeat(64)}` },
    new AbortController().signal, { missionId: 'm2-fixture', journal: {
      recordIntent: () => { events.push('intent'); }, recordResult: () => { events.push('result'); },
    } });
  assert.deepEqual(result, { passed: 1, failed: 1, errors: 0, skipped: 0, passedSha256: 'a'.repeat(64), skippedSha256: 'a'.repeat(64),
    failedSha256: 'b'.repeat(64), containerId, imageId });
  assert.deepEqual(events, ['intent', 'result']);
  assertCleanup(docker.calls);
});

function assertCleanup(calls: string[][], removed = true) {
  const nameArg = calls[1].find(arg => arg.startsWith('--name='));
  assert.ok(nameArg);
  const name = nameArg.slice('--name='.length);
  const inspect = (ref: string) => ['inspect', '--type=container', '--format={{json .}}', ref];
  const expected = [inspect(name), ['rm', '--force', containerId]];
  if (removed) expected.push(inspect(containerId), inspect(name));
  assert.deepEqual(calls.slice(-expected.length), expected);
}

const invalidCaps = [0, -1, 1.5, 120_001, NaN, Infinity, '10', null, true];
const capError = { name: 'RangeError', message: /timeout cap must be an integer in \[1, 120000\]/ };

test('invalid pytest timeout caps fail before Docker or production preflight and ledger work', async t => {
  const docker = fakeDocker(t);
  const root = mkdtempSync(join(tmpdir(), 'baseline-timeout-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledger = join(root, 'ledger.sqlite');
  for (const value of invalidCaps) {
    const cap = value as number;
    await assert.rejects(runBaselinePytest(imageId, stageLabels, undefined, cap), capError);
    await assert.rejects(runProductionBaseline(root, join(root, 'missing-config'), join(root, 'missing-approval'),
      ledger, 'timeout-test', undefined, cap), capError);
  }
  assert.deepEqual(docker.calls, []);
  assert.equal(existsSync(ledger), false);
});

for (const cap of [undefined, 1, 25, 120_000]) {
  test(`pytest attach timeout (${cap ?? 'default'}): enforces budget and removes the owned container`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const docker = fakeDocker(t);
    const run = cap === undefined ? runBaselinePytest(imageId, stageLabels) :
      runBaselinePytest(imageId, stageLabels, undefined, cap);
    await Promise.race([docker.attaching, run.then(() => assert.fail('expected a pending attach'))]);
    const rejected = assert.rejects(run, /Baseline pytest: start timed out/);
    const budget = cap ?? 120_000;
    if (budget > 1) t.mock.timers.tick(budget - 1);
    assert.deepEqual(docker.signals, []);
    t.mock.timers.tick(1);
    assert.deepEqual(docker.signals, ['SIGTERM']);
    await rejected;
    assert.deepEqual(docker.calls.map(([command]) => command),
      ['inspect', 'create', 'inspect', 'start', 'inspect', 'rm', 'inspect', 'inspect']);
    assert.deepEqual(docker.calls[3], ['start', '-a', '-i', containerId]);
    assertCleanup(docker.calls);
  });
}

test('pytest preserves a failed start when cancellation arrives during owned removal', async t => {
  const controller = new AbortController();
  const docker = fakeDocker(t, { startExitCode: 1, onRemove: () => controller.abort(new Error('late cancellation')) });
  await assert.rejects(runBaselinePytest(imageId, stageLabels, controller.signal), { message: 'Baseline pytest: start failed.' });
  assert.ok(controller.signal.aborted);
  assert.deepEqual(docker.signals, []);
  assertCleanup(docker.calls);
});

test('pytest honors late cancellation after a successful run and owned removal', async t => {
  const controller = new AbortController();
  const reason = new Error('late cancellation');
  const docker = fakeDocker(t, { startExitCode: 0, onRemove: () => controller.abort(reason) });
  await assert.rejects(runBaselinePytest(imageId, stageLabels, controller.signal), error => error === reason);
  assert.deepEqual(docker.signals, []);
  assertCleanup(docker.calls);
});

for (const startExitCode of [0, 1]) {
  test(`pytest reports removal failure after a ${startExitCode ? 'failed' : 'successful'} run`, async t => {
    const docker = fakeDocker(t, { startExitCode, rmExitCode: 1 });
    await assert.rejects(runBaselinePytest(imageId, stageLabels), (error: unknown) => {
      if (startExitCode) {
        assert.ok(error instanceof AggregateError);
        assert.equal(error.message, 'Baseline pytest: run and cleanup failed.');
        assert.deepEqual(error.errors.map((cause: Error) => cause.message),
          ['Baseline pytest: start failed.', 'Baseline ownership: remove failed.']);
      } else {
        assert.ok(error instanceof Error);
        assert.equal(error.constructor, Error);
        assert.equal(error.message, 'Baseline ownership: remove failed.');
      }
      return true;
    });
    assertCleanup(docker.calls, false);
  });
}
