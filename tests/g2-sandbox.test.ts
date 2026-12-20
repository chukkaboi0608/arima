import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { BaselineDockerExecOptions, BaselineDockerExecResult } from '../src/adapters/baseline-docker-exec.js';
import { LedgerStore } from '../src/ledger/store.js';
import { buildTarArchive, manifestDigest } from '../src/g2/archive.js';
import { stageDependency, stageRuntime, stageSourceTree } from '../src/g2/stage.js';
import { containerName, experimentCreateArgs, G2BudgetError, g2ContainersReserved, reconcileG2Containers, runSandboxed,
  verifyExperimentContainer, type G2Docker } from '../src/g2/sandbox.js';
import { parseExecutionProfile, type ExecutionProfile } from '../src/g2/profile.js';
import { profileJson, sha } from './g2-fixture.js';

// G2 controlled sandbox: isolation flags, post-create verification, durable reservation before creation, removal of
// every container, budget refusal before anything is recorded, and reconciliation without replay.
const IMAGE = `sha256:${'9'.repeat(64)}`;
const profile = (): ExecutionProfile => parseExecutionProfile(profileJson());

function tmp() { const d = mkdtempSync(join(tmpdir(), 'arima-g2-')); chmodSync(d, 0o700); return d; }
function ledger() {
  const dir = tmp();
  const store = new LedgerStore(join(dir, 'l.sqlite'));
  store.createMission({ id: 'g2', configSha256: 'a'.repeat(64), baselineSha: 'd'.repeat(40),
    deadlineUtc: new Date(Date.now() + 3600_000).toISOString().replace(/\.\d{3}Z$/u, '.000Z') });
  const kinds = (k: string) => store.listEventsOfKinds('g2', [k]);
  return { l: { store, missionId: 'g2' }, store, kinds, close: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}
const result = (o: Partial<BaselineDockerExecResult> & { out?: string; err?: string } = {}): BaselineDockerExecResult => ({
  ok: true, exitCode: 0, exitSignal: null, timedOut: false, aborted: false,
  stdout: { bytes: Buffer.from(o.out ?? ''), truncated: false }, stderr: { bytes: Buffer.from(o.err ?? ''), truncated: false }, ...o });

/** A fake Docker that behaves like the CLI for one container and checks durable state at each call. */
function fakeDocker(p: ExecutionProfile, cmd: { argv: readonly string[]; workdir: string; timeoutMs: number }, o: {
  inspectPatch?: (i: Record<string, unknown>) => void; start?: Partial<BaselineDockerExecResult> & { out?: string };
  exitCode?: number; rmFails?: boolean; onCreate?: () => void } = {}) {
  const calls: [string, readonly string[], BaselineDockerExecOptions][] = [];
  let name = '', created = false;
  const docker: G2Docker = async (command, args, options) => {
    calls.push([command, args, options]);
    if (command === 'create') {
      o.onCreate?.();
      name = args[args.indexOf('--name') + 1]!; created = true;
      return result({ out: `${'f'.repeat(64)}\n` });
    }
    if (command === 'inspect') {
      if (!created) return result({ ok: false, exitCode: 1, err: 'Error: No such object' });
      const owner = name.replace('arima-g2-', '');
      const i: Record<string, unknown> = {
        Id: 'f'.repeat(64), Name: `/${name}`, Image: IMAGE, State: { Status: calls.some(c => c[0] === 'start') ? 'exited' : 'created',
          ExitCode: o.exitCode ?? 0, OOMKilled: false },
        HostConfig: { NetworkMode: 'none', ReadonlyRootfs: true, Privileged: false, IpcMode: 'none', CapDrop: ['ALL'], CapAdd: null,
          SecurityOpt: ['no-new-privileges'], Memory: p.sandbox.memoryMiB * 1024 * 1024, MemorySwap: p.sandbox.memoryMiB * 1024 * 1024,
          NanoCpus: p.sandbox.cpus * 1e9, PidsLimit: p.sandbox.pids, Binds: null, Devices: [], Tmpfs: { [p.sandbox.scratchPath]: 'rw' },
          PublishAllPorts: false },
        Mounts: [],
        Config: { User: '65534:65534', Entrypoint: [cmd.argv[0]], Cmd: cmd.argv.slice(1), OpenStdin: true,
          Labels: { 'arima.g2.owner': owner, 'arima.g2.purpose-check': 'x' } },
      };
      o.inspectPatch?.(i);
      // `inspect --format={{json .}}` prints one object, exactly like the Docker CLI.
      assert.ok(args.includes('--format={{json .}}'));
      return result({ out: `${JSON.stringify(i)}\n` });
    }
    if (command === 'start') return result({ exitCode: o.exitCode ?? 0, out: 'TAP version 13\nok 1 - a\n1..1\n', ...o.start });
    if (command === 'kill') return result();
    if (command === 'rm') return o.rmFails ? result({ ok: false, exitCode: 1, err: 'daemon error' }) : result();
    throw new Error(`unexpected docker ${command}`);
  };
  return { docker, calls };
}

test('experiment containers are created with every isolation boundary, in a fixed argv', () => {
  const p = profile();
  const args = experimentCreateArgs(p, IMAGE, 'a'.repeat(32), p.experiment, { 'arima.g2.purpose': 'exp' });
  assert.deepEqual(args, ['--name', `arima-g2-${'a'.repeat(32)}`, '--label=arima.g2.purpose=exp', `--label=arima.g2.owner=${'a'.repeat(32)}`,
    '--pull=never', '--network=none', '--read-only', '--ipc=none', '--user=65534:65534', '--cap-drop=ALL', '--security-opt=no-new-privileges',
    '--cpus=1', '--memory=512m', '--memory-swap=512m', '--pids-limit=64', '--tmpfs=/scratch:rw,nosuid,nodev,size=64m,mode=1777',
    '--workdir=/scratch', '--env=HOME=/scratch', '--env=TMPDIR=/scratch', '--interactive', '--entrypoint=/opt/node/bin/node', IMAGE,
    '--experimental-strip-types', '--input-type=module-typescript', '--test-reporter=tap', '-']);
  assert.equal(containerName('b'.repeat(32)), `arima-g2-${'b'.repeat(32)}`);
  assert.throws(() => experimentCreateArgs(p, 'latest', 'a'.repeat(32), p.experiment, {}));
});

test('post-create verification refuses a container whose isolation differs from the profile', async () => {
  const p = profile();
  const owner = 'c'.repeat(32);
  const good = (patch?: (i: Record<string, unknown>) => void) => {
    const { docker } = fakeDocker(p, p.experiment, { inspectPatch: patch });
    return docker;
  };
  const inspectOf = async (patch?: (i: Record<string, unknown>) => void) => {
    const d = good(patch);
    await d('create', ['--name', containerName(owner)], { timeoutMs: 1 });
    return JSON.parse((await d('inspect', ['--type=container', '--format={{json .}}', 'x'], { timeoutMs: 1 })).stdout.bytes.toString()) as unknown;
  };
  assert.deepEqual(verifyExperimentContainer(await inspectOf(), p, IMAGE, owner, p.experiment), []);
  const host = (k: string, v: unknown) => (i: Record<string, unknown>) => { (i.HostConfig as Record<string, unknown>)[k] = v; };
  const mutations: [string, (i: Record<string, unknown>) => void][] = [
    ['network', host('NetworkMode', 'bridge')], ['readonly', host('ReadonlyRootfs', false)], ['privileged', host('Privileged', true)],
    ['ipc', host('IpcMode', 'host')], ['capdrop', host('CapDrop', [])], ['capadd', host('CapAdd', ['SYS_ADMIN'])],
    ['no-new-privileges', host('SecurityOpt', [])], ['memory', host('Memory', 0)], ['swap', host('MemorySwap', -1)],
    ['cpus', host('NanoCpus', 0)], ['pids', host('PidsLimit', -1)], ['binds', host('Binds', ['/var/run/docker.sock:/var/run/docker.sock'])],
    ['devices', host('Devices', [{ PathOnHost: '/dev/kvm' }])], ['tmpfs', host('Tmpfs', { '/scratch': 'rw', '/target': 'rw' })],
    ['ports', host('PublishAllPorts', true)],
    ['mounts', i => { i.Mounts = [{ Type: 'volume' }]; }], ['image', i => { i.Image = `sha256:${'8'.repeat(64)}`; }],
    ['user', i => { (i.Config as Record<string, unknown>).User = 'root'; }],
    ['entrypoint', i => { (i.Config as Record<string, unknown>).Entrypoint = ['/bin/sh']; }],
    ['cmd', i => { (i.Config as Record<string, unknown>).Cmd = ['-c', 'x']; }],
    ['owner label', i => { (i.Config as Record<string, unknown>).Labels = {}; }],
    ['state', i => { (i.State as Record<string, unknown>).Status = 'running'; }],
  ];
  for (const [name, patch] of mutations) assert.notDeepEqual(verifyExperimentContainer(await inspectOf(patch), p, IMAGE, owner, p.experiment), [], name);
  assert.notDeepEqual(verifyExperimentContainer(null, p, IMAGE, owner, p.experiment), []);
});

test('a sandboxed run is reserved durably before creation, always removed, and returns the observation', async () => {
  const p = profile(); const L = ledger();
  try {
    const { docker, calls } = fakeDocker(p, p.experiment, { onCreate: () => {
      assert.equal(L.kinds('g2.container-reserved').length, 1, 'reserved before create');
      assert.equal(L.store.listUnresolved('g2').length, 1, 'intent recorded before create');
    } });
    const r = await runSandboxed(L.l, docker, { profile: p, imageId: IMAGE, command: p.experiment, stdin: Buffer.from('artifact'),
      purpose: 'experiment:exp-a:1', maxContainers: 4 });
    assert.equal(r.exitCode, 0); assert.match(r.stdout, /ok 1 - a/u); assert.equal(r.timedOut, false);
    assert.deepEqual(calls.map(c => c[0]), ['create', 'inspect', 'start', 'inspect', 'rm']);
    const start = calls.find(c => c[0] === 'start')!;
    assert.deepEqual(Buffer.from(start[2].stdin ?? []).toString(), 'artifact');
    assert.ok(start[1].includes('--attach') && start[1].includes('--interactive'));
    assert.equal(start[2].stdoutLimitBytes, p.sandbox.stdoutBytes);
    assert.deepEqual(L.store.listUnresolved('g2'), [], 'removal resolves the operation');
    assert.equal(L.kinds('g2.container-finished').length, 1);
    assert.equal(g2ContainersReserved(L.l), 1);
  } finally { L.close(); }
});

test('isolation failure, budget exhaustion and failed removal fail closed; reconciliation removes without replay', async () => {
  const p = profile(); const L = ledger();
  try {
    const bad = fakeDocker(p, p.experiment, { inspectPatch: i => { (i.HostConfig as Record<string, unknown>).NetworkMode = 'bridge'; } });
    await assert.rejects(runSandboxed(L.l, bad.docker, { profile: p, imageId: IMAGE, command: p.experiment, stdin: null, purpose: 'x', maxContainers: 4 }),
      /isolation not verified/u);
    assert.ok(!bad.calls.some(c => c[0] === 'start'), 'an unverified container never starts');
    assert.ok(bad.calls.some(c => c[0] === 'rm'), 'and is removed');
    assert.equal(g2ContainersReserved(L.l), 1, 'it stays counted');
    const budget = fakeDocker(p, p.experiment);
    const before = L.store.getMission('g2')!.seq;
    await assert.rejects(runSandboxed(L.l, budget.docker, { profile: p, imageId: IMAGE, command: p.experiment, stdin: null, purpose: 'x', maxContainers: 1 }),
      (e: unknown) => e instanceof G2BudgetError);
    assert.equal(L.store.getMission('g2')!.seq, before, 'nothing is recorded when the budget is exhausted');
    assert.equal(budget.calls.length, 0);
    const stuck = fakeDocker(p, p.experiment, { rmFails: true });
    await assert.rejects(runSandboxed(L.l, stuck.docker, { profile: p, imageId: IMAGE, command: p.experiment, stdin: null, purpose: 'y', maxContainers: 4 }));
    assert.equal(L.store.listUnresolved('g2').length, 1, 'an unremoved container stays unresolved');
    const rec = fakeDocker(p, p.experiment);
    const owners = await reconcileG2Containers(L.l, rec.docker);
    assert.equal(owners.length, 1);
    assert.deepEqual(rec.calls.map(c => c[0]), ['rm'], 'reconciliation removes; it never creates or starts');
    assert.ok(rec.calls[0]![1].includes('--force'));
    assert.deepEqual(L.store.listUnresolved('g2'), []);
    assert.equal(L.kinds('g2.container-reconciled').length, 1);
  } finally { L.close(); }
});

test('timeouts kill the container and are reported, never hidden', async () => {
  const p = profile(); const L = ledger();
  try {
    const { docker, calls } = fakeDocker(p, p.experiment, { start: { ok: false, timedOut: true, exitCode: null }, exitCode: 137 });
    const r = await runSandboxed(L.l, docker, { profile: p, imageId: IMAGE, command: p.experiment, stdin: null, purpose: 'z', maxContainers: 4 });
    assert.equal(r.timedOut, true);
    assert.ok(calls.some(c => c[0] === 'kill'));
    assert.equal(calls.at(-1)![0], 'rm');
  } finally { L.close(); }
});

test('archives are deterministic ustar with parents, and the manifest digest ignores order', () => {
  const dir = tmp();
  try {
    const entries = [{ path: 'b/run.sh', mode: 0o755, bytes: Buffer.from('x') }, { path: 'a.txt', mode: 0o600, bytes: Buffer.from('hello') }];
    const tar = buildTarArchive('/opt/deps', entries);
    assert.deepEqual(tar, buildTarArchive('/opt/deps', [...entries].reverse()));
    writeFileSync(join(dir, 'a.tar'), tar);
    const listing = execFileSync('tar', ['-tvf', join(dir, 'a.tar')], { encoding: 'utf8' });
    assert.match(listing, /drwxr-xr-x .* opt\/deps\/b\/?\n/u);
    assert.match(listing, /-rw-r--r-- .* opt\/deps\/a\.txt/u);
    assert.match(listing, /-rwxr-xr-x .* opt\/deps\/b\/run\.sh/u);
    assert.equal(manifestDigest(entries), manifestDigest([...entries].reverse()));
    assert.notEqual(manifestDigest(entries), manifestDigest([{ ...entries[0]!, mode: 0o644 }, entries[1]!]));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('staging pins source by commit, runtimes and dependencies by digest, and refuses links', () => {
  const dir = tmp();
  try {
    const repo = join(dir, 'repo'); mkdirSync(repo);
    const git = (...a: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { encoding: 'utf8' }).trim();
    git('init', '-q'); mkdirSync(join(repo, 'src')); writeFileSync(join(repo, 'src/a.ts'), 'a\n'); writeFileSync(join(repo, 'README.md'), 'r\n');
    writeFileSync(join(repo, 'other.txt'), 'o\n'); git('add', '-A'); git('commit', '-qm', 'c');
    const commit = git('rev-parse', 'HEAD');
    const s = stageSourceTree(repo, commit, ['README.md', 'src']);
    assert.deepEqual(s.entries.map(e => e.path), ['README.md', 'src/a.ts']);
    writeFileSync(join(repo, 'src/a.ts'), 'changed in the working tree\n');
    assert.equal(stageSourceTree(repo, commit, ['README.md', 'src']).digest, s.digest, 'the commit, not the working tree, is staged');
    symlinkSync('/etc/passwd', join(repo, 'src/link')); git('add', '-A'); git('commit', '-qm', 'link');
    assert.throws(() => stageSourceTree(repo, git('rev-parse', 'HEAD'), ['src']));
    assert.throws(() => stageSourceTree(repo, 'e'.repeat(40), ['src']));
    const bin = join(dir, 'node'); writeFileSync(bin, 'binary');
    assert.equal(stageRuntime({ name: 'node', hostPath: bin, installPath: '/opt/node/bin/node', sha256: sha('binary') }).entries[0]!.path, 'node');
    assert.throws(() => stageRuntime({ name: 'node', hostPath: bin, installPath: '/opt/node/bin/node', sha256: 'e'.repeat(64) }), /digest mismatch/u);
    const dep = join(dir, 'dep'); mkdirSync(join(dep, 'lib'), { recursive: true }); writeFileSync(join(dep, 'lib/x.js'), 'x');
    const digest = manifestDigest([{ path: 'lib/x.js', mode: 0o644, bytes: Buffer.from('x') }]);
    assert.equal(stageDependency({ name: 'dep', hostPath: dep, installPath: '/opt/deps/dep', sha256: digest }).digest, digest);
    assert.throws(() => stageDependency({ name: 'dep', hostPath: dep, installPath: '/opt/deps/dep', sha256: 'e'.repeat(64) }), /digest mismatch/u);
    symlinkSync('/etc', join(dep, 'escape'));
    assert.throws(() => stageDependency({ name: 'dep', hostPath: dep, installPath: '/opt/deps/dep', sha256: digest }));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
