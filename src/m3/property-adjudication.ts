import { createHash } from 'node:crypto';
import { isAuthoritativeOracle, type ExperimentResult, type Finding, type Invariant } from './contracts.js';
import { exact, matches, sha } from '../m2/contracts.js';
import { instancePreconditionsHold, type PropertyInstance } from './property-generator.js';

export interface PropertyApproval {
  readonly baselineSha: string;
  readonly approvedPropertyIds: ReadonlySet<string>;
}

/** Parse the operator's approval record with a closed, strict schema. */
export function parsePropertyApproval(raw: string): PropertyApproval {
  try {
    const data = exact(JSON.parse(raw) as unknown,
      'schemaVersion', 'baselineSha', 'approvedBy', 'approvedUtc', 'approvedPropertyIds');
    const idPattern = /^[A-Za-z][A-Za-z0-9-]{0,63}$/u;
    if (data.schemaVersion !== 1 || data.approvedBy !== 'operator' || !matches(data.baselineSha, sha) ||
        typeof data.approvedUtc !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u.test(data.approvedUtc) ||
        !Array.isArray(data.approvedPropertyIds) || data.approvedPropertyIds.length < 1 ||
        data.approvedPropertyIds.length > 64 ||
        !data.approvedPropertyIds.every(id => matches(id, idPattern)) ||
        new Set(data.approvedPropertyIds).size !== data.approvedPropertyIds.length) {
      throw new Error('Invalid property approval.');
    }
    return Object.freeze({ baselineSha: data.baselineSha,
      approvedPropertyIds: new Set(data.approvedPropertyIds as string[]) });
  } catch {
    throw new Error('Invalid property approval.');
  }
}

export function evaluateInstanceChecks(
  instance: PropertyInstance,
  result: ExperimentResult,
): { readonly held: boolean; readonly observed: string } {
  const obs = result.observations[instance.opIndex];
  if (!obs) return { held: false, observed: 'missing-observation' };
  const rendered: string[] = [];
  let held = true;
  for (const check of instance.checks) {
    if (check.field === 'state') {
      const actual = obs.state ?? 'null';
      rendered.push(`state=${actual}`);
      held &&= actual === check.expectedValue;
    } else if (check.field === 'returned') {
      rendered.push(`returned=${JSON.stringify(obs.returned)}`);
      held &&= obs.returned === check.expectedValue;
    } else if (check.field === 'exceptionCategory') {
      rendered.push(`exception=${obs.exceptionCategory}`);
      held &&= obs.exceptionCategory === check.expectedValue;
    } else {
      const value = String(check.expectedValue);
      const includes = obs.trace.includes(value);
      rendered.push(`traceIncludes(${value})=${includes}`);
      held &&= includes;
    }
  }
  return { held, observed: rendered.join(';') };
}

export interface PropertyAdjudicationInput {
  readonly instance: PropertyInstance;
  readonly component: string;
  readonly oracle: Invariant | undefined;
  readonly approval: PropertyApproval | null;
  readonly baselineSha: string;
  readonly runs: readonly [ExperimentResult, ExperimentResult];
}

export function adjudicatePropertyInstance(input: PropertyAdjudicationInput): Finding {
  const { instance, component, oracle, approval, baselineSha, runs } = input;
  const [run1, run2] = runs;
  const artifacts = Object.freeze([...new Set([...run1.artifactIds, ...run2.artifactIds])]);
  const expected = instance.checks.map(check =>
    `${check.field}=${JSON.stringify(check.expectedValue)}`).join(';');
  const oracleRef = oracle?.id ?? instance.oracleInvariantId;
  const makeFinding = (
    classification: Finding['classification'], observed: string, frequency: number,
    severity: Finding['severity'], uncertainty: string,
  ): Finding => Object.freeze({
    id: `prop-find-${createHash('sha256').update(JSON.stringify([
      instance.signature, baselineSha, classification,
    ])).digest('hex').slice(0, 12)}`,
    hypothesisIds: Object.freeze([`prop-${instance.signature.slice(0, 16)}`]),
    component,
    baselineSha,
    classification,
    expected,
    observed,
    oracleRef,
    reproductionArtifacts: artifacts,
    frequency,
    severity,
    rootCause: null,
    uncertainty,
    duplicateOf: null,
  });
  const ambiguity = (observed: string, uncertainty: string) =>
    makeFinding('ambiguity', observed, 0, 'LOW', uncertainty);
  const rejected = (observed: string, uncertainty: string) =>
    makeFinding('rejected', observed, 0, 'LOW', uncertainty);

  if (!approval || approval.baselineSha !== baselineSha ||
      !approval.approvedPropertyIds.has(instance.propertyId)) {
    return ambiguity('property-status=unapproved',
      'Exploration property is not operator-approved; it cannot establish a defect.');
  }
  if (!instancePreconditionsHold(instance)) {
    return ambiguity('preconditions-not-met', 'Generated instance does not satisfy the property preconditions.');
  }
  if (!oracle || oracle.id !== instance.oracleInvariantId || !isAuthoritativeOracle(oracle, baselineSha)) {
    return ambiguity(`oracle-status=${oracle?.status ?? 'missing'}`,
      'Oracle invariant is missing or not authoritative for the pinned baseline.');
  }
  if (run1.targetSha !== baselineSha || run2.targetSha !== baselineSha) {
    return rejected('target-sha-mismatch', 'Experiment run SHA does not match pinned baseline SHA.');
  }
  if (['infra_error', 'timeout', 'rejected'].includes(run1.status) ||
      ['infra_error', 'timeout', 'rejected'].includes(run2.status)) {
    return rejected(`run-status=${run1.status},${run2.status}`,
      'Infrastructure errors, timeouts, and rejected specs never establish a behavioral defect.');
  }
  const eval1 = evaluateInstanceChecks(instance, run1);
  const eval2 = evaluateInstanceChecks(instance, run2);
  if (eval1.held && eval2.held) {
    return rejected(eval1.observed, 'Approved invariant held in both independent deterministic runs.');
  }
  if (eval1.held !== eval2.held || eval1.observed !== eval2.observed) {
    return makeFinding('suspected', `run1=${eval1.observed}; run2=${eval2.observed}`,
      Number(!eval1.held) + Number(!eval2.held), 'MEDIUM',
      'Outcome differed across repeated runs; requires characterization before verification.');
  }
  return makeFinding('verified', eval1.observed, 2, 'HIGH', run1.origin === 'simulated'
    ? 'Reproduced twice deterministically on simulated runner (fixture evidence only).'
    : 'Reproduced twice deterministically against pinned baseline.');
}
