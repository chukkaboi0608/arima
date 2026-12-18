import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { execBaselineDocker, BaselineDockerExecResult } from '../src/adapters/baseline-docker-exec.js';
import type { buildBaselineImage, BaselineImage } from '../src/adapters/baseline-image.js';
import type { preflightWithPins } from '../src/contracts/mission.js';
import { LedgerStore } from '../src/ledger/store.js';
import type { verifyPinnedCommit } from '../src/local/git-baseline.js';
import type { runProductionBaseline } from '../src/local/production-baseline.js';
import { APPROVED_BASELINE_TREE } from '../src/local/snapshot-baseline.js';

const pins = {
  id: 'production-cleanup', configSha256: 'a'.repeat(64),
  baselineSha: 'bd42b38f3627e6bca7274fb4d9af2e105f75da7c', deadlineUtc: '2099-01-01T00:00:00Z',
} as const;
const image = {
  imageId: `sha256:${'a'.repeat(64)}`, baseImageId: `sha256:${'c'.repeat(64)}`,
  sourceTreeDigest: APPROVED_BASELINE_TREE, sourceArchiveSha256: 'd'.repeat(64),
  wheelManifestDigest: 'e'.repeat(64), wheelArchiveSha256: 'f'.repeat(64),
  imageTag: `arima-baseline:${'1'.repeat(32)}`, installed: { files: 1, sha256: '2'.repeat(64) },
} satisfies Omit<BaselineImage, 'cleanup'>;
const containerId = 'b'.repeat(64);
const labels = {
  'arima.baseline.base-image': image.baseImageId,
  'arima.baseline.source-tree': image.sourceTreeDigest,
  'arima.baseline.source-archive': image.sourceArchiveSha256,
  'arima.baseline.wheel-manifest': image.wheelManifestDigest,
  'arima.baseline.wheel-archive': image.wheelArchiveSha256,
};

interface Stubs {
  preflightWithPins: typeof preflightWithPins;
  verifyPinnedCommit: typeof verifyPinnedCommit;
  buildBaselineImage: typeof buildBaselineImage;
  execBaselineDocker: typeof execBaselineDocker;
}

async function loadEntryPoint() {
  const extension = import.meta.url.endsWith('.ts') ? 'ts' : 'js';
  const isolated = (path: string) => new URL(`../src/${path}.${extension}?production-cleanup-test`, import.meta.url).href;
  const productionUrl = isolated('local/production-baseline');
  const pytestUrl = isolated('adapters/baseline-pytest-run');
  const names = ['preflightWithPins', 'verifyPinnedCommit', 'buildBaselineImage', 'execBaselineDocker'] as const;
  const stubUrl = 'data:text/javascript,' + encodeURIComponent('export const stubs = {};\n' + names.map(name =>
    `export const ${name} = (...args) => stubs.${name}(...args);`).join('\n'));
  const productionStubs = new Set(['../contracts/mission.js', './git-baseline.js', '../adapters/baseline-image.js']);
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === productionUrl && specifier === '../adapters/baseline-pytest-run.js') {
        return nextResolve(pytestUrl, context);
      }
      if ((context.parentURL === productionUrl && productionStubs.has(specifier)) ||
          (context.parentURL === pytestUrl && specifier === './baseline-docker-exec.js')) {
        return { url: stubUrl, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  try {
    const { stubs } = await import(stubUrl) as { stubs: Stubs };
    const entry = await import(productionUrl) as { runProductionBaseline: typeof runProductionBaseline };
    return { ...entry, stubs };
  } finally {
    hooks.deregister();
  }
}

function dockerResult(stdout: string): BaselineDockerExecResult {
  return { ok: true, exitCode: 0, exitSignal: null, timedOut: false, aborted: false,
    stdout: { bytes: Buffer.from(stdout), truncated: false }, stderr: { bytes: Buffer.alloc(0), truncated: false } };
}

function fakeDocker(calls: string[], signal: AbortSignal, runError?: Error): Stubs['execBaselineDocker'] {
  let container: { State: { Status: string; [key: string]: unknown }; [key: string]: unknown } | undefined;
  return async (command, args, options) => {
    if (command === 'inspect') {
      const isImage = args[0] === '--type=image';
      calls.push(isImage ? 'inspect image' : `inspect container${options.signal ? '' : ' for cleanup'}`);
      assert.equal(args.at(-1), isImage ? image.imageId : containerId);
      if (isImage) return dockerResult(JSON.stringify({ Id: image.imageId, Config: { Labels: labels } }));
      assert.ok(container);
      return dockerResult(JSON.stringify(container));
    }
    assert.ok(command === 'create' || command === 'start' || command === 'rm', `Unexpected Docker command: ${command}`);
    calls.push(command);
    assert.equal(options.signal, command === 'rm' ? undefined : signal);
    if (command === 'create') {
      const owner = args.find(arg => arg.startsWith('--label=arima.baseline.pytest-owner='))!.split('=').at(-1);
      const name = args.find(arg => arg.startsWith('--name='))!.slice('--name='.length);
      const entry = '/usr/local/bin/python';
      const cmd = ['-I', '-B', '-S', '-'];
      container = {
        Id: containerId, Name: `/${name}`, Image: image.imageId, Path: entry, Args: cmd, Mounts: [],
        Config: { Labels: { ...labels, 'arima.baseline.pytest-owner': owner }, User: '65534:65534',
          WorkingDir: '/work', OpenStdin: true, Tty: false, Entrypoint: [entry], Cmd: cmd },
        State: { Status: 'created', Running: false, Paused: false, Restarting: false, Dead: false,
          ExitCode: 0, OOMKilled: false, Error: '' },
        HostConfig: { ReadonlyRootfs: true, NetworkMode: 'none', Privileged: false, IpcMode: 'none',
          PidMode: '', UTSMode: '', AutoRemove: false, CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges'],
          NanoCpus: 2_000_000_000, Memory: 256 * 1024 * 1024, MemorySwap: 256 * 1024 * 1024, PidsLimit: 64,
          Tmpfs: { '/scratch': 'rw,nosuid,nodev,noexec,size=16m,uid=65534,gid=65534,mode=0700' } },
      };
      return dockerResult(`${containerId}\n`);
    }
    if (command === 'start') {
      assert.deepEqual(args, ['-a', '-i', containerId]);
      if (runError) throw runError;
      assert.ok(container);
      container.State.Status = 'exited';
      return dockerResult('ARIMA_BASELINE_PYTEST_V1 {"passed":1,"failed":0,"errors":0,"skipped":2,"exit":0}\n');
    }
    assert.deepEqual(args, ['--force', containerId]);
    return dockerResult('');
  };
}

type Entry = Awaited<ReturnType<typeof loadEntryPoint>>;
type Failures = { runError?: Error; imageError?: Error; closeError?: Error; cancel?: Error };

async function exercise(t: TestContext, entry: Entry, failures: Failures, checkError: (error: unknown) => void) {
  const dir = mkdtempSync(fileURLToPath(new URL('./.production-baseline-', import.meta.url)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = join(dir, 'ledger.sqlite');
  const controller = new AbortController();
  const calls: string[] = [];
  const { runError, imageError, closeError, cancel } = failures;
  const config = {
    schemaVersion: 1, repository: 'pytransitions/transitions', baselineSha: pins.baselineSha, targetRoot: dir,
    publicContractPaths: ['tests'], allowedPaths: ['transitions'], testProfile: 'pytest', deadlineUtc: pins.deadlineUtc,
    requestLimit: 1, concurrency: 1, paidInr: 0, publish: false, sonarRegion: 'US', sonarProjectKey: 'fixture',
    sonarOrganization: 'fixture',
  } as const;
  const checkout = { dev: 1n, ino: 1n };
  const configPath = join(dir, 'config.json');
  const approvalPath = join(dir, 'approval.json');
  const stubs: Stubs = {
    preflightWithPins(actualConfig, actualApproval) {
      assert.deepEqual([actualConfig, actualApproval], [configPath, approvalPath]);
      return { config, configSha256: pins.configSha256, checkout };
    },
    verifyPinnedCommit(root, identity, sha) {
      assert.deepEqual([root, identity, sha], [dir, checkout, pins.baselineSha]);
    },
    async buildBaselineImage(workspace, signal) {
      calls.push('build image');
      assert.equal(workspace, dir);
      assert.equal(signal, controller.signal);
      return { ...image, async cleanup() {
        calls.push('image cleanup started');
        if (cancel) controller.abort(cancel);
        await Promise.resolve();
        calls.push('image cleanup finished');
        if (imageError) throw imageError;
      } };
    },
    execBaselineDocker: fakeDocker(calls, controller.signal, runError),
  };
  Object.assign(entry.stubs, stubs);
  const close = LedgerStore.prototype.close;
  let stateAtClose: string | undefined;
  const mockedClose = t.mock.method(LedgerStore.prototype, 'close', function (this: LedgerStore) {
    calls.push('close ledger');
    stateAtClose = this.getMission(pins.id)?.state;
    close.call(this);
    if (closeError) throw closeError;
  });
  try {
    await assert.rejects(entry.runProductionBaseline(dir, configPath, approvalPath, ledger, pins.id, controller.signal),
      (error: unknown) => { checkError(error); return true; });
  } finally {
    mockedClose.mock.restore();
  }
  assert.deepEqual(calls, ['build image', 'inspect image', 'create', 'inspect container', 'start',
    ...(runError ? [] : ['inspect container']), 'inspect container for cleanup', 'rm',
    'image cleanup started', 'image cleanup finished', 'close ledger']);

  const expectedState = runError || imageError || cancel ? 'PREFLIGHT' : 'BASELINED';
  assert.equal(stateAtClose, expectedState);
  const reopened = new LedgerStore(ledger);
  try {
    const mission = reopened.getMission(pins.id);
    assert.equal(mission?.state, expectedState);
    assert.ok(mission?.checkpoint);
    const saved = JSON.parse(mission.checkpoint);
    const checkpoints = reopened.listEvents(pins.id).filter(event => event.kind === 'workflow.checkpointed');
    assert.equal(checkpoints.at(-1)?.payload, mission.checkpoint);
    if (expectedState === 'PREFLIGHT') {
      assert.deepEqual(saved.checkpoint.completedNodeIds, ['input', 'preflight']);
      for (const event of checkpoints) {
        const checkpoint = JSON.parse(event.payload!);
        assert.equal(checkpoint.baselineProof, undefined);
        assert.ok(!checkpoint.checkpoint.completedNodeIds.includes('baseline'));
      }
    } else {
      assert.deepEqual(saved.checkpoint.completedNodeIds, ['input', 'preflight', 'baseline', 'final']);
      assert.equal(saved.baselineProof.testsPassed, 1);
      assert.equal(saved.baselineProof.provenance.imageId, image.imageId);
      assert.equal(saved.baselineProof.provenance.containerId, containerId);
    }
  } finally {
    reopened.close();
  }
}

function assertOrderedErrors(error: unknown, message: string, primary: Error, cleanup: Error) {
  assert.ok(error instanceof AggregateError);
  assert.equal(error.message, message);
  assert.equal(error.errors.length, 2);
  assert.equal(error.errors[0], primary);
  assert.equal(error.errors[1], cleanup);
}

test('production baseline cleanup', async t => {
  const entry = await loadEntryPoint();
  await t.test('pytest and image cleanup failures retain both original errors in order', async t => {
    const runError = new Error('pytest attach failure');
    const imageError = new Error('image removal failure');
    await exercise(t, entry, { runError, imageError }, error =>
      assertOrderedErrors(error, 'Baseline pytest and image cleanup failed.', runError, imageError));
  });
  await t.test('image cleanup failure after successful pytest prevents BASELINED', async t => {
    const imageError = new Error('image removal failure');
    await exercise(t, entry, { imageError }, error => assert.equal(error, imageError));
  });
  await t.test('cancellation during image cleanup waits for cleanup and prevents BASELINED', async t => {
    const cancel = new Error('cancelled during image removal');
    await exercise(t, entry, { cancel }, error => assert.equal(error, cancel));
  });
  await t.test('cancellation during image cleanup does not replace an earlier pytest failure', async t => {
    const runError = new Error('pytest attach failure');
    const cancel = new Error('cancelled during image removal');
    await exercise(t, entry, { runError, cancel }, error => assert.equal(error, runError));
  });
  await t.test('ledger close failure is visible even after BASELINED is durable', async t => {
    const closeError = new Error('ledger close failure');
    await exercise(t, entry, { closeError }, error => assert.equal(error, closeError));
  });
  await t.test('ledger close failure is reported without replacing the primary failure', async t => {
    const runError = new Error('pytest attach failure');
    const closeError = new Error('ledger close failure');
    await exercise(t, entry, { runError, closeError }, error =>
      assertOrderedErrors(error, 'Production baseline and ledger close failed.', runError, closeError));
  });
});
