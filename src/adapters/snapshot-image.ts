import { createHash, randomUUID } from 'node:crypto';
import { buildSnapshotArchive } from '../local/snapshot-archive.js';
import { APPROVED_BASELINE_TREE, captureApprovedSnapshot } from '../local/snapshot-baseline.js';

const baseDigest = 'sha256:2ca02f32b4d9d893863367ce07ec1972819f476dd38d8612f2a9cb6a41cbb727';
const baseImage = `python@${baseDigest}` as const;
const ownerKey = 'nemesis.snapshot.owner';
const baseKey = 'nemesis.snapshot.base';
const treeKey = 'nemesis.snapshot.tree';
const archiveKey = 'nemesis.snapshot.archive';
type ImageId = `sha256:${string}`;
type ProbeTag = `nemesis-snapshot-${string}:probe`;

type Create = readonly ['create', '--pull=never', '--network=none', '--name', string,
  '--label', `${typeof ownerKey}=${string}`, '--label', `${typeof baseKey}=${typeof baseDigest}`,
  '--label', `${typeof treeKey}=${string}`, '--label', `${typeof archiveKey}=${string}`, typeof baseImage];
type Inspect = readonly ['inspect', '--type=image', '--format={{json .}}', typeof baseImage | ProbeTag] |
  readonly ['inspect', '--type=container', '--format={{json .}}', string];

/** Trusted local Docker only. Reject failures and cancellation. Create returns a single ID token;
 * inspect returns one complete JSON object. Do not expose staging resources to other actors.
 * The caller owns cleanup, including on failure: track the exact resources created by the runner
 * and verify their identities before removal. This API cannot start anything. */
export interface SnapshotDockerRunner {
  create(args: Create, signal?: AbortSignal): Promise<string>;
  inspect(args: Inspect, signal?: AbortSignal): Promise<string>;
  /** Stream exactly stdin, resolve only after a successful copy, and return the SHA-256 streamed. */
  copy(args: readonly ['cp', '-', `${string}:/`], stdin: Buffer, signal?: AbortSignal): Promise<string>;
  /** Ensure the exact tag is absent and under exclusive control before committing; reject any
   * collision without overwriting. Resolve only on controlled process success, ignoring stdout. */
  commit(args: readonly ['commit', '--pause=false', string, ProbeTag], signal?: AbortSignal): Promise<void>;
}

export interface ApprovedSnapshotImagePlan {
  readonly baseImageDigest: typeof baseDigest;
  readonly treeDigest: typeof APPROVED_BASELINE_TREE;
  readonly archiveSha256: string;
  readonly imageTag: ProbeTag;
  readonly imageId: ImageId;
}

function reject(reason: string): never {
  throw new Error(`Snapshot image rejected: ${reason}.`);
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) reject('malformed inspect');
  return value as Record<string, unknown>;
}

function parseInspect(text: string) {
  let value: unknown;
  try { value = JSON.parse(text); } catch { reject('malformed inspect'); }
  return record(value);
}

function imageId(value: unknown): ImageId {
  if (typeof value !== 'string' || !/^sha256:[0-9a-f]{64}(?![\s\S])/.test(value)) reject('invalid image ID');
  return value as ImageId;
}

/** Prepare and inspect an image from the pinned baseline. No runtime container or host bind is planned. */
export async function prepareSnapshotImage(workspace: string, runner: SnapshotDockerRunner,
  signal?: AbortSignal): Promise<ApprovedSnapshotImagePlan> {
  signal?.throwIfAborted();
  const snapshot = captureApprovedSnapshot(workspace);
  if (snapshot.treeDigest !== APPROVED_BASELINE_TREE) reject('wrong tree digest');
  const archive = buildSnapshotArchive(snapshot);
  const owner = randomUUID();
  const name = `nemesis-snapshot-${owner}` as const;
  const imageTag: ProbeTag = `${name}:probe`;
  const labels = {
    [ownerKey]: owner, [baseKey]: baseDigest, [treeKey]: snapshot.treeDigest, [archiveKey]: archive.sha256,
  };

  async function step<T>(run: () => Promise<T>): Promise<T> {
    signal?.throwIfAborted();
    const result = await run();
    signal?.throwIfAborted();
    return result;
  }

  function verifyConfig(config: Record<string, unknown>): void {
    const actual = record(config.Labels);
    for (const [key, value] of Object.entries(labels)) {
      if (!Object.hasOwn(actual, key) || actual[key] !== value) reject('ownership or provenance mismatch');
    }
    if (config.Volumes != null && Object.keys(record(config.Volumes)).length !== 0) reject('unexpected volumes');
  }

  const base = parseInspect(await step(() => runner.inspect(['inspect', '--type=image', '--format={{json .}}', baseImage], signal)));
  const baseId = imageId(base.Id);
  const digests = base.RepoDigests;
  if (!Array.isArray(digests) || !digests.every(digest => typeof digest === 'string') ||
      !digests.some(digest => [baseImage, `docker.io/library/${baseImage}`, `library/${baseImage}`].includes(digest))) {
    reject('pinned base digest missing');
  }

  const id = await step(() => runner.create(['create', '--pull=never', '--network=none', '--name', name,
    '--label', `${ownerKey}=${owner}`, '--label', `${baseKey}=${baseDigest}`,
    '--label', `${treeKey}=${snapshot.treeDigest}`, '--label', `${archiveKey}=${archive.sha256}`, baseImage], signal));
  if (typeof id !== 'string' || !/^[0-9a-f]{64}(?![\s\S])/.test(id)) reject('invalid container ID');

  async function verifyStaging() {
    const info = parseInspect(await step(() => runner.inspect(['inspect', '--type=container', '--format={{json .}}', id], signal)));
    const state = record(info.State);
    if (info.Id !== id || info.Name !== `/${name}` || info.Image !== baseId ||
        state.Status !== 'created' || state.Running !== false || !Array.isArray(info.Mounts) || info.Mounts.length !== 0) {
      reject('staging container identity, state or mounts mismatch');
    }
    verifyConfig(record(info.Config));
  }

  function verifyArchive() {
    if (createHash('sha256').update(archive.buffer).digest('hex') !== archive.sha256) reject('archive digest mismatch');
  }

  await verifyStaging();
  verifyArchive();
  const streamed = await step(() => runner.copy(['cp', '-', `${id}:/`], archive.buffer, signal));
  verifyArchive();
  if (streamed !== archive.sha256) reject('streamed archive digest mismatch');
  await verifyStaging();
  await step(() => runner.commit(['commit', '--pause=false', id, imageTag], signal));
  const result = parseInspect(await step(() => runner.inspect(['inspect', '--type=image', '--format={{json .}}', imageTag], signal)));
  const candidate = imageId(result.Id);
  if (candidate === baseId) reject('probe tag points to the base image');
  const tags = result.RepoTags;
  if (!Array.isArray(tags) || !tags.every(tag => typeof tag === 'string') || !tags.includes(imageTag)) {
    reject('probe tag missing or invalid');
  }
  verifyConfig(record(result.Config));
  signal?.throwIfAborted();
  return Object.freeze({ baseImageDigest: baseDigest, treeDigest: APPROVED_BASELINE_TREE,
    archiveSha256: archive.sha256, imageTag, imageId: candidate });
}
