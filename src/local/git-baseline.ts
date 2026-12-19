import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, opendirSync, openSync,
  readlinkSync, readSync, rmSync, rmdirSync, symlinkSync, writeFileSync, type BigIntStats,
} from 'node:fs';
import { fdPath, READ_LOCAL, withDirectory } from './files.js';
import { baselinePins, isBaselineSha } from '../contracts/baseline-pins.js';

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
  readPinnedCommit(root, identity, sha);
}

/** Return the independently verified commit payload for an offline Git object store. */
export function readPinnedCommit(root: string, identity: CheckoutIdentity, sha: string): Buffer {
  if (!SHA.test(sha)) reject();
  return withCheckout(root, identity, target => {
    const git = openBelow(target, '.git', constants.O_DIRECTORY);
    try {
      if (head(git) !== sha) reject();
      const payload = verifyObject(git, sha);
      if (head(git) !== sha || readlinkSync(fdPath(git)) !== `${root}/.git`) reject();
      return payload;
    } finally { closeSync(git); }
  });
}

function sameDirectory(expected: BigIntStats, actual: BigIntStats | undefined): boolean {
  return !!actual?.isDirectory() && actual.dev === expected.dev && actual.ino === expected.ino && actual.uid === expected.uid;
}

function withGitScratch<T>(use: (fd: number, cwd: string, check: () => void) => T): T {
  const euid = process.geteuid?.();
  if (euid === undefined) reject();
  const uid = BigInt(euid);
  return withDirectory('/tmp', parent => {
    const base = fstatSync(parent, { bigint: true });
    // A shared parent must protect our directory entry against other users' renames/unlinks.
    if ((base.uid !== 0n && base.uid !== uid) ||
        ((base.mode & 0o022n) !== 0n && (base.mode & 0o1000n) === 0n)) reject();
    const path = mkdtempSync(`${fdPath(parent)}/arima-git-`);
    const cwd = `/tmp/${path.slice(path.lastIndexOf('/') + 1)}`;
    const created = lstatSync(path, { bigint: true });
    if (!created.isDirectory() || created.uid !== uid) reject();
    const privateMode = (stat: BigIntStats) => (stat.mode & 0o7777n) === 0o700n;
    let scratch: number | undefined;
    let verified = false;
    try {
      if (!privateMode(created)) reject();
      const fd = scratch = openSync(path, READ_LOCAL | constants.O_DIRECTORY);
      const check = () => {
        const opened = fstatSync(fd, { bigint: true });
        const named = lstatSync(path, { bigint: true });
        if (!sameDirectory(created, opened) || !privateMode(opened) ||
            !sameDirectory(opened, named) || !privateMode(named) || readlinkSync(fdPath(fd)) !== cwd) reject();
      };
      check();
      verified = true;
      const result = use(fd, cwd, check);
      check();
      return result;
    } finally {
      try {
        const named = lstatSync(path, { bigint: true, throwIfNoEntry: false });
        if (named && sameDirectory(created, named)) {
          // Never recurse into an unverified directory or a replacement. rm unlinks object symlinks.
          if (verified && privateMode(named)) rmSync(path, { recursive: true });
          else rmdirSync(path);
        }
      } finally {
        if (scratch !== undefined) closeSync(scratch);
      }
    }
  });
}

// Use a private Git dir with only descriptor links to bounded object files. Git never
// discovers the checkout or sees its config, alternates, replacements, hooks or remotes.
function verifyObject(git: number, sha: string): Buffer {
  return withGitScratch((scratch, cwd, check) => readObject(git, sha, scratch, cwd, check));
}

function readObject(git: number, sha: string, scratch: number, cwd: string, check: () => void): Buffer {
  const dir = fdPath(scratch);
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
    for (const subdir of ['refs', 'objects', `objects/${sha.slice(0, 2)}`, 'objects/pack']) {
      mkdirSync(`${dir}/${subdir}`, { mode: 0o700 });
    }
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
    for (const [name, content] of [
      ['HEAD', `${sha}\n`],
      ['config', '[core]\nrepositoryformatversion = 0\nbare = true\n'],
    ]) {
      const fd = openSync(`${dir}/${name}`, flags, 0o600);
      try { writeFileSync(fd, content); } finally { closeSync(fd); }
    }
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
    // Append the scratch fd after the object fds so their intentional links retain their slots.
    const childDir = fdPath(3 + fds.length);
    function run(args: string[], input?: Buffer): Buffer {
      check();
      const result = spawnSync('/usr/bin/git', ['--no-replace-objects', `--git-dir=${childDir}`, ...args], {
        cwd, shell: false, timeout: 3000, killSignal: 'SIGKILL', maxBuffer: MiB,
        stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe', ...fds, scratch],
        ...(input === undefined ? {} : { input }),
        env: {
          HOME: childDir, XDG_CONFIG_HOME: childDir, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1',
          GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_ALLOC_LIMIT: String(128 * MiB),
        },
      });
      if (result.error || result.status !== 0 || !result.stdout || result.stdout.length > MiB) reject();
      return result.stdout;
    }
    const payload = run(['cat-file', 'commit', sha]);
    // A commit on stdin has no path-based filters; without -w, Git only computes the protocol OID.
    const oid = run(['hash-object', '-t', 'commit', '--stdin'], payload);
    if (!oid.equals(Buffer.from(`${sha}\n`)) || !isBaselineSha(sha) ||
        createHash('sha256').update(payload).digest('hex') !== baselinePins[sha].commitPayloadSha256) reject();
    return payload;
  } finally {
    for (const fd of fds) closeSync(fd);
  }
}
