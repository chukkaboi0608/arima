import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithStdioTuple } from 'node:child_process';
import { BASELINE_PYTHON_IMAGE, buildBaselineInstallPlan } from './baseline-install.js';

const installerSuffix = [BASELINE_PYTHON_IMAGE, '-I', '-B', '-c', buildBaselineInstallPlan().create.at(-1)];
const docker = '/usr/bin/docker';
const host = '--host=unix:///var/run/docker.sock';
const byteLimit = 64 * 1024 * 1024;
const defaultOutputLimit = 64 * 1024;
const maxTimer = 2 ** 31 - 1;
const commands = ['create', 'cp', 'start', 'inspect', 'kill', 'rm', 'commit', 'image'] as const;
export type BaselineDockerCommand = typeof commands[number];

export interface BaselineDockerExecOptions {
  timeoutMs: number;
  /** Wait this long after TERM before KILL, and again after KILL before detaching. */
  killGraceMs?: number;
  signal?: AbortSignal;
  stdin?: Uint8Array;
  stdoutLimitBytes?: number;
  stderrLimitBytes?: number;
}

export interface BaselineDockerCapture {
  bytes: Buffer;
  truncated: boolean;
}

export interface BaselineDockerExecResult {
  /** A clean CLI exit with complete input delivery to its pipe and complete capture. */
  ok: boolean;
  /** Docker CLI status, not container state; null if not observed. */
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  error?: Error;
  stdout: BaselineDockerCapture;
  stderr: BaselineDockerCapture;
}

type PipedSpawnOptions = SpawnOptionsWithStdioTuple<'pipe', 'pipe', 'pipe'>;
type BaselineDockerChild = Pick<ChildProcessWithoutNullStreams, 'stdin' | 'stdout' | 'stderr'> & {
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'exit' | 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  kill(signal: 'SIGTERM' | 'SIGKILL'): boolean;
  unref(): void;
};
export type BaselineDockerSpawn = (file: string, args: readonly string[], options: PipedSpawnOptions) => BaselineDockerChild;

function boundedInteger(name: string, value: number, min: number, max: number) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer in [${min}, ${max}].`);
  }
  return value;
}

function capture(limit: number) {
  let bytes: Buffer | undefined;
  let size = 0;
  let truncated = false;
  return {
    add(chunk: Buffer) {
      const count = Math.min(chunk.length, limit - size);
      if (count > 0) {
        bytes ??= Buffer.alloc(limit);
        chunk.copy(bytes, size, 0, count);
        size += count;
      }
      truncated ||= count < chunk.length;
    },
    result: (): BaselineDockerCapture => ({ bytes: bytes?.subarray(0, size) ?? Buffer.alloc(0), truncated }),
  };
}

/** For trusted baseline argv only. This controls the CLI, never container cleanup or reconciliation. */
export async function execBaselineDocker(
  command: BaselineDockerCommand,
  args: readonly string[],
  options: BaselineDockerExecOptions,
  spawnChild: BaselineDockerSpawn = spawn,
): Promise<BaselineDockerExecResult> {
  if (!commands.includes(command)) throw new TypeError('Unsupported baseline Docker command.');
  if (command === 'image' && (args.length !== 2 || args[0] !== 'rm' ||
      typeof args[1] !== 'string' || !/^arima-baseline:[a-f0-9]{32}(?![\s\S])/.test(args[1]))) {
    throw new TypeError('Baseline Docker image command requires rm and one exact owned tag.');
  }
  const argv = [host, command, ...args];
  // Docker global flags can also be parsed after the command. Exempt only the
  // Python -c in the exact installer tail, never an earlier Docker argument.
  const suffixStart = argv.length - installerSuffix.length;
  const installerCodeFlag = command === 'create' && suffixStart >= 2 &&
    installerSuffix.every((arg, index) => arg === argv[suffixStart + index]) ? argv.length - 2 : -1;
  for (let index = 2; index < argv.length; index++) {
    const arg = argv[index];
    if (typeof arg !== 'string' || arg.includes('\0') ||
        /^--(?:host|context|config)(?:=|$)/.test(arg) ||
        (/^-(?!-)[^=]*[Hc]/.test(arg) && !(index === installerCodeFlag && arg === '-c'))) {
      throw new TypeError('Invalid baseline Docker argument or Docker connection override.');
    }
  }
  const timeout = boundedInteger('timeoutMs', options.timeoutMs, 1, maxTimer);
  const grace = boundedInteger('killGraceMs', options.killGraceMs ?? 1_000, 1, maxTimer);
  const stdout = capture(boundedInteger('stdoutLimitBytes', options.stdoutLimitBytes ?? defaultOutputLimit, 0, byteLimit));
  const stderr = capture(boundedInteger('stderrLimitBytes', options.stderrLimitBytes ?? defaultOutputLimit, 0, byteLimit));
  const { signal, stdin } = options;
  if (stdin !== undefined && !(stdin instanceof Uint8Array)) throw new TypeError('stdin must be bytes.');
  if (stdin && stdin.byteLength > byteLimit) throw new RangeError('stdin exceeds 64 MiB.');

  return new Promise(resolve => {
    let child: ReturnType<BaselineDockerSpawn> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    let detach: ReturnType<typeof setTimeout> | undefined;
    type StopReason = 'timeout' | 'abort' | 'error';
    let stopped: StopReason | undefined;
    let done = false;
    let exited = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let inputFinished = !stdin?.byteLength;
    let error: Error | undefined;

    function finish(closed: boolean) {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      clearTimeout(escalation);
      clearTimeout(detach);
      signal?.removeEventListener('abort', abort);
      child?.stdout.off('data', stdout.add);
      child?.stderr.off('data', stderr.add);
      if (!closed && child) {
        // An unreaped CLI or inherited pipe must not make the bounded call hang.
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
      }
      const out = stdout.result();
      const err = stderr.result();
      resolve({
        ok: closed && exited && exitCode === 0 && exitSignal === null && !stopped && !error &&
          inputFinished && !out.truncated && !err.truncated,
        exitCode, exitSignal, timedOut: stopped === 'timeout', aborted: stopped === 'abort',
        ...(error ? { error } : {}), stdout: out, stderr: err,
      });
    }

    function kill(sig: 'SIGTERM' | 'SIGKILL') {
      if (exited) return;
      try { child?.kill(sig); } catch (cause) { error ??= asError(cause); }
    }

    function stop(reason: StopReason) {
      if (done || stopped) return;
      stopped = reason;
      if (!child) { finish(false); return; }
      clearTimeout(deadline);
      escalation = setTimeout(() => {
        detach = setTimeout(() => finish(false), grace);
        kill('SIGKILL');
      }, grace);
      child.stdin.destroy();
      kill('SIGTERM');
    }

    function abort() { stop('abort'); }
    function failed(cause: unknown) {
      if (done) return;
      error ??= asError(cause);
      stop('error');
    }

    if (signal?.aborted) { abort(); return; }
    try {
      child = spawnChild(docker, argv, {
        shell: false,
        env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (cause) {
      error = asError(cause);
      finish(false);
      return;
    }
    child.on('error', failed);
    child.on('exit', (code: number | null, sig: NodeJS.Signals | null) => {
      exited = true;
      exitCode = code;
      exitSignal = sig;
    });
    child.on('close', () => finish(true));
    child.stdin.on('error', failed);
    child.stdout.on('error', failed);
    child.stderr.on('error', failed);
    child.stdin.once('finish', () => { inputFinished = true; });
    child.stdout.on('data', stdout.add);
    child.stderr.on('data', stderr.add);
    deadline = setTimeout(() => stop('timeout'), timeout);
    signal?.addEventListener('abort', abort, { once: true });
    // Covers abort during spawn, before the listener was installed.
    if (signal?.aborted) { abort(); return; }
    try {
      if (stdin?.byteLength) child.stdin.end(Buffer.from(stdin));
      else child.stdin.end();
    } catch (cause) { failed(cause); }
  });
}

function asError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}
