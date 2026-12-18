const python = '/usr/local/bin/python';
const deps = '/tmp/deps';
const work = '/work';
const logLimit = 64 * 1024;
const prefix = 'ARIMA_BASELINE_PYTEST_V1 ';
const count = '(0|[1-9][0-9]{0,8})';
const marker = new RegExp(`^${prefix}\\{"passed":${count},"failed":${count},"errors":${count},"skipped":${count},"exit":([0-9]{1,3})\\}\\n(?![\\s\\S])`);

const wrapper = `
import json
import os
import sys


def main():
    deps = ${JSON.stringify(deps)}
    work = ${JSON.stringify(work)}
    if not os.path.isdir(deps) or not os.path.isdir(work):
        raise RuntimeError('built baseline directories are missing')
    for name in tuple(os.environ):
        if name.startswith('PYTEST_'):
            del os.environ[name]
    os.environ['PYTEST_DISABLE_PLUGIN_AUTOLOAD'] = '1'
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
            return result

    counts = Counts()
    # In-memory capture works without requiring a writable temporary directory.
    code = int(pytest.main(['-q', '-p', 'no:cacheprovider', '--capture=sys', work], plugins=[counts]))
    if counts.result is None or any(value > 999999999 for value in counts.result.values()) or not 0 <= code <= 255:
        raise RuntimeError('missing or out-of-range pytest result')
    counts.result['exit'] = code
    sys.stdout.write('\\n' + ${JSON.stringify(prefix)} + json.dumps(counts.result, separators=(',', ':')) + '\\n')
    sys.stdout.flush()
    raise SystemExit(code)


main()
`;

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
  if (evidence?.exitCode !== 0 || evidence.timedOut !== false || evidence.aborted !== false || evidence.oom !== false ||
      evidence.stdout?.truncated !== false || evidence.stderr?.truncated !== false) return false;
  const { stdout: { text }, stderr } = evidence;
  if (typeof text !== 'string' || typeof stderr.text !== 'string' ||
      Buffer.byteLength(text) > logLimit || Buffer.byteLength(stderr.text) > logLimit) return false;
  const start = text.indexOf(prefix);
  if (start === -1 || (start > 0 && text[start - 1] !== '\n') || start !== text.lastIndexOf(prefix)) return false;
  const result = marker.exec(text.slice(start));
  return result !== null && result[1] !== '0' && result[2] === '0' && result[3] === '0' && result[5] === '0';
}
