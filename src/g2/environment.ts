import { randomBytes } from 'node:crypto';
import { basename, dirname } from 'node:path';
import { performance } from 'node:perf_hooks';
import { gzipSync } from 'node:zlib';
import type { BaselineDockerExecResult } from '../adapters/baseline-docker-exec.js';
import type { OperationIntentDescriptor } from '../ledger/store.js';
import { intentDescriptorSha256 } from '../ledger/store.js';
import { canonicalJson, sha256Hex } from './canonical.js';
import { buildTarArchive } from './archive.js';
import { stageDependency, stageRuntime, stageSourceTree } from './stage.js';
import {
  containerName,
  removeContainer,
  reserveContainer,
  runSandboxed,
  type ContainerRun,
  type G2Docker,
  type G2Ledger,
} from './sandbox.js';
import { executionProfileDigest, type ExecutionProfile } from './profile.js';

export interface G2Environment {
  readonly imageId: string;
  readonly imageTag: string;
  readonly inputsDigest: string;
  readonly sourceDigest: string;
  readonly profileDigest: string;
  readonly build: ContainerRun | null;
  readonly baseline: ContainerRun;
}
const timeout = 30000;
const bytes = (r: BaselineDockerExecResult) => r.stdout.bytes.toString('utf8').trim();
function object(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
}
function mission(l: G2Ledger) { const m = l.store.getMission(l.missionId); if (!m) throw new Error('mission missing'); return m; }
function event(l: G2Ledger, k: string, p: unknown) {
  const m = mission(l);
  l.store.appendEvent(l.missionId, m.seq, k, JSON.stringify(p), { state: m.state, checkpoint: m.checkpoint });
}
function intent(l: G2Ledger, id: string, kind: string, d: OperationIntentDescriptor) {
  const m = mission(l);
  l.store.recordIntent(l.missionId, m.seq, { id, kind, requestSha256: intentDescriptorSha256(l.missionId, { id, kind }, d) }, d);
}
async function checked(
  docker: G2Docker,
  cmd: 'create' | 'cp' | 'start' | 'inspect' | 'commit' | 'rm',
  args: readonly string[],
  opts: Parameters<G2Docker>[2],
): Promise<BaselineDockerExecResult> {
  const r = await docker(cmd, args, opts);
  if (!r.ok) throw new Error(`${cmd} failed`);
  return r;
}

export async function buildG2Environment(
  ledger: G2Ledger,
  docker: G2Docker,
  input: {
    readonly profile: ExecutionProfile;
    readonly repoPath: string;
    readonly maxContainers: number;
    readonly signal?: AbortSignal;
  },
): Promise<G2Environment> {
  const p = input.profile;
  const source = stageSourceTree(input.repoPath, p.source.commit, p.source.includePaths);
  const runtimes = p.environment.runtimes.map(x => ({ input: x, tree: stageRuntime(x) }));
  const deps = p.environment.dependencies.map(x => ({ input: x, tree: stageDependency(x) }));
  const profileDigest = executionProfileDigest(p);
  const inputsDigest = sha256Hex(canonicalJson({
    profile: profileDigest,
    source: source.digest,
    runtimes: runtimes.map(x => [x.input.name, x.tree.digest]),
    dependencies: deps.map(x => [x.input.name, x.tree.digest]),
  }));
  const base = await checked(docker, 'inspect', ['--type=image', '--format={{json .}}', p.environment.baseImage], { timeoutMs: timeout, signal: input.signal, stdoutLimitBytes: 262144 });
  let bi: unknown;
  try { bi = JSON.parse(bytes(base)); } catch { throw new Error('invalid base image inspect'); }
  const imageId = object(bi)?.Id;
  const repoDigests = object(bi)?.RepoDigests;
  if (
    typeof imageId !== 'string' ||
    !/^sha256:[a-f0-9]{64}$/.test(imageId) ||
    !Array.isArray(repoDigests) ||
    !repoDigests.includes(p.environment.baseImage.slice(p.environment.baseImage.lastIndexOf('/') + 1))
  ) throw new Error('base image missing or digest mismatch');
  const owner = randomBytes(16).toString('hex'), imageTag = `arima-baseline:${owner}`, intentId = `g2-image-${owner}`;
  intent(ledger, intentId, 'g2.image', { owner, tag: imageTag, inputsDigest });
  let imageCommitted = false;
  try {
    const stageOwner = randomBytes(16).toString('hex'), stageName = containerName(stageOwner);
    const labels: Record<string, string> = {
      'arima.g2.owner': stageOwner,
      'arima.g2.inputs': inputsDigest,
      'arima.g2.profile': profileDigest,
      'arima.g2.source': source.digest,
    };
    const cmd = p.build ?? { argv: [p.environment.runtimes[0]?.installPath ?? '', '--version'], workdir: '/', timeoutMs: 30000 };
    const stageArgs = [
      '--name', stageName,
      ...Object.keys(labels).sort((a, b) => a < b ? -1 : a > b ? 1 : 0).map(k => `--label=${k}=${labels[k]}`),
      '--pull=never', '--network=none', '--cap-drop=ALL', '--security-opt=no-new-privileges',
      `--cpus=${p.sandbox.cpus}`, `--memory=${p.sandbox.memoryMiB}m`, `--pids-limit=${p.sandbox.pids}`,
      `--workdir=${cmd.workdir}`, `--entrypoint=${cmd.argv[0]}`, imageId, ...cmd.argv.slice(1),
    ];
    const stageIntentId = reserveContainer(ledger, {
      owner: stageOwner,
      imageId,
      argv: cmd.argv,
      stdin: null,
      purpose: 'build',
      maxContainers: input.maxContainers,
    });
    const stageStarted = performance.now();
    let build: ContainerRun | null = null, stageExitCode: number | null = null, stageId = '';
    try {
      const cr = await checked(docker, 'create', stageArgs, { timeoutMs: timeout, signal: input.signal });
      stageId = bytes(cr);
      if (!/^[a-f0-9]{64}$/.test(stageId)) throw new Error('invalid stage container id');
      const archives = [{ name: 'source', root: p.source.root, tree: source }, ...runtimes.map(x => ({ name: x.input.name, root: dirname(x.input.installPath), tree: x.tree })), ...deps.map(x => ({ name: x.input.name, root: x.input.installPath, tree: x.tree }))];
      for (const a of archives) {
        const compressed = gzipSync(buildTarArchive(a.root, a.tree.entries), { level: 9 });
        if (compressed.length > 64 * 1024 * 1024) throw new Error(`archive too large: ${a.name}`);
        await checked(docker, 'cp', ['-', `${stageId}:/`], { timeoutMs: timeout, stdin: compressed });
      }
      const started = await checked(docker, 'start', ['--attach', stageId], {
        timeoutMs: cmd.timeoutMs,
        signal: input.signal,
        stdoutLimitBytes: p.sandbox.stdoutBytes,
        stderrLimitBytes: p.sandbox.stderrBytes,
      });
      const si = await checked(docker, 'inspect', ['--type=container', '--format={{json .}}', stageId], { timeoutMs: timeout, stdoutLimitBytes: 262144 });
      let st: unknown;
      try { st = JSON.parse(bytes(si)); } catch { throw new Error('invalid stage inspect'); }
      const state = object(object(st)?.State);
      stageExitCode = typeof state?.ExitCode === 'number' ? state.ExitCode : null;
      if (state?.ExitCode !== 0) throw new Error('build failed');
      build = {
        exitCode: 0,
        timedOut: started.timedOut,
        truncated: started.stdout.truncated || started.stderr.truncated,
        oomKilled: state?.OOMKilled === true,
        stdout: started.stdout.bytes.toString('utf8'),
        stderrBytes: started.stderr.bytes.length,
        dockerMs: 0,
      };
      // Commit while the stage container still exists; it is removed in `finally` either way.
      await checked(docker, 'commit', ['--pause=false', '--change', `LABEL arima.g2.inputs=${inputsDigest}`, stageId, imageTag], { timeoutMs: timeout });
      imageCommitted = true;
    } finally {
      const dockerMs = performance.now() - stageStarted;
      await removeContainer(ledger, docker, stageOwner, stageIntentId, { purpose: 'build', exitCode: stageExitCode, dockerMs });
      if (build) build = { ...build, dockerMs };
    }
    const ii = await checked(docker, 'inspect', ['--type=image', '--format={{json .}}', imageTag], { timeoutMs: timeout, stdoutLimitBytes: 262144 });
    let im: unknown;
    try { im = JSON.parse(bytes(ii)); } catch { throw new Error('invalid committed image inspect'); }
    const io = object(im);
    if (typeof io?.Id !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(io.Id) || !Array.isArray(io.RepoTags) || io.RepoTags.length !== 1 || io.RepoTags[0] !== imageTag) throw new Error('invalid committed image');
    const finalId = io.Id;
    const baseline = await runSandboxed(ledger, docker, { profile: p, imageId: finalId, command: p.baseline, stdin: null, purpose: 'baseline', maxContainers: input.maxContainers, signal: input.signal });
    if (baseline.exitCode !== 0) throw new Error('baseline failed');
    const m = mission(ledger);
    ledger.store.recordResult(ledger.missionId, m.seq, intentId, finalId);
    event(ledger, 'g2.environment', { imageId: finalId, imageTag, inputsDigest, sourceDigest: source.digest, profileDigest, buildExit: build?.exitCode ?? null, baselineExit: baseline.exitCode, buildDockerMs: build?.dockerMs ?? 0, baselineDockerMs: baseline.dockerMs });
    return { imageId: finalId, imageTag, inputsDigest, sourceDigest: source.digest, profileDigest, build, baseline };
  } catch (error) {
    await removeG2Image(docker, imageTag);
    const m = mission(ledger);
    ledger.store.recordResult(ledger.missionId, m.seq, intentId, 'removed');
    throw error;
  }
}

export async function removeG2Image(docker: G2Docker, imageTag: string): Promise<void> {
  if (!/^arima-baseline:[a-f0-9]{32}$/.test(imageTag)) throw new Error('invalid image tag');
  const r = await docker('image', ['rm', imageTag], { timeoutMs: timeout });
  if (!r.ok && !r.stderr.bytes.toString('utf8').includes('No such image')) throw new Error('image removal failed');
}
void basename;
