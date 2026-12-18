import { randomBytes } from 'node:crypto';
import { captureBaselineWheels } from '../local/baseline-wheels.js';
import { buildInstallBootstrapArchive, buildSnapshotArchive, buildWheelArchive } from '../local/snapshot-archive.js';
import { captureApprovedSnapshot } from '../local/snapshot-baseline.js';
import {
  execBaselineDocker, type BaselineDockerCommand, type BaselineDockerExecOptions,
  type BaselineDockerExecResult,
} from './baseline-docker-exec.js';
import {
  BASELINE_PYTHON_IMAGE, buildBaselineInstallPlan, validateBaselineInstallEvidence,
} from './baseline-install.js';

const operationTimeoutMs = 30_000;
const inspectOutputLimit = 256 * 1024;
const containerIdPattern = /^[0-9a-f]{64}(?![\s\S])/;
const imageIdPattern = /^sha256:[0-9a-f]{64}(?![\s\S])/;
const labelPrefix = 'arima.baseline.';
// Independently pinned SHA-256 of the deterministic USTAR bytes sent to Docker.
const APPROVED_SOURCE_ARCHIVE_SHA256 = '03273cd479209ed91ea90231af1e198b290ff9aea66edcfa3cb7392fcf0ba514';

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
export async function buildBaselineImage(workspace: string, signal?: AbortSignal): Promise<BaselineImage> {
  signal?.throwIfAborted();
  const wheels = captureBaselineWheels(workspace);
  const wheelArchive = buildWheelArchive(wheels);
  const source = captureApprovedSnapshot(workspace);
  const sourceArchive = buildSnapshotArchive(source);
  if (sourceArchive.sha256 !== APPROVED_SOURCE_ARCHIVE_SHA256) reject('source archive digest mismatch');
  const digests = {
    sourceTreeDigest: source.treeDigest, sourceArchiveSha256: sourceArchive.sha256,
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
  const ownerLabels = { [`${labelPrefix}owner`]: owner };
  let containerId: string | undefined;
  let createAttempted = false, commitAttempted = false;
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
  async function removeImage(expectedId?: string) {
    const image = await inspect('image', tag);
    if (!image) return;
    if (!ownedCandidate(image) || (expectedId !== undefined && image.Id !== expectedId)) reject('image ownership not proven');
    requireOk(await execBaselineDocker('image', ['rm', tag], { timeoutMs: operationTimeoutMs }), 'remove image');
  }

  try {
    if (await inspect('image', tag, signal)) reject('image tag collision');
    createAttempted = true;
    const created = await run('create', ['--name', name,
      ...Object.entries(labels).map(([key, value]) => `--label=${key}=${value}`), ...plan.create.slice(1)]);
    const text = created.stdout.bytes.toString('utf8');
    const createdId = text.slice(0, -1);
    if (!text.endsWith('\n') || !id(createdId, containerIdPattern)) reject('invalid create ID');
    containerId = createdId;
    const verify = async (status: 'created' | 'exited') => installerState(
      await inspect('container', createdId, signal), createdId, baseImageId, name, labels, status);
    await verify('created');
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
    commitAttempted = true;
    await run('commit', ['--pause=false', createdId, tag]); // CLI stdout is not image identity.
    const image = await inspect('image', tag, signal);
    if (!ownedCandidate(image) || image.RepoTags.length !== 1 || !noVolumes(object(image.Config))) {
      reject('candidate image identity or provenance mismatch');
    }
    const imageId = image.Id;
    result = Object.freeze({ ...digests, installed, baseImageId, imageId, imageTag: tag, cleanup: () => removeImage(imageId) });
  } catch (error) { errors.push(error); }

  // Do not propagate caller cancellation into reconciliation. Create may have reached the daemon
  // without producing a valid CLI result, in which case the unique name is the lookup key only.
  if (createAttempted) try {
    const staging = await inspect('container', containerId ?? name);
    if (staging) {
      if (!id(staging.Id, containerIdPattern) || (containerId !== undefined && staging.Id !== containerId) ||
          staging.Name !== `/${name}` || !owns(staging, ownerLabels)) reject('staging ownership not proven');
      requireOk(await execBaselineDocker('rm', ['--force', staging.Id], { timeoutMs: operationTimeoutMs }), 'remove staging');
    }
  } catch (error) { errors.push(error); }
  if (signal?.aborted && !errors.length) errors.push(signal.reason);
  if (errors.length) {
    if (commitAttempted) try { await removeImage(result?.imageId); } catch (error) { errors.push(error); }
    throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'Baseline image preparation and cleanup failed.');
  }
  return result!;
}
