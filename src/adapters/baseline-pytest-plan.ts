import { baselineDependencyPath as deps } from '../baseline-install-layout.js';
import type { InvestigationTargetProfile } from '../targets/investigation-profiles.js';

const python = '/usr/local/bin/python';
const work = '/work';
const scratch = '/scratch';
const logLimit = 64 * 1024;
const prefix = 'ARIMA_BASELINE_PYTEST_V2 ';
const count = '(0|[1-9][0-9]{0,8})';
const digestPattern = '"([0-9a-f]{64})"';
const marker = new RegExp(`^${prefix}\\{"passed":${count},"failed":${count},"errors":${count},"skipped":${count},"passedSha256":${digestPattern},"skippedSha256":${digestPattern},"failedSha256":${digestPattern},"exit":([0-9]{1,3})\\}\\n(?![\\s\\S])`);

const wrapper = `
import hashlib
import json
import os
import stat
import sys
import tempfile


directory = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


def require_private(fd, label):
    info = os.fstat(fd)
    if (stat.S_IMODE(info.st_mode) != 0o700 or
            (info.st_uid, info.st_gid) != (os.geteuid(), os.getegid())):
        raise RuntimeError(label + ' must be owned by the runner with mode 0700')
    return info


def validate_deps(deps):
    parent, name = os.path.split(deps)
    parent_fd = os.open(parent, directory)
    try:
        require_private(parent_fd, 'baseline install parent')
        fd = os.open(name, directory, dir_fd=parent_fd)
        try:
            require_private(fd, 'baseline dependencies')
            if not (os.fstatvfs(parent_fd).f_flag & os.ST_RDONLY and os.fstatvfs(fd).f_flag & os.ST_RDONLY):
                raise RuntimeError('baseline dependencies must be on a read-only filesystem')
        finally:
            os.close(fd)
    finally:
        os.close(parent_fd)


def validate_scratch(scratch):
    fd = os.open(scratch, directory)
    try:
        if require_private(fd, 'pytest scratch').st_uid == 0:
            raise RuntimeError('pytest scratch must have a non-root owner')
        if os.fstatvfs(fd).f_flag & os.ST_RDONLY:
            raise RuntimeError('pytest scratch must be writable')
    finally:
        os.close(fd)


def run_pytest(deps, work, temp):
    for name in tuple(os.environ):
        if name.startswith('PYTEST_'):
            del os.environ[name]
    os.environ['PYTEST_DISABLE_PLUGIN_AUTOLOAD'] = '1'
    # The broker provides the only writable mount at /scratch, not over the image layers.
    os.environ.update(HOME=temp, TMPDIR=temp)
    tempfile.tempdir = temp
    # -I -S supplies only the image's isolated standard-library paths.
    sys.path.append(deps)
    import pytest
    sys.path.append(work)

    class Counts:
        result = None

        @pytest.hookimpl(wrapper=True, tryfirst=True)
        def pytest_sessionfinish(self, session):
            result = yield
            reporter = session.config.pluginmanager.get_plugin('terminalreporter')
            if reporter is not None:
                self.result = {
                    'passed': len(reporter.stats.get('passed', ())),
                    'failed': len(reporter.stats.get('failed', ())),
                    'errors': len(reporter.stats.get('error', ())),
                    'skipped': len(reporter.stats.get('skipped', ())),
                }
                def ids(*keys):
                    names = []
                    for key in keys:
                        for report in reporter.stats.get(key, ()):
                            nodeid = getattr(report, 'nodeid', None)
                            if not isinstance(nodeid, str) or not nodeid:
                                raise RuntimeError('pytest report without a test identity')
                            names.append(nodeid)
                    return sorted(set(names))
                def digest(names):
                    return hashlib.sha256('\\n'.join(names).encode('utf-8')).hexdigest()
                self.result.update(passedSha256=digest(ids('passed')),
                                   skippedSha256=digest(ids('skipped')),
                                   failedSha256=digest(ids('failed', 'error')))
            return result

    counts = Counts()
    code = int(pytest.main(['-q', '-p', 'no:cacheprovider', '--capture=sys',
                            '--basetemp', os.path.join(temp, 'pytest'), work], plugins=[counts]))
    if counts.result is None or any(counts.result[key] > 999999999 for key in ('passed', 'failed', 'errors', 'skipped')) or not 0 <= code <= 255:
        raise RuntimeError('missing or out-of-range pytest result')
    counts.result['exit'] = code
    return counts.result


def report(result):
    sys.stdout.write('\\n' + ${JSON.stringify(prefix)} + json.dumps(result, separators=(',', ':')) + '\\n')
    sys.stdout.flush()
    raise SystemExit(result['exit'])


def main():
    deps = ${JSON.stringify(deps)}
    work = ${JSON.stringify(work)}
    scratch = ${JSON.stringify(scratch)}
    # The broker verifies layer provenance and excludes mounts over the install path or /work.
    # The installer already rejected symlinks within the immutable dependency tree.
    validate_deps(deps)
    os.close(os.open(work, directory))
    validate_scratch(scratch)
    with tempfile.TemporaryDirectory(prefix='baseline-pytest-', dir=scratch) as temp:
        result = run_pytest(deps, work, temp)
    report(result)


main()
`;

export const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

export interface BaselinePytestPlan {
  /** Docker create argv. Start attached with stdin enabled and send only stdin below, then EOF. */
  readonly create: readonly string[];
  readonly stdin: string;
  readonly timeoutMs: number;
  readonly logLimit: number;
}

/** Trusted broker only: use the inspected immutable ID of the derived image containing the
 * verified pinned source and verified installed dependencies, with no declared volumes.
 * A syntactically valid ID is not proof of provenance. Never use worker-provided images or code.
 * This builds a plan only; the broker owns Docker lifecycle and evidence capture. */
export function buildBaselinePytestPlan(derivedImageId: string): BaselinePytestPlan {
  if (typeof derivedImageId !== 'string' || !/^sha256:[0-9a-f]{64}(?![\s\S])/.test(derivedImageId)) {
    throw new TypeError('Expected a full derived baseline image ID.');
  }
  return Object.freeze({
    create: Object.freeze(['create', '--interactive', '--pull=never', '--network=none', '--read-only',
      '--ipc=none', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--no-healthcheck',
      '--user=65534:65534', `--workdir=${work}`, '--cpus=2', '--memory=256m', '--memory-swap=256m',
      '--pids-limit=64', `--entrypoint=${python}`, derivedImageId, '-I', '-B', '-S', '-']),
    stdin: wrapper, timeoutMs: 120_000, logLimit,
  });
}

/** The baseline plan with only the pytest invocation changed: the profile's coverage-free addopts override (recorded in the
 * profile), an explicit rootdir, and the upstream testpaths instead of the whole tree. */
export function buildProfilePytestPlan(derivedImageId: string, profile: InvestigationTargetProfile): BaselinePytestPlan {
  const baseline = buildBaselinePytestPlan(derivedImageId);
  const line = "    code = int(pytest.main(['-q', '-p', 'no:cacheprovider', '--capture=sys',\n                            '--basetemp', os.path.join(temp, 'pytest'), work], plugins=[counts]))";
  const args = `    code = int(pytest.main(['-q', '-p', 'no:cacheprovider', '--capture=sys', '-o',
                            ${JSON.stringify('addopts=' + profile.pytest.addopts)}, '--rootdir', ${JSON.stringify(work)},
                            '--basetemp', os.path.join(temp, 'pytest'), ${profile.pytest.paths.map(path => `os.path.join(work, ${JSON.stringify(path)})`).join(', ')}], plugins=[counts]))`;
  if (baseline.stdin.split(line).length !== 2) throw new Error('Expected exactly one pytest invocation line.');
  return Object.freeze({ ...baseline, stdin: baseline.stdin.replace(line, args) });
}

export interface BaselinePytestEvidence {
  /** Confirmed terminal container status, not the Docker CLI status. Null if not confirmed. */
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly oom: boolean;
  readonly stdout: { readonly text: string; readonly truncated: boolean };
  readonly stderr: { readonly text: string; readonly truncated: boolean };
}

/** Accept only a successful run from the trusted broker with complete, bounded capture. */
export function validateBaselinePytestEvidence(evidence: BaselinePytestEvidence): boolean {
  return evidence?.exitCode === 0 && readPytestCounts(evidence) !== undefined;
}

/** Exit 1 is evidence only when the trusted pytest wrapper observed test
 * failures, with a matching Docker terminal state and complete output. */
export function readPytestCounts(evidence: BaselinePytestEvidence) {
  if ((evidence?.exitCode !== 0 && evidence?.exitCode !== 1) || evidence.timedOut !== false || evidence.aborted !== false ||
      evidence.oom !== false || evidence.stdout?.truncated !== false || evidence.stderr?.truncated !== false) return;
  const { stdout: { text }, stderr } = evidence;
  if (typeof text !== 'string' || typeof stderr.text !== 'string' ||
      Buffer.byteLength(text) > logLimit || Buffer.byteLength(stderr.text) > logLimit) return;
  const start = text.indexOf(prefix);
  if (start === -1 || (start > 0 && text[start - 1] !== '\n') || start !== text.lastIndexOf(prefix)) return;
  const result = marker.exec(text.slice(start));
  if (!result || Number(result[8]) !== evidence.exitCode || result[3] !== '0' ||
      (evidence.exitCode === 0 ? result[1] === '0' || result[2] !== '0' : result[2] === '0')) return;
  const [, passed, failed, errors, skipped, passedSha256, skippedSha256, failedSha256] = result;
  if (failed === '0' && errors === '0' && failedSha256 !== EMPTY_SHA256) return;
  return {
    passed: Number(passed), failed: Number(failed), errors: Number(errors), skipped: Number(skipped),
    passedSha256, skippedSha256, failedSha256,
  };
}
