import { randomBytes } from 'node:crypto';
import {
  execBaselineDocker,
  type BaselineDockerCommand,
  type BaselineDockerExecOptions,
  type BaselineDockerExecResult,
} from '../adapters/baseline-docker-exec.js';
import { withBaselineCleanup } from '../baseline-cleanup.js';

export interface InvocationStep {
  readonly call: string;
  readonly target?: { readonly ref: number };
  readonly args: readonly InvocationValue[];
  readonly kwargs?: Readonly<Record<string, InvocationValue>>;
}
export type InvocationValue = null | boolean | number | string | readonly InvocationValue[] | { readonly ref: number };
export interface InvocationPlan { readonly schemaVersion: 1; readonly modules: readonly string[]; readonly steps: readonly InvocationStep[] }
export type CanonicalValue = null | boolean | number | string | readonly CanonicalValue[] | { readonly repr: string; readonly str: string };
export type StepRecord =
  | { readonly kind: 'value'; readonly type: string; readonly value: CanonicalValue }
  | { readonly kind: 'exception'; readonly type: string; readonly message: string }
  | { readonly kind: 'invocation-error'; readonly reason: 'resolution' | 'not-callable' | 'dependency'; readonly type: string; readonly message: string };
export type BlackBoxDockerExec = (command: BaselineDockerCommand, args: readonly string[], options: BaselineDockerExecOptions) => Promise<BaselineDockerExecResult>;
export const INVOCATION_RUNNER_VERSION = 'py-invoke-v3';
export const INVOCATION_RUNNER_VERSION_ROOTS = 'py-invoke-v4';
const IMAGE = /^sha256:[a-f0-9]{64}$/u;
const MODULE = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/u;
const IDENT = /^[A-Za-z][A-Za-z0-9_]*$/u;
const BUILTINS = ['builtins.str', 'builtins.repr', 'builtins.int', 'builtins.bool', 'builtins.len', 'builtins.sorted', 'builtins.list', 'builtins.tuple'];
const PREFIX = 'ARIMA_INVOKE_V2 ';
// Fixed, auditable script. The plan is embedded ONLY as base64 data and is re-validated here, independently of TypeScript.
// Only the listed modules are imported; attribute paths never touch names starting with "_"; no eval/exec/open/os.
const SCRIPT = String.raw`import base64, importlib, inspect, json, math, re
PLAN = json.loads(base64.b64decode("__PAYLOAD__").decode("utf-8"))
MODULE = r"[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*"
IDENT = r"[A-Za-z][A-Za-z0-9_]*"
BUILTINS = {"str", "repr", "int", "bool", "len", "sorted", "list", "tuple"}

class Unresolved(Exception):
    pass

class InvocationError(Exception):
    def __init__(self, reason, kind, detail):
        super().__init__(detail)
        self.reason, self.kind, self.detail = reason, kind, detail

def lookup(obj, name):
    # Static existence check: does not run target code. Only a name that does not exist statically is a resolution
    # failure. The real getattr below may run target code (properties, descriptors); its exceptions are target exceptions.
    try:
        inspect.getattr_static(obj, name)
    except AttributeError:
        raise InvocationError("resolution", qualified(type(obj)), name)
    return getattr(obj, name)

def valid_value(v, index, depth):
    if depth > 4:
        return False
    if v is None or isinstance(v, bool):
        return True
    if isinstance(v, (int, float)):
        return math.isfinite(v)
    if isinstance(v, str):
        return len(v) <= 4096
    if isinstance(v, list):
        return all(valid_value(x, index, depth + 1) for x in v)
    if isinstance(v, dict):
        ref = v.get("ref")
        return set(v) == {"ref"} and isinstance(ref, int) and not isinstance(ref, bool) and 0 <= ref < index
    return False

def validate(plan):
    if set(plan) != {"schemaVersion", "modules", "steps"} or plan["schemaVersion"] != 1:
        raise ValueError("plan")
    modules, steps = plan["modules"], plan["steps"]
    if not (1 <= len(modules) <= 4 and len(set(modules)) == len(modules) and all(isinstance(m, str) and re.fullmatch(MODULE, m) for m in modules)):
        raise ValueError("modules")
    if not 1 <= len(steps) <= 32:
        raise ValueError("steps")
    roots = {m.split(".")[0] for m in modules}
    for i, s in enumerate(steps):
        if not set(s) <= {"call", "target", "args", "kwargs"} or not isinstance(s.get("call"), str) or not isinstance(s.get("args"), list):
            raise ValueError("step")
        parts = s["call"].split(".")
        if any(not re.fullmatch(IDENT, part) for part in parts):
            raise ValueError("call")
        if "target" in s:
            ref = s["target"].get("ref") if isinstance(s["target"], dict) else None
            if len(parts) != 1 or set(s["target"]) != {"ref"} or not isinstance(ref, int) or not 0 <= ref < i:
                raise ValueError("target")
        elif not (parts[0] in roots or (len(parts) == 2 and parts[0] == "builtins" and parts[1] in BUILTINS)):
            raise ValueError("call")
        if not all(valid_value(v, i, 0) for v in s["args"]):
            raise ValueError("args")
        kwargs = s.get("kwargs", {})
        if not isinstance(kwargs, dict) or any(not re.fullmatch(IDENT, k) or not valid_value(v, i, 0) for k, v in kwargs.items()):
            raise ValueError("kwargs")

def canon(v, depth=0):
    if v is None or isinstance(v, bool):
        return v
    if isinstance(v, str):
        return v[:4096]
    if isinstance(v, int) and abs(v) <= 9007199254740992:
        return v
    if isinstance(v, float) and math.isfinite(v):
        return v
    if isinstance(v, (list, tuple)) and depth < 4:
        return [canon(x, depth + 1) for x in v[:64]]
    return {"repr": repr(v)[:512], "str": str(v)[:512]}

def qualified(t):
    return t.__module__ + "." + t.__qualname__

validate(PLAN)
modules = {m: importlib.import_module(m) for m in PLAN["modules"]}
builtins_module = importlib.import_module("builtins")
results, records = [], []

def resolve(v):
    if isinstance(v, dict):
        ok, value, invocation_failed = results[v["ref"]]
        if not ok:
            if invocation_failed:
                raise InvocationError("dependency", "arima.Dependency", str(v["ref"]))
            raise Unresolved()
        return value
    if isinstance(v, list):
        return [resolve(x) for x in v]
    return v

def callable_for(s):
    parts = s["call"].split(".")
    if "target" in s:
        fn = lookup(resolve(s["target"]), parts[0])
    elif parts[0] == "builtins":
        fn = getattr(builtins_module, parts[1])
    else:
        if parts[0] in modules:
            obj = modules[parts[0]]
        else:
            try:
                obj = importlib.import_module(parts[0])
            except ImportError:
                raise InvocationError("resolution", "module", parts[0])
        for part in parts[1:]:
            obj = lookup(obj, part)
        fn = obj
    if not callable(fn):
        raise InvocationError("not-callable", qualified(type(fn)), parts[-1])
    return fn

for s in PLAN["steps"]:
    try:
        fn = callable_for(s)
        args = [resolve(x) for x in s["args"]]
        kwargs = {k: resolve(v) for k, v in s.get("kwargs", {}).items()}
    except InvocationError as e:
        results.append((False, None, True))
        records.append({"kind": "invocation-error", "reason": e.reason, "type": e.kind[:256], "message": str(e.detail)[:512]})
        continue
    except Unresolved:
        results.append((False, None, False))
        records.append({"kind": "exception", "type": "arima.UnresolvedReference", "message": ""})
        continue
    except Exception as e:
        # raised by target code during attribute access (e.g. a property getter)
        results.append((False, None, False))
        records.append({"kind": "exception", "type": qualified(type(e)), "message": str(e)[:512]})
        continue
    try:
        value = fn(*args, **kwargs)
        results.append((True, value, False))
        records.append({"kind": "value", "type": qualified(type(value)), "value": canon(value)})
    except Exception as e:
        results.append((False, None, False))
        records.append({"kind": "exception", "type": qualified(type(e)), "message": str(e)[:512]})
print("ARIMA_INVOKE_V2 " + json.dumps(records, separators=(",", ":"), sort_keys=True))
`;

function validValue(value: unknown, index: number, depth: number): boolean {
  if (depth > 4) return false;
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') return value.length <= 4096;
  if (Array.isArray(value)) return value.every(item => validValue(item, index, depth + 1));
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return Object.keys(obj).length === 1 && Number.isInteger(obj.ref) && (obj.ref as number) >= 0 && (obj.ref as number) < index;
  }
  return false;
}

export function parseInvocationPlan(raw: string): InvocationPlan {
  try {
    const p: unknown = JSON.parse(raw);
    if (!p || typeof p !== 'object' || Array.isArray(p)) throw Error();
    const x = p as Record<string, unknown>;
    if (Object.keys(x).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).join(',') !== 'modules,schemaVersion,steps' || x.schemaVersion !== 1 ||
        !Array.isArray(x.modules) || x.modules.length < 1 || x.modules.length > 4 ||
        !x.modules.every(m => typeof m === 'string' && MODULE.test(m)) || new Set(x.modules).size !== x.modules.length ||
        !Array.isArray(x.steps) || x.steps.length < 1 || x.steps.length > 32) throw Error();
    x.steps.forEach((item, index) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw Error();
      const s = item as Record<string, unknown>;
      if (Object.keys(s).some(k => !['call', 'target', 'args', 'kwargs'].includes(k)) ||
          typeof s.call !== 'string' || !Array.isArray(s.args) || !s.args.every(v => validValue(v, index, 0))) throw Error();
      if (s.target !== undefined) {
        if (!s.target || typeof s.target !== 'object' || Object.keys(s.target).join(',') !== 'ref' ||
            !Number.isInteger((s.target as {ref: number}).ref) || (s.target as {ref: number}).ref < 0 ||
            (s.target as {ref: number}).ref >= index || !IDENT.test(s.call)) throw Error();
      } else {
        const parts = s.call.split('.');
        if (parts.some(part => !IDENT.test(part) || part.startsWith('_')) ||
            !(x.modules as string[]).some(m => parts[0] === m.split('.')[0]) && !BUILTINS.includes(s.call)) throw Error();
      }
      if (s.kwargs !== undefined) {
        if (!s.kwargs || typeof s.kwargs !== 'object' || Array.isArray(s.kwargs)) throw Error();
        for (const [key, value] of Object.entries(s.kwargs)) if (!IDENT.test(key) || key.startsWith('_') || !validValue(value, index, 0)) throw Error();
      }
    });
    return p as InvocationPlan;
  } catch { throw new Error('Invalid invocation plan.'); }
}

export function validImportRoots(roots: readonly string[]): void {
  if (!Array.isArray(roots) || roots.length < 1 || roots.length > 4 || new Set(roots).size !== roots.length ||
      roots.some(root => typeof root !== 'string' || !/^\/work(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}){1,4}$/u.test(root) ||
        root.split('/').some(segment => segment === '.' || segment === '..'))) throw new Error('Invalid import roots.');
}

export function buildInvocationScript(plan: InvocationPlan, importRoots: readonly string[] = []): string {
  const checked = parseInvocationPlan(JSON.stringify(plan));
  const data = Buffer.from(JSON.stringify(checked), 'utf8').toString('base64');
  if (!/^[A-Za-z0-9+/=]+$/u.test(data)) throw new Error('Invalid invocation plan.');
  const script = SCRIPT.replace('__PAYLOAD__', data);
  if (importRoots.length === 0) return script;
  validImportRoots(importRoots);
  return `import sys\nsys.path[:0] = ${JSON.stringify(importRoots)}\n${script}`;
}

export function parseInvocationOutput(stdout: string, steps: number): readonly StepRecord[] {
  const lines = stdout.trimEnd().split('\n');
  if (lines.length !== 1 || !lines[0]?.startsWith(PREFIX)) throw new Error('Malformed invocation output.');
  let raw: unknown;
  try { raw = JSON.parse(lines[0].slice(PREFIX.length)); } catch { throw new Error('Malformed invocation output.'); }
  if (!Array.isArray(raw) || raw.length !== steps) throw new Error('Malformed invocation output.');
  for (const row of raw) {
    if (!row || typeof row !== 'object') throw new Error('Malformed invocation output.');
    const record = row as Record<string, unknown>;
    if (record.kind === 'value' || record.kind === 'exception') continue;
    if (record.kind !== 'invocation-error' ||
        !['resolution', 'not-callable', 'dependency'].includes(String(record.reason)) ||
        typeof record.type !== 'string' || typeof record.message !== 'string') throw new Error('Malformed invocation output.');
  }
  return raw as readonly StepRecord[];
}

type DockerPlan = { containerName: string; owner: string; timeoutMs: number; createArgs: readonly string[]; payloadBytes: Uint8Array };
function dockerPlan(imageId: string, plan: InvocationPlan, timeoutMs: number, owner: string, importRoots: readonly string[] = []): DockerPlan {
  if (!IMAGE.test(imageId) || !Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30_000) throw new Error('Invalid invocation Docker plan.');
  const containerName = `arima-invoke-${owner}`;
  return { containerName, owner, timeoutMs, payloadBytes: Buffer.from(buildInvocationScript(plan, importRoots)), createArgs: ['create', '--name', containerName, '--label', `arima.invoke-owner=${owner}`, '--pull=never', '--network=none', '--read-only', '--ipc=none', '--user=65534:65534', '--workdir=/work', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--cpus=2', '--memory=2g', '--memory-swap=2g', '--pids-limit=128', '--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=16m,uid=65534,gid=65534,mode=0700', '--interactive', '--entrypoint=/usr/local/bin/python', imageId, '-I', '-B', '-S', '-'] };
}
export async function runInvocationInDocker(options: { imageId: string; plan: InvocationPlan; timeoutMs?: number; signal?: AbortSignal; docker?: BlackBoxDockerExec; importRoots?: readonly string[]; owner?: string }): Promise<{ readonly status: 'pass' | 'timeout' | 'infra_error'; readonly steps: readonly StepRecord[]; readonly runnerVersion: string }> {
  const docker = options.docker ?? execBaselineDocker;
  // A caller may supply the owner so it can record the container's name durably BEFORE the container exists.
  if (options.owner !== undefined && !/^[a-f0-9]{32}$/u.test(options.owner)) throw new Error('Invalid invocation Docker plan.');
  const plan = dockerPlan(options.imageId, options.plan, options.timeoutMs ?? 10_000, options.owner ?? randomBytes(16).toString('hex'), options.importRoots);
  const runnerVersion = options.importRoots && options.importRoots.length > 0 ? INVOCATION_RUNNER_VERSION_ROOTS : INVOCATION_RUNNER_VERSION;
  const created = await docker('create', plan.createArgs.slice(1), { timeoutMs: 10_000, stdoutLimitBytes: 4096, stderrLimitBytes: 4096, signal: options.signal });
  if (!created.ok) return { status: created.timedOut ? 'timeout' : 'infra_error', steps: [], runnerVersion };
  return withBaselineCleanup(async () => {
    const started = await docker('start', ['--attach', '--interactive', plan.containerName], { timeoutMs: plan.timeoutMs, stdin: plan.payloadBytes, stdoutLimitBytes: 64 * 1024, stderrLimitBytes: 4096, signal: options.signal });
    if (started.timedOut || started.aborted) return { status: 'timeout', steps: [], runnerVersion };
    if (!started.ok || started.stdout.truncated) return { status: 'infra_error', steps: [], runnerVersion };
    try { return { status: 'pass', steps: parseInvocationOutput(started.stdout.bytes.toString('utf8'), options.plan.steps.length), runnerVersion }; }
    catch { return { status: 'infra_error', steps: [], runnerVersion }; }
  }, async () => {
    await docker('kill', [plan.containerName], { timeoutMs: 5000, stdoutLimitBytes: 1024, stderrLimitBytes: 1024 }).catch(() => undefined);
    await docker('rm', ['--force', plan.containerName], { timeoutMs: 5000, stdoutLimitBytes: 1024, stderrLimitBytes: 1024 }).catch(() => undefined);
  }, 'Invocation Docker container cleanup failed.');
}
