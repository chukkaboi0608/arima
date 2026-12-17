import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync, constants, fstatSync, mkdirSync, mkdtempSync, opendirSync, openSync,
  readlinkSync, readSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { fdPath, READ_LOCAL, withDirectory } from './files.js';

const SHA = /^[0-9a-f]{40}(?![\s\S])/;
const REF = /^refs\/heads\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*(?![\s\S])/;
const MiB = 1024 * 1024;

export interface CheckoutIdentity { readonly dev: bigint; readonly ino: bigint }

function reject(): never {
  throw new Error('Pinned checkout commit could not be verified.');
}

export function withCheckout<T>(root: string, identity: CheckoutIdentity, use: (fd: number) => T): T {
  return withDirectory(root, fd => {
    const { dev, ino } = fstatSync(fd, { bigint: true });
    if (dev !== identity.dev || ino !== identity.ino) reject();
    const result = use(fd);
    if (readlinkSync(fdPath(fd)) !== root) reject();
    return result;
  });
}

function openBelow(parent: number, path: string, flag: number): number {
  const [first, ...rest] = path.split('/');
  if (!rest.length) return openSync(`${fdPath(parent)}/${first}`, READ_LOCAL | flag);
  const fd = openBelow(parent, first, constants.O_DIRECTORY);
  try { return openBelow(fd, rest.join('/'), flag); } finally { closeSync(fd); }
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function regular(fd: number, limit: number) {
  const stat = fstatSync(fd, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(limit)) reject();
  return stat;
}

function metadata(git: number, path: string, limit: number): string | undefined {
  let fd: number;
  try { fd = openBelow(git, path, 0); } catch (error) { if (missing(error)) return; throw error; }
  try {
    const before = regular(fd, limit);
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let size = 0;
    while (size < bytes.length) {
      const n = readSync(fd, bytes, size, bytes.length - size, size);
      if (!n) break;
      size += n;
    }
    const after = regular(fd, limit);
    if (BigInt(size) !== before.size || after.size !== before.size ||
        after.ctimeNs !== before.ctimeNs || after.mtimeNs !== before.mtimeNs) reject();
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size));
  } finally { closeSync(fd); }
}

function head(git: number): string | undefined {
  const value = metadata(git, 'HEAD', 1024)?.replace(/\n(?![\s\S])/, '');
  if (!value?.startsWith('ref: ')) return value;
  const ref = value.slice(5);
  if (!REF.test(ref) || ref.includes('..') || ref.split('/').some(part => part.endsWith('.lock') || part.endsWith('.'))) reject();
  const loose = metadata(git, ref, 128);
  if (loose !== undefined) return loose.replace(/\n(?![\s\S])/, '');
  const matches = metadata(git, 'packed-refs', MiB)?.split('\n')
    .filter(line => line.slice(41) === ref && line[40] === ' ');
  return matches?.length === 1 ? matches[0].slice(0, 40) : undefined;
}

/** Check HEAD and the pinned commit object, not the index, worktree, tree contents, or tests. */
export function verifyPinnedCommit(root: string, identity: CheckoutIdentity, sha: string): void {
  if (!SHA.test(sha)) reject();
  withCheckout(root, identity, target => {
    const git = openBelow(target, '.git', constants.O_DIRECTORY);
    try {
      if (head(git) !== sha) reject();
      verifyObject(git, sha);
      if (head(git) !== sha || readlinkSync(fdPath(git)) !== `${root}/.git`) reject();
    } finally { closeSync(git); }
  });
}

// Use a private Git dir with only descriptor links to bounded object files. Git never
// discovers the checkout or sees its config, alternates, replacements, hooks or remotes.
function verifyObject(git: number, sha: string): void {
  const dir = mkdtempSync('/tmp/arima-git-');
  const fds: number[] = [];
  let remaining = 256 * MiB;
  function expose(path: string, limit: number): boolean {
    let fd: number;
    try { fd = openBelow(git, path, 0); } catch (error) { if (missing(error)) return false; throw error; }
    fds.push(fd);
    remaining -= Number(regular(fd, Math.min(limit, remaining)).size);
    symlinkSync(fdPath(fds.length + 2), `${dir}/${path}`);
    return true;
  }
  try {
    mkdirSync(`${dir}/refs`);
    mkdirSync(`${dir}/objects`);
    mkdirSync(`${dir}/objects/${sha.slice(0, 2)}`);
    mkdirSync(`${dir}/objects/pack`);
    writeFileSync(`${dir}/HEAD`, `${sha}\n`);
    writeFileSync(`${dir}/config`, '[core]\nrepositoryformatversion = 0\nbare = true\n');
    if (!expose(`objects/${sha.slice(0, 2)}/${sha.slice(2)}`, MiB)) {
      const pack = openBelow(git, 'objects/pack', constants.O_DIRECTORY);
      try {
        const entries = opendirSync(fdPath(pack));
        try {
          let count = 0;
          for (let entry = entries.readSync(); entry; entry = entries.readSync()) {
            if (++count > 128) reject();
            if (!/^pack-[0-9a-f]{40}\.idx(?![\s\S])/.test(entry.name)) continue;
            const path = `objects/pack/${entry.name}`;
            if (fds.length >= 32 || !expose(path, 16 * MiB) || !expose(`${path.slice(0, -4)}.pack`, 128 * MiB)) reject();
          }
        } finally { entries.closeSync(); }
      } finally { closeSync(pack); }
    }
    const result = spawnSync('/usr/bin/git', ['--no-replace-objects', `--git-dir=${dir}`, 'cat-file', 'commit', sha], {
      cwd: dir, shell: false, timeout: 3000, killSignal: 'SIGKILL', maxBuffer: MiB,
      stdio: ['ignore', 'pipe', 'pipe', ...fds],
      env: {
        HOME: dir, XDG_CONFIG_HOME: dir, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1',
        GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_ALLOC_LIMIT: String(128 * MiB),
      },
    });
    if (result.error || result.status !== 0 || !result.stdout || result.stdout.length > MiB ||
        createHash('sha1').update(`commit ${result.stdout.length}\0`).update(result.stdout).digest('hex') !== sha) reject();
  } finally {
    for (const fd of fds) closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  }
}
