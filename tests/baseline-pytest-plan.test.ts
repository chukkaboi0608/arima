import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  buildBaselinePytestPlan, EMPTY_SHA256, readPytestCounts, validateBaselinePytestEvidence,
  type BaselinePytestEvidence,
} from '../src/adapters/baseline-pytest-plan.js';

const image = `sha256:${'c'.repeat(64)}`;
const plan = buildBaselinePytestPlan(image);
const prefix = 'ARIMA_BASELINE_PYTEST_V2 ';
const marker = (passed = 42, failed = 0, errors = 0, skipped = 1, exit = 0,
  passedSha256 = 'a'.repeat(64), skippedSha256 = 'a'.repeat(64), failedSha256 = EMPTY_SHA256) =>
  `${prefix}${JSON.stringify({ passed, failed, errors, skipped, passedSha256, skippedSha256, failedSha256, exit })}\n`;
const digest = (ids: string[]) => createHash('sha256').update([...ids].sort().join('\n')).digest('hex');

function evidence(text = marker(), exitCode = 0): BaselinePytestEvidence {
  return {
    exitCode, timedOut: false, aborted: false, oom: false,
    stdout: { text, truncated: false }, stderr: { text: 'diagnostic\n', truncated: false },
  };
}

test('plans only the fixed isolated invocation by full immutable image ID', () => {
  assert.deepEqual(plan.create, [
    'create', '--interactive', '--pull=never', '--network=none', '--read-only', '--ipc=none', '--cap-drop=ALL',
    '--security-opt=no-new-privileges', '--no-healthcheck', '--user=65534:65534', '--workdir=/work',
    '--cpus=2', '--memory=256m', '--memory-swap=256m', '--pids-limit=64', '--entrypoint=/usr/local/bin/python',
    image, '-I', '-B', '-S', '-',
  ]);
  assert.deepEqual([plan.timeoutMs, plan.logLimit], [120_000, 65536]);
  assert.ok(Object.isFrozen(plan) && Object.isFrozen(plan.create));
  for (const bad of ['python:latest', `python@${image}`, '--privileged', image.slice(0, -1), image.toUpperCase(),
    ` ${image}`, `${image}\n`, `${image}\0`]) {
    assert.throws(() => buildBaselinePytestPlan(bad), /full derived baseline image ID/);
  }
});

test('accepts only successful positive results with a unique canonical final marker', () => {
  const good = marker();
  assert.equal(validateBaselinePytestEvidence(evidence(good)), true);
  assert.deepEqual(readPytestCounts(evidence(good)), {
    passed: 42, failed: 0, errors: 0, skipped: 1, passedSha256: 'a'.repeat(64),
    skippedSha256: 'a'.repeat(64), failedSha256: EMPTY_SHA256,
  });
  assert.equal(validateBaselinePytestEvidence(evidence(`not a summary\n\n${good}`)), true);
  assert.equal(validateBaselinePytestEvidence(evidence(marker(1, 0, 0, 0))), true);
  for (const bad of [
    '', '42 passed, 1 skipped in 0.02s\n', ` ${good}`, `inline:${good}`, good.trimEnd(),
    good.replace(/\n$/, '\r\n'), `${good}\n`, `${good}late output\n`, `${good}${good}`,
    `${prefix}malformed\n${good}`, good.replace('{', '{"passed":42,'), good.replace('{', '{"extra":0,'),
    good.replace('"errors":0,', ''), good.replace('"passed":42', '"passed": 42'),
    good.replace('42', '042'), good.replace('42', '4.2e1'), good.replace('42', '"42"'),
    good.replace('42', 'true'), marker(0), marker(42, 1), marker(42, 0, 1),
    marker(42, 0, 0, 1, 0, 'a'.repeat(63)),
    marker(42, 0, 0, 1, 0, 'A'.repeat(64)),
    good.replace(/,"passedSha256":"[0-9a-f]{64}"/, ''),
    marker(42, 0, 0, 1, 0, 'a'.repeat(64), 'a'.repeat(64), 'b'.repeat(64)),
    marker(-1), marker(1_000_000_000), marker(42, 0, 0, -1), marker(42, 0, 0, 1, 1),
  ]) assert.equal(validateBaselinePytestEvidence(evidence(bad)), false, JSON.stringify(bad));
});

test('a valid marker never overrides incomplete, canceled, timed out or oversized evidence', () => {
  const ok = evidence();
  const oversized = 'é'.repeat(plan.logLimit / 2 + 1);
  for (const bad of [
    { exitCode: 1 }, { exitCode: null }, { timedOut: true }, { aborted: true }, { oom: true },
    { stdout: { ...ok.stdout, truncated: true } }, { stderr: { ...ok.stderr, truncated: true } },
    { stdout: { text: `${oversized}\n${marker()}`, truncated: false } },
    { stderr: { text: oversized, truncated: false } },
    { stdout: { text: '', truncated: false }, stderr: { text: marker(), truncated: false } },
  ]) assert.equal(validateBaselinePytestEvidence({ ...ok, ...bad }), false);
  assert.equal(validateBaselinePytestEvidence({ ...ok, aborted: undefined } as unknown as BaselinePytestEvidence), false);
});

test('wrapper uses structured hook stats from synthetic pytest, not reported text', t => {
  const root = mkdtempSync(join(tmpdir(), 'baseline-pytest-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const deps = join(root, 'deps');
  const work = join(root, 'work');
  mkdirSync(deps);
  mkdirSync(work);
  writeFileSync(join(work, 'pytest.py'), 'raise AssertionError("imported pytest from source")\n');
  writeFileSync(join(deps, 'pytest.py'), `
import os
import sys
from types import SimpleNamespace


def hookimpl(**kwargs):
    assert kwargs == {'wrapper': True, 'tryfirst': True}
    return lambda hook: hook


def main(args, *, plugins):
    assert sys.flags.isolated and sys.flags.dont_write_bytecode and sys.flags.no_site
    assert os.environ['PYTEST_DISABLE_PLUGIN_AUTOLOAD'] == '1'
    assert 'PYTEST_ADDOPTS' not in os.environ and 'PYTEST_PLUGINS' not in os.environ
    assert os.environ['HOME'] == os.environ['TMPDIR'] == ${JSON.stringify(root)}
    assert args == ['-q', '-p', 'no:cacheprovider', '--capture=sys', '--basetemp',
                    os.path.join(os.environ['TMPDIR'], 'pytest'), ${JSON.stringify(work)}]
    assert sys.path[-2:] == [${JSON.stringify(deps)}, ${JSON.stringify(work)}]
    assert len(plugins) == 1
    mode = os.environ['SYNTHETIC_MODE']
    print('999 passed in 0.01s', end='')
    reporter = SimpleNamespace(stats={})
    def lookup(name):
        assert name == 'terminalreporter'
        return None if mode == 'missing' else reporter
    session = SimpleNamespace(config=SimpleNamespace(pluginmanager=SimpleNamespace(get_plugin=lookup)))
    hook = plugins[0].pytest_sessionfinish(session)
    next(hook)
    reporter.stats.update(passed=[SimpleNamespace(nodeid='t.py::a'), SimpleNamespace(nodeid='t.py::b')],
                          skipped=[SimpleNamespace(nodeid='t.py::s')])
    if mode == 'anonymous':
        reporter.stats['passed'][0] = None
    if mode == 'bad':
        reporter.stats.update(failed=[SimpleNamespace(nodeid='t.py::f')],
                              error=[SimpleNamespace(nodeid='t.py::e1'),
                                     SimpleNamespace(nodeid='t.py::e2'),
                                     SimpleNamespace(nodeid='t.py::e3')])
    try:
        hook.send(None)
    except StopIteration:
        pass
    return 1 if mode == 'bad' else 0
`);
  // Exercise stats and reporting without pretending the host fixture is a read-only image.
  const wrapper = plan.stdin.replace(/\nmain\(\)\s*$/, () =>
    `\nreport(run_pytest(${JSON.stringify(deps)}, ${JSON.stringify(work)}, ${JSON.stringify(root)}))\n`);
  assert.notEqual(wrapper, plan.stdin);
  const run = (mode: string) => spawnSync('python3', plan.create.slice(-4), {
    cwd: work, input: wrapper, encoding: 'utf8', timeout: 5000, shell: false,
    env: { ...process.env, PYTEST_ADDOPTS: '--unexpected', PYTEST_PLUGINS: 'unexpected', SYNTHETIC_MODE: mode },
  });
  const good = run('good');
  if ((good.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
    t.skip('python3 is not installed');
    return;
  }
  assert.equal(good.status, 0, good.stderr);
  assert.equal(good.stdout, `999 passed in 0.01s\n${marker(2, 0, 0, 1, 0,
    digest(['t.py::a', 't.py::b']), digest(['t.py::s']))}`);
  assert.equal(validateBaselinePytestEvidence(evidence(good.stdout, good.status)), true);
  const bad = run('bad');
  assert.equal(bad.status, 1, bad.stderr);
  assert.equal(bad.stdout, `999 passed in 0.01s\n${marker(2, 1, 3, 1, 1,
    digest(['t.py::a', 't.py::b']), digest(['t.py::s']), digest(['t.py::e1', 't.py::e2', 't.py::e3', 't.py::f']))}`);
  assert.equal(validateBaselinePytestEvidence(evidence(bad.stdout, bad.status)), false);
  const anonymous = run('anonymous');
  assert.equal(anonymous.status, 1, anonymous.stderr);
  assert.match(anonymous.stderr, /pytest report without a test identity/);
  const missing = run('missing');
  assert.equal(missing.status, 1, missing.stderr);
  assert.match(missing.stderr, /missing or out-of-range pytest result/);
  assert.equal(missing.stdout.includes(prefix), false);
});

test('Python validation rejects unsafe modes, symlinks and writable dependency layers',
  { skip: process.platform !== 'linux' }, t => {
    const root = mkdtempSync(join(tmpdir(), 'baseline-pytest-layout-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const parent = join(root, 'install');
    const deps = join(parent, 'deps');
    const scratch = join(root, 'scratch');
    mkdirSync(parent, { mode: 0o700 });
    mkdirSync(deps, { mode: 0o700 });
    mkdirSync(scratch, { mode: 0o700 });
    const run = (validator: 'deps' | 'scratch', path: string) => spawnSync('python3', plan.create.slice(-4), {
      input: plan.stdin.replace(/\nmain\(\)\s*$/, () => `\nvalidate_${validator}(${JSON.stringify(path)})\n`),
      encoding: 'utf8', timeout: 5000, shell: false,
    });
    const reject = (result: ReturnType<typeof run>, message: RegExp) => {
      assert.equal(result.status, 1, result.stderr);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, message);
    };
    chmodSync(parent, 0o755);
    const parentMode = run('deps', deps);
    if ((parentMode.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      t.skip('python3 is not installed');
      return;
    }
    reject(parentMode, /baseline install parent must be owned by the runner with mode 0700/);
    chmodSync(parent, 0o700);
    chmodSync(deps, 0o750);
    reject(run('deps', deps), /baseline dependencies must be owned by the runner with mode 0700/);
    chmodSync(deps, 0o700);
    reject(run('deps', deps), /baseline dependencies must be on a read-only filesystem/);
    const noFollow = /NotADirectoryError|Too many levels of symbolic links/;
    const link = join(root, 'linked-install');
    symlinkSync(parent, link);
    reject(run('deps', join(link, 'deps')), noFollow);
    renameSync(deps, join(parent, 'real-deps'));
    symlinkSync('real-deps', deps);
    reject(run('deps', deps), noFollow);
    chmodSync(scratch, 0o1777);
    reject(run('scratch', scratch), /pytest scratch must be owned by the runner with mode 0700/);
    chmodSync(scratch, 0o700);
    if (process.geteuid?.() === 0) {
      reject(run('scratch', scratch), /pytest scratch must have a non-root owner/);
    } else {
      const good = run('scratch', scratch);
      assert.equal(good.status, 0, good.stderr);
    }
    const scratchLink = join(root, 'linked-scratch');
    symlinkSync(scratch, scratchLink);
    reject(run('scratch', scratchLink), noFollow);
  });
