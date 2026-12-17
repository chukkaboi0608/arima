import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { buildBaselinePlan } from '../src/adapters/docker.js';

const owner = '12345678-1234-4234-8234-123456789abc';
const name = `nemesis-baseline-${owner}`;
const host = '--host=unix:///var/run/docker.sock';

function fixture(t: TestContext, prefix = 'nemesis-docker-') {
  const cwd = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const baseline = join(cwd, '.nemesis', 'baseline');
  const source = join(baseline, 'source');
  const deps = join(baseline, 'deps');
  mkdirSync(source, { recursive: true });
  mkdirSync(deps);
  return { cwd, baseline, source, deps };
}

test('baseline create argv pins the workload, sandbox and only two readonly binds', t => {
  const { cwd, source, deps } = fixture(t);
  assert.deepEqual(buildBaselinePlan(cwd, owner).create, [
    host, 'create', '--name', name, '--label', `nemesis.baseline.owner=${owner}`,
    '--pull=never', '--network=none', '--read-only', '--cap-drop=ALL',
    '--security-opt=no-new-privileges', '--user=65534:65534', '--cpus=2',
    '--memory=2g', '--memory-swap=2g', '--pids-limit=128',
    '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=64m',
    '--mount', `type=bind,src=${source},dst=/work,readonly,bind-recursive=disabled`,
    '--mount', `type=bind,src=${deps},dst=/deps,readonly,bind-recursive=disabled`,
    '--workdir', '/work', '--env', 'PYTHONPATH=/deps:/work',
    '--env', 'PYTEST_DISABLE_PLUGIN_AUTOLOAD=1', '--env', 'PYTHONDONTWRITEBYTECODE=1',
    '--env', 'HOME=/tmp',
    'python@sha256:2ca02f32b4d9d893863367ce07ec1972819f476dd38d8612f2a9cb6a41cbb727',
    'python', '-m', 'pytest', '-q', '-p', 'no:cacheprovider',
  ]);
});

test('name lookup reads ownership; lifecycle argv requires a full container ID', t => {
  const { cwd } = fixture(t);
  const plan = buildBaselinePlan(cwd, owner);
  const id = 'a'.repeat(64);
  assert.deepEqual(plan.recover, [host, 'inspect', '--type=container', '--format',
    '[{{json .Id}},{{json (index .Config.Labels "nemesis.baseline.owner")}}]', name]);
  assert.deepEqual(plan.forId(id), {
    start: [host, 'start', '--attach', id],
    inspect: [host, 'inspect', '--type=container', '--format', '{{json .State}}', id],
    kill: [host, 'kill', id],
    remove: [host, 'rm', '-f', id],
  });
  for (const invalid of [name, id.slice(0, 12), '--help', `${id}\n`]) {
    assert.throws(() => plan.forId(invalid), /full container ID/);
  }
  assert.throws(() => buildBaselinePlan(cwd, '--label'), /Invalid baseline owner/);
});

test('rejects symlinked input roots and parents, even when they resolve to directories', t => {
  const { cwd, baseline, source, deps } = fixture(t);
  for (const path of [source, deps, baseline, dirname(baseline)]) {
    const target = `${path}-real`;
    renameSync(path, target);
    symlinkSync(target, path);
    assert.throws(() => buildBaselinePlan(cwd, owner), /real directories/);
    rmSync(path);
    renameSync(target, path);
  }
  const alias = join(cwd, 'alias');
  symlinkSync(cwd, alias);
  assert.throws(() => buildBaselinePlan(alias, owner), /Unsafe baseline workspace path/);
});

test('rejects unsafe bind paths and non-directory inputs', t => {
  for (const prefix of ['nemesis,inject-', 'nemesis:inject-', 'nemesis\n-']) {
    const { cwd } = fixture(t, prefix);
    assert.throws(() => buildBaselinePlan(cwd, owner), /Unsafe baseline workspace path/);
  }
  const { cwd, deps } = fixture(t);
  rmSync(deps, { recursive: true });
  writeFileSync(deps, 'not a directory');
  assert.throws(() => buildBaselinePlan(cwd, owner), /real directories/);
});
