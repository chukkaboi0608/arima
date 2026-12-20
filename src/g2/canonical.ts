// Trust boundary: accepts untrusted JSON-like values and rejects unsupported values before hashing.
import { createHash } from 'node:crypto';

export function canonicalJson(value: unknown): string {
  const encode = (item: unknown): string => {
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return JSON.stringify(item);
    if (typeof item === 'number') {
      if (!Number.isFinite(item)) throw new TypeError('non-finite number');
      return JSON.stringify(item);
    }
    if (Array.isArray(item)) return `[${item.map(encode).join(',')}]`;
    if (typeof item === 'object') {
      const record = item as Record<string, unknown>;
      const keys = Object.keys(record).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
      return `{${keys.map(key => `${JSON.stringify(key)}:${encode(record[key])}`).join(',')}}`;
    }
    throw new TypeError('unsupported value');
  };
  return encode(value);
}

export function sha256Hex(text: string | Uint8Array): string {
  return createHash('sha256').update(text).digest('hex');
}
