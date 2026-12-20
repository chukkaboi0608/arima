import { randomBytes } from 'node:crypto';
import { baselinePins, upstreamBaselineSha, type BaselineSha } from '../contracts/baseline-pins.js';
import { captureBaselineWheels } from '../local/baseline-wheels.js';
import { buildInstallBootstrapArchive, buildSnapshotArchive, buildWheelArchive } from '../local/snapshot-archive.js';
import { captureApprovedSnapshot, captureProfileSnapshot, type CapturedSnapshot } from '../local/snapshot-baseline.js';
import { profileTreeLabel, type InvestigationTargetProfile } from '../targets/investigation-profiles.js';
import {
  execBaselineDocker, type BaselineDockerCommand, type BaselineDockerExecOptions,
  type BaselineDockerExecResult,
} from './baseline-docker-exec.js';
import {
  BASELINE_PYTHON_IMAGE, buildBaselineInstallPlan, validateBaselineInstallEvidence,
} from './baseline-install.js';
import { baselineLifetime, type BaselineJournalBinding } from './baseline-lifetime.js';

const operationTimeoutMs = 30_000;
const inspectOutputLimit = 256 * 1024;
const containerIdPattern = /^[0-9a-f]{64}(?![\s\S])/;
const imageIdPattern = /^sha256:[0-9a-f]{64}(?![\s\S])/;
const labelPrefix = 'arima.baseline.';

type InspectObject = Record<string, unknown>;

export interface BaselineImage {
  readonly sourceTreeDigest: string;
  readonly sourceArchiveSha256: string;
  readonly wheelManifestDigest: string;
  readonly wheelArchiveSha256: string;
  readonly installed: { readonly files: number; readonly sha256: string };
  readonly baseImageId: string;
  readonly imageTag: string;
  readonly imageId: string;
  /** Removes only this build's tag after rechecking ownership and full image ID. Safe to retry. */
  cleanup(): Promise<void>;
}

function object(value: unknown): InspectObject | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as InspectObject : undefined;
}

function id(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && pattern.test(value);
}

function reject(reason: string): never { throw new Error(`Baseline image: ${reason}.`); }

function requireOk(result: BaselineDockerExecResult, step: string): void {
  if (!result.ok) reject(`${step} ${result.timedOut ? 'timed out' : result.aborted ? 'aborted' : 'failed'}`);
}

function isMissing(result: BaselineDockerExecResult, type: 'image' | 'container', ref: string): boolean {
  // Do not treat Docker connection errors, timeouts, malformed output, or generic exit 1 as absence.
  if (result.exitCode !== 1 || result.exitSignal !== null || result.error || result.aborted || result.timedOut ||
      result.stdout.truncated || result.stderr.truncated) return false;
  const stdout = result.stdout.bytes;
  if (stdout.length !== 0 && !(stdout.length === 1 && stdout[0] === 0x0a)) return false;
  const text = result.stderr.bytes.toString('utf8');
  return text === `Error: No such ${type}: ${ref}\n` || text === `Error: No such object: ${ref}\n` ||
    text === `Error response from daemon: No such ${type}: ${ref}\n`;
}

async function inspect(type: 'image' | 'container', ref: string, signal?: AbortSignal): Promise<InspectObject | undefined> {
  const result = await execBaselineDocker('inspect', [`--type=${type}`, '--format={{json .}}', ref], {
    timeoutMs: operationTimeoutMs, stdoutLimitBytes: inspectOutputLimit, signal,
  });
  signal?.throwIfAborted();
  if (isMissing(result, type, ref)) return;
  requireOk(result, `inspect ${type}`);
  let value: InspectObject | undefined;
  try { value = object(JSON.parse(result.stdout.bytes.toString('utf8'))); } catch { /* fail closed below */ }
  if (!value) throw new Error(`Baseline image: invalid ${type} inspect output.`);
  return value;
}

function noVolumes(config: InspectObject | undefined): boolean {
  if (!config) return false;
  const volumes = object(config.Volumes);
  return config.Volumes == null || (volumes !== undefined && Object.keys(volumes).length === 0);
}

function owns(value: InspectObject, expected: Record<string, string>): boolean {
  const labels = object(object(value.Config)?.Labels);
  return labels !== undefined && Object.entries(expected).every(([key, val]) =>
    Object.hasOwn(labels, key) && labels[key] === val);
}

function installerState(container: InspectObject | undefined, containerId: string, baseImageId: string,
  name: string, labels: Record<string, string>, status: 'created' | 'exited') {
  const state = object(container?.State);
  const host = object(container?.HostConfig);
  if (!container || container.Id !== containerId || container.Name !== `/${name}` ||
      container.Image !== baseImageId || !owns(container, labels) ||
      !Array.isArray(container.Mounts) || container.Mounts.length !== 0 ||
      !noVolumes(object(container.Config)) || host?.ReadonlyRootfs !== false || host.NetworkMode !== 'none' ||
      state?.Status !== status || state.Running !== false || state.Paused !== false ||
      state.Restarting !== false || state.Dead !== false || state.OOMKilled !== false ||
      state.Error !== '' || state.ExitCode !== 0) reject(`installer did not match expected ${status} state`);
  return { exitCode: state.ExitCode, oom: state.OOMKilled };
}

/** Trusted broker only. The staging workspace and local daemon must be operator-controlled.
 * No source code is executed: staging /work follows verified termination of the installer. */
export async function buildBaselineImage(workspace: string, signal?: AbortSignal,
  binding?: BaselineJournalBinding, sha: BaselineSha = upstreamBaselineSha): Promise<BaselineImage> {
  signal?.throwIfAborted();
  const source = captureApprovedSnapshot(workspace, sha);
  const sourceArchive = buildSnapshotArchive(source);
  if (sourceArchive.sha256 !== baselinePins[sha].archiveSha256) reject('source archive digest mismatch');
  return stageTestImage(workspace, source.treeDigest, sourceArchive, signal, binding);
}

/** Trusted broker only: stages the registered investigation profile's verified snapshot (digest-pinned tree and archive)
 * with the unchanged pinned wheelhouse and installer. */
export async function buildProfileImage(workspace: string, profile: InvestigationTargetProfile, signal?: AbortSignal,
  binding?: BaselineJournalBinding): Promise<BaselineImage> {
  signal?.throwIfAborted();
  const source = captureProfileSnapshot(workspace, profile);
  const sourceArchive = buildSnapshotArchive(source);
  if (sourceArchive.sha256 !== profile.archiveSha256) reject('source archive digest mismatch');
  return stageTestImage(workspace, profileTreeLabel(profile), sourceArchive, signal, binding);
}

/** Takes a frozen candidate whose manifest was independently checked by the
 * caller. Candidate data is copied only after the offline installer has stopped. */
export async function buildCandidateTestImage(workspace: string, source: CapturedSnapshot, signal: AbortSignal,
  binding: BaselineJournalBinding): Promise<BaselineImage> {
  signal.throwIfAborted();
  if (!/^[a-f0-9]{64}(?![\s\S])/.test(source.treeDigest)) reject('candidate manifest digest is invalid');
  return stageTestImage(workspace, `m2:${source.treeDigest}`, buildSnapshotArchive(source), signal, binding);
}

async function stageTestImage(workspace: string, sourceTreeDigest: string, sourceArchive: ReturnType<typeof buildSnapshotArchive>,
  signal?: AbortSignal, binding?: BaselineJournalBinding): Promise<BaselineImage> {
  const wheels = captureBaselineWheels(workspace);
  const wheelArchive = buildWheelArchive(wheels);
  const digests = {
    sourceTreeDigest, sourceArchiveSha256: sourceArchive.sha256,
    wheelManifestDigest: wheels.manifestDigest, wheelArchiveSha256: wheelArchive.sha256,
  };
  signal?.throwIfAborted();

  const base = await inspect('image', BASELINE_PYTHON_IMAGE, signal);
  if (!id(base?.Id, imageIdPattern) || !noVolumes(object(base.Config))) {
    throw new Error('Baseline image: pinned local base is missing, invalid, or declares volumes.');
  }
  const baseImageId = base.Id;
  const owner = randomBytes(16).toString('hex');
  const name = `arima-baseline-installer-${owner}`;
  // The Docker executor only permits image removal for this exact owned-tag namespace.
  const tag = `arima-baseline:${owner}`;
  const labels = {
    [`${labelPrefix}owner`]: owner,
    [`${labelPrefix}base-ref`]: BASELINE_PYTHON_IMAGE,
    [`${labelPrefix}base-image`]: baseImageId,
    [`${labelPrefix}source-tree`]: digests.sourceTreeDigest,
    [`${labelPrefix}source-archive`]: digests.sourceArchiveSha256,
    [`${labelPrefix}wheel-manifest`]: digests.wheelManifestDigest,
    [`${labelPrefix}wheel-archive`]: digests.wheelArchiveSha256,
  };
  const plan = buildBaselineInstallPlan();
  const ownership = { owner, baseImageId, ...digests };
  const installerLifetime = baselineLifetime({ kind: 'installer', ...ownership }, execBaselineDocker, binding);
  const imageLifetime = baselineLifetime({ kind: 'image', ...ownership }, execBaselineDocker, binding);
  let verifiedInstallerId: string | undefined;
  let result: BaselineImage | undefined;
  const errors: unknown[] = [];

  async function run(command: BaselineDockerCommand, args: string[], options?: Partial<BaselineDockerExecOptions>) {
    const output = await execBaselineDocker(command, args, { timeoutMs: operationTimeoutMs, signal, ...options });
    signal?.throwIfAborted();
    requireOk(output, command);
    return output;
  }
  function ownedCandidate(value: InspectObject | undefined): value is InspectObject & { Id: string; RepoTags: string[] } {
    return !!value && id(value.Id, imageIdPattern) && value.Id !== baseImageId && owns(value, labels) &&
      Array.isArray(value.RepoTags) && value.RepoTags.every(t => typeof t === 'string') && value.RepoTags.includes(tag);
  }
  try {
    if (await inspect('image', tag, signal)) reject('image tag collision');
    const createArgs = ['--name', name,
      ...Object.entries(labels).map(([key, value]) => `--label=${key}=${value}`), ...plan.create.slice(1)];
    const created = await installerLifetime.dispatch(() => execBaselineDocker('create', createArgs,
      { timeoutMs: operationTimeoutMs, signal }), signal);
    signal?.throwIfAborted();
    requireOk(created, 'create');
    const text = created.stdout.bytes.toString('utf8');
    const createdId = text.slice(0, -1);
    if (!text.endsWith('\n') || !id(createdId, containerIdPattern)) reject('invalid create ID');
    const verify = async (status: 'created' | 'exited') => installerState(
      await inspect('container', createdId, signal), createdId, baseImageId, name, labels, status);
    await verify('created');
    verifiedInstallerId = createdId;
    await run('cp', ['--archive', '-', `${createdId}:/`], { stdin: buildInstallBootstrapArchive() });
    await run('cp', ['-', `${createdId}:/`], { stdin: wheelArchive.buffer });
    await verify('created');
    const install = await run('start', ['--attach', createdId], {
      timeoutMs: plan.timeoutMs, stdoutLimitBytes: plan.logLimit, stderrLimitBytes: plan.logLimit,
    });
    const state = await verify('exited');
    const capture = ({ bytes, truncated }: BaselineDockerExecResult['stdout']) => ({ text: bytes.toString('utf8'), truncated });
    const stdout = capture(install.stdout);
    if (!validateBaselineInstallEvidence({ ...state, timedOut: install.timedOut, stdout, stderr: capture(install.stderr) })) {
      reject('invalid installer evidence');
    }
    const installed = Object.freeze(JSON.parse(stdout.text) as BaselineImage['installed']);
    await run('cp', ['-', `${createdId}:/`], { stdin: sourceArchive.buffer });
    await verify('exited');
    // CLI stdout is not image identity.
    const committed = await imageLifetime.dispatch(() => execBaselineDocker('commit', ['--pause=false', createdId, tag],
      { timeoutMs: operationTimeoutMs, signal }), signal);
    signal?.throwIfAborted();
    requireOk(committed, 'commit');
    const image = await inspect('image', tag, signal);
    if (!ownedCandidate(image) || image.RepoTags.length !== 1 || !noVolumes(object(image.Config))) {
      reject('candidate image identity or provenance mismatch');
    }
    const imageId = image.Id;
    result = Object.freeze({ ...digests, installed, baseImageId, imageId, imageTag: tag,
      cleanup: () => imageLifetime.cleanup(imageId) });
  } catch (error) { errors.push(error); }

  // Cleanup does not inherit caller cancellation. Keep installer-before-image ordering.
  try { await installerLifetime.cleanup(verifiedInstallerId); } catch (error) { errors.push(error); }
  if (signal?.aborted && !errors.length) errors.push(signal.reason);
  if (errors.length) {
    try { await imageLifetime.cleanup(result?.imageId); } catch (error) { errors.push(error); }
    throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'Baseline image preparation and cleanup failed.');
  }
  return result!;
}
