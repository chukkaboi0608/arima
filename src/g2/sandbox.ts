import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { BaselineDockerCommand, BaselineDockerExecOptions, BaselineDockerExecResult } from '../adapters/baseline-docker-exec.js';
import type { LedgerStore, OperationIntentDescriptor } from '../ledger/store.js';
import { eventsOfKinds, intentDescriptorSha256 } from '../ledger/store.js';
import { canonicalJson, sha256Hex } from './canonical.js';
import type { CommandSpec, ExecutionProfile } from './profile.js';

export type G2Docker = (
  command: BaselineDockerCommand,
  args: readonly string[],
  options: BaselineDockerExecOptions,
) => Promise<BaselineDockerExecResult>;
export const G2_LABEL = 'arima.g2.';

export function containerName(owner: string): string {
  if (!/^[a-f0-9]{32}$/.test(owner)) throw new Error('invalid owner');
  return `arima-g2-${owner}`;
}

export function experimentCreateArgs(
  profile: ExecutionProfile,
  imageId: string,
  owner: string,
  command: CommandSpec,
  labels: Readonly<Record<string, string>>,
): string[] {
  if (!/^sha256:[a-f0-9]{64}$/.test(imageId)) throw new Error('invalid image ID');
  return [
    '--name', containerName(owner),
    ...Object.keys(labels).sort((a, b) => a < b ? -1 : a > b ? 1 : 0).map(k => `--label=${k}=${labels[k]}`),
    `--label=${G2_LABEL}owner=${owner}`, '--pull=never', '--network=none', '--read-only', '--ipc=none',
    '--user=65534:65534', '--cap-drop=ALL', '--security-opt=no-new-privileges', `--cpus=${profile.sandbox.cpus}`,
    `--memory=${profile.sandbox.memoryMiB}m`, `--memory-swap=${profile.sandbox.memoryMiB}m`, `--pids-limit=${profile.sandbox.pids}`,
    `--tmpfs=${profile.sandbox.scratchPath}:rw,nosuid,nodev,size=${profile.sandbox.scratchMiB}m,mode=1777`,
    `--workdir=${command.workdir}`, `--env=HOME=${profile.sandbox.scratchPath}`, `--env=TMPDIR=${profile.sandbox.scratchPath}`,
    '--interactive', `--entrypoint=${command.argv[0]}`, imageId, ...command.argv.slice(1),
  ];
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined => v && typeof v === 'object' && !Array.isArray(v) ? v as Obj : undefined;

export function verifyExperimentContainer(
  inspect: unknown,
  profile: ExecutionProfile,
  imageId: string,
  owner: string,
  command: CommandSpec,
): readonly string[] {
  const v = obj(inspect), host = obj(v?.HostConfig), state = obj(v?.State), config = obj(v?.Config), problems: string[] = [];
  const check = (ok: boolean, s: string) => { if (!ok) problems.push(s); };
  const empty = (x: unknown) => x == null || (Array.isArray(x) && x.length === 0);
  check(typeof v?.Id === 'string' && /^[a-f0-9]{64}$/.test(v.Id), 'id');
  check(v?.Name === `/${containerName(owner)}`, 'name');
  check(v?.Image === imageId, 'image');
  check(state?.Status === 'created', 'state');
  check(host?.NetworkMode === 'none', 'network');
  check(host?.ReadonlyRootfs === true, 'readonly');
  check(host?.Privileged === false, 'privileged');
  check(host?.IpcMode === 'none', 'ipc');
  check(Array.isArray(host?.CapDrop) && host.CapDrop.includes('ALL'), 'capdrop');
  check(empty(host?.CapAdd), 'capadd');
  check(Array.isArray(host?.SecurityOpt) && host.SecurityOpt.includes('no-new-privileges'), 'security');
  check(host?.Memory === profile.sandbox.memoryMiB * 1048576 && host?.MemorySwap === profile.sandbox.memoryMiB * 1048576, 'memory');
  check(host?.NanoCpus === profile.sandbox.cpus * 1e9, 'cpus');
  check(host?.PidsLimit === profile.sandbox.pids, 'pids');
  check(empty(host?.Binds) && empty(host?.Devices), 'mounts');
  check(host?.PublishAllPorts === false, 'ports');
  const tmp = obj(host?.Tmpfs);
  check(!!tmp && Object.keys(tmp).length === 1 && Object.hasOwn(tmp, profile.sandbox.scratchPath), 'tmpfs');
  check(empty(v?.Mounts), 'mounts');
  check(config?.User === '65534:65534', 'user');
  check(JSON.stringify(config?.Entrypoint) === JSON.stringify([command.argv[0]]), 'entrypoint');
  check(JSON.stringify(config?.Cmd) === JSON.stringify(command.argv.slice(1)), 'cmd');
  check(config?.OpenStdin === true, 'stdin');
  const expected = obj(config?.Labels);
  check(!!expected && expected[`${G2_LABEL}owner`] === owner, 'labels');
  return problems;
}

export interface ContainerRun {
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly truncated: boolean;
  readonly oomKilled: boolean;
  readonly stdout: string;
  readonly stderrBytes: number;
  readonly dockerMs: number;
}
export interface G2Ledger { readonly store: LedgerStore; readonly missionId: string }
export class G2BudgetError extends Error {}
function current(l: G2Ledger) { const m = l.store.getMission(l.missionId); if (!m) throw new Error('mission missing'); return m; }
function event(l: G2Ledger, kind: string, payload: unknown) {
  const m = current(l);
  l.store.appendEvent(l.missionId, m.seq, kind, JSON.stringify(payload), { state: m.state, checkpoint: m.checkpoint });
}
export function g2ContainersReserved(l: G2Ledger): number {
  return [...eventsOfKinds(l.store, l.missionId, ['g2.container-reserved'])].length;
}

export function reserveContainer(
  ledger: G2Ledger,
  input: {
    readonly owner: string;
    readonly imageId: string;
    readonly argv: readonly string[];
    readonly stdin: Uint8Array | null;
    readonly purpose: string;
    readonly maxContainers: number;
  },
): string {
  if (g2ContainersReserved(ledger) >= input.maxContainers) throw new G2BudgetError();
  const name = containerName(input.owner), id = `g2-container-${input.owner}`;
  const descriptor = {
    owner: input.owner,
    name,
    imageId: input.imageId,
    argvSha256: sha256Hex(canonicalJson(input.argv)),
    stdinSha256: input.stdin ? sha256Hex(input.stdin) : null,
    purpose: input.purpose,
  };
  const kind = 'g2.container', m = current(ledger);
  ledger.store.recordIntent(
    ledger.missionId,
    m.seq,
    { id, kind, requestSha256: intentDescriptorSha256(ledger.missionId, { id, kind }, descriptor) },
    descriptor,
  );
  event(ledger, 'g2.container-reserved', descriptor);
  return id;
}

export async function removeContainer(
  ledger: G2Ledger,
  docker: G2Docker,
  owner: string,
  intentId: string,
  finished: Record<string, unknown>,
): Promise<void> {
  const rm = await docker('rm', ['--force', containerName(owner)], { timeoutMs: 30000 });
  if (!rm.ok && !rm.stderr.bytes.toString('utf8').includes('No such container')) throw new Error('sandbox cleanup failed');
  const m = current(ledger);
  ledger.store.recordResult(ledger.missionId, m.seq, intentId, 'removed');
  event(ledger, 'g2.container-finished', { owner, ...finished });
}

export async function runSandboxed(
  ledger: G2Ledger,
  docker: G2Docker,
  input: {
    readonly profile: ExecutionProfile;
    readonly imageId: string;
    readonly command: CommandSpec;
    readonly stdin: Uint8Array | null;
    readonly purpose: string;
    readonly maxContainers: number;
    readonly signal?: AbortSignal;
  },
): Promise<ContainerRun> {
  const owner = randomBytes(16).toString('hex'), name = containerName(owner);
  const id = reserveContainer(ledger, {
    owner,
    imageId: input.imageId,
    argv: input.command.argv,
    stdin: input.stdin,
    purpose: input.purpose,
    maxContainers: input.maxContainers,
  });
  const started = performance.now();
  let exitCode: number | null = null;
  let timedOut = false, oomKilled = false, stdout = '', stderrBytes = 0, truncated = false, failure: unknown;
  try {
    const labels: Record<string, string> = {};
    const created = await docker(
      'create',
      experimentCreateArgs(input.profile, input.imageId, owner, input.command, labels),
      { timeoutMs: 30000, signal: input.signal },
    );
    if (!created.ok) throw new Error('sandbox create failed');
    const ins = await docker('inspect', ['--type=container', '--format={{json .}}', name], {
      timeoutMs: 30000,
      signal: input.signal,
      stdoutLimitBytes: 262144,
    });
    if (!ins.ok) throw new Error('sandbox inspect failed');
    let data: unknown;
    try { data = JSON.parse(ins.stdout.bytes.toString('utf8')); } catch { throw new Error('invalid inspect JSON'); }
    const problems = verifyExperimentContainer(data, input.profile, input.imageId, owner, input.command);
    if (problems.length) throw new Error(`sandbox isolation not verified: ${problems.join(', ')}`);
    const run = await docker('start', ['--attach', '--interactive', name], {
      timeoutMs: input.command.timeoutMs,
      stdin: input.stdin ?? new Uint8Array(),
      stdoutLimitBytes: input.profile.sandbox.stdoutBytes,
      stderrLimitBytes: input.profile.sandbox.stderrBytes,
      signal: input.signal,
    });
    timedOut = run.timedOut;
    stdout = run.stdout.bytes.toString('utf8');
    stderrBytes = run.stderr.bytes.length;
    truncated = run.stdout.truncated || run.stderr.truncated;
    if (timedOut) await docker('kill', [name], { timeoutMs: 30000 });
    const after = await docker('inspect', ['--type=container', '--format={{json .}}', name], {
      timeoutMs: 30000,
      stdoutLimitBytes: 262144,
    });
    if (after.ok) {
      let x: unknown;
      try { x = JSON.parse(after.stdout.bytes.toString('utf8')); } catch { x = null; }
      const st = obj(obj(x)?.State);
      if (typeof st?.ExitCode === 'number') exitCode = st.ExitCode;
      if (typeof st?.OOMKilled === 'boolean') oomKilled = st.OOMKilled;
    }
  } catch (e) { failure = e; }
  await removeContainer(ledger, docker, owner, id, { exitCode, timedOut, truncated, oomKilled, dockerMs: performance.now() - started, stdoutSha256: sha256Hex(stdout) });
  if (failure) throw failure;
  return { exitCode, timedOut, truncated, oomKilled, stdout, stderrBytes, dockerMs: performance.now() - started };
}

export async function reconcileG2Containers(
  ledger: G2Ledger,
  docker: G2Docker,
): Promise<readonly string[]> {
  const owners: string[] = [];
  let after = '';
  for (;;) {
    const rows = ledger.store.listUnresolved(ledger.missionId, after, 100);
    if (!rows.length) break;
    for (const row of rows) {
      after = row.id;
      const d = ledger.store.getIntentDescriptor(ledger.missionId, row.id) as OperationIntentDescriptor | undefined;
      if (row.kind === 'g2.container') {
        const owner = d?.owner;
        if (typeof owner !== 'string' || !/^[a-f0-9]{32}$/.test(owner)) throw new Error('invalid G2 descriptor');
        const r = await docker('rm', ['--force', containerName(owner)], { timeoutMs: 30000 });
        if (!r.ok && !r.stderr.bytes.toString('utf8').includes('No such container')) throw new Error('container reconciliation failed');
        const m = current(ledger);
        ledger.store.recordResult(ledger.missionId, m.seq, row.id, 'reconciled');
        event(ledger, 'g2.container-reconciled', { owner });
        owners.push(owner);
      } else if (row.kind === 'g2.image') {
        const tag = d?.tag;
        if (typeof tag !== 'string' || !/^arima-baseline:[a-f0-9]{32}$/.test(tag)) throw new Error('invalid G2 image descriptor');
        const r = await docker('image', ['rm', tag], { timeoutMs: 30000 });
        if (!r.ok && !r.stderr.bytes.toString('utf8').includes('No such image')) throw new Error('image reconciliation failed');
        const m = current(ledger);
        ledger.store.recordResult(ledger.missionId, m.seq, row.id, 'reconciled');
        event(ledger, 'g2.image-reconciled', { tag });
      }
    }
  }
  return owners;
}
void canonicalJson;
