import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { prepareSnapshotImage, type SnapshotDockerRunner } from '../src/adapters/snapshot-image.js';
import { buildSnapshotArchive } from '../src/local/snapshot-archive.js';
import { APPROVED_BASELINE_TREE as treeDigest } from '../src/local/snapshot-baseline.js';

const baseDigest = 'sha256:2ca02f32b4d9d893863367ce07ec1972819f476dd38d8612f2a9cb6a41cbb727';
const baseRef = `python@${baseDigest}`;
const baseId = `sha256:${'a'.repeat(64)}`;
const containerId = 'b'.repeat(64);
const imageId = `sha256:${'c'.repeat(64)}`;
const file = { path: 'fixture.bin', mode: 0o644 as const, size: 3, readBytes: () => Buffer.from([0, 255, 10]) };
const archive = buildSnapshotArchive({ treeDigest, files: [file] });
const adapterUrl = new URL('../src/adapters/snapshot-image.js?synthetic', import.meta.url).href;
const captureModule = `data:text/javascript,${encodeURIComponent(`
  export const APPROVED_BASELINE_TREE = ${JSON.stringify(treeDigest)};
  export function captureApprovedSnapshot(workspace) {
    if (workspace !== '/synthetic') throw new Error('unexpected workspace');
    return { treeDigest: APPROVED_BASELINE_TREE,
      files: [{ path: 'fixture.bin', mode: 0o644, size: 3, readBytes: () => Buffer.from([0, 255, 10]) }] };
  }
`)}`;
// Replace only the capture import of this test-only module instance. Production has no capture override.
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    return context.parentURL === adapterUrl && specifier === '../local/snapshot-baseline.js'
      ? { url: captureModule, shortCircuit: true } : nextResolve(specifier, context);
  },
});
const synthetic = await import(adapterUrl).finally(() => hook.deregister()) as
  typeof import('../src/adapters/snapshot-image.js');

const order = ['base', 'create', 'staging', 'copy', 'staging', 'commit', 'candidate'];
function fake(override?: (index: number, response: Record<string, unknown> | string) => string) {
  const steps: string[] = [];
  let name: string;
  let committedTag: string | undefined;
  let labels: Record<string, string>;
  function reply(step: string, value: Record<string, unknown> | string) {
    steps.push(step);
    return override ? override(steps.length - 1, value) : encode(value);
  }
  const runner: SnapshotDockerRunner = {
    async create(args) {
      name = args[4];
      assert.match(name, /^nemesis-snapshot-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
      const owner = name.slice('nemesis-snapshot-'.length);
      labels = { 'nemesis.snapshot.owner': owner, 'nemesis.snapshot.base': baseDigest,
        'nemesis.snapshot.tree': treeDigest, 'nemesis.snapshot.archive': archive.sha256 };
      assert.deepEqual(args, ['create', '--pull=never', '--network=none', '--name', name,
        ...Object.entries(labels).flatMap(([key, value]) => ['--label', `${key}=${value}`]), baseRef]);
      return reply('create', containerId);
    },
    async inspect(args) {
      const target = args[3];
      assert.deepEqual(args, ['inspect', target === containerId ? '--type=container' : '--type=image',
        '--format={{json .}}', target]);
      if (target === baseRef) return reply('base', { Id: baseId, RepoDigests: [`docker.io/library/${baseRef}`] });
      if (target === containerId) return reply('staging', { Id: containerId, Name: `/${name}`, Image: baseId,
        State: { Status: 'created', Running: false }, Mounts: [], Config: { Labels: labels, Volumes: null } });
      assert.equal(target, committedTag);
      assert.equal(target, `${name}:probe`);
      return reply('candidate', { Id: imageId, RepoTags: [target], Config: { Labels: labels } });
    },
    async copy(args, stdin) {
      assert.deepEqual(args, ['cp', '-', `${containerId}:/`]);
      assert.deepEqual(stdin, archive.buffer);
      return reply('copy', createHash('sha256').update(stdin).digest('hex'));
    },
    async commit(args) {
      assert.deepEqual(args, ['commit', '--pause=false', containerId, `${name}:probe`]);
      reply('commit', 'ignored commit stdout\n');
      committedTag = args[3];
    },
  };
  return { runner, steps, name: () => name };
}

function encode(value: Record<string, unknown> | string) {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

test('prepares and inspects a pinned image without a host mount or start operation', async () => {
  const first = fake();
  const second = fake();
  const result = await synthetic.prepareSnapshotImage('/synthetic', first.runner);
  const other = await synthetic.prepareSnapshotImage('/synthetic', second.runner);
  assert.deepEqual(first.steps, order);
  assert.notEqual(result.imageTag, other.imageTag);
  assert.deepEqual(result, { baseImageDigest: baseDigest, treeDigest, archiveSha256: archive.sha256,
    imageTag: `${first.name()}:probe`, imageId });
  assert.ok(Object.isFrozen(result));
});

test('capture failure does not reach Docker', async () => {
  const { runner, steps } = fake();
  await assert.rejects(prepareSnapshotImage('relative/path', runner), /Baseline snapshot verification failed/);
  assert.deepEqual(steps, []);
});

test('rejects invalid Docker output before proceeding', async t => {
  const cases: [number, string | ((info: Record<string, unknown>) => string), RegExp][] = [
    [0, '{', /malformed inspect/],
    [0, '{}', /invalid image ID/],
    [0, info => encode({ ...info, RepoDigests: [baseId] }), /pinned base digest/],
    [1, `${containerId}\n`, /invalid container ID/],
    [2, info => encode({ ...info, Image: imageId }), /identity, state or mounts/],
    [2, info => encode({ ...info, Mounts: [{ Type: 'bind', Destination: '/work' }] }), /identity, state or mounts/],
    [2, info => encode({ ...info, Config: { Labels: { 'nemesis.snapshot.owner': 'another' } } }), /ownership/],
    [3, '0'.repeat(64), /streamed archive digest mismatch/],
    [4, info => encode({ ...info, State: { Status: 'running', Running: true } }), /identity, state or mounts/],
    [6, '[]', /malformed inspect/],
    [6, info => encode({ ...info, Id: undefined }), /invalid image ID/],
    [6, info => encode({ ...info, Id: 'latest' }), /invalid image ID/],
    [6, info => encode({ ...info, Id: `${imageId}\n` }), /invalid image ID/],
    [6, info => encode({ ...info, Id: baseId }), /probe tag points to the base/],
    [6, info => encode({ ...info, RepoTags: undefined }), /probe tag missing or invalid/],
    [6, info => encode({ ...info, RepoTags: ['unrelated:probe'] }), /probe tag missing or invalid/],
    [6, info => encode({ ...info, RepoTags: [...(info.RepoTags as string[]), 123] }), /probe tag missing or invalid/],
    [6, info => encode({ ...info, Config: { Labels: {} } }), /provenance/],
    [6, info => encode({ ...info, Config: { ...(info.Config as object), Volumes: { '/work': {} } } }), /unexpected volumes/],
  ];
  for (const [stop, response, error] of cases) await t.test(`${stop}: ${error}`, async () => {
    const { runner, steps } = fake((index, value) => index !== stop ? encode(value) :
      typeof response === 'string' ? response : response(value as Record<string, unknown>));
    await assert.rejects(synthetic.prepareSnapshotImage('/synthetic', runner), error);
    assert.deepEqual(steps, order.slice(0, stop + 1));
  });
});

test('does not inspect a probe tag when the runner rejects a collision', async () => {
  const collision = new Error('probe tag already exists');
  const { runner, steps } = fake((index, value) => {
    if (order[index] === 'commit') throw collision;
    return encode(value);
  });
  await assert.rejects(synthetic.prepareSnapshotImage('/synthetic', runner), collision);
  assert.deepEqual(steps, order.slice(0, -1));
});

test('cancellation and runner failures stop the handoff', async () => {
  const error = new Error('interrupted');
  const before = fake();
  await assert.rejects(synthetic.prepareSnapshotImage('/synthetic', before.runner, AbortSignal.abort(error)), error);
  assert.deepEqual(before.steps, []);

  for (const step of order.keys()) {
    for (const cancel of [true, false]) {
      const controller = new AbortController();
      const { runner, steps } = fake((index, value) => {
        if (index === step) {
          if (!cancel) throw error;
          controller.abort(error);
        }
        return encode(value);
      });
      await assert.rejects(synthetic.prepareSnapshotImage('/synthetic', runner, controller.signal), error);
      assert.deepEqual(steps, order.slice(0, step + 1));
    }
  }
});
