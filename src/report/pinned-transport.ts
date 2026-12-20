import { promises as dns } from 'node:dns';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import type { Transport } from './notify.js';

export type Lookup = (hostname: string) => Promise<readonly { readonly address: string; readonly family: 4 | 6 }[]>;

const special4 = new BlockList();
for (const [subnet, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) special4.addSubnet(subnet, prefix, 'ipv4');
const special6 = new BlockList();
for (const [subnet, prefix] of [
  ['::', 128], ['::1', 128], ['::ffff:0:0', 96], ['64:ff9b::', 96], ['100::', 64], ['2001::', 23],
  ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
] as const) special6.addSubnet(subnet, prefix, 'ipv6');
const globalUnicast6 = new BlockList();
globalUnicast6.addSubnet('2000::', 3, 'ipv6');

/** True only for globally routable unicast addresses: every private, loopback, link-local, CGNAT, documentation,
 * multicast, reserved, mapped and translation range is refused, and IPv6 must be inside 2000::/3. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !special4.check(address, 'ipv4');
  if (family === 6) return globalUnicast6.check(address, 'ipv6') && !special6.check(address, 'ipv6');
  return false;
}

const defaultLookup: Lookup = async hostname => {
  const rows = await dns.lookup(hostname, { all: true, verbatim: true });
  return rows.map(row => ({ address: row.address, family: row.family as 4 | 6 }));
};

export function pinnedHttpsTransport(deps: {
  readonly lookup?: Lookup;
  readonly request?: typeof httpsRequest;
} = {}): Transport {
  const lookup = deps.lookup ?? defaultLookup;
  const request = deps.request ?? httpsRequest;
  /** Resolves and vets a destination. Every resolved address must be public: a mixed answer is refused. */
  const check = async (url: string): Promise<{ readonly reason: string } | { readonly reason: null; readonly url: URL;
    readonly hostname: string; readonly address: { readonly address: string; readonly family: 4 | 6 } }> => {
    let parsed: URL;
    try { parsed = new URL(url); } catch { return { reason: 'unsafe-url' }; }
    const hostname = parsed.hostname.replace(/^\[|\]$/gu, '');
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || isIP(hostname) !== 0) return { reason: 'unsafe-url' };
    let addresses: readonly { readonly address: string; readonly family: 4 | 6 }[];
    try { addresses = await lookup(hostname); } catch { return { reason: 'unresolvable' }; }
    const first = addresses[0];
    if (!first) return { reason: 'unresolvable' };
    if (addresses.some(item => !isPublicAddress(item.address))) return { reason: 'unsafe-address' };
    return { reason: null, url: parsed, hostname, address: first };
  };
  return {
    async vet(url) {
      return (await check(url)).reason;
    },
    async post(url, body, contentType, signal) {
      // Re-resolve and re-vet at send time (never trust the earlier vet: DNS rebinding), then pin the vetted address.
      const result = await check(url);
      if (result.reason !== null) throw new Error('unsafe-destination');
      const { url: parsed, hostname, address } = result;
      return await new Promise((resolve, reject) => {
        const pinnedLookup: LookupFunction = (_host, options, callback) => {
          if (options.all) callback(null, [{ address: address.address, family: address.family }]);
          else callback(null, address.address, address.family);
        };
        const req = request(parsed, {
          method: 'POST',
          headers: { 'content-type': contentType, 'content-length': String(Buffer.byteLength(body)) },
          signal, lookup: pinnedLookup, servername: hostname,
        }, response => {
          // The status is what matters; the body is drained up to 4 KiB and then dropped. Settle before destroying so an
          // oversized body cannot leave the promise pending until the dispatcher's timeout.
          const settle = () => resolve({ status: response.statusCode ?? 0, receipt: null });
          let size = 0;
          response.on('data', (chunk: Buffer | string) => {
            size += Buffer.byteLength(chunk);
            if (size > 4096) { settle(); response.destroy(); }
          });
          response.on('end', settle);
          response.on('close', settle);
          response.on('error', reject);
        });
        req.on('error', reject);
        if (signal.aborted) reject(signal.reason ?? new Error('aborted'));
        else {
          signal.addEventListener('abort', () => {
            req.destroy(signal.reason instanceof Error ? signal.reason : undefined);
            reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
          }, { once: true });
        }
        req.end(body);
      });
    },
  };
}
