import { APPROVED_BASELINE_TREE } from '../local/snapshot-baseline.js';
import {
  execBaselineDocker, type BaselineDockerCommand, type BaselineDockerExecOptions,
  type BaselineDockerExecResult,
} from './baseline-docker-exec.js';
import { BASELINE_PYTHON_IMAGE } from './baseline-install.js';

const ownerPattern = /^[a-f0-9]{32}(?![\s\S])/;
const digestPattern = /^[a-f0-9]{64}(?![\s\S])/;
const imageIdPattern = /^sha256:[a-f0-9]{64}(?![\s\S])/;
const timeoutMs = 30_000;
const inspectLimit = 256 * 1024;
const logLimit = 64 * 1024;

type JsonObject = Record<string, unknown>;
type InspectType = 'container' | 'image';

type StageProvenance = {
  readonly baseImageId: string;
  readonly sourceTreeDigest: string;
  readonly sourceArchiveSha256: string;
  readonly wheelManifestDigest: string;
  readonly wheelArchiveSha256: string;
};

/** Persist before dispatch; the Docker lookup key is derived, never supplied as argv. */
export type BaselineOwnershipDescriptor = StageProvenance & { readonly owner: string } & (
  { readonly kind: 'installer' | 'image' } |
  { readonly kind: 'pytest'; readonly imageId: string }
);

export type BaselineOwnershipTransport = (command: BaselineDockerCommand, args: readonly string[],
  options: BaselineDockerExecOptions) => Promise<BaselineDockerExecResult>;

export interface BaselineOwnershipCleanupOptions {
  /** Independently verified resource ID, not a name, short ID, or unverified CLI output. */
  readonly verifiedId?: string;
  /** Independently established before this call: no pending dispatch can still create this resource.
   * CLI cancellation, timeout and restart do not establish this. */
  readonly quiescent?: boolean;
  /** Exclusive restart broker only: a fully verified match proves the unique,
   * durable one-shot dispatch landed. This conveys no evidence on an initial miss. */
  readonly oneShotRecovery?: boolean;
  readonly transport?: BaselineOwnershipTransport;
}

/** Without quiescence, even verified disappearance is only a point-in-time observation. */
export type BaselineOwnershipCleanupResult =
  | { readonly status: 'unresolved' | 'absent' }
  | { readonly status: 'removed'; readonly id: string };

function object(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined;
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && pattern.test(value);
}

function reject(reason: string): never {
  throw new Error(`Baseline ownership: ${reason}.`);
}

const provenance = {
  baseImageId: 'base-image',
  sourceTreeDigest: 'source-tree',
  sourceArchiveSha256: 'source-archive',
  wheelManifestDigest: 'wheel-manifest',
  wheelArchiveSha256: 'wheel-archive',
} as const;

export function validateBaselineOwnershipDescriptor(value: unknown): BaselineOwnershipDescriptor {
  const input = object(value);
  if (!input || ![Object.prototype, null].includes(Object.getPrototypeOf(input))) reject('invalid descriptor');
  const keys = Reflect.ownKeys(input);
  if (keys.length !== 7 && keys.length !== 8) reject('invalid descriptor');
  const fields: JsonObject = Object.create(null);
  for (const key of keys) {
    const field = Object.getOwnPropertyDescriptor(input, key);
    if (typeof key !== 'string' || !field?.enumerable || !Object.hasOwn(field, 'value')) reject('invalid descriptor');
    fields[key] = field.value;
  }
  const required = ['kind', 'owner', ...Object.keys(provenance)];
  if (fields.kind === 'pytest') required.push('imageId');
  if (keys.length !== required.length || !required.every(key => Object.hasOwn(fields, key)) ||
      (fields.kind !== 'installer' && fields.kind !== 'pytest' && fields.kind !== 'image') ||
      !matches(fields.owner, ownerPattern) || !matches(fields.baseImageId, imageIdPattern) ||
      fields.sourceTreeDigest !== APPROVED_BASELINE_TREE || !matches(fields.sourceArchiveSha256, digestPattern) ||
      !matches(fields.wheelManifestDigest, digestPattern) || !matches(fields.wheelArchiveSha256, digestPattern) ||
      (fields.kind === 'pytest' && (!matches(fields.imageId, imageIdPattern) || fields.imageId === fields.baseImageId))) {
    reject('invalid descriptor');
  }
  return Object.freeze(fields) as unknown as BaselineOwnershipDescriptor;
}

function intact(result: BaselineDockerExecResult, stdoutLimit: number): boolean {
  return result.exitSignal === null && result.error === undefined && result.aborted === false && result.timedOut === false &&
    result.stdout.truncated === false && result.stderr.truncated === false &&
    result.stdout.bytes.length <= stdoutLimit && result.stderr.bytes.length <= logLimit;
}

function missing(result: BaselineDockerExecResult, type: InspectType, ref: string): boolean {
  // Formatted inspect can emit one LF even when it found nothing. Compare bytes, not trimmed text.
  const out = result.stdout.bytes;
  return result.ok === false && result.exitCode === 1 && (out.length === 0 || (out.length === 1 && out[0] === 0x0a)) &&
    [`Error: No such ${type}: ${ref}\n`, `Error: No such object: ${ref}\n`,
      `Error response from daemon: No such ${type}: ${ref}\n`]
      .some(line => result.stderr.bytes.equals(Buffer.from(line)));
}

function cleanExit(result: BaselineDockerExecResult): boolean {
  return result.ok === true && result.exitCode === 0 && result.stderr.bytes.length === 0;
}

function parseInspect(bytes: Buffer): JsonObject {
  let parsed: JsonObject | undefined;
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    parsed = object(JSON.parse(text));
    // JSON.parse silently takes the last duplicate key. Docker emits unique keys;
    // reject conflicting identity or label records rather than choosing one value.
    const scopes: (Set<string> | undefined)[] = [];
    const colon = /[\t\n\r ]*:/y;
    for (const token of text.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\]]/g)) {
      const part = token[0];
      if (part === '{') scopes.push(new Set());
      else if (part === '[') scopes.push(undefined);
      else if (part === '}' || part === ']') scopes.pop();
      else {
        colon.lastIndex = token.index + part.length;
        if (!colon.test(text)) continue;
        const scope = scopes.at(-1)!;
        const key: string = JSON.parse(part);
        if (scope.has(key)) reject('duplicate inspect key');
        scope.add(key);
      }
    }
  } catch { reject('invalid or ambiguous inspect output'); }
  return parsed ?? reject('invalid or ambiguous inspect output');
}

/** Trusted broker only: pass the ledger-verified descriptor, never worker data.
 * Caller must serialize cleanup with all writers of this name/tag on the trusted
 * daemon for the entire call, including keeping the pinned base reference intact
 * during image removal. Docker has no atomic inspect-and-remove by tag. Reserve
 * the owner for this intent; never reuse it while an earlier dispatch may land.
 * No operation is replayed, and cleanup does not inherit cancellation of dispatch.
 */
export async function cleanupBaselineOwnership(value: unknown, options: BaselineOwnershipCleanupOptions = {}):
Promise<BaselineOwnershipCleanupResult> {
  const expected = validateBaselineOwnershipDescriptor(value);
  const { kind, owner, baseImageId } = expected;
  const type = kind === 'image' ? 'image' : 'container';
  const ref = kind === 'image' ? `arima-baseline:${owner}` : `arima-baseline-${kind}-${owner}`;
  const idPattern = type === 'image' ? imageIdPattern : digestPattern;
  const { verifiedId, quiescent = false, oneShotRecovery = false, transport = execBaselineDocker } = options;
  if ((verifiedId !== undefined && (!matches(verifiedId, idPattern) || verifiedId === baseImageId)) ||
      typeof quiescent !== 'boolean' || typeof oneShotRecovery !== 'boolean' || typeof transport !== 'function') {
    reject('invalid cleanup options');
  }

  const expectedLabels = Object.entries(provenance).map(([key, label]) =>
    [`arima.baseline.${label}`, expected[key as keyof StageProvenance]] as const);
  const ownerLabel = kind === 'pytest' ? 'arima.baseline.pytest-owner' : 'arima.baseline.owner';

  async function inspect(lookupType: InspectType, lookup: string): Promise<JsonObject | undefined> {
    const result = await transport('inspect', [`--type=${lookupType}`, '--format={{json .}}', lookup], {
      timeoutMs, stdoutLimitBytes: inspectLimit, stderrLimitBytes: logLimit,
    });
    if (!intact(result, inspectLimit)) reject('incomplete inspect');
    if (missing(result, lookupType, lookup)) return undefined;
    if (!cleanExit(result)) reject('inspect failed');
    return parseInspect(result.stdout.bytes);
  }

  const found = await inspect(type, ref);
  if (!found) {
    // A known container may have been renamed; name absence alone does not prove its disappearance.
    if (type === 'container' && verifiedId !== undefined && await inspect(type, verifiedId)) {
      reject('container still present under verified ID');
    }
    return { status: quiescent ? 'absent' : 'unresolved' };
  }
  const { Id: id } = found;
  const labels = object(object(found.Config)?.Labels);
  // Match ownership labels byte-for-byte; unrelated inherited image labels are allowed.
  if (!matches(id, idPattern) || (verifiedId !== undefined && id !== verifiedId) ||
      !labels || !Object.hasOwn(labels, ownerLabel) || labels[ownerLabel] !== owner ||
      !expectedLabels.every(([label, val]) => Object.hasOwn(labels, label) && labels[label] === val) ||
      (kind !== 'pytest' && (!Object.hasOwn(labels, 'arima.baseline.base-ref') ||
        labels['arima.baseline.base-ref'] !== BASELINE_PYTHON_IMAGE))) {
    reject('resource ownership or provenance mismatch');
  }

  if (kind === 'image') {
    const { RepoTags: tags, RepoDigests: digests } = found;
    // Docker 29 can report the locally committed image's own digest alias.
    // Removing the last tag can also untag digest aliases, so allow no others.
    if (id === baseImageId || !Array.isArray(tags) || tags.length !== 1 || tags[0] !== ref ||
        !(digests == null || (Array.isArray(digests) &&
          (digests.length === 0 || (digests.length === 1 && digests[0] === `arima-baseline@${id}`))))) {
      reject('image identity or tag mismatch');
    }
    // Docker's restricted image rm argv uses default parent pruning. Verify that
    // the base still has its pinned reference so Docker cannot prune it as unreferenced.
    if ((await inspect('image', BASELINE_PYTHON_IMAGE))?.Id !== baseImageId) reject('pinned base image not verified');
  } else if (found.Name !== `/${ref}` || found.Image !== (kind === 'pytest' ? expected.imageId : baseImageId)) {
    reject('container name or image mismatch');
  }

  const removed = await transport(type === 'image' ? 'image' : 'rm',
    type === 'image' ? ['rm', ref] : ['--force', id], { timeoutMs, stdoutLimitBytes: logLimit, stderrLimitBytes: logLimit });
  if (!intact(removed, logLimit) || !cleanExit(removed)) reject('remove failed');
  // Verify the exact container ID and its owned name; for images the removal
  // target is the tag, not the image ID, layers, or any other reference.
  if ((type === 'container' && await inspect(type, id)) || await inspect(type, ref)) {
    reject('absence not verified after remove');
  }
  return quiescent || oneShotRecovery ? { status: 'removed', id } : { status: 'unresolved' };
}
