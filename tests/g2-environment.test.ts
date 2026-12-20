import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import type { BaselineDockerExecResult } from '../src/adapters/baseline-docker-exec.js';
import { LedgerStore } from '../src/ledger/store.js';
import { manifestDigest } from '../src/g2/archive.js';
import { buildG2Environment } from '../src/g2/environment.js';
import { g2ContainersReserved, reconcileG2Containers, type G2Docker } from '../src/g2/sandbox.js';
import { parseExecutionProfile } from '../src/g2/profile.js';
import { profileJson, sha } from './g2-fixture.js';

// G2 environment: staged, digest-pinned inputs; a networkless build container that is reserved, counted and removed;
// an owned image that never outlives a failure; a read-only baseline that must pass.
const BASE = `sha256:${'1'.repeat(64)}`, BUILT = `sha256:${'2'.repeat(64)}`;
const ok = (out = '', o: Partial<BaselineDockerExecResult> = {}): BaselineDockerExecResult => ({ ok: true, exitCode: 0, exitSignal: null,
  timedOut: false, aborted: false, stdout: { bytes: Buffer.from(out), truncated: false }, stderr: { bytes: Buffer.alloc(0), truncated: false }, ...o });
const fail = (err: string): BaselineDockerExecResult => ({ ...ok(), ok: false, exitCode: 1, stderr: { bytes: Buffer.from(err), truncated: false } });

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'arima-g2-env-')); chmodSync(dir, 0o700);
  const repo = join(dir, 'repo'); mkdirSync(join(repo, 'src'), { recursive: true });
  const git = (...a: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { encoding: 'utf8' }).trim();
  git('init', '-q'); writeFileSync(join(repo, 'src/a.ts'), 'export const a = 1;\n'); writeFileSync(join(repo, 'README.md'), 'r\n');
  writeFileSync(join(repo, 'package.json'), '{}\n'); git('add', '-A'); git('commit', '-qm', 'c');
  const node = join(dir, 'node'); writeFileSync(node, 'node-binary'); chmodSync(node, 0o755);
  const dep = join(dir, 'ts'); mkdirSync(join(dep, 'bin'), { recursive: true }); writeFileSync(join(dep, 'bin/tsc'), 'tsc');
  const depDigest = manifestDigest([{ path: 'bin/tsc', mode: 0o644, bytes: Buffer.from('tsc') }]);
  const base = profileJson();
  const profile = parseExecutionProfile({ ...base,
    source: { ...(base.source as object), commit: git('rev-parse', 'HEAD'), includePaths: ['README.md', 'package.json', 'src'] },
    environment: { baseImage: `python@sha256:${'3'.repeat(64)}`,
      runtimes: [{ name: 'node', hostPath: node, installPath: '/opt/node/bin/node', sha256: sha('node-binary') }],
      dependencies: [{ name: 'typescript', hostPath: dep, installPath: '/opt/deps/node_modules/typescript', sha256: depDigest }] } });
  const store = new LedgerStore(join(dir, 'l.sqlite'));
  store.createMission({ id: 'g2', configSha256: 'a'.repeat(64), baselineSha: 'd'.repeat(40),
    deadlineUtc: new Date(Date.now() + 3600_000).toISOString().replace(/\.\d{3}Z$/u, '.000Z') });
  return { dir, repo, profile, store, l: { store, missionId: 'g2' }, close: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

/** A stateful fake Docker daemon: containers and images by name, exit codes per purpose. */
function daemon(o: { buildExit?: number; baselineExit?: number; baseMissing?: boolean } = {}) {
  const containers = new Map<string, { argv: string[]; state: string; exit: number; build: boolean }>();
  const images = new Set<string>(); const copied: string[] = []; const log: string[] = [];
  const docker: G2Docker = async (command, args, options) => {
    log.push(`${command} ${command === 'cp' ? args.join(' ') : args.at(-1) ?? ''}`);
    const nameOf = (ref: string) => [...containers.keys()].find(n => n === ref || ref === 'f'.repeat(64)) ?? ref;
    switch (command) {
      case 'inspect': {
        const ref = args.at(-1)!;
        if (args.includes('--type=image')) {
          if (ref.startsWith('python@')) return o.baseMissing ? fail('No such image') : ok(JSON.stringify({ Id: BASE, RepoDigests: [ref] }));
          return images.has(ref) ? ok(JSON.stringify({ Id: BUILT, RepoTags: [ref] })) : fail('No such image');
        }
        const name = nameOf(ref), c = containers.get(name);
        if (!c) return fail('No such object');
        const entry = c.argv.find(a => a.startsWith('--entrypoint='))!.slice('--entrypoint='.length);
        const image = c.argv[c.argv.indexOf(c.argv.find(a => a.startsWith('--entrypoint='))!) + 1]!;
        return ok(JSON.stringify({ Id: 'f'.repeat(64), Name: `/${name}`, Image: image, State: { Status: c.state, ExitCode: c.exit, OOMKilled: false },
          HostConfig: { NetworkMode: 'none', ReadonlyRootfs: !c.build, Privileged: false, IpcMode: 'none', CapDrop: ['ALL'], CapAdd: null,
            SecurityOpt: ['no-new-privileges'], Memory: 512 * 1048576, MemorySwap: 512 * 1048576, NanoCpus: 1e9, PidsLimit: 64, Binds: null,
            Devices: null, Tmpfs: { '/scratch': 'rw' }, PublishAllPorts: false }, Mounts: [],
          Config: { User: '65534:65534', Entrypoint: [entry], Cmd: c.argv.slice(c.argv.indexOf(image) + 1), OpenStdin: true,
            Labels: Object.fromEntries(c.argv.filter(a => a.startsWith('--label=')).map(a => a.slice(8).split('=') as [string, string])) } }));
      }
      case 'create': {
        const name = args[args.indexOf('--name') + 1]!;
        assert.ok(args.includes('--network=none'), 'every container is networkless');
        assert.ok(args.includes('--cap-drop=ALL') && args.includes('--security-opt=no-new-privileges') && args.includes('--pull=never'));
        const build = !args.includes('--read-only');
        const baseline = !build && args.some(a => a.includes('--eval') || a === '--test');
        containers.set(name, { argv: [...args], state: 'created', build, exit: build ? o.buildExit ?? 0 : baseline ? o.baselineExit ?? 0 : 0 });
        return ok(`${'f'.repeat(64)}\n`);
      }
      case 'cp': {
        const c = containers.get(nameOf(args[1]!.split(':')[0]!)); if (!c) return fail('No such container');
        // `docker cp -` receives a gzip tar stream: it must decompress to a ustar archive.
        const tar = gunzipSync(options.stdin ?? new Uint8Array());
        assert.equal(tar.subarray(257, 262).toString('latin1'), 'ustar'); copied.push(args[1]!);
        return ok();
      }
      case 'start': { const c = containers.get(nameOf(args.at(-1)!))!; c.state = 'exited'; return c.exit === 0 ? ok('built\n') : ok('', { exitCode: c.exit }); }
      case 'commit': {
        // Like Docker: a removed container cannot be committed.
        const ref = args.at(-2)!; if (!containers.has(ref) && !(ref === 'f'.repeat(64) && containers.size > 0)) return fail('No such container');
        images.add(args.at(-1)!); return ok(`${BUILT}\n`);
      }
      case 'kill': return ok();
      case 'rm': { const n = nameOf(args.at(-1)!); return containers.delete(n) ? ok() : fail('No such container'); }
      case 'image': return images.delete(args.at(-1)!) ? ok() : fail('No such image');
    }
  };
  return { docker, containers, images, copied, log };
}

test('a passing build and baseline yield a pinned image; every container is reserved, counted and removed', async () => {
  const s = setup(); const d = daemon();
  try {
    const env = await buildG2Environment(s.l, d.docker, { profile: s.profile, repoPath: s.repo, maxContainers: 8 });
    assert.equal(env.imageId, BUILT); assert.match(env.imageTag, /^arima-baseline:[a-f0-9]{32}$/u);
    assert.equal(env.baseline.exitCode, 0); assert.ok(env.build && env.build.dockerMs >= 0);
    assert.equal(d.containers.size, 0, 'the stage and baseline containers are removed');
    assert.deepEqual([...d.images], [env.imageTag], 'only the owned environment image remains, for the experiments');
    assert.equal(g2ContainersReserved(s.l), 2, 'build and baseline containers are both counted');
    assert.deepEqual(s.store.listUnresolved('g2'), [], 'nothing is left unresolved');
    assert.equal(s.store.listEventsOfKinds('g2', ['g2.environment']).length, 1);
    assert.ok(d.log.filter(l => l.startsWith('cp ')).length >= 3, 'source, runtime and dependency archives are copied in');
    assert.ok(d.log.indexOf(d.log.find(l => l.startsWith('cp '))!) < d.log.findIndex(l => l.startsWith('start ')), 'inputs are copied before the build starts');
  } finally { s.close(); }
});

test('a failed build or baseline leaves no image, no container and no unresolved operation', async () => {
  for (const [name, o, pattern] of [['build', { buildExit: 2 }, /build failed/u], ['baseline', { baselineExit: 1 }, /baseline failed/u]] as const) {
    const s = setup(); const d = daemon(o);
    try {
      await assert.rejects(buildG2Environment(s.l, d.docker, { profile: s.profile, repoPath: s.repo, maxContainers: 8 }), pattern, name);
      assert.equal(d.containers.size, 0, name); assert.equal(d.images.size, 0, name);
      assert.deepEqual(s.store.listUnresolved('g2'), [], name);
      assert.equal(s.store.listEventsOfKinds('g2', ['g2.environment']).length, 0, name);
    } finally { s.close(); }
  }
});

test('the base image is never pulled; a missing base or exhausted budget stops before any container', async () => {
  const s = setup();
  try {
    const d = daemon({ baseMissing: true });
    await assert.rejects(buildG2Environment(s.l, d.docker, { profile: s.profile, repoPath: s.repo, maxContainers: 8 }));
    assert.ok(!d.log.some(l => l.startsWith('create')));
    const e = daemon();
    await assert.rejects(buildG2Environment(s.l, e.docker, { profile: s.profile, repoPath: s.repo, maxContainers: 0 }));
    assert.ok(!e.log.some(l => l.startsWith('create')));
    assert.deepEqual(s.store.listUnresolved('g2'), []);
  } finally { s.close(); }
});

test('reconciliation after a crash removes the owned stage container and image without rebuilding', async () => {
  const s = setup();
  try {
    // Simulate a crash during the build: the intents are durable, nothing was resolved.
    const d = daemon();
    const crashing: G2Docker = async (command, args, options) => {
      if (command === 'start') throw new Error('process killed');
      return d.docker(command, args, options);
    };
    await assert.rejects(buildG2Environment(s.l, crashing, { profile: s.profile, repoPath: s.repo, maxContainers: 8 }));
    // Whatever the failure path resolved, reconciliation leaves nothing unresolved and creates nothing.
    const before = d.log.length;
    await reconcileG2Containers(s.l, d.docker);
    assert.ok(!d.log.slice(before).some(l => l.startsWith('create') || l.startsWith('start')));
    assert.deepEqual(s.store.listUnresolved('g2'), []);
    assert.equal(d.containers.size, 0); assert.equal(d.images.size, 0);
  } finally { s.close(); }
});
