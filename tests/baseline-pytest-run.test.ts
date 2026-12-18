import assert from 'node:assert/strict';
import childProcess, { ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { runBaselinePytest } from '../src/adapters/baseline-pytest-run.js';
import { runProductionBaseline } from '../src/local/production-baseline.js';
import { APPROVED_BASELINE_TREE } from '../src/local/snapshot-baseline.js';

const imageId = `sha256:${'a'.repeat(64)}`;
const containerId = 'b'.repeat(64);
const stageLabels = {
  'arima.baseline.base-image': `sha256:${'c'.repeat(64)}`,
  'arima.baseline.source-tree': APPROVED_BASELINE_TREE,
  'arima.baseline.source-archive': 'd'.repeat(64),
  'arima.baseline.wheel-manifest': 'e'.repeat(64),
  'arima.baseline.wheel-archive': 'f'.repeat(64),
};

function fakeDocker(t: TestContext) {
  const calls: string[][] = [];
  const signals: NodeJS.Signals[] = [];
  let attached!: () => void;
  const attaching = new Promise<void>(resolve => { attached = resolve; });
  let container: object;
  const spawn = (_file: string, [, command, ...args]: readonly string[]) => {
    calls.push([command, ...args]);
    const child = Object.assign(new ChildProcess(), {
      stdin: new Writable({ write(_chunk, _encoding, done) { done(); } }),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill(signal: NodeJS.Signals) { signals.push(signal); queueMicrotask(close); return true; },
    });
    function close() {
      child.emit('exit', 0, null);
      child.emit('close', 0, null);
    }
    let stdout = '';
    if (command === 'inspect') {
      stdout = JSON.stringify(args[0] === '--type=image' ? { Id: imageId, Config: { Labels: stageLabels } } : container);
    } else if (command === 'create') {
      const owner = args.find(arg => arg.startsWith('--label=arima.baseline.pytest-owner='))!.split('=').at(-1);
      const name = args.find(arg => arg.startsWith('--name='))!.slice('--name='.length);
      const entry = '/usr/local/bin/python';
      const cmd = ['-I', '-B', '-S', '-'];
      container = {
        Id: containerId, Name: `/${name}`, Image: imageId, Path: entry, Args: cmd, Mounts: [],
        Config: { Labels: { ...stageLabels, 'arima.baseline.pytest-owner': owner }, User: '65534:65534',
          WorkingDir: '/work', OpenStdin: true, Tty: false, Entrypoint: [entry], Cmd: cmd },
        State: { Status: 'created', Running: false, Paused: false, Restarting: false, Dead: false,
          ExitCode: 0, OOMKilled: false, Error: '' },
        HostConfig: { ReadonlyRootfs: true, NetworkMode: 'none', Privileged: false, IpcMode: 'none',
          PidMode: '', UTSMode: '', AutoRemove: false, CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges'],
          NanoCpus: 2_000_000_000, Memory: 256 * 1024 * 1024, MemorySwap: 256 * 1024 * 1024, PidsLimit: 64,
          Tmpfs: { '/scratch': 'rw,nosuid,nodev,noexec,size=16m,mode=1777' } },
      };
      stdout = `${containerId}\n`;
    } else if (command === 'start') {
      // Even valid-looking evidence and exit 0 must not turn a timeout into success.
      child.stdout.write('ARIMA_BASELINE_PYTEST_V1 {"passed":1,"failed":0,"errors":0,"skipped":0,"exit":0}\n');
      child.stdin.once('finish', attached);
      return child;
    }
    child.stdin.once('finish', () => queueMicrotask(() => { child.stdout.write(stdout); close(); }));
    return child;
  };
  t.mock.method(childProcess, 'spawn', spawn as unknown as typeof childProcess.spawn);
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  return { calls, signals, attaching };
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
    assert.deepEqual(docker.calls.map(([command]) => command), ['inspect', 'create', 'inspect', 'start', 'inspect', 'rm']);
    assert.deepEqual(docker.calls[3], ['start', '-a', '-i', containerId]);
    assert.deepEqual(docker.calls[4], ['inspect', '--type=container', '--format={{json .}}', containerId]);
    assert.deepEqual(docker.calls[5], ['rm', '--force', containerId]);
  });
}
