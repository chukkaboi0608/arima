import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { closeSync, fstatSync, lstatSync, openSync, readSync, writeFileSync } from 'node:fs';
import { READ_LOCAL } from './files.js';

const umaskExec = `const{spawn}=require('node:child_process');const{writeSync}=require('node:fs');process.umask(0o077);const[file,...args]=process.argv.slice(1);const child=spawn(file,args,{shell:false,stdio:['inherit','pipe','pipe']});child.stdout.on('data',chunk=>writeSync(1,chunk));child.stderr.on('data',chunk=>writeSync(2,chunk));child.on('error',()=>{process.exitCode=1});child.on('exit',code=>{process.exitCode=code??1});`;

function spawnWithoutCoveragePropagation(file: string, argv: string[], options: Parameters<typeof spawn>[2]): ChildProcessWithoutNullStreams {
  // Node forcibly propagates NODE_V8_COVERAGE to child processes. Temporarily
  // remove this test-runner-only variable during the synchronous spawn call so
  // it cannot cross the exact role environment boundary.
  const coverage = process.env.NODE_V8_COVERAGE;
  delete process.env.NODE_V8_COVERAGE;
  try { return spawn(file, argv, options) as ChildProcessWithoutNullStreams; }
  finally { if (coverage !== undefined) process.env.NODE_V8_COVERAGE = coverage; }
}

export function readTirionCapture(path: string, limit: number): string {
  const fd = openSync(path, READ_LOCAL);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600) {
      throw new Error('Tirion capture is not private.');
    }
    const bytes = Buffer.allocUnsafe(limit + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = readSync(fd, bytes, size, bytes.length - size, null);
      if (!count) break;
      size += count;
    }
    if (size > limit) throw new Error('Tirion capture overflow.');
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size));
  } finally { closeSync(fd); }
}

/** The pinned Omega CLI is a Node launcher with an env-based shebang. Invoke
 * it through this process's Node binary so the role keeps its empty PATH. */
export function runOmegaChild(file: string, argv: string[], options: Parameters<typeof runTirionChild>[2]) {
  return runTirionChild(process.execPath, [file, ...argv], options);
}

/** The installed CLI exposes captured byte counts in result.evidence. Compare
 * both complete streams against those counts before parsing worker output. */
export function completeOmegaStdout(result: Record<string, unknown>): string | undefined {
  const { stdout, stderr, evidence, stdoutTruncated, stderrTruncated } = result;
  if (typeof stdout !== 'string' || typeof stderr !== 'string' ||
      (stdoutTruncated !== undefined && stdoutTruncated !== false) ||
      (stderrTruncated !== undefined && stderrTruncated !== false) ||
      !evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return;
  const counts = evidence as Record<string, unknown>;
  if (counts.stdoutBytes !== Buffer.byteLength(stdout) || counts.stderrBytes !== Buffer.byteLength(stderr) ||
      Buffer.byteLength(stdout) > 1024 * 1024 || Buffer.byteLength(stderr) > 64 * 1024) return;
  return stdout;
}

/** Isolate the child's umask without touching the coordinator's process-wide umask. */
export async function runTirionChild(file: string, argv: string[], options: {
  cwd: string; env: Record<string,string>; output: string; timeout: number; limit: number;
  resultFile?: string; resultLimit?: number; signal?: AbortSignal | undefined;
}) {
  const { cwd, env, output, timeout, limit, resultFile, resultLimit, signal } = options;
  if (signal?.aborted || timeout < 1) throw new Error('Tirion child cancelled or expired.');
  const fd = openSync(output, 'wx', 0o600);
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawnWithoutCoveragePropagation(process.execPath, ['-e', umaskExec, '--', file, ...argv], {
        cwd, env, shell: false, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let done = false, stopped = false, size = 0, stderr = 0;
      let grace: ReturnType<typeof setTimeout> | undefined;
      const finish = (ok: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer); clearTimeout(grace); clearInterval(watch);
        signal?.removeEventListener('abort', stop);
        child.stdout.destroy(); child.stderr.destroy(); child.unref();
        if (ok && !stopped) resolve();
        else reject(new Error('Tirion child did not yield a complete successful capture.'));
      };
      function stop() {
        if (done || stopped) return;
        stopped = true;
        if (child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* process group already gone */ } }
        grace = setTimeout(() => finish(false), 500);
      }
      const timer = setTimeout(stop, timeout);
      const watch = resultFile && resultLimit !== undefined ? setInterval(() => {
        try {
          const stat = lstatSync(resultFile, { throwIfNoEntry: false });
          if (stat && (!stat.isFile() || stat.size > resultLimit)) stop();
        } catch { stop(); }
      }, 20) : undefined;
      child.on('error', stop);
      child.on('close', (code, sig) => finish(code === 0 && sig === null));
      child.stdout.on('data', (bytes: Buffer) => {
        if (done || stopped) return;
        if ((size += bytes.length) > limit) { stop(); return; }
        try { writeFileSync(fd, bytes); } catch { stop(); }
      });
      child.stderr.on('data', (bytes: Buffer) => { if ((stderr += bytes.length) > 64 * 1024) stop(); });
      signal?.addEventListener('abort', stop, { once: true });
      if (signal?.aborted) stop();
    });
  } finally { closeSync(fd); }
  return readTirionCapture(output, limit);
}
