import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { execBaselineDocker, BaselineDockerExecResult } from '../src/adapters/baseline-docker-exec.js';
import { BASELINE_PYTHON_IMAGE } from '../src/adapters/baseline-install.js';
import { runMissionWorkflow } from '../src/adapters/omega.js';
import type { preflightWithPins } from '../src/contracts/mission.js';
import { intentDescriptorSha256, LedgerStore } from '../src/ledger/store.js';
import type { verifyPinnedCommit } from '../src/local/git-baseline.js';
import type { runProductionBaseline } from '../src/local/production-baseline.js';
import { APPROVED_BASELINE_TREE } from '../src/local/snapshot-baseline.js';

const pins = {
  id: 'production-cleanup', configSha256: 'a'.repeat(64),
  baselineSha: 'bd42b38f3627e6bca7274fb4d9af2e105f75da7c', deadlineUtc: '2099-01-01T00:00:00Z',
} as const;
const stage = {
  baseImageId: `sha256:${'c'.repeat(64)}`, sourceTreeDigest: APPROVED_BASELINE_TREE,
  sourceArchiveSha256: '03273cd479209ed91ea90231af1e198b290ff9aea66edcfa3cb7392fcf0ba514',
  wheelManifestDigest: 'e'.repeat(64), wheelArchiveSha256: 'f'.repeat(64),
};
const imageId = `sha256:${'a'.repeat(64)}`;
const installerId = '1'.repeat(64), containerId = 'b'.repeat(64);

interface Stubs {
  preflightWithPins: typeof preflightWithPins;
  verifyPinnedCommit: typeof verifyPinnedCommit;
  execBaselineDocker: typeof execBaselineDocker;
}

async function loadEntryPoint() {
  const extension = import.meta.url.endsWith('.ts') ? 'ts' : 'js';
  const isolated = (path: string) => new URL(`../src/${path}.${extension}?production-cleanup-test`, import.meta.url).href;
  const productionUrl = isolated('local/production-baseline');
  const imageUrl = isolated('adapters/baseline-image');
  const pytestUrl = isolated('adapters/baseline-pytest-run');
  const names = ['preflightWithPins', 'verifyPinnedCommit', 'execBaselineDocker'] as const;
  const data = (source: string) => 'data:text/javascript,' + encodeURIComponent(source);
  const stubUrl = data('export const stubs = {};\n' + names.map(name =>
    `export const ${name} = (...args) => stubs.${name}(...args);`).join('\n'));
  const productionModules = new Map([
    ['../contracts/mission.js', stubUrl], ['./git-baseline.js', stubUrl],
    ['../adapters/baseline-image.js', imageUrl], ['../adapters/baseline-pytest-run.js', pytestUrl],
  ]);
  const imageModules = new Map([
    ['../local/snapshot-baseline.js', data(`export const captureApprovedSnapshot = () => ({ treeDigest: ${JSON.stringify(stage.sourceTreeDigest)} });`)],
    ['../local/baseline-wheels.js', data(`export const captureBaselineWheels = () => ({ manifestDigest: ${JSON.stringify(stage.wheelManifestDigest)} });`)],
    ['../local/snapshot-archive.js', data(`
      export const buildSnapshotArchive = () => ({ buffer: Buffer.alloc(1), sha256: ${JSON.stringify(stage.sourceArchiveSha256)} });
      export const buildWheelArchive = () => ({ buffer: Buffer.alloc(1), sha256: ${JSON.stringify(stage.wheelArchiveSha256)} });
      export const buildInstallBootstrapArchive = () => Buffer.alloc(1);`)],
  ]);
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const parent = context.parentURL;
      if ((parent === imageUrl || parent === pytestUrl) && specifier === './baseline-docker-exec.js') {
        return { url: stubUrl, shortCircuit: true };
      }
      const target = (parent === productionUrl ? productionModules : parent === imageUrl ? imageModules : undefined)?.get(specifier);
      if (target?.startsWith('data:')) return { url: target, shortCircuit: true };
      return nextResolve(target ?? specifier, context);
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

type Kind = 'installer' | 'image' | 'pytest';
function fakeDocker(calls: string[], controller: AbortController, observer: LedgerStore, failures: Failures): Stubs['execBaselineDocker'] {
  const containers = new Map<string, {
    Id: string; Name: string;
    State: { Status: 'created' | 'exited'; Running: boolean; Paused: boolean; Restarting: boolean; Dead: boolean;
      ExitCode: number; OOMKilled: boolean; Error: string };
    [key: string]: unknown;
  }>();
  let staged: { Id: string; Config: { Labels: Record<string, string> }; RepoTags: string[] } | undefined;
  const refs = new Map<string, Kind>();
  const missing = (type: string, ref: string) => ({ ...dockerResult(''), ok: false, exitCode: 1,
    stderr: { bytes: Buffer.from(`Error: No such ${type}: ${ref}\n`), truncated: false } });
  function unresolved(kind: Kind) {
    const rows = observer.listUnresolved(pins.id).filter(row => row.kind === `baseline.${kind}`);
    assert.equal(rows.length, 1);
    const [operation] = rows;
    // The store returns parsed JSON, not the validator's null-prototype copy.
    const descriptor = observer.getIntentDescriptor(pins.id, operation.id);
    assert.ok(descriptor);
    assert.equal(operation.requestSha256, intentDescriptorSha256(pins.id, operation, descriptor));
    return descriptor;
  }
  return async (command, args, options) => {
    if (command === 'inspect') {
      const ref = args.at(-1)!;
      const kind = refs.get(ref);
      if (!options.signal && kind) {
        unresolved(kind);
        if (failures.ambiguous === kind || (failures.linger && kind === 'pytest')) {
          const type = kind === 'image' ? 'image' : 'container';
          assert.deepEqual(args, [`--type=${type}`, '--format={{json .}}', ref]);
          calls.push(`inspect ${kind} by ${ref === containerId || ref === installerId ? 'ID' : 'owned reference'}`);
        }
      }
      if (args[0] === '--type=image') {
        if (ref === BASELINE_PYTHON_IMAGE) return dockerResult(JSON.stringify({ Id: stage.baseImageId, Config: {} }));
        return staged && (ref === imageId || staged.RepoTags.includes(ref)) ? dockerResult(JSON.stringify(staged)) : missing('image', ref);
      }
      const container = [...containers.values()].find(c => c.Id === ref || c.Name === `/${ref}`);
      return container ? dockerResult(JSON.stringify(container)) : missing('container', ref);
    }
    assert.equal(options.signal, command === 'rm' || command === 'image' ? undefined : controller.signal);
    if (command === 'create') {
      const install = args[0] === '--name';
      const kind = install ? 'installer' : 'pytest';
      const name = install ? args[1] : args.find(arg => arg.startsWith('--name='))!.slice('--name='.length);
      const own = Object.fromEntries(args.filter(arg => arg.startsWith('--label=')).map(arg => arg.slice(8).split('=')));
      const owner = own[install ? 'arima.baseline.owner' : 'arima.baseline.pytest-owner'];
      assert.equal(name, `arima-baseline-${kind}-${owner}`);
      assert.deepEqual(unresolved(kind), { kind, owner, ...stage, ...(install ? {} : { imageId }) });
      const id = install ? installerId : containerId;
      refs.set(name, kind);
      refs.set(id, kind);
      calls.push(`create ${kind}`);
      if (failures.ambiguous === kind) throw failures.dispatchError;
      const entry = '/usr/local/bin/python', cmd = ['-I', '-B', '-S', '-'];
      containers.set(id, {
        Id: id, Name: `/${name}`, Image: install ? stage.baseImageId : imageId, Path: entry, Args: cmd, Mounts: [],
        Config: { Labels: { ...staged?.Config.Labels, ...own }, User: '65534:65534', WorkingDir: '/work',
          OpenStdin: true, Tty: false, Entrypoint: [entry], Cmd: cmd },
        State: { Status: 'created', Running: false, Paused: false, Restarting: false, Dead: false,
          ExitCode: 0, OOMKilled: false, Error: '' },
        HostConfig: { ReadonlyRootfs: !install, NetworkMode: 'none', Privileged: false, IpcMode: 'none',
          PidMode: '', UTSMode: '', AutoRemove: false, CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges'],
          NanoCpus: 2_000_000_000, Memory: 256 * 1024 * 1024, MemorySwap: 256 * 1024 * 1024, PidsLimit: 64,
          Tmpfs: { '/scratch': 'rw,nosuid,nodev,noexec,size=16m,uid=65534,gid=65534,mode=0700' } },
      });
      return dockerResult(`${id}\n`);
    }
    if (command === 'cp') return dockerResult('');
    if (command === 'start') {
      const id = args.at(-1)!;
      if (id === containerId && failures.runError) throw failures.runError;
      containers.get(id)!.State.Status = 'exited';
      return dockerResult(id === installerId
        ? '{"files":511,"sha256":"05b04ecbd415b3a34cc9a9399fb8da733e8f53f002d7f70a36153f78f341d7e8"}\n'
        : 'ARIMA_BASELINE_PYTEST_V1 {"passed":1,"failed":0,"errors":0,"skipped":2,"exit":0}\n');
    }
    if (command === 'commit') {
      const installer = containers.get(installerId)!;
      const owner = installer.Name.split('-').at(-1)!;
      const tag = `arima-baseline:${owner}`;
      assert.deepEqual(args, ['--pause=false', installerId, tag]);
      assert.deepEqual(unresolved('image'), { kind: 'image', owner, ...stage });
      unresolved('installer');
      refs.set(tag, 'image');
      calls.push('commit image');
      if (failures.ambiguous === 'image') throw failures.dispatchError;
      staged = { Id: imageId, Config: installer.Config as NonNullable<typeof staged>['Config'], RepoTags: [tag] };
    } else if (command === 'rm') {
      const id = args.at(-1)!;
      assert.deepEqual(args, ['--force', id]);
      assert.ok(id === installerId || id === containerId);
      const kind = refs.get(id)!;
      unresolved(kind);
      calls.push(`rm ${kind}`);
      if (!failures.linger || kind !== 'pytest') assert.ok(containers.delete(id));
    } else {
      assert.equal(command, 'image');
      assert.deepEqual(args, ['rm', staged!.RepoTags[0]]);
      unresolved('image');
      calls.push('image cleanup started');
      if (failures.cancel) controller.abort(failures.cancel);
      await Promise.resolve();
      calls.push('image cleanup finished');
      if (failures.imageError) throw failures.imageError;
      staged = undefined;
    }
    return dockerResult('');
  };
}

type Entry = Awaited<ReturnType<typeof loadEntryPoint>>;
type Failures = { runError?: Error; imageError?: Error; closeError?: Error; cancel?: Error;
  ambiguous?: Kind; dispatchError?: Error; linger?: boolean; intentError?: Error };

async function exercise(t: TestContext, entry: Entry, failures: Failures, checkError: (error: unknown) => void) {
  const dir = mkdtempSync(fileURLToPath(new URL('./.production-baseline-', import.meta.url)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = join(dir, 'ledger.sqlite');
  const controller = new AbortController();
  const calls: string[] = [];
  const observer = new LedgerStore(ledger);
  const { runError, imageError, closeError, cancel, ambiguous, linger, intentError } = failures;
  const rejectedIntent = intentError && t.mock.method(LedgerStore.prototype, 'recordIntent', () => { throw intentError; });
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
    execBaselineDocker: fakeDocker(calls, controller, observer, failures),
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
    rejectedIntent?.mock.restore();
    observer.close();
  }
  const completedImage = !intentError && ambiguous !== 'installer' && ambiguous !== 'image';
  const expectedCalls = intentError ? [] : ['create installer'];
  if (ambiguous === 'installer') expectedCalls.push('inspect installer by owned reference');
  if (!intentError && ambiguous !== 'installer') expectedCalls.push('commit image', 'rm installer');
  if (ambiguous === 'image') expectedCalls.push('inspect image by owned reference');
  if (completedImage) {
    expectedCalls.push('create pytest');
    if (ambiguous === 'pytest' || linger) expectedCalls.push('inspect pytest by owned reference');
    if (ambiguous !== 'pytest') expectedCalls.push('rm pytest');
    if (linger) expectedCalls.push('inspect pytest by ID');
    expectedCalls.push('image cleanup started', 'image cleanup finished');
  }
  assert.deepEqual(calls, [...expectedCalls, 'close ledger']);

  const expectedState = runError || imageError || cancel || ambiguous || linger || intentError ? 'PREFLIGHT' : 'BASELINED';
  assert.equal(stateAtClose, expectedState);
  const reopened = new LedgerStore(ledger);
  try {
    const mission = reopened.getMission(pins.id);
    assert.equal(mission?.state, expectedState);
    assert.ok(mission?.checkpoint);
    const saved = JSON.parse(mission.checkpoint);
    const events = reopened.listEvents(pins.id);
    const checkpoints = events.filter(event => event.kind === 'workflow.checkpointed');
    const kinds = new Map<string, string>();
    const order = events.filter(event => event.kind.startsWith('operation-')).map(event => {
      const row = JSON.parse(event.payload!);
      if (event.kind === 'operation-intent') {
        kinds.set(row.id, row.descriptor.kind);
        assert.deepEqual(reopened.getIntentDescriptor(pins.id, row.id), row.descriptor);
        return `intent ${row.descriptor.kind}`;
      }
      const kind = kinds.get(row.id);
      assert.equal(row.remoteId, kind === 'installer' ? installerId : kind === 'pytest' ? containerId : imageId);
      return `result ${kind}`;
    });
    const expectedOrder = intentError ? [] : ['intent installer'];
    if (!intentError && ambiguous !== 'installer') expectedOrder.push('intent image', 'result installer');
    if (completedImage) {
      expectedOrder.push('intent pytest');
      if (ambiguous !== 'pytest' && !linger) expectedOrder.push('result pytest');
      if (!imageError) expectedOrder.push('result image');
    }
    assert.deepEqual(order, expectedOrder);
    const pending = reopened.listUnresolved(pins.id);
    assert.deepEqual(pending.map(row => [kinds.get(row.id), row.resultSeq, row.remoteId]).sort(),
      [ambiguous, linger ? 'pytest' : undefined, imageError ? 'image' : undefined].filter(Boolean).sort()
        .map(kind => [kind, null, null]));
    if (pending.length) {
      const step = async () => assert.fail('unresolved baseline was dispatched');
      await assert.rejects(runMissionWorkflow(reopened, pins, { preflight: step, baseline: step }), /unresolved operations/);
    }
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
      assert.equal(saved.baselineProof.provenance.imageId, imageId);
      const firstProof = checkpoints.find(event => JSON.parse(event.payload!).baselineProof);
      assert.ok(firstProof);
      assert.ok(events.filter(event => event.kind.startsWith('operation-')).every(event => event.seq < firstProof.seq));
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
  for (const ambiguous of ['installer', 'image', 'pytest'] as const) {
    await t.test(`ambiguous ${ambiguous} dispatch remains unresolved after an exact miss`, async t => {
      const dispatchError = new Error('lost dispatch response');
      await exercise(t, entry, { ambiguous, dispatchError }, error => assert.equal(error, dispatchError));
    });
  }
  await t.test('a successful rm without verified absence does not resolve or checkpoint', async t => {
    await exercise(t, entry, { linger: true }, error => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, 'Baseline ownership: absence not verified after remove.');
    });
  });
  await t.test('failed intent write cannot dispatch or record cleanup', async t => {
    const intentError = new Error('intent write failed');
    await exercise(t, entry, { intentError }, error => assert.equal(error, intentError));
  });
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
