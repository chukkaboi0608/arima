import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, normalize } from 'node:path';

const docker = '/usr/bin/docker';
const host = '--host=unix:///var/run/docker.sock';
const ownerKey = 'nemesis.baseline.owner';
const image = 'python@sha256:2ca02f32b4d9d893863367ce07ec1972819f476dd38d8612f2a9cb6a41cbb727';
const controlTimeout = 10_000;
const logLimit = 64 * 1024; // Bytes retained per stream; pipes are still drained.

function isContainerId(value: unknown): value is string {
  return typeof value === 'string' && value.length === 64 && /^[a-f0-9]+$/.test(value);
}

/** Build argv only. The runner always supplies its own cwd and ownership token. */
export function buildBaselinePlan(cwd: string, owner: string) {
  if (owner.length !== 36 || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(owner)) {
    throw new Error('Invalid baseline owner.');
  }
  if (!isAbsolute(cwd) || normalize(cwd) !== cwd || /[^/a-zA-Z0-9._-]/.test(cwd) || realpathSync(cwd) !== cwd) {
    throw new Error('Unsafe baseline workspace path.');
  }
  const privateRoot = join(cwd, '.nemesis');
  const baseline = join(privateRoot, 'baseline');
  const source = join(baseline, 'source');
  const deps = join(baseline, 'deps');
  for (const path of [privateRoot, baseline, source, deps]) {
    if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) {
      throw new Error('Baseline inputs must be real directories.');
    }
  }
  const name = `nemesis-baseline-${owner}`;
  return {
    create: [host, 'create', '--name', name, '--label', `${ownerKey}=${owner}`,
      '--pull=never', '--network=none', '--read-only', '--cap-drop=ALL',
      '--security-opt=no-new-privileges', '--user=65534:65534', '--cpus=2',
      '--memory=2g', '--memory-swap=2g', '--pids-limit=128',
      '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=64m',
      '--mount', `type=bind,src=${source},dst=/work,readonly,bind-recursive=disabled`,
      '--mount', `type=bind,src=${deps},dst=/deps,readonly,bind-recursive=disabled`,
      '--workdir', '/work', '--env', 'PYTHONPATH=/deps:/work',
      '--env', 'PYTEST_DISABLE_PLUGIN_AUTOLOAD=1', '--env', 'PYTHONDONTWRITEBYTECODE=1',
      '--env', 'HOME=/tmp', image, 'python', '-m', 'pytest', '-q', '-p', 'no:cacheprovider'],
    recover: [host, 'inspect', '--type=container', '--format',
      `[{{json .Id}},{{json (index .Config.Labels "${ownerKey}")}}]`, name],
    forId(id: string) {
      if (!isContainerId(id)) throw new Error('Expected a full container ID.');
      return {
        start: [host, 'start', '--attach', id],
        inspect: [host, 'inspect', '--type=container', '--format', '{{json .State}}', id],
        kill: [host, 'kill', id],
        remove: [host, 'rm', '-f', id],
      };
    },
  };
}

function capture() {
  const bytes = Buffer.alloc(logLimit);
  let size = 0;
  let truncated = false;
  return {
    add(chunk: Buffer) {
      const count = Math.min(chunk.length, bytes.length - size);
      chunk.copy(bytes, size, 0, count);
      size += count;
      truncated ||= count < chunk.length;
    },
    result: () => ({ text: bytes.toString('utf8', 0, size), truncated }),
  };
}

function run(args: string[], timeout = controlTimeout) {
  return new Promise<{ ok: boolean; timedOut: boolean; stdout: ReturnType<ReturnType<typeof capture>['result']>;
    stderr: ReturnType<ReturnType<typeof capture>['result']> }>(resolve => {
    const stdout = capture();
    const stderr = capture();
    let timedOut = false;
    let failed = false;
    const child = spawn(docker, args, {
      shell: false, env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeout);
    child.stdout.on('data', stdout.add);
    child.stderr.on('data', stderr.add);
    child.on('error', () => { failed = true; });
    child.once('close', code => {
      clearTimeout(timer);
      resolve({ ok: !failed && !timedOut && code === 0, timedOut,
        stdout: stdout.result(), stderr: stderr.result() });
    });
  });
}

function readJson(result: Awaited<ReturnType<typeof run>>): unknown {
  if (!result.ok || result.stdout.truncated) return undefined;
  try { return JSON.parse(result.stdout.text); } catch { return undefined; }
}

/** Trusted local operator only. Do not expose this broker or its logs to a model. */
export async function runBaseline() {
  if (process.platform !== 'linux') throw new Error('The baseline broker requires Linux.');
  const owner = randomUUID();
  const plan = buildBaselinePlan(process.cwd(), owner);
  const created = await run(plan.create);
  const candidate = created.stdout.text.trim();
  const cleanCreate = created.ok && !created.stdout.truncated && isContainerId(candidate);
  let id = candidate;
  if (!cleanCreate) {
    const found = readJson(await run(plan.recover));
    if (!Array.isArray(found) || found.length !== 2 || !isContainerId(found[0]) || found[1] !== owner) {
      throw new Error('Docker create failed; no owned container was identified.');
    }
    id = found[0];
  }

  const args = plan.forId(id);
  let killAttempted = false;
  async function kill() {
    killAttempted = true;
    await run(args.kill); // May already have exited; forced removal still runs.
  }
  try {
    if (!cleanCreate) throw new Error('Docker create failed.');
    const attached = await run(args.start, 120_000);
    if (!attached.ok) await kill();
    const state = readJson(await run(args.inspect)) as Record<string, unknown> | undefined;
    if (!state || (state.Status !== 'exited' && state.Status !== 'dead') ||
        typeof state.ExitCode !== 'number' || !Number.isInteger(state.ExitCode) ||
        typeof state.OOMKilled !== 'boolean') throw new Error('Docker did not report a terminal baseline state.');
    return { exitCode: state.ExitCode, timedOut: attached.timedOut, oom: state.OOMKilled,
      stdout: attached.stdout, stderr: attached.stderr };
  } catch (error) {
    if (!killAttempted) await kill();
    throw error;
  } finally {
    if (!(await run(args.remove)).ok) throw new Error(`Docker could not remove owned container ${id}.`);
  }
}
