import { baselineDependencyPath as target } from '../baseline-install-layout.js';

export const BASELINE_PYTHON_IMAGE =
  'python@sha256:2ca02f32b4d9d893863367ce07ec1972819f476dd38d8612f2a9cb6a41cbb727';

const files = 511;
const sha256 = '05b04ecbd415b3a34cc9a9399fb8da733e8f53f002d7f70a36153f78f341d7e8';
const successLine = JSON.stringify({ files, sha256 }) + '\n';
const logLimit = 64 * 1024;
const python = '/usr/local/bin/python';
const wheelhouse = '/wheelhouse';
const pipArgs = [
  python, '-I', '-B', '-m', 'pip', '--isolated', '--disable-pip-version-check', '--no-input',
  'install', '--no-index', '--no-deps', '--no-compile', '--no-cache-dir', '--target', target,
  ...[
    'iniconfig-2.1.0-py3-none-any.whl',
    'packaging-26.0-py3-none-any.whl',
    'pluggy-1.6.0-py3-none-any.whl',
    'pycodestyle-2.14.0-py2.py3-none-any.whl',
    'pygments-2.19.2-py3-none-any.whl',
    'pytest-9.0.2-py3-none-any.whl',
    'six-1.17.0-py2.py3-none-any.whl',
  ].map(name => `${wheelhouse}/${name}`),
];

const script = `
import hashlib
import os
import shutil
import stat
import subprocess
import sys


directory = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


def require_private(info, label):
    if (not stat.S_ISDIR(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o700 or
            (info.st_uid, info.st_gid) != (os.geteuid(), os.getegid())):
        raise ValueError(label + ' must be owned by the installer with mode 0700')


def tree_digest(fd):
    hashes = {}
    entries = 0
    total_left = 32 * 1024 * 1024
    regular = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK

    def walk(fd, prefix, depth):
        nonlocal entries, total_left
        with os.scandir(fd) as scan:
            for entry in scan:
                entries += 1
                name = prefix + entry.name.encode('utf-8', errors='strict')
                if entries > 1024 or len(name) > 4096 or depth > 32:
                    raise ValueError('installed tree exceeds entry or path bounds')
                listed = entry.stat(follow_symlinks=False)
                if stat.S_ISDIR(listed.st_mode):
                    child = os.open(entry.name, directory, dir_fd=fd)
                    try:
                        walk(child, name + b'/', depth + 1)
                    finally:
                        os.close(child)
                elif stat.S_ISREG(listed.st_mode) and listed.st_nlink == 1:
                    if len(hashes) >= ${files}:
                        raise ValueError('too many installed files')
                    with os.fdopen(os.open(entry.name, regular, dir_fd=fd), 'rb') as stream:
                        opened = os.fstat(stream.fileno())
                        size = opened.st_size
                        if opened != listed or size > min(8 * 1024 * 1024, total_left):
                            raise ValueError('unstable or oversized installed file')
                        digest = hashlib.sha256()
                        remaining = size
                        while remaining:
                            chunk = stream.read(min(65536, remaining))
                            if not chunk:
                                raise ValueError('installed file shrank')
                            digest.update(chunk)
                            remaining -= len(chunk)
                        if stream.read(1):
                            raise ValueError('installed file grew')
                    total_left -= size
                    hashes[name] = digest.digest()
                else:
                    raise ValueError('installed entry is not a directory or singly linked regular file')

    walk(fd, b'', 1)
    digest = hashlib.sha256()
    for name in sorted(hashes):
        digest.update(name + b'\\0' + hashes[name])
    return len(hashes), digest.hexdigest()


def main():
    parent, name = os.path.split(${JSON.stringify(target)})
    parent_fd = os.open(parent, directory)
    try:
        require_private(os.fstat(parent_fd), 'installation parent')
        # Exclusive mkdir fails even if the existing entry is a dangling symlink.
        os.mkdir(name, 0o700, dir_fd=parent_fd)
        fd = os.open(name, directory, dir_fd=parent_fd)
        try:
            require_private(os.fstat(fd), 'installation target')
            # Use only private home and staging directories, and clean them up on failure too.
            scratch_name = 'pip-scratch'
            os.mkdir(scratch_name, 0o700, dir_fd=parent_fd)
            try:
                scratch_fd = os.open(scratch_name, directory, dir_fd=parent_fd)
                try:
                    require_private(os.fstat(scratch_fd), 'installer scratch')
                    os.mkdir('home', 0o700, dir_fd=scratch_fd)
                    os.mkdir('tmp', 0o700, dir_fd=scratch_fd)
                finally:
                    os.close(scratch_fd)
                home = os.path.join(parent, scratch_name, 'home')
                temp = os.path.join(parent, scratch_name, 'tmp')
                subprocess.run(${JSON.stringify(pipArgs)}, cwd='/', check=True,
                               env={'PATH': '/usr/local/bin:/usr/bin:/bin', 'HOME': home,
                                    'TMPDIR': temp, 'PIP_CONFIG_FILE': '/dev/null'},
                               stdout=sys.stderr, stdin=subprocess.DEVNULL)
            finally:
                shutil.rmtree(scratch_name, dir_fd=parent_fd)
            installed = os.stat(name, dir_fd=parent_fd, follow_symlinks=False)
            require_private(installed, 'installation target')
            if not os.path.samestat(os.fstat(fd), installed):
                raise ValueError('installation target was replaced')
            if tree_digest(fd) != (${files}, '${sha256}'):
                raise ValueError('installed baseline tree mismatch')
        finally:
            os.close(fd)
    finally:
        os.close(parent_fd)
    sys.stdout.write(${JSON.stringify(successLine)})


main()
`;

export interface BaselineInstallPlan {
  /** Docker create argv (no shell); stage the bootstrap directory and captured, verified wheels before start. */
  readonly create: readonly string[];
  readonly wheelhouse: typeof wheelhouse;
  readonly target: typeof target;
  readonly timeoutMs: number;
  readonly logLimit: number;
}

/** Trusted orchestration only. Staging, lifecycle and export are deliberately not performed here. */
export function buildBaselineInstallPlan(): BaselineInstallPlan {
  return {
    create: ['create', '--pull=never', '--network=none', '--cap-drop=ALL',
      '--security-opt=no-new-privileges', '--user=65534:65534', '--workdir=/',
      '--cpus=2', '--memory=256m', '--memory-swap=256m', '--pids-limit=64',
      `--entrypoint=${python}`, BASELINE_PYTHON_IMAGE, '-I', '-B', '-c', script],
    wheelhouse, target, timeoutMs: 120_000, logLimit,
  };
}

export interface BaselineInstallEvidence {
  /** Trusted terminal container exit code; null if completion or capture could not be confirmed. */
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly oom: boolean;
  readonly stdout: { readonly text: string; readonly truncated: boolean };
  readonly stderr: { readonly text: string; readonly truncated: boolean };
}

/** Validate evidence from the trusted orchestrator, never from the target or a worker. */
export function validateBaselineInstallEvidence(evidence: BaselineInstallEvidence): boolean {
  return evidence?.exitCode === 0 && evidence.timedOut === false && evidence.oom === false &&
    evidence.stdout?.truncated === false && evidence.stderr?.truncated === false &&
    evidence.stdout.text === successLine && typeof evidence.stderr.text === 'string' &&
    Buffer.byteLength(evidence.stderr.text) <= logLimit;
}
