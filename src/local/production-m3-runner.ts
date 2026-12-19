import { createHash, randomBytes } from 'node:crypto';
import { fstatSync, lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  execBaselineDocker,
  type BaselineDockerCommand,
  type BaselineDockerExecOptions,
  type BaselineDockerExecResult,
} from '../adapters/baseline-docker-exec.js';
import { baselineDependencyPath } from '../baseline-install-layout.js';
import { withBaselineCleanup } from '../baseline-cleanup.js';
import { exact, matches, sha } from '../m2/contracts.js';
import {
  EXCEPTION_CATEGORIES,
  parseBlackBoxExperimentJson,
  type ExceptionCategory,
  type ExperimentResult,
  type ExperimentSpec,
  type NormalizedOperationObservation,
} from '../m3/contracts.js';
import { absoluteLocalPath, withDirectory } from './files.js';

const FULL_IMAGE_ID = /^sha256:[a-f0-9]{64}$/u;
const MAX_RUNNER_TIMEOUT_MS = 30_000;
const MAX_STDOUT_BYTES = 64 * 1024;
const BLACK_BOX_OWNER_LABEL = 'arima.m3.blackbox-owner';
const RUNNER_VERSION = 'docker-p0-v1';
const PYTHON_BIN = '/usr/local/bin/python';
const WORK_DIR = '/work';

// Fixed, auditable P0 structured PyTransitions runner. Never executes arbitrary code from input.
// The canonicalized ExperimentSpec JSON is passed strictly as base64 data.
function buildPythonRunnerScript(specJsonBase64: string): string {
  if (!/^[A-Za-z0-9+/=]+$/u.test(specJsonBase64)) {
    throw new Error('Invalid base64 experiment payload.');
  }
  return [
    'import base64, json, sys',
    `sys.path.append(${JSON.stringify(baselineDependencyPath)})`,
    `sys.path.append(${JSON.stringify(WORK_DIR)})`,
    'from transitions import Machine',
    `spec = json.loads(base64.b64decode("${specJsonBase64}").decode("utf-8"))`,
    'states = spec["states"]',
    'queued = bool(spec["queued"])',
    'models = {}',
    'traces = {}',
    'toggle = set()',
    'class _Box:',
    '    pass',
    'def _make_guard(name, key):',
    '    def _g():',
    '        if name == "deny": return False',
    '        if name == "toggle_once":',
    '            if key in toggle: return False',
    '            toggle.add(key); return True',
    '        return True',
    '    return _g',
    'def _make_cb(label, trace, behavior, stage):',
    '    def _cb():',
    '        trace.append(label)',
    '        if behavior == "throw_before_change" and stage == "before": raise RuntimeError("controlled_before")',
    '        if behavior == "throw_after_change" and stage == "after": raise RuntimeError("controlled_after")',
    '    return _cb',
    'pending_enqueue = {}',
    'def _build(mid):',
    '    m = _Box(); t = []',
    '    tr = []',
    '    for rule in spec["transitions"]:',
    '        item = {"trigger": rule["trigger"], "source": rule["source"], "dest": rule["dest"]}',
    '        if "guard" in rule:',
    '            item["conditions"] = [_make_guard(rule["guard"], f"{mid}:{rule[\'trigger\']}:{rule[\'source\']}")]',
    '        cb = rule.get("callback", "none")',
    '        def _make_after(m_ref, trig, t_ref, cb_b):',
    '            def _a():',
    '                t_ref.append(f"after:{trig}")',
    '                enq = pending_enqueue.pop(mid, None)',
    '                if enq is not None:',
    '                    getattr(m_ref, enq)()',
    '                if cb_b == "throw_after_change": raise RuntimeError("controlled_after")',
    '            return _a',
    '        item["before"] = [_make_cb(f"before:{rule[\'trigger\']}", t, cb, "before")]',
    '        item["after"] = [_make_after(m, rule["trigger"], t, cb)]',
    '        tr.append(item)',
    '    mach = Machine(model=m, states=states, transitions=tr, initial=spec["initialState"], queued=queued, send_event=False)',
    '    models[mid] = (m, mach); traces[mid] = t',
    'for mid in spec["modelIds"]: _build(mid)',
    'obs = []',
    'for idx, op in enumerate(spec["operations"]):',
    '    kind = op["op"]; mid = op["model"]',
    '    if kind == "add_model":',
    '        if mid not in models: _build(mid)',
    '        m, _ = models[mid]',
    '        obs.append({"index":idx,"op":kind,"model":mid,"returned":True,"state":m.state,"trace":list(traces[mid]),"exceptionCategory":"none"})',
    '    elif mid not in models:',
    '        obs.append({"index":idx,"op":kind,"model":mid,"returned":False,"state":None,"trace":[],"exceptionCategory":"invalid_operation"})',
    '    elif kind == "remove_model":',
    '        pending_enqueue.pop(mid, None)',
    '        m, mach = models.pop(mid); mach.remove_model(m)',
    '        obs.append({"index":idx,"op":kind,"model":mid,"returned":True,"state":None,"trace":list(traces.pop(mid, [])),"exceptionCategory":"none"})',
    '    elif kind == "get_state":',
    '        m, _ = models[mid]',
    '        obs.append({"index":idx,"op":kind,"model":mid,"returned":m.state,"state":m.state,"trace":list(traces[mid]),"exceptionCategory":"none"})',
    '    elif kind == "read_trace":',
    '        m, _ = models[mid]',
    '        obs.append({"index":idx,"op":kind,"model":mid,"returned":list(traces[mid]),"state":m.state,"trace":list(traces[mid]),"exceptionCategory":"none"})',
    '    else:',
    '        m, _ = models[mid]; exc = "none"; ret = False',
    '        if "enqueueTrigger" in op:',
    '            pending_enqueue[mid] = op["enqueueTrigger"]',
    '        try:',
    '            ret = bool(getattr(m, op["trigger"])())',
    '        except RuntimeError as e:',
    '            exc = "controlled_before_change" if str(e) == "controlled_before" else "controlled_after_change"',
    '        finally:',
    '            pending_enqueue.pop(mid, None)',
    '        obs.append({"index":idx,"op":kind,"model":mid,"returned":ret,"state":m.state,"trace":list(traces[mid]),"exceptionCategory":exc})',
    'json.dump({"schemaVersion":1,"observations":obs}, sys.stdout, separators=(",",":"))',
  ].join('\n');
}

export type BlackBoxDockerExec = (
  command: BaselineDockerCommand,
  args: readonly string[],
  options: BaselineDockerExecOptions,
) => Promise<BaselineDockerExecResult>;

export interface BlackBoxDockerPlan {
  readonly containerName: string;
  readonly owner: string;
  readonly imageId: string;
  readonly timeoutMs: number;
  readonly createArgs: readonly string[];
  readonly payloadBytes: Uint8Array;
}

/** Build the fixed, credentialless, networkless Docker create argv for a validated ExperimentSpec. */
export function buildBlackBoxDockerPlan(
  imageId: string,
  spec: ExperimentSpec,
  timeoutMs = 10_000,
  owner = randomBytes(16).toString('hex'),
): BlackBoxDockerPlan {
  if (!FULL_IMAGE_ID.test(imageId) || !/^[a-f0-9]{32}$/u.test(owner) ||
      !Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > MAX_RUNNER_TIMEOUT_MS) {
    throw new Error('Invalid black-box Docker plan.');
  }
  const canonicalSpec = parseBlackBoxExperimentJson(JSON.stringify(spec));
  const specJsonBase64 = Buffer.from(JSON.stringify(canonicalSpec), 'utf8').toString('base64');
  const payloadBytes = Buffer.from(buildPythonRunnerScript(specJsonBase64), 'utf8');
  const containerName = `arima-m3-blackbox-${owner}`;
  const createArgs = Object.freeze([
    'create',
    '--name', containerName,
    '--label', `${BLACK_BOX_OWNER_LABEL}=${owner}`,
    '--pull=never',
    '--network=none',
    '--read-only',
    '--ipc=none',
    '--user=65534:65534',
    `--workdir=${WORK_DIR}`,
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--no-healthcheck',
    '--cpus=2',
    '--memory=2g',
    '--memory-swap=2g',
    '--pids-limit=128',
    '--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=16m,uid=65534,gid=65534,mode=0700',
    '--interactive',
    `--entrypoint=${PYTHON_BIN}`,
    imageId,
    '-I', '-B', '-S', '-',
  ]);
  return Object.freeze({ containerName, owner, imageId, timeoutMs, createArgs, payloadBytes });
}

function parseObservations(raw: string, expectedLen: number): readonly NormalizedOperationObservation[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Malformed black-box runner JSON.');
  }
  const envelope = exact(parsed, 'schemaVersion', 'observations');
  if (envelope.schemaVersion !== 1 || !Array.isArray(envelope.observations) || envelope.observations.length !== expectedLen) {
    throw new Error('Invalid black-box runner observation envelope.');
  }
  return Object.freeze(envelope.observations.map((item, idx) => {
    const r = exact(item, 'index', 'op', 'model', 'returned', 'state', 'trace', 'exceptionCategory');
    if (r.index !== idx ||
        !['trigger', 'get_state', 'read_trace', 'add_model', 'remove_model'].includes(String(r.op)) ||
        typeof r.model !== 'string' ||
        (r.state !== null && typeof r.state !== 'string') ||
        !Array.isArray(r.trace) || !r.trace.every(t => typeof t === 'string') ||
        !EXCEPTION_CATEGORIES.includes(r.exceptionCategory as ExceptionCategory)) {
      throw new Error('Invalid normalized observation.');
    }
    const ret = r.returned;
    if (ret !== null && typeof ret !== 'boolean' && typeof ret !== 'string' &&
        !(Array.isArray(ret) && ret.every(v => typeof v === 'string'))) {
      throw new Error('Invalid observation return value.');
    }
    return Object.freeze({
      index: idx,
      op: r.op as NormalizedOperationObservation['op'],
      model: r.model,
      returned: Array.isArray(ret) ? Object.freeze([...ret]) : ret,
      state: r.state,
      trace: Object.freeze([...r.trace]),
      exceptionCategory: r.exceptionCategory as ExceptionCategory,
    });
  }));
}

/** Execute one validated black-box ExperimentSpec in an isolated Docker container with explicit cleanup. */
export async function runBlackBoxInDocker(options: Readonly<{
  imageId: string;
  targetSha: string;
  spec: ExperimentSpec;
  seed: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  docker?: BlackBoxDockerExec;
}>): Promise<ExperimentResult> {
  const { imageId, targetSha, spec, seed, signal } = options;
  if (!matches(targetSha, sha) || !Number.isSafeInteger(seed)) {
    throw new Error('Invalid black-box execution pins.');
  }
  const docker = options.docker ?? execBaselineDocker;
  const plan = buildBlackBoxDockerPlan(imageId, spec, options.timeoutMs ?? 10_000);
  const runId = createHash('sha256')
    .update(JSON.stringify(['docker-m3-v1', targetSha, imageId, seed, spec]))
    .digest('hex');

  const created = await docker('create', plan.createArgs.slice(1), {
    timeoutMs: 10_000,
    stdoutLimitBytes: 4096,
    stderrLimitBytes: 4096,
    signal,
  });
  if (!created.ok) {
    return Object.freeze({
      id: runId, origin: 'live', targetSha, runnerVersion: RUNNER_VERSION, imageDigest: imageId,
      seed, timeoutMs: plan.timeoutMs, status: created.timedOut ? 'timeout' : 'infra_error',
      observations: Object.freeze([]), exitCode: created.exitCode ?? 70, artifactIds: Object.freeze([`exp:${runId}`]),
    });
  }

  return withBaselineCleanup(async () => {
    const started = await docker('start', ['--attach', '--interactive', plan.containerName], {
      timeoutMs: plan.timeoutMs,
      stdin: plan.payloadBytes,
      stdoutLimitBytes: MAX_STDOUT_BYTES,
      stderrLimitBytes: 4096,
      signal,
    });
    if (started.timedOut || started.aborted) {
      return Object.freeze({
        id: runId, origin: 'live', targetSha, runnerVersion: RUNNER_VERSION, imageDigest: imageId,
        seed, timeoutMs: plan.timeoutMs, status: 'timeout',
        observations: Object.freeze([]), exitCode: started.exitCode ?? 137, artifactIds: Object.freeze([`exp:${runId}`]),
      });
    }
    if (!started.ok || started.stdout.truncated) {
      return Object.freeze({
        id: runId, origin: 'live', targetSha, runnerVersion: RUNNER_VERSION, imageDigest: imageId,
        seed, timeoutMs: plan.timeoutMs, status: 'infra_error',
        observations: Object.freeze([]), exitCode: started.exitCode ?? 70, artifactIds: Object.freeze([`exp:${runId}`]),
      });
    }
    try {
      const observations = parseObservations(started.stdout.bytes.toString('utf8'), spec.operations.length);
      return Object.freeze({
        id: runId, origin: 'live', targetSha, runnerVersion: RUNNER_VERSION, imageDigest: imageId,
        seed, timeoutMs: plan.timeoutMs, status: 'pass',
        observations, exitCode: 0, artifactIds: Object.freeze([`exp:${runId}`]),
      });
    } catch {
      return Object.freeze({
        id: runId, origin: 'live', targetSha, runnerVersion: RUNNER_VERSION, imageDigest: imageId,
        seed, timeoutMs: plan.timeoutMs, status: 'infra_error',
        observations: Object.freeze([]), exitCode: 70, artifactIds: Object.freeze([`exp:${runId}`]),
      });
    }
  }, async () => {
    // Explicit kill + force remove owned container even after timeout or abort.
    await docker('kill', [plan.containerName], { timeoutMs: 5_000, stdoutLimitBytes: 1024, stderrLimitBytes: 1024 }).catch(() => undefined);
    await docker('rm', ['--force', plan.containerName], { timeoutMs: 5_000, stdoutLimitBytes: 1024, stderrLimitBytes: 1024 }).catch(() => undefined);
  }, 'Black-box Docker container cleanup failed.');
}

const overlaps = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

/** Verify S03 isolation prerequisites for a Black Red role root before any live dispatch.
 * Must be a private 0700 directory disjoint from target, ledger, Scout, model auth, and scratch,
 * containing no MCP config, no Sonar/provider credential files, and no target source copies. */
export function validateBlackRedRoleIsolation(blackRedRoot: string, protectedPaths: readonly string[]): void {
  if (!absoluteLocalPath(blackRedRoot) || protectedPaths.some(p => overlaps(blackRedRoot, p))) {
    throw new Error('Black-red role root overlaps protected paths.');
  }
  withDirectory(blackRedRoot, fd => {
    const stat = fstatSync(fd);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o700) {
      throw new Error('Black-red role root must be private and operator-owned.');
    }
    const entries = readdirSync(blackRedRoot);
    for (const name of entries) {
      if (/mcp|sonar|credential|token|secret|\.git/iu.test(name)) {
        throw new Error(`Forbidden entry in black-red role root: ${name}`);
      }
      const childPath = join(blackRedRoot, name);
      const childStat = lstatSync(childPath);
      if (childStat.isSymbolicLink()) {
        throw new Error('Symlinks are forbidden inside black-red role root.');
      }
    }
  });
}

/** Authorized production entry point for Docker-backed Black Red behavioral discovery.
 * Enforces S03 role isolation before launching the isolated PyTransitions container. */
export async function runAuthorizedBlackBoxExperiment(options: Readonly<{
  blackRedRoot: string;
  protectedPaths: readonly string[];
  imageId: string;
  targetSha: string;
  spec: ExperimentSpec;
  seed: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  docker?: BlackBoxDockerExec;
}>): Promise<ExperimentResult> {
  validateBlackRedRoleIsolation(options.blackRedRoot, options.protectedPaths);
  return runBlackBoxInDocker({
    imageId: options.imageId,
    targetSha: options.targetSha,
    spec: options.spec,
    seed: options.seed,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.docker ? { docker: options.docker } : {}),
  });
}
