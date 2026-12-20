import { randomBytes } from 'node:crypto';
import { withBaselineCleanup } from '../baseline-cleanup.js';
import { isBaselineTree, isStagedSourceTree } from '../contracts/baseline-pins.js';
import { execBaselineDocker, type BaselineDockerExecResult } from './baseline-docker-exec.js';
import { baselineLifetime, type BaselineJournalBinding } from './baseline-lifetime.js';
import { buildBaselinePytestPlan, buildProfilePytestPlan, readPytestCounts } from './baseline-pytest-plan.js';
import { profileTreeLabel, type InvestigationTargetProfile } from '../targets/investigation-profiles.js';

const idPattern = /^[a-f0-9]{64}(?![\s\S])/;
const provenance = ['base-image', 'source-tree', 'source-archive', 'wheel-manifest', 'wheel-archive'] as const;
const ownerLabel = 'arima.baseline.pytest-owner';
const scratch = '/scratch';
const scratchOptions = 'rw,nosuid,nodev,noexec,size=16m,uid=65534,gid=65534,mode=0700';
type StageLabel = `arima.baseline.${typeof provenance[number]}`;
export type BaselinePytestStageLabels = Readonly<Record<StageLabel, string>>;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
const fullId = (value: unknown): value is string => typeof value === 'string' && idPattern.test(value);
const noList = (value: unknown) => value == null || (Array.isArray(value) && value.length === 0);
const matches = (value: unknown, expected: readonly string[]) =>
  Array.isArray(value) && value.length === expected.length && expected.every((item, i) => item === value[i]);

function requireOk(result: BaselineDockerExecResult, step: string): void {
  if (!result.ok) throw new Error(`Baseline pytest: ${step} ${result.timedOut ? 'timed out' : result.aborted ? 'aborted' : 'failed'}.`);
}
async function inspect(type: 'image' | 'container', ref: string, signal?: AbortSignal) {
  const result = await execBaselineDocker('inspect', [`--type=${type}`, '--format={{json .}}', ref], {
    timeoutMs: 30_000, stdoutLimitBytes: 256 * 1024, signal,
  });
  signal?.throwIfAborted();
  requireOk(result, `inspect ${type}`);
  const value = record(JSON.parse(result.stdout.bytes.toString('utf8')));
  if (!value) throw new Error(`Baseline pytest: invalid ${type} inspect output.`);
  return value;
}

const maxPytestTimeoutCapMs = 120_000;

/** Validate the trusted caller's optional cap before starting any work. */
export function validateBaselinePytestTimeoutCap(timeoutCapMs?: number): void {
  if (timeoutCapMs !== undefined &&
      (!Number.isInteger(timeoutCapMs) || timeoutCapMs < 1 || timeoutCapMs > maxPytestTimeoutCapMs)) {
    throw new RangeError(`Baseline pytest: timeout cap must be an integer in [1, ${maxPytestTimeoutCapMs}] ms.`);
  }
}

/** Trusted broker only: use the derived ID and provenance from the approved stage, never worker input. */
export function runBaselinePytest(imageId: string, stageLabels: BaselinePytestStageLabels, signal?: AbortSignal,
  pytestTimeoutCapMs?: number, binding?: BaselineJournalBinding) {
  return runStagedPytest(imageId, stageLabels, { kind: 'baseline' }, signal, pytestTimeoutCapMs, binding);
}

export function runCandidatePytest(imageId: string, stageLabels: BaselinePytestStageLabels, signal: AbortSignal,
  binding: BaselineJournalBinding) {
  return runStagedPytest(imageId, stageLabels, { kind: 'candidate' }, signal, undefined, binding);
}

export async function runProfilePytest(profile: InvestigationTargetProfile, imageId: string,
  stageLabels: BaselinePytestStageLabels, signal?: AbortSignal, binding?: BaselineJournalBinding) {
  return runStagedPytest(imageId, stageLabels, { kind: 'profile', profile }, signal, undefined, binding);
}

type PytestMode = { kind: 'baseline' } | { kind: 'candidate' } | { kind: 'profile'; profile: InvestigationTargetProfile };

async function runStagedPytest(imageId: string, stageLabels: BaselinePytestStageLabels, mode: PytestMode, signal?: AbortSignal,
  pytestTimeoutCapMs?: number, binding?: BaselineJournalBinding) {
  validateBaselinePytestTimeoutCap(pytestTimeoutCapMs);
  signal?.throwIfAborted();
  const plan = mode.kind === 'profile' ? buildProfilePytestPlan(imageId, mode.profile) : buildBaselinePytestPlan(imageId);
  const attachTimeoutMs = Math.min(plan.timeoutMs, pytestTimeoutCapMs ?? plan.timeoutMs);
  const labels = provenance.map(key => {
    const label = `arima.baseline.${key}` as const;
    const value = stageLabels[label];
    const valid = key === 'source-tree' ? mode.kind === 'profile' ? value === profileTreeLabel(mode.profile)
      : mode.kind === 'candidate' ? !isBaselineTree(value) && isStagedSourceTree(value) : isBaselineTree(value)
      : key === 'base-image'
      ? typeof value === 'string' && value.startsWith('sha256:') && fullId(value.slice(7))
      : fullId(value);
    if (!Object.hasOwn(stageLabels, label) || !valid) {
      throw new TypeError(`Baseline pytest: invalid stage label ${label}.`);
    }
    return [label, value] as const;
  });
  const owner = randomBytes(16).toString('hex');
  const name = `arima-baseline-pytest-${owner}`;
  const staged = Object.fromEntries(labels) as BaselinePytestStageLabels;
  const lifetime = baselineLifetime({ kind: 'pytest', owner, imageId,
    baseImageId: staged['arima.baseline.base-image'], sourceTreeDigest: staged['arima.baseline.source-tree'],
    sourceArchiveSha256: staged['arima.baseline.source-archive'], wheelManifestDigest: staged['arima.baseline.wheel-manifest'],
    wheelArchiveSha256: staged['arima.baseline.wheel-archive'],
  }, execBaselineDocker, binding);
  const config = (value: Record<string, unknown>) => record(value.Config);
  const labelMap = (value: Record<string, unknown>) => record(config(value)?.Labels);
  const hasProvenance = (value: Record<string, unknown>) => labels.every(([key, val]) => labelMap(value)?.[key] === val);
  const image = await inspect('image', imageId, signal);
  const volumes = config(image)?.Volumes;
  if (image.Id !== imageId || !hasProvenance(image) || !(volumes == null || (record(volumes) && !Object.keys(record(volumes)!).length))) {
    throw new Error('Baseline pytest: derived image identity, provenance or volumes mismatch.');
  }
  let containerId: string | undefined, verifiedId: string | undefined;
  function owned(value: Record<string, unknown>): string {
    if (!fullId(value.Id) || (containerId !== undefined && value.Id !== containerId) || value.Name !== `/${name}` ||
        value.Image !== imageId || labelMap(value)?.[ownerLabel] !== owner || !hasProvenance(value)) {
      throw new Error('Baseline pytest: container ownership mismatch.');
    }
    return value.Id;
  }
  function state(value: Record<string, unknown>, status: 'created' | 'exited', exitCode = 0) {
    owned(value);
    const s = record(value.State);
    if (s?.Status !== status || s.Running !== false || s.Paused !== false || s.Restarting !== false ||
        s.Dead !== false || s.ExitCode !== exitCode || s.OOMKilled !== false || s.Error !== '') {
      throw new Error(`Baseline pytest: expected clean ${status} state.`);
    }
  }
  signal?.throwIfAborted();
  const result = await withBaselineCleanup(async () => {
    const createArgs = [`--name=${name}`, `--label=${ownerLabel}=${owner}`,
      `--tmpfs=${scratch}:${scratchOptions}`, `--env=TMPDIR=${scratch}`, ...plan.create.slice(1)];
    const create = await lifetime.dispatch(() => execBaselineDocker('create', createArgs, { timeoutMs: 30_000, signal }), signal);
    if (create.aborted) signal?.throwIfAborted();
    requireOk(create, 'create');
    const output = create.stdout.bytes.toString('utf8');
    if (!output.endsWith('\n') || !fullId(output.slice(0, -1))) throw new Error('Baseline pytest: invalid create ID.');
    containerId = output.slice(0, -1);
    const before = await inspect('container', containerId, signal);
    state(before, 'created');
    verifiedId = containerId;
    const c = config(before), h = record(before.HostConfig), tmpfs = record(h?.Tmpfs), mounts = before.Mounts;
    const entry = plan.create.find(arg => arg.startsWith('--entrypoint='))?.slice('--entrypoint='.length);
    const cmd = plan.create.slice(plan.create.indexOf(imageId) + 1);
    if (!c || !h || c.User !== '65534:65534' || c.WorkingDir !== '/work' || c.OpenStdin !== true || c.Tty !== false ||
        !entry || !matches(c.Entrypoint, [entry]) || !matches(c.Cmd, cmd) || before.Path !== entry || !matches(before.Args, cmd) ||
        h.ReadonlyRootfs !== true || h.NetworkMode !== 'none' || h.Privileged !== false || h.IpcMode !== 'none' ||
        h.PidMode !== '' || h.UTSMode !== '' || h.AutoRemove !== false || !matches(h.CapDrop, ['ALL']) || !noList(h.CapAdd) ||
        !matches(h.SecurityOpt, ['no-new-privileges']) || h.NanoCpus !== 2_000_000_000 ||
        h.Memory !== 256 * 1024 * 1024 || h.MemorySwap !== h.Memory || h.PidsLimit !== 64 ||
        ![h.Binds, h.Mounts, h.VolumesFrom, h.Devices, h.DeviceRequests, h.DeviceCgroupRules].every(noList) ||
        !tmpfs || Object.keys(tmpfs).length !== 1 || tmpfs[scratch] !== scratchOptions || !Array.isArray(mounts) ||
        mounts.length > 1 || mounts.some(m => record(m)?.Type !== 'tmpfs' || record(m)?.Destination !== scratch || record(m)?.Source !== '')) {
      throw new Error('Baseline pytest: container isolation or command mismatch.');
    }
    const run = await execBaselineDocker('start', ['-a', '-i', containerId], { timeoutMs: attachTimeoutMs, signal,
      stdin: Buffer.from(plan.stdin), stdoutLimitBytes: plan.logLimit, stderrLimitBytes: plan.logLimit });
    const testFailure = mode.kind === 'candidate' && run.exitCode === 1 && run.exitSignal === null && !run.error && !run.timedOut && !run.aborted;
    if (!testFailure) requireOk(run, 'start');
    const exitCode = testFailure ? 1 : 0;
    state(await inspect('container', containerId, signal), 'exited', exitCode);
    const capture = ({ bytes, truncated }: typeof run.stdout) => ({ text: bytes.toString('utf8'), truncated });
    const stdout = capture(run.stdout);
    const counts = readPytestCounts({ exitCode, oom: false, timedOut: run.timedOut, aborted: run.aborted,
      stdout, stderr: capture(run.stderr) });
    if (!counts) throw new Error('Baseline pytest: invalid test evidence.');
    return { ...counts, containerId, imageId };
  }, () => lifetime.cleanup(verifiedId), 'Baseline pytest: run and cleanup failed.');
  signal?.throwIfAborted();
  return result;
}
