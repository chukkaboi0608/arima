import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { sep } from 'node:path';
import { isAuthoritativeOracle, type ExperimentResult, type ExperimentSpec, type Finding, type Invariant } from './contracts.js';
import { exact, matches, sha } from '../m2/contracts.js';
import { deriveExpectedObservations, findProperty, propertyDefinitionDigest, catalogueDigest } from './property-oracle.js';
import type { InstanceCheck, PropertyInstance } from './property-generator.js';

/** What an approval authorizes properties FOR. Schema 2 approvals authorize only the pinned upstream target. Schema 3
 * approvals authorize only one seeded benchmark target: an immutable tree derived from the pinned baseline by a recorded seed. */
export type ApprovalTarget =
  | Readonly<{ kind: 'upstream' }>
  | Readonly<{ kind: 'seeded-benchmark'; benchmarkId: string; treeSha256: string; seedSha256: string }>
  | Readonly<{ kind: 'repository'; repository: string; commitSha: string; treeSha256: string; adapterId: string;
      adapterVersion: string }>;
export function sameApprovalTarget(a: ApprovalTarget, b: ApprovalTarget): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'upstream') return true;
  if (a.kind === 'seeded-benchmark' && b.kind === 'seeded-benchmark') {
    return a.benchmarkId === b.benchmarkId && a.treeSha256 === b.treeSha256 && a.seedSha256 === b.seedSha256;
  }
  return a.kind === 'repository' && b.kind === 'repository' && a.repository === b.repository &&
    a.commitSha === b.commitSha && a.treeSha256 === b.treeSha256 && a.adapterId === b.adapterId &&
    a.adapterVersion === b.adapterVersion;
}
export interface PropertyApproval {
  readonly baselineSha: string;
  readonly catalogueSha256: string;
  readonly approved: ReadonlyMap<string, string>;
  readonly target: ApprovalTarget;
}

export function parsePropertyApproval(raw: string): PropertyApproval {
  try {
    const parsed = JSON.parse(raw) as unknown;
    const version = parsed !== null && typeof parsed === 'object' ? (parsed as { schemaVersion?: unknown }).schemaVersion : undefined;
    const base = ['schemaVersion', 'baselineSha', 'catalogueSha256', 'approvedBy', 'approvedUtc', 'approvedProperties'] as const;
    const data = version === 3 || version === 4 ? exact(parsed, ...base, 'target') : exact(parsed, ...base);
    let target: ApprovalTarget = Object.freeze({ kind: 'upstream' });
    if (version === 4) {
      const t = exact((data as Record<string, unknown>).target, 'kind', 'repository', 'commitSha', 'treeSha256', 'adapterId', 'adapterVersion');
      if (t.kind !== 'repository' || !matches(t.repository, /^[A-Za-z0-9_.-]{1,64}\/[A-Za-z0-9_.-]{1,100}$/u) ||
          !matches(t.commitSha, /^[0-9a-f]{40}$/u) || t.commitSha !== data.baselineSha ||
          !matches(t.treeSha256, /^[0-9a-f]{64}$/u) || !matches(t.adapterId, /^[a-z0-9][a-z0-9-]{0,63}$/u) ||
          !matches(t.adapterVersion, /^[0-9]{1,4}$/u)) throw new Error('invalid');
      target = Object.freeze({ kind: 'repository', repository: t.repository as string, commitSha: t.commitSha as string,
        treeSha256: t.treeSha256 as string, adapterId: t.adapterId as string, adapterVersion: t.adapterVersion as string });
    } else if (version === 3) {
      const t = exact((data as Record<string, unknown>).target, 'kind', 'benchmarkId', 'derivedFromSha', 'treeSha256', 'seedSha256');
      if (t.kind !== 'seeded-benchmark' || !matches(t.benchmarkId, /^[a-z0-9][a-z0-9-]{0,31}$/u) || t.derivedFromSha !== data.baselineSha ||
          typeof t.treeSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(t.treeSha256) ||
          typeof t.seedSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(t.seedSha256)) throw new Error('invalid');
      target = Object.freeze({ kind: 'seeded-benchmark', benchmarkId: t.benchmarkId as string, treeSha256: t.treeSha256,
        seedSha256: t.seedSha256 });
    } else if (version !== 2) throw new Error('invalid');
    if (data.approvedBy !== 'operator' || !matches(data.baselineSha, sha) ||
        typeof data.catalogueSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(data.catalogueSha256) ||
        typeof data.approvedUtc !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u.test(data.approvedUtc) ||
        !Array.isArray(data.approvedProperties) || data.approvedProperties.length < 1 || data.approvedProperties.length > 64) {
      throw new Error('invalid');
    }
    const idPattern = /^[A-Za-z][A-Za-z0-9-]{0,63}$/u;
    const approved = new Map<string, string>();
    for (const rawEntry of data.approvedProperties) {
      const entry = exact(rawEntry, 'id', 'definitionSha256');
      if (!matches(entry.id, idPattern) || typeof entry.definitionSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(entry.definitionSha256) || approved.has(entry.id)) throw new Error('invalid');
      approved.set(entry.id, entry.definitionSha256);
    }
    return Object.freeze({ baselineSha: data.baselineSha as string, catalogueSha256: data.catalogueSha256, approved, target });
  } catch {
    throw new Error('Invalid property approval.');
  }
}

export function loadPropertyApproval(path: string, operatorRoot: string): { readonly approval: PropertyApproval; readonly fileSha256: string } {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || !realpathSync(path).startsWith(`${realpathSync(operatorRoot)}${sep}`) ||
        stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0 || stat.size > 65536) throw new Error('untrusted');
    const bytes = readFileSync(path);
    return Object.freeze({ approval: parsePropertyApproval(bytes.toString('utf8')), fileSha256: createHash('sha256').update(bytes).digest('hex') });
  } catch {
    throw new Error('Untrusted property approval storage.');
  }
}

export function expectedRunId(result: Pick<ExperimentResult, 'origin' | 'imageDigest' | 'seed'>, targetSha: string, spec: ExperimentSpec, runIndex: 0 | 1): string {
  const identity = result.origin === 'live'
    ? ['docker-m3-v1', targetSha, result.imageDigest, result.seed, spec]
    : ['sim-m3-v1', targetSha, result.seed, runIndex, spec];
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

export function evaluateDerivedChecks(checks: readonly InstanceCheck[], opIndex: number, targetModel: string, result: ExperimentResult): { readonly status: 'held' | 'violated' | 'invalid'; readonly observed: string } {
  const obs = result.observations[opIndex];
  if (!obs) return { status: 'invalid', observed: 'invalid-evidence=missing-observation' };
  if (obs.index !== opIndex || obs.op !== 'trigger' || obs.model !== targetModel) return { status: 'invalid', observed: 'invalid-evidence=observation-mismatch' };
  const rendered: string[] = [];
  let held = true;
  for (const check of checks) {
    if (check.field === 'state') {
      const actual = obs.state ?? 'null'; rendered.push(`state=${actual}`); held &&= actual === check.expectedValue;
    } else if (check.field === 'returned') {
      rendered.push(`returned=${JSON.stringify(obs.returned)}`); held &&= obs.returned === check.expectedValue;
    } else if (check.field === 'exceptionCategory') {
      rendered.push(`exception=${obs.exceptionCategory}`); held &&= obs.exceptionCategory === check.expectedValue;
    } else if (check.field === 'traceEquals') {
      const actual = JSON.stringify(obs.trace);
      rendered.push(`trace=${actual}`);
      held &&= actual === check.expectedValue;
    } else {
      const value = String(check.expectedValue); const includes = obs.trace.includes(value);
      rendered.push(`traceIncludes(${value})=${includes}`); held &&= includes;
    }
  }
  return { status: held ? 'held' : 'violated', observed: rendered.join(';') };
}

export type EvidenceMode = 'production' | 'fixture';
export const LIVE_RUNNER_VERSION = 'docker-p0-v1';
export const SIMULATED_RUNNER_VERSION = 'simulated-p0-1';

/** The one evidence check for a pair of run receipts of one experiment. It proves:
 * - both runs target the expected SHA;
 * - production evidence is never simulated;
 * - both runs share one origin, runner version and image;
 * - each receipt's identity is derived from exactly this experiment (and, when given, the requested image and seeds);
 * - the two runs are independent;
 * - neither run is an infrastructure failure.
 * The result is null when the pair is evidence, otherwise the kind of problem and its observed label. */
export function runPairEvidenceProblem(runs: readonly [ExperimentResult, ExperimentResult], expected: Readonly<{
  targetSha: string; spec: ExperimentSpec; evidenceMode: EvidenceMode; seeds?: readonly [number, number]; imageId?: string;
}>): { readonly kind: 'target' | 'receipt' | 'status'; readonly observed: string } | null {
  const [run1, run2] = runs;
  if (run1.targetSha !== expected.targetSha || run2.targetSha !== expected.targetSha) return { kind: 'target', observed: 'target-sha-mismatch' };
  const invalid = (reason: string) => ({ kind: 'receipt' as const, observed: `invalid-evidence=${reason}` });
  if (expected.evidenceMode === 'production' && (run1.origin === 'simulated' || run2.origin === 'simulated')) return invalid('simulated-run');
  if (run1.origin !== run2.origin || run1.runnerVersion !== run2.runnerVersion || run1.imageDigest !== run2.imageDigest) return invalid('mixed-runs');
  if (run1.runnerVersion !== (run1.origin === 'live' ? LIVE_RUNNER_VERSION : SIMULATED_RUNNER_VERSION)) return invalid('runner-version');
  if (runs.some((run, i) => run.id !== expectedRunId(run, expected.targetSha, expected.spec, i as 0 | 1) ||
      !run.artifactIds.includes(`exp:${run.id}`))) return invalid('receipt-mismatch');
  if (run1.id === run2.id || run1.seed === run2.seed) return invalid('non-independent-runs');
  if (expected.seeds && (run1.seed !== expected.seeds[0] || run2.seed !== expected.seeds[1])) return invalid('seed-mismatch');
  if (expected.imageId !== undefined && run1.origin === 'live' && run1.imageDigest !== expected.imageId) return invalid('image-mismatch');
  const failed = ['infra_error', 'timeout', 'rejected'];
  if (failed.includes(run1.status) || failed.includes(run2.status)) return { kind: 'status', observed: `run-status=${run1.status},${run2.status}` };
  return null;
}
export interface PropertyAdjudicationInput {
  readonly instance: PropertyInstance; readonly component: string; readonly oracle: Invariant | undefined;
  readonly approval: PropertyApproval | null; readonly baselineSha: string; readonly evidenceMode: EvidenceMode;
  readonly runs: readonly [ExperimentResult, ExperimentResult];
}

export function adjudicatePropertyInstance(input: PropertyAdjudicationInput): Finding {
  const { instance, component, oracle, approval, baselineSha, evidenceMode, runs } = input;
  const [run1, run2] = runs;
  const artifacts = Object.freeze([...new Set([...run1.artifactIds, ...run2.artifactIds])]);
  const derived = deriveExpectedObservations(instance.propertyId, instance.spec, instance.opIndex);
  const expected = derived?.map(check => `${check.field}=${JSON.stringify(check.expectedValue)}`).join(';') ?? 'not-derivable';
  const oracleRef = oracle?.id ?? instance.oracleInvariantId;
  const makeFinding = (classification: Finding['classification'], observed: string, frequency: number, severity: Finding['severity'], uncertainty: string): Finding => Object.freeze({
    id: `prop-find-${createHash('sha256').update(JSON.stringify([instance.signature, baselineSha, classification])).digest('hex').slice(0, 12)}`,
    hypothesisIds: Object.freeze([`prop-${instance.signature.slice(0, 16)}`]), component, baselineSha, classification, expected, observed, oracleRef,
    reproductionArtifacts: artifacts, frequency, severity, rootCause: null, uncertainty, duplicateOf: null,
  });
  const ambiguity = (observed: string, uncertainty: string) => makeFinding('ambiguity', observed, 0, 'LOW', uncertainty);
  const rejected = (observed: string, uncertainty: string) => makeFinding('rejected', observed, 0, 'LOW', uncertainty);
  const def = findProperty(instance.propertyId);
  if (!approval || approval.baselineSha !== baselineSha || approval.catalogueSha256 !== catalogueDigest() || !def ||
      def.authority !== 'authoritative-candidate' || approval.approved.get(def.id) !== propertyDefinitionDigest(def)) {
    return ambiguity('property-status=unapproved', 'Exploration property is not operator-approved for this exact definition; it cannot establish a defect.');
  }
  if (derived === null) return ambiguity('preconditions-not-met', 'Experiment does not satisfy the approved property preconditions.');
  if (!oracle || oracle.id !== instance.oracleInvariantId || !isAuthoritativeOracle(oracle, baselineSha)) return ambiguity(`oracle-status=${oracle?.status ?? 'missing'}`, 'Oracle invariant is missing or not authoritative for the pinned baseline.');
  const problem = runPairEvidenceProblem(runs, { targetSha: baselineSha, spec: instance.spec, evidenceMode });
  if (problem?.kind === 'target') return rejected(problem.observed, 'Experiment run SHA does not match pinned baseline SHA.');
  if (problem?.kind === 'receipt') return makeFinding('rejected', problem.observed, 0, 'LOW',
    'Execution receipts do not prove two independent runs of this exact experiment; they are not evidence.');
  if (problem?.kind === 'status') return rejected(problem.observed,
    'Infrastructure errors, timeouts, and rejected specs never establish a behavioral defect.');
  const operation = instance.spec.operations[instance.opIndex] as { model: string };
  const eval1 = evaluateDerivedChecks(derived, instance.opIndex, operation.model, run1);
  const eval2 = evaluateDerivedChecks(derived, instance.opIndex, operation.model, run2);
  if (eval1.status === 'invalid' || eval2.status === 'invalid') return makeFinding('rejected', eval1.status === 'invalid' ? eval1.observed : eval2.observed, 0, 'LOW', 'Observations are missing or do not match the target operation; they are not evidence.');
  if (eval1.status === 'held' && eval2.status === 'held') return rejected(eval1.observed, 'Approved invariant held in both independent deterministic runs.');
  if (eval1.status !== eval2.status || eval1.observed !== eval2.observed) return makeFinding('suspected', `run1=${eval1.observed}; run2=${eval2.observed}`, Number(eval1.status === 'violated') + Number(eval2.status === 'violated'), 'MEDIUM', 'Outcome differed across repeated runs; requires characterization before verification.');
  return makeFinding('verified', eval1.observed, 2, 'HIGH', run1.origin === 'simulated' ? 'Reproduced twice deterministically on simulated runner (fixture evidence only; never counted in production).' : 'Reproduced twice deterministically against pinned baseline.');
}
