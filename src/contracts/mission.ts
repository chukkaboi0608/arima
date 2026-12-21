import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readlinkSync, readSync } from 'node:fs';
import { basename, dirname } from 'node:path/posix';
import { absoluteLocalPath, fdPath, READ_LOCAL, withDirectory } from '../local/files.js';
import { baselinePins, isBaselineSha, scannerBaselineSha, type BaselineSha } from './baseline-pins.js';

const MAX_BYTES = 64 * 1024;

export interface MissionConfig {
  readonly schemaVersion: 1;
  readonly repository: typeof baselinePins[BaselineSha]['repository'];
  readonly baselineSha: BaselineSha;
  readonly targetRoot: string;
  readonly publicContractPaths: readonly string[];
  readonly allowedPaths: readonly string[];
  readonly testProfile: 'pytest';
  readonly deadlineUtc: string;
  readonly requestLimit: number;
  readonly concurrency: number;
  readonly paidInr: 0;
  readonly publish: false;
  readonly sonarRegion: 'US';
  readonly sonarProjectKey: string;
  readonly sonarOrganization: string;
  /** Defaults to private so mission content cannot be routed to a public API accidentally. */
  readonly dataClassification?: 'private' | 'public' | 'synthetic';
  readonly inference?: Partial<RuntimeInferenceConfig>;
  /** Base-only attestation from the authenticated operator scanner workflow. */
  readonly verifiedBaseScan?: VerifiedBaseScan;
  /** Opts into read-only Night Watch for pytransitions/transitions; this is a concrete upstream repo, never a URL. */
  readonly nightWatch?: NightWatchConfig;
}

export interface NightWatchConfig {
  /** Branch/ref in the pinned upstream pytransitions/transitions repository. */
  readonly upstreamBranch?: string;
  /** Branch in the already-pinned scanner project; never selects a project or baseline. */
  readonly sonarBranch?: string;
  readonly intervalMinutes?: number;
}

export interface VerifiedBaseScan {
  readonly runId: number;
  readonly jobId: number;
  readonly branch: 'm1-baseline';
  readonly status: 'OK';
  readonly analysisId: string;
  readonly taskId: string;
}

export interface RuntimeInferenceConfig {
  readonly providerProfile: string;
  readonly baseModel: string;
  readonly requestsPerMinute: number;
  readonly tokensPerMinute: number;
  readonly requestsPerDay: number;
}

export const DEFAULT_RUNTIME_INFERENCE: RuntimeInferenceConfig = Object.freeze({
  providerProfile: 'google', baseModel: 'gemini-3.5-flash-lite',
  requestsPerMinute: 15, tokensPerMinute: 250_000, requestsPerDay: 500,
});

const CONFIG_KEYS = [
  'schemaVersion', 'repository', 'baselineSha', 'targetRoot', 'publicContractPaths',
  'allowedPaths', 'testProfile', 'deadlineUtc', 'requestLimit', 'concurrency',
  'paidInr', 'publish', 'sonarRegion', 'sonarProjectKey', 'sonarOrganization',
] as const satisfies readonly (keyof MissionConfig)[];
const OPTIONAL_CONFIG_KEYS = ['inference', 'dataClassification', 'verifiedBaseScan', 'nightWatch'] as const satisfies readonly (keyof MissionConfig)[];

function reject(): never {
  throw new Error('Invalid mission preflight.');
}

function exact<T extends string>(bytes: Buffer, keys: readonly T[], optional: readonly string[] = []): Record<T, unknown> & Record<string, unknown> {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const value: unknown = JSON.parse(text);
  const allowed = new Set<string>([...keys, ...optional]);
  if (typeof value !== 'object' || value === null || Array.isArray(value) ||
      !keys.every(key => Object.hasOwn(value, key)) || !Object.keys(value).every(key => allowed.has(key))) reject();
  // Count original key tokens at every depth so escaped duplicate names and
  // keys in overwritten nested objects cannot pass.
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '"') continue;
    while (text[++i] !== '"') if (text[i] === '\\') i++;
    let next = i + 1;
    while (/[ \t\r\n]/.test(text[next] ?? '')) next++;
    if (text[next] === ':') count++;
  }
  function keyCount(item: unknown): number {
    if (Array.isArray(item)) return item.reduce((sum, child) => sum + keyCount(child), 0);
    if (typeof item !== 'object' || item === null) return 0;
    return Object.entries(item).reduce((sum, [, child]) => sum + 1 + keyCount(child), 0);
  }
  if (count !== keyCount(value)) reject();
  return value as Record<T, unknown>;
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && pattern.test(value);
}

function relativePaths(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every((path: unknown) =>
    typeof path === 'string' && path.split('/').every(part =>
      /^[A-Za-z0-9._-]+(?![\s\S])/.test(part) && part !== '.' && part !== '..' &&
      part.toLowerCase() !== '.git' && !part.startsWith('-')));
}

function futureUtc(value: unknown, nowMs: number): value is string {
  if (!matches(value, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z(?![\s\S])/)) return false;
  const ms = Date.parse(value);
  return Number.isFinite(nowMs) && ms > nowMs && ms - nowMs <= 7 * 3_600_000 &&
    new Date(ms).toISOString() === (value.length === 20 ? `${value.slice(0, -1)}.000Z` : value);
}

function positive(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max;
}

function validNightWatch(value: unknown): value is NightWatchConfig {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  const keys = Object.keys(row);
  if (!keys.length || keys.some(key => !['upstreamBranch', 'sonarBranch', 'intervalMinutes'].includes(key))) return false;
  const ref = (v: unknown) => typeof v === 'string' && v.length <= 128 && !v.includes('..') &&
    v.split('/').every(part => /^[A-Za-z0-9_][A-Za-z0-9._-]*(?![\s\S])/u.test(part) &&
      !part.endsWith('.') && !part.endsWith('.lock'));
  return (Object.hasOwn(row, 'upstreamBranch') || Object.hasOwn(row, 'sonarBranch')) &&
    (row.upstreamBranch === undefined || ref(row.upstreamBranch)) &&
    (row.sonarBranch === undefined || row.sonarBranch === 'm1-baseline') &&
    (row.intervalMinutes === undefined || (typeof row.intervalMinutes === 'number' && Number.isInteger(row.intervalMinutes) &&
      row.intervalMinutes >= 5 && row.intervalMinutes <= 60));
}

function validBaseScan(value: unknown): value is VerifiedBaseScan {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return Object.keys(row).length === 6 && positive(row.runId, Number.MAX_SAFE_INTEGER) &&
    positive(row.jobId, Number.MAX_SAFE_INTEGER) && row.branch === 'm1-baseline' && row.status === 'OK' &&
    matches(row.analysisId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?![\s\S])/) &&
    matches(row.taskId, /^[A-Za-z0-9_-]{1,128}(?![\s\S])/);
}

const INFERENCE_KEYS = ['providerProfile', 'baseModel', 'requestsPerMinute', 'tokensPerMinute', 'requestsPerDay'] as const;

function validInference(value: unknown): value is Partial<RuntimeInferenceConfig> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.some(key => !INFERENCE_KEYS.includes(key as typeof INFERENCE_KEYS[number]))) return false;
  if (keys.some(key => record[key] === undefined)) return false;
  const provider = record.providerProfile ?? DEFAULT_RUNTIME_INFERENCE.providerProfile;
  const model = record.baseModel ?? (provider === 'google' ? DEFAULT_RUNTIME_INFERENCE.baseModel : undefined);
  return matches(provider, /^[a-z][a-z0-9_-]{0,63}(?![\s\S])/) &&
    matches(model, /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,199}(?![\s\S])/) &&
    (record.requestsPerMinute === undefined || positive(record.requestsPerMinute, 1_000_000)) &&
    (record.tokensPerMinute === undefined || positive(record.tokensPerMinute, 100_000_000)) &&
    (record.requestsPerDay === undefined || positive(record.requestsPerDay, 10_000_000));
}

/** Resolve operator overrides without changing old serialized mission files. */
export function runtimeInferenceConfig(config: Pick<MissionConfig, 'inference'>): RuntimeInferenceConfig {
  const value = config.inference ?? {};
  if (!validInference(value)) reject();
  const providerProfile = value.providerProfile ?? DEFAULT_RUNTIME_INFERENCE.providerProfile;
  const baseModel = value.baseModel ?? (providerProfile === 'google' ?
    DEFAULT_RUNTIME_INFERENCE.baseModel : undefined);
  if (baseModel === undefined) reject();
  return Object.freeze({
    ...DEFAULT_RUNTIME_INFERENCE, ...value, providerProfile, baseModel,
  });
}

function readBounded(parent: number, path: string, uid?: bigint): Buffer {
  const fd = openSync(`${fdPath(parent)}/${basename(path)}`, READ_LOCAL);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.size > MAX_BYTES ||
        (uid !== undefined && (before.uid !== uid || (before.mode & 0o7777n) !== 0o600n ||
          before.nlink !== 1n))) reject();
    const bytes = Buffer.alloc(MAX_BYTES + 1);
    let size = 0;
    while (size < bytes.length) {
      const n = readSync(fd, bytes, size, bytes.length - size, size);
      if (!n) break;
      size += n;
    }
    const after = fstatSync(fd, { bigint: true });
    if (size > MAX_BYTES || BigInt(size) !== before.size || before.size !== after.size ||
        before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs ||
        readlinkSync(fdPath(fd)) !== path) reject();
    return bytes.subarray(0, size);
  } finally {
    closeSync(fd);
  }
}

/** Validate operator authorization only, preserving the config-only API. */
export function preflight(configPath: string, approvalPath: string, nowMs: number): MissionConfig {
  return preflightWithPins(configPath, approvalPath, nowMs).config;
}

/** Return the digest of the exact bytes checked against approval, without reopening the config. */
export function preflightWithPins(configPath: string, approvalPath: string, nowMs: number) {
  try {
    if (process.platform !== 'linux' || !process.getuid ||
        !absoluteLocalPath(configPath) || !absoluteLocalPath(approvalPath)) reject();
    const uid = BigInt(process.getuid());
    const raw = withDirectory(dirname(configPath), fd => readBounded(fd, configPath));
    const configSha256 = createHash('sha256').update(raw).digest('hex');
    const config = exact(raw, CONFIG_KEYS, OPTIONAL_CONFIG_KEYS);
    const root = config.targetRoot;
    const { baselineSha } = config;
    if (config.schemaVersion !== 1 || !isBaselineSha(baselineSha) ||
        config.repository !== baselinePins[baselineSha].repository ||
        (baselineSha === scannerBaselineSha &&
          (config.sonarOrganization !== baselinePins[baselineSha].sonar.organization ||
           config.sonarProjectKey !== baselinePins[baselineSha].sonar.project)) ||
        !absoluteLocalPath(root) || !relativePaths(config.publicContractPaths) || !relativePaths(config.allowedPaths) ||
        config.testProfile !== 'pytest' || !futureUtc(config.deadlineUtc, nowMs) ||
        !positive(config.requestLimit, 10_000) || !positive(config.concurrency, 2) ||
        !Object.is(config.paidInr, 0) || config.publish !== false || config.sonarRegion !== 'US' ||
        !matches(config.sonarProjectKey, /^(?=[A-Za-z0-9_.:-]*[A-Za-z_.:-])[A-Za-z0-9_.:-]{1,400}(?![\s\S])/) ||
        !matches(config.sonarOrganization, /^[a-z0-9](?:[a-z0-9-]{0,253}[a-z0-9])?(?![\s\S])/) ||
        (Object.hasOwn(config, 'inference') && !validInference(config.inference)) ||
        (Object.hasOwn(config, 'nightWatch') && (!validNightWatch(config.nightWatch) || (config.nightWatch.sonarBranch !== undefined && baselineSha !== scannerBaselineSha))) ||
        (Object.hasOwn(config, 'verifiedBaseScan') &&
          (baselineSha !== scannerBaselineSha || !validBaseScan(config.verifiedBaseScan))) ||
        (config.dataClassification !== undefined && config.dataClassification !== 'private' &&
          config.dataClassification !== 'public' && config.dataClassification !== 'synthetic')) reject();
    if (approvalPath === root || approvalPath.startsWith(`${root}/`)) reject();
    const checkout = withDirectory(root, target => {
      const { dev, ino } = fstatSync(target, { bigint: true });
      const approval = withDirectory(dirname(approvalPath), parent => {
        const dir = fstatSync(parent, { bigint: true });
        if (dir.uid !== uid || (dir.mode & 0o7777n) !== 0o700n) reject();
        return exact(readBounded(parent, approvalPath, uid),
          ['schemaVersion', 'configSha256', 'baselineSha', 'authorized'] as const);
      }, ancestor => {
        const stat = fstatSync(ancestor, { bigint: true });
        if (stat.dev === dev && stat.ino === ino) reject();
      });
      if (approval.schemaVersion !== 1 || approval.baselineSha !== baselineSha || approval.authorized !== true ||
          approval.configSha256 !== configSha256 || readlinkSync(fdPath(target)) !== root) reject();
      return { dev, ino };
    });
    return { config: config as unknown as MissionConfig, configSha256, checkout };
  } catch {
    return reject();
  }
}
