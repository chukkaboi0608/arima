import { closeSync, constants, fstatSync, linkSync, lstatSync, openSync, readSync, readdirSync } from 'node:fs';
import { type SonarOperation, readSonarWireObject, sonarTools } from '../adapters/sonar-receipt.js';
import { absoluteLocalPath, fdPath, READ_LOCAL, withDirectory } from './files.js';
import { createHostedSonarProxy } from './hosted-sonar-proxy.js';

export const sonarProxyBearerBinding = 'ARIMA_SONAR_MCP_BEARER';
export const sonarProxyLeasePrefix = 'sonar-lease-';
export const sonarProxyLock = '.m1-sonar-active';
export const sonarProxyGrantFile = 'grant.json';
export const sonarProxyClaimFile = 'claimed';
export const sonarProxyClaimSeed = 'claim-seed';
const frameLimit = 8192;
const frameCountLimit = 64;

function invalid(): never { throw new Error('Sonar MCP proxy input or binding invalid.'); }
export function withPrivateTirionRoleRoot<T>(root: string, fn: (fd: number) => T): T {
  if (!absoluteLocalPath(root)) invalid();
  return withDirectory(root, fd => { checkDirectory(fd); return fn(fd); });
}
function checkDirectory(fd: number) {
  const stat = fstatSync(fd);
  if (stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o700 || !stat.isDirectory()) invalid();
  return stat;
}

export function openCurrentSonarLeaseDirectory(root: string) {
  const lease = withActiveLock(root, lock => withGrantFile(lock, grant => {
    const lockStat = fstatSync(lock, { bigint: true });
    const grantStat = fstatSync(grant, { bigint: true });
    return `${lockStat.dev}-${lockStat.ino}-${grantStat.ino}-${grantStat.ctimeNs}`;
  }));
  const slot = `${sonarProxyLeasePrefix}${lease}`;
  let leaseFd: number | undefined;
  try {
    withPrivateTirionRoleRoot(root, rootFd => {
      for (const scopeName of readdirSync(fdPath(rootFd))) {
        if (!scopeName.startsWith('m1-tirion-')) continue;
        const scopeFd = openSync(`${fdPath(rootFd)}/${scopeName}`, READ_LOCAL | constants.O_DIRECTORY);
        try {
          checkDirectory(scopeFd);
          let candidate: number;
          try { candidate = openSync(`${fdPath(scopeFd)}/${slot}`, READ_LOCAL | constants.O_DIRECTORY); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
            invalid();
          }
          try {
            checkDirectory(candidate);
            if (leaseFd !== undefined) invalid();
            leaseFd = candidate;
          } catch (error) {
            closeSync(candidate);
            throw error;
          }
        } finally { closeSync(scopeFd); }
      }
    });
  } catch {
    if (leaseFd !== undefined) closeSync(leaseFd);
    invalid();
  }
  if (leaseFd === undefined) invalid();
  return { lease, close: () => closeSync(leaseFd!) };
}
function withActiveLock<T>(root: string, fn: (fd: number) => T) {
  return withPrivateTirionRoleRoot(root, fd => {
    const lock = openSync(`${fdPath(fd)}/${sonarProxyLock}`, READ_LOCAL | constants.O_DIRECTORY);
    try { checkDirectory(lock); return fn(lock); } finally { closeSync(lock); }
  });
}
function withGrantFile<T>(lock: number, fn: (fd: number) => T) {
  const fd = openSync(`${fdPath(lock)}/${sonarProxyGrantFile}`, READ_LOCAL);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600) invalid();
    return fn(fd);
  } finally { closeSync(fd); }
}

function openGrant(root: string, lease?: string) {
  return withActiveLock(root, lock => withGrantFile(lock, fd => {
    const ls = fstatSync(lock, { bigint: true });
    const fs = fstatSync(fd, { bigint: true });
    if (lease !== undefined && lease !== `${ls.dev}-${ls.ino}-${fs.ino}-${fs.ctimeNs}`) invalid();
    const bytes = Buffer.alloc(4097);
    let len = 0;
    while (len < bytes.length) {
      const n = readSync(fd, bytes, len, bytes.length - len, null);
      if (!n) break;
      len += n;
    }
    if (len === bytes.length) invalid();
    const data = readSonarWireObject(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, len)));
    const { operation, projectKey, deadlineMs, componentPath, organization } = data;
    if (Object.keys(data).length !== 3 + Number(componentPath !== undefined) + Number(organization !== undefined) ||
        (componentPath !== undefined && typeof componentPath !== 'string') ||
        (organization !== undefined && typeof organization !== 'string') ||
        typeof operation !== 'string' || !Object.hasOwn(sonarTools, operation) ||
        typeof projectKey !== 'string' || typeof deadlineMs !== 'number' || !Number.isSafeInteger(deadlineMs) ||
        deadlineMs <= Date.now()) invalid();
    return { grant: { operation: operation as SonarOperation, projectKey, deadlineMs, componentPath, organization }, claim() {
      withActiveLock(root, current => withGrantFile(current, grantFd => {
        const now = fstatSync(current, { bigint: true });
        const grant = fstatSync(grantFd, { bigint: true });
        if (now.ino !== ls.ino || now.dev !== ls.dev || grant.ino !== fs.ino || grant.dev !== fs.dev ||
            grant.ctimeNs !== fs.ctimeNs || grant.mtimeNs !== fs.mtimeNs) invalid();
        const seed = `${fdPath(current)}/${sonarProxyClaimSeed}`;
        const stat = lstatSync(seed);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size !== 0 || stat.uid !== process.getuid?.() ||
            (stat.mode & 0o7777) !== 0o600) invalid();
        linkSync(seed, `${fdPath(current)}/${sonarProxyClaimFile}`);
      }));
    } };
  }));
}

/** Called inside the dedicated stdio child, never inside Omega or Tirion. */
export async function runSonarProxyStdio(root: string, bearer: string, input: AsyncIterable<Uint8Array>,
  output: (line: string) => Promise<void>, send: typeof fetch = fetch, lease?: string, diagnostic?: (code: string) => void) {
  const { grant, claim } = openGrant(root, lease);
  const handle = createHostedSonarProxy(grant, bearer, send, 15_000, claim, diagnostic);
  let count = 0;
  let size = 0;
  const buffer = Buffer.alloc(frameLimit);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for await (const chunk of input) {
    const data = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    for (let start = 0; start < data.length;) {
      const lf = data.indexOf(10, start);
      const end = lf === -1 ? data.length : lf;
      if (size + end - start > frameLimit) invalid();
      data.copy(buffer, size, start, end);
      size += end - start;
      if (lf === -1) break;
      start = lf + 1;
      if (++count > frameCountLimit || Date.now() >= grant.deadlineMs) invalid();
      const line = decoder.decode(buffer.subarray(0, size));
      size = 0;
      let request: Record<string, unknown> | undefined;
      let reply: string | undefined;
      try {
        request = readSonarWireObject(line);
        reply = await handle(line);
      } catch {
        if (request && !Object.hasOwn(request, 'id')) continue;
        const id = request?.id;
        reply = JSON.stringify({ jsonrpc: '2.0', id: (typeof id === 'string' && id.length <= 128 && !id.includes(bearer)) ||
          Number.isSafeInteger(id) ? id : null, error: { code: -32000, message: 'Sonar MCP request refused.' } });
      }
      if (reply !== undefined) {
        if (reply.includes(bearer)) invalid();
        await output(`${reply}\n`);
      }
    }
  }
  if (size) invalid();
}
