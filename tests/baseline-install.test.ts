import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  BASELINE_PYTHON_IMAGE, buildBaselineInstallPlan, validateBaselineInstallEvidence,
  type BaselineInstallEvidence,
} from '../src/adapters/baseline-install.js';

const digest = '05b04ecbd415b3a34cc9a9399fb8da733e8f53f002d7f70a36153f78f341d7e8';
const success = `{"files":511,"sha256":"${digest}"}\n`;
const plan = buildBaselineInstallPlan();
const script = plan.create.at(-1)!;

test('installer create and pip argv pin isolation and exactly seven offline wheels', () => {
  assert.equal(BASELINE_PYTHON_IMAGE,
    'python@sha256:2ca02f32b4d9d893863367ce07ec1972819f476dd38d8612f2a9cb6a41cbb727');
  assert.deepEqual(plan.create.slice(0, -1), [
    'create', '--pull=never', '--network=none', '--cap-drop=ALL', '--security-opt=no-new-privileges',
    '--user=65534:65534', '--workdir=/', '--cpus=2', '--memory=256m', '--memory-swap=256m',
    '--pids-limit=64', '--entrypoint=/usr/local/bin/python', BASELINE_PYTHON_IMAGE, '-I', '-B', '-c',
  ]);
  assert.deepEqual([plan.wheelhouse, plan.target, plan.timeoutMs, plan.logLimit],
    ['/wheelhouse', '/tmp/deps', 120_000, 65536]);
  const pip = script.match(/subprocess\.run\((\[.*\]), cwd='\/', check=True,/);
  assert.ok(pip);
  assert.deepEqual(JSON.parse(pip[1]), [
    '/usr/local/bin/python', '-I', '-B', '-m', 'pip', '--isolated', '--disable-pip-version-check',
    '--no-input', 'install', '--no-index', '--no-deps', '--no-compile', '--no-cache-dir', '--target', '/tmp/deps',
    '/wheelhouse/iniconfig-2.1.0-py3-none-any.whl',
    '/wheelhouse/packaging-26.0-py3-none-any.whl',
    '/wheelhouse/pluggy-1.6.0-py3-none-any.whl',
    '/wheelhouse/pycodestyle-2.14.0-py2.py3-none-any.whl',
    '/wheelhouse/pygments-2.19.2-py3-none-any.whl',
    '/wheelhouse/pytest-9.0.2-py3-none-any.whl',
    '/wheelhouse/six-1.17.0-py2.py3-none-any.whl',
  ]);
  assert.match(script, /env=\{'PATH': '\/usr\/local\/bin:\/usr\/bin:\/bin', 'HOME': '\/tmp',\s*'PIP_CONFIG_FILE': '\/dev\/null'\}, stdout=sys.stderr/);
  assert.ok(script.includes(`tree_digest("/tmp/deps") != (511, '${digest}')`));
  assert.ok(script.includes(`sys.stdout.write(${JSON.stringify(success)})`));
});

test('evidence requires clean completion, intact streams and the exact success line', () => {
  const ok: BaselineInstallEvidence = {
    exitCode: 0, timedOut: false, oom: false,
    stdout: { text: success, truncated: false }, stderr: { text: 'pip diagnostic\n', truncated: false },
  };
  assert.equal(validateBaselineInstallEvidence(ok), true);
  for (const change of [
    { exitCode: 1 }, { exitCode: null }, { timedOut: true }, { oom: true },
    { stdout: { ...ok.stdout, truncated: true } }, { stderr: { ...ok.stderr, truncated: true } },
    { stderr: { text: 'é'.repeat(plan.logLimit / 2 + 1), truncated: false } },
    ...['', success.trimEnd(), ` ${success}`, `${success}${success}`, success.replace('511', '510'),
      success.replace(digest, '0'.repeat(64)), success.replace('{', '{"files":511,')]
      .map(text => ({ stdout: { text, truncated: false } })),
  ]) assert.equal(validateBaselineInstallEvidence({ ...ok, ...change }), false);
  assert.equal(validateBaselineInstallEvidence({ ...ok, timedOut: undefined } as unknown as BaselineInstallEvidence), false);
});

test('trusted Python hashes sorted UTF-8 paths and rejects unsafe or oversized trees',
  { skip: process.platform !== 'linux' }, t => {
    // Call the actual verifier against synthetic files; do not run pip or Docker.
    const verifier = script.replace(/\nmain\(\)\s*$/, '\nprint(tree_digest(sys.argv[1])[1])\n');
    assert.notEqual(verifier, script);
    const root = mkdtempSync(join(tmpdir(), 'baseline-install-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const files = [['𐀀.py', 'raise RuntimeError()'], ['\uE000.py', 'two'], ['a/file', 'three']] as const;
    mkdirSync(join(root, 'a'));
    for (const [name, data] of files) writeFileSync(join(root, name), data);
    const expected = createHash('sha256');
    for (const [name, data] of [...files].sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)))) {
      expected.update(name).update('\0').update(createHash('sha256').update(data).digest());
    }
    const verify = () => spawnSync('python3', ['-I', '-B', '-c', verifier, root],
      { encoding: 'utf8', timeout: 5000, shell: false });
    const result = verify();
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      t.skip('python3 is not installed');
      return;
    }
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `${expected.digest('hex')}\n`);
    symlinkSync('a/file', join(root, 'link'));
    assert.match(verify().stderr, /not a directory or singly linked regular file/);
    rmSync(join(root, 'link'));
    truncateSync(join(root, 'a/file'), 8 * 1024 * 1024 + 1);
    assert.match(verify().stderr, /oversized installed file/);
  });
