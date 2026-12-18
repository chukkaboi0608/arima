import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BaselineDockerExecResult } from '../src/adapters/baseline-docker-exec.js';
import { BASELINE_PYTHON_IMAGE } from '../src/adapters/baseline-install.js';
import {
  cleanupBaselineOwnership, type BaselineOwnershipDescriptor, type BaselineOwnershipTransport,
} from '../src/adapters/baseline-ownership.js';
import type { OperationIntentDescriptor } from '../src/ledger/store.js';
import { APPROVED_BASELINE_TREE } from '../src/local/snapshot-baseline.js';

const common = {
  owner: 'a1'.repeat(16), baseImageId: `sha256:${'b'.repeat(64)}`, sourceTreeDigest: APPROVED_BASELINE_TREE,
  sourceArchiveSha256: 'c'.repeat(64), wheelManifestDigest: 'd'.repeat(64), wheelArchiveSha256: 'e'.repeat(64),
};
const containerId = 'f'.repeat(64);
const imageId = `sha256:${'1'.repeat(64)}`;
const installer = { ...common, kind: 'installer' } as const satisfies BaselineOwnershipDescriptor;
const pytest = { ...common, kind: 'pytest', imageId } as const satisfies BaselineOwnershipDescriptor;
const image = { ...common, kind: 'image' } as const satisfies BaselineOwnershipDescriptor;

function resource(kind: BaselineOwnershipDescriptor['kind']) {
  const ref = kind === 'image' ? `arima-baseline:${common.owner}` : `arima-baseline-${kind}-${common.owner}`;
  const type = kind === 'image' ? 'image' : 'container';
  const id = kind === 'image' ? imageId : containerId;
  const labels = {
    'arima.baseline.owner': common.owner,
    'arima.baseline.base-ref': BASELINE_PYTHON_IMAGE,
    'arima.baseline.base-image': common.baseImageId,
    'arima.baseline.source-tree': common.sourceTreeDigest,
    'arima.baseline.source-archive': common.sourceArchiveSha256,
    'arima.baseline.wheel-manifest': common.wheelManifestDigest,
    'arima.baseline.wheel-archive': common.wheelArchiveSha256,
    ...(kind === 'pytest' ? { 'arima.baseline.pytest-owner': common.owner } : {}),
  };
  const fields = kind === 'image' ? { RepoTags: [ref], RepoDigests: [] } :
    { Name: `/${ref}`, Image: kind === 'pytest' ? imageId : common.baseImageId };
  return { ref, type, id, labels, found: { Id: id, ...fields, Config: { Labels: labels } } } as const;
}

function capture(bytes: string | Buffer = '', truncated = false) {
  return { bytes: typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : bytes, truncated };
}
function result(overrides: Partial<BaselineDockerExecResult> = {}): BaselineDockerExecResult {
  return { ok: true, exitCode: 0, exitSignal: null, aborted: false, timedOut: false,
    stdout: capture(), stderr: capture(), ...overrides };
}
const inspected = (value: object) => result({ stdout: capture(`${JSON.stringify(value)}\n`) });
const missing = (type: string, ref: string) => result({ ok: false, exitCode: 1,
  stdout: capture('\n'), stderr: capture(`Error: No such ${type}: ${ref}\n`) });
const inspectCall = (type: string, ref: string) => ['inspect', `--type=${type}`, '--format={{json .}}', ref];

function stub(...replies: (BaselineDockerExecResult | Error)[]) {
  const calls: Parameters<BaselineOwnershipTransport>[] = [];
  const transport: BaselineOwnershipTransport = async (...args) => {
    const reply = replies[calls.length];
    calls.push(args);
    assert.ok(reply, 'unexpected Docker call');
    if (reply instanceof Error) throw reply;
    return reply;
  };
  return { transport, argv: () => calls.map(([cmd, args]) => [cmd, ...args]), calls };
}

for (const descriptor of [installer, pytest, image]) {
  test(`removes only the verified ${descriptor.kind} target and confirms disappearance`, async () => {
    const { ref, type, id, found } = resource(descriptor.kind);
    const gone = missing(type, ref);
    const docker = type === 'image'
      ? stub(inspected(found), inspected({ Id: common.baseImageId }), result(), gone)
      : stub(inspected(found), result(), missing(type, id), gone);
    // The descriptor is plain bounded data suitable for the durable intent API.
    const durable: OperationIntentDescriptor = descriptor;
    const restored: unknown = JSON.parse(JSON.stringify(durable));
    assert.deepEqual(await cleanupBaselineOwnership(restored, {
      transport: docker.transport, quiescent: true, ...(descriptor.kind === 'pytest' ? { verifiedId: id } : {}),
    }), { status: 'removed', id });
    assert.deepEqual(docker.argv(), type === 'image'
      ? [inspectCall(type, ref), inspectCall(type, BASELINE_PYTHON_IMAGE), ['image', 'rm', ref], inspectCall(type, ref)]
      : [inspectCall(type, ref), ['rm', '--force', id], inspectCall(type, id), inspectCall(type, ref)]);
    for (const [cmd, , options] of docker.calls) {
      assert.deepEqual(options, { timeoutMs: 30_000, stdoutLimitBytes: cmd === 'inspect' ? 256 * 1024 : 64 * 1024,
        stderrLimitBytes: 64 * 1024 });
    }
  });
}

test('rejects non-exact descriptors and unsafe verified IDs before transport', async () => {
  const docker = stub();
  const { owner: _owner, ...ownerless } = installer;
  const accessor = { ...ownerless, get owner() { return assert.fail('must not run descriptor getter'); } };
  const invalid: unknown[] = [null, [], JSON.stringify(installer), ownerless, accessor, Object.create(installer),
    Object.defineProperty({ ...installer }, 'extra', { value: true }), { ...installer, [Symbol('extra')]: true },
    { ...installer, kind: 'container' }, { ...installer, ref: `--host=remote` }, { ...image, imageId },
    { ...installer, owner: `${common.owner}\n` }, { ...installer, owner: '--context=untrusted' },
    { ...installer, baseImageId: BASELINE_PYTHON_IMAGE }, { ...installer, sourceTreeDigest: 'a'.repeat(40) },
    { ...installer, sourceArchiveSha256: 'a'.repeat(65) }, { ...installer, wheelArchiveSha256: {} },
    { ...pytest, imageId: common.baseImageId }, { ...pytest, imageId: imageId.slice(0, 20) }];
  for (const value of invalid) {
    await assert.rejects(cleanupBaselineOwnership(value, { transport: docker.transport }), /invalid descriptor/);
  }
  for (const verifiedId of [containerId.slice(0, 12), resource('installer').ref, `--host=remote`, `${containerId}\0`]) {
    await assert.rejects(cleanupBaselineOwnership(installer, { transport: docker.transport, verifiedId }),
      /invalid cleanup options/);
  }
  assert.deepEqual(docker.argv(), []);
});

test('refuses mismatched container ownership, full IDs, names and image provenance', async () => {
  const install = resource('installer');
  const run = resource('pytest');
  const invalid = [
    [installer, { ...install.found, Id: containerId.slice(0, 12) }],
    [installer, { ...install.found, Name: install.ref }],
    [installer, { ...install.found, Image: imageId }],
    [installer, { ...install.found, Config: { Labels: { ...install.labels, 'arima.baseline.owner': `${common.owner}\n` } } }],
    [installer, { ...install.found, Config: { Labels: { ...install.labels, 'arima.baseline.base-ref': 'python:latest' } } }],
    [pytest, { ...run.found, Image: common.baseImageId }],
    [pytest, { ...run.found, Config: { Labels: install.labels } }],
    [pytest, { ...run.found, Config: { Labels: { ...run.labels, 'arima.baseline.wheel-manifest': '0'.repeat(64) } } }],
  ] as const;
  for (const [descriptor, value] of invalid) {
    const { ref, type } = resource(descriptor.kind);
    const docker = stub(inspected(value));
    await assert.rejects(cleanupBaselineOwnership(descriptor, { transport: docker.transport }), /mismatch/);
    assert.deepEqual(docker.argv(), [inspectCall(type, ref)]);
  }
  const docker = stub(inspected(install.found));
  await assert.rejects(cleanupBaselineOwnership(installer, { transport: docker.transport, verifiedId: '2'.repeat(64) }), /mismatch/);
  assert.deepEqual(docker.argv(), [inspectCall(install.type, install.ref)]);
});

test('removes an owned image with the sole canonical Docker 29 digest alias', async () => {
  const { ref, type, id, found } = resource('image');
  const docker = stub(inspected({ ...found, RepoDigests: [`arima-baseline@${id}`] }),
    inspected({ Id: common.baseImageId }), result(), missing(type, ref));
  assert.deepEqual(await cleanupBaselineOwnership(image, { transport: docker.transport, quiescent: true }),
    { status: 'removed', id });
  assert.deepEqual(docker.argv(),
    [inspectCall(type, ref), inspectCall(type, BASELINE_PYTHON_IMAGE), ['image', 'rm', ref], inspectCall(type, ref)]);
});

test('refuses the base image, unexpected tags or digest aliases, and incorrect image IDs', async () => {
  const { ref, type, found } = resource('image');
  const canonical = `arima-baseline@${imageId}`;
  const otherRepo = `other@${imageId}`;
  for (const value of [
    { ...found, Id: common.baseImageId }, { ...found, Id: '1'.repeat(64) },
    { ...found, RepoTags: [] }, { ...found, RepoTags: ['other:latest'] },
    { ...found, RepoTags: [ref, 'other:latest'] }, { ...found, RepoTags: [ref, ref] },
    { ...found, RepoDigests: [`arima-baseline@${common.baseImageId}`] }, { ...found, RepoDigests: [otherRepo] },
    { ...found, RepoDigests: [canonical, otherRepo] }, { ...found, RepoDigests: [canonical, canonical] },
    { ...found, RepoDigests: canonical },
  ]) {
    const docker = stub(inspected(value));
    await assert.rejects(cleanupBaselineOwnership(image, { transport: docker.transport }), /mismatch/);
    assert.deepEqual(docker.argv(), [inspectCall(type, ref)]);
  }
  for (const base of [missing(type, BASELINE_PYTHON_IMAGE), inspected({ Id: imageId })]) {
    const docker = stub(inspected(found), base);
    await assert.rejects(cleanupBaselineOwnership(image, { transport: docker.transport }), /pinned base image not verified/);
    assert.deepEqual(docker.argv(), [inspectCall(type, ref), inspectCall(type, BASELINE_PYTHON_IMAGE)]);
  }
});

test('an exact miss only resolves absence with independently established dispatch quiescence', async () => {
  for (const descriptor of [installer, pytest, image]) {
    const { type, ref } = resource(descriptor.kind);
    for (const quiescent of [false, true]) {
      const docker = stub(missing(type, ref));
      assert.deepEqual(await cleanupBaselineOwnership(descriptor, { quiescent, transport: docker.transport }),
        { status: quiescent ? 'absent' : 'unresolved' });
      assert.deepEqual(docker.argv(), [inspectCall(type, ref)]);
    }
  }
  const { ref, type, id, found } = resource('installer');
  const renamed = stub(missing(type, ref), inspected({ ...found, Name: '/renamed' }));
  await assert.rejects(cleanupBaselineOwnership(installer, { transport: renamed.transport, verifiedId: id, quiescent: true }),
    /still present under verified ID/);
  assert.deepEqual(renamed.argv(), [inspectCall(type, ref), inspectCall(type, id)]);
});

test('inspect failures, canceled CLI and ambiguous JSON are never absence', async () => {
  const { type, ref, found } = resource('installer');
  const gone = missing(type, ref);
  const cancel = new Error('transport canceled');
  const text = JSON.stringify(found);
  const invalid = [
    cancel, { ...gone, aborted: true }, { ...gone, timedOut: true }, { ...gone, error: new Error('pipe failure') },
    { ...gone, exitSignal: 'SIGKILL' as const }, { ...gone, stdout: capture('', true) },
    { ...gone, stderr: capture(gone.stderr.bytes, true) }, { ...gone, stdout: capture('{}') },
    missing(type, `${ref}-other`), result({ ok: false, exitCode: 1 }),
    result({ ok: false, exitCode: 1, stderr: capture('Cannot connect to the Docker daemon\n') }),
    result({ stdout: capture('[]') }), result({ stdout: capture(text.slice(0, -1)) }),
    result({ stdout: capture(Buffer.from([0xff])) }), result({ stdout: capture(' '.repeat(256 * 1024 + 1)) }),
    result({ stdout: capture(`{"Id":"other",${text.slice(1)}`) }),
    result({ stdout: capture(text.replace('"Labels":{', '"Labels":{"arima.baseline.\\u006fwner":"other",')) }),
  ];
  for (const reply of invalid) {
    const docker = stub(reply);
    await assert.rejects(cleanupBaselineOwnership(installer, { quiescent: true, transport: docker.transport }),
      /transport canceled|incomplete inspect|inspect failed|invalid or ambiguous inspect output/);
    assert.deepEqual(docker.argv(), [inspectCall(type, ref)]);
  }
});

test('a known target can be removed after ambiguous dispatch, but stays unresolved without quiescence', async () => {
  const { type, ref, id, found } = resource('pytest');
  const docker = stub(inspected(found), result(), missing(type, id), missing(type, ref));
  assert.deepEqual(await cleanupBaselineOwnership(pytest, { transport: docker.transport }), { status: 'unresolved' });
  assert.deepEqual(docker.argv(), [inspectCall(type, ref), ['rm', '--force', id], inspectCall(type, id), inspectCall(type, ref)]);
});

test('a clean remove is not sufficient unless its exact target disappears', async () => {
  const { type, ref, id, found } = resource('installer');
  const removal = stub(inspected(found), result({ aborted: true, ok: false }));
  await assert.rejects(cleanupBaselineOwnership(installer, { transport: removal.transport, quiescent: true }), /remove failed/);
  assert.deepEqual(removal.argv(), [inspectCall(type, ref), ['rm', '--force', id]]);
  const stillThere = stub(inspected(found), result(), inspected({ ...found, Name: '/renamed' }));
  await assert.rejects(cleanupBaselineOwnership(installer, { transport: stillThere.transport, quiescent: true }),
    /absence not verified after remove/);
  assert.deepEqual(stillThere.argv(), [inspectCall(type, ref), ['rm', '--force', id], inspectCall(type, id)]);
  const ambiguous = stub(inspected(found), result(), missing(type, id), result({ ok: false, exitCode: 1 }));
  await assert.rejects(cleanupBaselineOwnership(installer, { transport: ambiguous.transport, quiescent: true }), /inspect failed/);
  assert.deepEqual(ambiguous.argv(), [inspectCall(type, ref), ['rm', '--force', id], inspectCall(type, id), inspectCall(type, ref)]);

  const derived = resource('image');
  const stillTagged = stub(inspected(derived.found), inspected({ Id: common.baseImageId }), result(), inspected(derived.found));
  await assert.rejects(cleanupBaselineOwnership(image, { transport: stillTagged.transport, quiescent: true }),
    /absence not verified after remove/);
  assert.deepEqual(stillTagged.argv(), [inspectCall('image', derived.ref), inspectCall('image', BASELINE_PYTHON_IMAGE),
    ['image', 'rm', derived.ref], inspectCall('image', derived.ref)]);
});
