import { closeSync, constants, openSync, readlinkSync } from 'node:fs';

export const READ_LOCAL = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
export const fdPath = (fd: number): string => `/proc/self/fd/${fd}`;

export function absoluteLocalPath(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('/') &&
    Buffer.byteLength(value) <= 4096 && !/[\x00-\x1f\x7f]/.test(value) && value.slice(1).split('/').every(part =>
      part !== '' && part !== '.' && part !== '..');
}

// Walk from an open root so O_NOFOLLOW applies to the ancestors as well.
export function withDirectory<T>(path: string, use: (fd: number) => T, visit?: (fd: number) => void): T {
  if (path !== '/' && !absoluteLocalPath(path)) throw new Error('Invalid local directory.');
  let fd = openSync('/', READ_LOCAL | constants.O_DIRECTORY);
  try {
    visit?.(fd);
    for (const part of path === '/' ? [] : path.slice(1).split('/')) {
      const next = openSync(`${fdPath(fd)}/${part}`, READ_LOCAL | constants.O_DIRECTORY);
      const previous = fd;
      fd = next;
      closeSync(previous);
      visit?.(fd);
    }
    if (readlinkSync(fdPath(fd)) !== path) throw new Error('Invalid local directory.');
    return use(fd);
  } finally {
    closeSync(fd);
  }
}
