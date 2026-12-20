// Trust boundary: validates and freezes untrusted profile data before it can describe execution.
import { canonicalJson, sha256Hex } from './canonical.js';

export const EXECUTION_PROFILE_SCHEMA = 'arima.execution-profile/1' as const;
export interface StagedInput { readonly name: string; readonly hostPath: string; readonly installPath: string; readonly sha256: string }
export interface CommandSpec { readonly argv: readonly string[]; readonly workdir: string; readonly timeoutMs: number }
export interface ExperimentSpec extends CommandSpec { readonly language: string; readonly delivery: 'stdin'; readonly observation: 'tap-13'; readonly maxArtifactBytes: number; readonly runs: number; readonly importRoot: string }
export interface SandboxSpec { readonly scratchPath: string; readonly scratchMiB: number; readonly cpus: number; readonly memoryMiB: number; readonly pids: number; readonly stdoutBytes: number; readonly stderrBytes: number }
export interface ExecutionProfile {
  readonly schema: typeof EXECUTION_PROFILE_SCHEMA; readonly id: string;
  readonly source: { readonly repository: string; readonly commit: string; readonly root: string; readonly includePaths: readonly string[] };
  readonly environment: { readonly baseImage: string; readonly runtimes: readonly StagedInput[]; readonly dependencies: readonly StagedInput[] };
  readonly build: CommandSpec | null; readonly baseline: CommandSpec; readonly experiment: ExperimentSpec;
  readonly sandbox: SandboxSpec;
  readonly evidence: { readonly citationRoots: readonly string[]; readonly forbiddenImports: readonly string[] };
}
export class ProfileError extends Error { readonly problems: readonly string[]; constructor(problems: readonly string[]) { super(problems.join('; ')); this.name = 'ProfileError'; this.problems = problems; } }
const obj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const keys = (v: Record<string, unknown>, wanted: readonly string[], path: string, p: string[]): void => {
  if (Object.keys(v).length !== wanted.length || wanted.some(k => !Object.hasOwn(v, k))) p.push(`${path}: keys invalid`);
};
const rel = (s: string): boolean => s.length > 0 && s.split('/').every(x => /^[A-Za-z0-9_.@-]+$/.test(x) && x !== '.' && x !== '..');
const abs = (s: string): boolean => s.startsWith('/') && !s.startsWith('//') && rel(s.slice(1)) && !['proc','sys','dev','etc','run'].includes(s.slice(1).split('/')[0] ?? '');
const integer = (n: unknown, min: number, max: number): n is number => typeof n === 'number' && Number.isInteger(n) && n >= min && n <= max;
const str = (v: unknown): v is string => typeof v === 'string';
const freeze = <T>(v: T): T => { if (v && typeof v === 'object' && !Object.isFrozen(v)) { Object.freeze(v); for (const x of Object.values(v as object)) freeze(x); } return v; };

export function parseExecutionProfile(value: unknown): ExecutionProfile {
  const p: string[] = [];
  if (!obj(value)) throw new ProfileError(['profile: invalid']);
  keys(value, ['schema','id','source','environment','build','baseline','experiment','sandbox','evidence'], 'profile', p);
  if (value.schema !== EXECUTION_PROFILE_SCHEMA) p.push('schema: invalid');
  if (!str(value.id) || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(value.id)) p.push('id: invalid');
  const source = value.source, env = value.environment, evidence = value.evidence, sandbox = value.sandbox, experiment = value.experiment;
  if (!obj(source)) p.push('source: invalid'); else {
    keys(source, ['repository','commit','root','includePaths'], 'source', p);
    if (!str(source.repository) || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(source.repository)) p.push('source.repository: invalid');
    if (!str(source.commit) || !/^[0-9a-f]{40}$/.test(source.commit)) p.push('source.commit: invalid');
    if (!str(source.root) || !abs(source.root)) p.push('source.root: invalid');
    validateSortedPaths(source.includePaths, 'source.includePaths', p, true);
  }
  let runtimes: unknown[] = [], dependencies: unknown[] = [];
  if (!obj(env)) p.push('environment: invalid'); else {
    keys(env, ['baseImage','runtimes','dependencies'], 'environment', p);
    if (!str(env.baseImage) || !/^[a-z0-9][a-z0-9._\/-]*(:[A-Za-z0-9._-]+)?@sha256:[0-9a-f]{64}$/.test(env.baseImage)) p.push('environment.baseImage: invalid');
    runtimes = Array.isArray(env.runtimes) ? env.runtimes : []; dependencies = Array.isArray(env.dependencies) ? env.dependencies : [];
    if (runtimes.length < 1 || runtimes.length > 4) p.push('environment.runtimes: invalid');
    if (dependencies.length > 16) p.push('environment.dependencies: invalid');
    const names = new Set<string>();
    for (const [label, list] of [['runtimes', runtimes], ['dependencies', dependencies]] as const) list.forEach((x, i) => {
      const path = `environment.${label}[${i}]`;
      if (!obj(x)) { p.push(`${path}: invalid`); return; }
      keys(x, ['name','hostPath','installPath','sha256'], path, p);
      if (!str(x.name) || !/^[a-z0-9@][a-z0-9@._\/-]{0,63}$/.test(x.name) || names.has(x.name)) p.push(`${path}.name: invalid`); else names.add(x.name);
      if (!str(x.hostPath) || !x.hostPath.startsWith('/') || !rel(x.hostPath.slice(1))) p.push(`${path}.hostPath: invalid`);
      if (!str(x.installPath) || !abs(x.installPath)) p.push(`${path}.installPath: invalid`);
      if (!str(x.sha256) || !/^[0-9a-f]{64}$/.test(x.sha256)) p.push(`${path}.sha256: invalid`);
    });
  }
  const validateCommand = (v: unknown, path: string, lo: number, hi: number, required: boolean): void => {
    if (v === null && !required) return;
    if (!obj(v)) { p.push(`${path}: invalid`); return; }
    keys(v, ['argv','workdir','timeoutMs'], path, p);
    const argv = v.argv;
    if (!Array.isArray(argv) || argv.length < 1 || argv.length > 64 || argv.some(a => !str(a) || a.length < 1 || a.length > 512 || /[\0\r\n]/.test(a))) p.push(`${path}.argv: invalid`);
    else if (!runtimes.some(r => obj(r) && r.installPath === argv[0])) p.push(`${path}.argv[0]: invalid`);
    if (!str(v.workdir) || !abs(v.workdir)) p.push(`${path}.workdir: invalid`);
    if (!integer(v.timeoutMs, lo, hi)) p.push(`${path}.timeoutMs: invalid`);
  };
  validateCommand(value.build, 'build', 1000, 1800000, false); validateCommand(value.baseline, 'baseline', 1000, 1800000, true);
  if (!obj(experiment)) p.push('experiment: invalid'); else {
    keys(experiment, ['argv','workdir','timeoutMs','language','delivery','observation','maxArtifactBytes','runs','importRoot'], 'experiment', p);
    validateCommand({ argv: experiment.argv, workdir: experiment.workdir, timeoutMs: experiment.timeoutMs }, 'experiment', 1000, 120000, true);
    if (!str(experiment.language) || !/^[a-z][a-z0-9+-]{0,31}$/.test(experiment.language)) p.push('experiment.language: invalid');
    if (experiment.delivery !== 'stdin') p.push('experiment.delivery: invalid'); if (experiment.observation !== 'tap-13') p.push('experiment.observation: invalid');
    if (!integer(experiment.maxArtifactBytes, 1, 65536)) p.push('experiment.maxArtifactBytes: invalid'); if (!integer(experiment.runs, 2, 3)) p.push('experiment.runs: invalid');
    const root = obj(source) && str(source.root) ? source.root : null;
    if (!str(experiment.importRoot) || !abs(experiment.importRoot) || root === null ||
        (experiment.importRoot !== root && !experiment.importRoot.startsWith(`${root}/`))) p.push('experiment.importRoot: invalid');
  }
  if (!obj(sandbox)) p.push('sandbox: invalid'); else {
    keys(sandbox, ['scratchPath','scratchMiB','cpus','memoryMiB','pids','stdoutBytes','stderrBytes'], 'sandbox', p);
    if (!str(sandbox.scratchPath) || !abs(sandbox.scratchPath)) p.push('sandbox.scratchPath: invalid');
    for (const [k, lo, hi] of [['scratchMiB',1,256],['memoryMiB',128,4096],['pids',16,512],['stdoutBytes',1024,1048576],['stderrBytes',1024,262144]] as const) if (!integer(sandbox[k], lo, hi)) p.push(`sandbox.${k}: invalid`);
    if (typeof sandbox.cpus !== 'number' || sandbox.cpus < .5 || sandbox.cpus > 4 || sandbox.cpus * 4 % 1 !== 0) p.push('sandbox.cpus: invalid');
  }
  if (!obj(evidence)) p.push('evidence: invalid'); else { keys(evidence, ['citationRoots','forbiddenImports'], 'evidence', p); validateSortedPaths(evidence.citationRoots, 'evidence.citationRoots', p, true); validateSortedStrings(evidence.forbiddenImports, 'evidence.forbiddenImports', p, 64); }
  const paths: string[] = [];
  if (obj(source) && str(source.root)) paths.push(source.root);
  if (obj(sandbox) && str(sandbox.scratchPath)) paths.push(sandbox.scratchPath);
  for (const r of [...runtimes, ...dependencies]) if (obj(r) && str(r.installPath)) paths.push(r.installPath);
  for (let i = 0; i < paths.length; i++) for (let j = i + 1; j < paths.length; j++) if (paths[i] === paths[j] || paths[i]?.startsWith(`${paths[j]}/`) || paths[j]?.startsWith(`${paths[i]}/`)) p.push('paths: overlap');
  if (p.length) throw new ProfileError(p);
  // Freeze a private copy: the caller's object is never mutated or shared.
  return freeze(structuredClone(value)) as unknown as ExecutionProfile;
}
function validateSortedPaths(v: unknown, path: string, p: string[], required: boolean): void {
  if (!Array.isArray(v) || (required && (v.length < 1 || v.length > 64)) || v.some(x => !str(x) || !rel(x) || x.startsWith('/') || x.endsWith('/'))) { p.push(`${path}: invalid`); return; }
  for (let i = 1; i < v.length; i++) if ((v[i - 1] as string) >= (v[i] as string)) p.push(`${path}: not sorted`);
}
function validateSortedStrings(v: unknown, path: string, p: string[], max: number): void {
  if (!Array.isArray(v) || v.length > max || v.some(x => !str(x) || !/^[A-Za-z0-9:@._\/-]{1,64}$/.test(x))) { p.push(`${path}: invalid`); return; }
  for (let i = 1; i < v.length; i++) if ((v[i - 1] as string) >= (v[i] as string)) p.push(`${path}: not sorted`);
}
export function executionProfileDigest(profile: ExecutionProfile): string { return sha256Hex(canonicalJson(profile)); }
