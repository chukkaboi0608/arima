import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readlinkSync, readSync } from 'node:fs';
import { basename, dirname } from 'node:path/posix';
import { absoluteLocalPath, fdPath, READ_LOCAL, withDirectory } from '../local/files.js';

const REPOSITORY = 'pytransitions/transitions';
const BASELINE = 'bd42b38f3627e6bca7274fb4d9af2e105f75da7c';
const MAX_BYTES = 64 * 1024;

export interface MissionConfig {
  readonly schemaVersion: 1;
  readonly repository: typeof REPOSITORY;
  readonly baselineSha: typeof BASELINE;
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
}

const CONFIG_KEYS = [
  'schemaVersion', 'repository', 'baselineSha', 'targetRoot', 'publicContractPaths',
  'allowedPaths', 'testProfile', 'deadlineUtc', 'requestLimit', 'concurrency',
  'paidInr', 'publish', 'sonarRegion', 'sonarProjectKey', 'sonarOrganization',
] as const satisfies readonly (keyof MissionConfig)[];

function reject(): never {
  throw new Error('Invalid mission preflight.');
}

function exact<T extends string>(bytes: Buffer, keys: readonly T[]): Record<T, unknown> {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const value: unknown = JSON.parse(text);
  if (typeof value !== 'object' || value === null || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) reject();
  // All accepted fields are scalars or string arrays. Count original key tokens
  // so even escaped duplicate names and keys in overwritten objects cannot pass.
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '"') continue;
    while (text[++i] !== '"') if (text[i] === '\\') i++;
    let next = i + 1;
    while (/[ \t\r\n]/.test(text[next] ?? '')) next++;
    if (text[next] === ':') count++;
  }
  if (count !== keys.length) reject();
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
    const config = exact(raw, CONFIG_KEYS);
    const root = config.targetRoot;
    if (config.schemaVersion !== 1 || config.repository !== REPOSITORY || config.baselineSha !== BASELINE ||
        !absoluteLocalPath(root) || !relativePaths(config.publicContractPaths) || !relativePaths(config.allowedPaths) ||
        config.testProfile !== 'pytest' || !futureUtc(config.deadlineUtc, nowMs) ||
        !positive(config.requestLimit, 10_000) || !positive(config.concurrency, 2) ||
        !Object.is(config.paidInr, 0) || config.publish !== false || config.sonarRegion !== 'US' ||
        !matches(config.sonarProjectKey, /^(?=[A-Za-z0-9_.:-]*[A-Za-z_.:-])[A-Za-z0-9_.:-]{1,400}(?![\s\S])/) ||
        !matches(config.sonarOrganization, /^[a-z0-9](?:[a-z0-9-]{0,253}[a-z0-9])?(?![\s\S])/)) reject();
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
      if (approval.schemaVersion !== 1 || approval.baselineSha !== BASELINE || approval.authorized !== true ||
          approval.configSha256 !== configSha256 || readlinkSync(fdPath(target)) !== root) reject();
      return { dev, ino };
    });
    return { config: config as unknown as MissionConfig, configSha256, checkout };
  } catch {
    return reject();
  }
}
