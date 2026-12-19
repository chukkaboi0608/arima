import { createHash } from 'node:crypto';
import {
  hypothesisFingerprint,
  isAuthoritativeOracle,
  validateHypothesis,
  type ExperimentResult,
  type Finding,
  type Hypothesis,
  type Invariant,
} from './contracts.js';

export interface StoredSubmission {
  readonly role: 'white-red' | 'black-red';
  readonly sessionId: string;
  readonly submittedAtSeq: number;
  readonly hypothesis: Hypothesis;
}

/** Persist White Red and Black Red submissions independently before any correlation.
 * Enforces separate session IDs and blocks cross-role leakage of source paths or white findings. */
export class IndependentSubmissionStore {
  readonly #submissions: StoredSubmission[] = [];
  readonly #roleSessions = new Map<'white-red' | 'black-red', Set<string>>([
    ['white-red', new Set()],
    ['black-red', new Set()],
  ]);
  #seq = 0;

  submit(rawHypothesis: unknown): StoredSubmission {
    const hypothesis = validateHypothesis(rawHypothesis);
    const otherRole = hypothesis.role === 'black-red' ? 'white-red' : 'black-red';
    if (this.#roleSessions.get(otherRole)!.has(hypothesis.sessionId)) {
      throw new Error('Cross-role session reuse rejected.');
    }
    if (this.#submissions.some(s => s.hypothesis.id === hypothesis.id)) {
      throw new Error('Duplicate hypothesis ID rejected.');
    }
    if (hypothesis.role === 'black-red') {
      const checkText = `${hypothesis.expected} ${hypothesis.rationale}`;
      if (/\.(?:py|ts|js|toml|json)\b|mcp__|sonarqube/iu.test(checkText)) {
        throw new Error('Black-red submission cannot reference source paths or Sonar MCP.');
      }
    }
    this.#roleSessions.get(hypothesis.role)!.add(hypothesis.sessionId);
    const record: StoredSubmission = Object.freeze({
      role: hypothesis.role,
      sessionId: hypothesis.sessionId,
      submittedAtSeq: ++this.#seq,
      hypothesis,
    });
    this.#submissions.push(record);
    return record;
  }

  list(): readonly StoredSubmission[] {
    return Object.freeze([...this.#submissions]);
  }
}

export function evaluateFailurePredicate(
  hypothesis: Hypothesis,
  result: ExperimentResult,
): { matched: boolean; observed: string } {
  const obs = result.observations[hypothesis.failurePredicate.opIndex];
  if (!obs) return { matched: false, observed: 'missing-observation' };
  const { field, expectedValue } = hypothesis.failurePredicate;
  if (field === 'state') {
    const actual = obs.state ?? 'null';
    return { matched: actual !== expectedValue, observed: `state=${actual}` };
  }
  if (field === 'returned') {
    const actual = obs.returned;
    return { matched: actual !== expectedValue, observed: `returned=${JSON.stringify(actual)}` };
  }
  if (field === 'exceptionCategory') {
    return { matched: obs.exceptionCategory !== expectedValue, observed: `exception=${obs.exceptionCategory}` };
  }
  // traceIncludes
  const expectedToken = String(expectedValue);
  return { matched: !obs.trace.includes(expectedToken), observed: `trace=${JSON.stringify(obs.trace)}` };
}

export interface AdjudicationInput {
  readonly hypothesis: Hypothesis;
  readonly oracle: Invariant | undefined;
  readonly baselineSha: string;
  readonly runs: readonly [ExperimentResult, ExperimentResult];
}

/** Adjudicate a hypothesis using an authoritative oracle and twice-reproduced deterministic evidence. */
export function adjudicateHypothesis(input: AdjudicationInput): Finding {
  const { hypothesis, oracle, baselineSha, runs } = input;
  const [run1, run2] = runs;
  const artifactIds = Object.freeze([...new Set([...run1.artifactIds, ...run2.artifactIds])]);
  const makeId = (cls: string) =>
    `find-${createHash('sha256').update(JSON.stringify([hypothesis.id, baselineSha, cls])).digest('hex').slice(0, 12)}`;

  if (!oracle) {
    return Object.freeze({
      id: makeId('ambiguity'),
      hypothesisIds: Object.freeze([hypothesis.id]),
      component: hypothesis.component,
      baselineSha,
      classification: 'ambiguity',
      expected: hypothesis.expected,
      observed: 'missing-oracle-invariant',
      oracleRef: hypothesis.oracleInvariantId,
      reproductionArtifacts: artifactIds,
      frequency: 0,
      severity: 'LOW',
      rootCause: null,
      uncertainty: 'No oracle invariant registered for this hypothesis.',
      duplicateOf: null,
    });
  }
  if (!isAuthoritativeOracle(oracle, baselineSha)) {
    return Object.freeze({
      id: makeId('ambiguity'),
      hypothesisIds: Object.freeze([hypothesis.id]),
      component: hypothesis.component,
      baselineSha,
      classification: oracle.status === 'stale' ? 'rejected' : 'ambiguity',
      expected: hypothesis.expected,
      observed: `oracle-status=${oracle.status},sourceType=${oracle.sourceType},sha=${oracle.applicableSha}`,
      oracleRef: oracle.id,
      reproductionArtifacts: artifactIds,
      frequency: 0,
      severity: 'LOW',
      rootCause: null,
      uncertainty: oracle.status === 'stale'
        ? 'Oracle invariant is stale for the pinned baseline SHA.'
        : 'Oracle is not approved or authoritative; inferred assumptions cannot prove a defect.',
      duplicateOf: null,
    });
  }
  if (run1.targetSha !== baselineSha || run2.targetSha !== baselineSha) {
    return Object.freeze({
      id: makeId('rejected'),
      hypothesisIds: Object.freeze([hypothesis.id]),
      component: hypothesis.component,
      baselineSha,
      classification: 'rejected',
      expected: hypothesis.expected,
      observed: 'target-sha-mismatch',
      oracleRef: oracle.id,
      reproductionArtifacts: artifactIds,
      frequency: 0,
      severity: 'LOW',
      rootCause: null,
      uncertainty: 'Experiment run SHA does not match pinned baseline SHA.',
      duplicateOf: null,
    });
  }
  if (run1.status === 'infra_error' || run2.status === 'infra_error' ||
      run1.status === 'timeout' || run2.status === 'timeout' ||
      run1.status === 'rejected' || run2.status === 'rejected') {
    return Object.freeze({
      id: makeId('rejected'),
      hypothesisIds: Object.freeze([hypothesis.id]),
      component: hypothesis.component,
      baselineSha,
      classification: 'rejected',
      expected: hypothesis.expected,
      observed: `run-status=${run1.status},${run2.status}`,
      oracleRef: oracle.id,
      reproductionArtifacts: artifactIds,
      frequency: 0,
      severity: 'LOW',
      rootCause: null,
      uncertainty: 'Infrastructure errors, timeouts, and rejected specs never establish a behavioral defect.',
      duplicateOf: null,
    });
  }

  const eval1 = evaluateFailurePredicate(hypothesis, run1);
  const eval2 = evaluateFailurePredicate(hypothesis, run2);
  if (!eval1.matched && !eval2.matched) {
    return Object.freeze({
      id: makeId('rejected'),
      hypothesisIds: Object.freeze([hypothesis.id]),
      component: hypothesis.component,
      baselineSha,
      classification: 'rejected',
      expected: hypothesis.expected,
      observed: eval1.observed,
      oracleRef: oracle.id,
      reproductionArtifacts: artifactIds,
      frequency: 0,
      severity: 'LOW',
      rootCause: null,
      uncertainty: 'Oracle held in both independent deterministic reproductions.',
      duplicateOf: null,
    });
  }
  if (eval1.matched !== eval2.matched || eval1.observed !== eval2.observed) {
    return Object.freeze({
      id: makeId('suspected'),
      hypothesisIds: Object.freeze([hypothesis.id]),
      component: hypothesis.component,
      baselineSha,
      classification: 'suspected',
      expected: hypothesis.expected,
      observed: `run1=${eval1.observed}; run2=${eval2.observed}`,
      oracleRef: oracle.id,
      reproductionArtifacts: artifactIds,
      frequency: Number(eval1.matched) + Number(eval2.matched),
      severity: 'MEDIUM',
      rootCause: null,
      uncertainty: 'Outcome was flaky across repeated runs; requires characterization before verification.',
      duplicateOf: null,
    });
  }
  return Object.freeze({
    id: makeId('verified'),
    hypothesisIds: Object.freeze([hypothesis.id]),
    component: hypothesis.component,
    baselineSha,
    classification: 'verified',
    expected: hypothesis.expected,
    observed: eval1.observed,
    oracleRef: oracle.id,
    reproductionArtifacts: artifactIds,
    frequency: 2,
    severity: 'HIGH',
    rootCause: null,
    uncertainty: run1.origin === 'simulated'
      ? 'Reproduced twice deterministically on simulated P0 runner (fixture evidence only).'
      : 'Reproduced twice deterministically against pinned baseline.',
    duplicateOf: null,
  });
}

/** Deduplicate verified/suspected findings by normalized hypothesis + failure signature.
 * Preserves all contributing hypothesis IDs and marks duplicates without discarding evidence. */
/** What one adjudication means for the report. Only `confirmed` is a defect; a rejected hypothesis
 * means the approved invariant held, and infrastructure failures prove nothing either way. */
export const DISCOVERY_OUTCOMES = [
  'confirmed', 'suspected', 'hypothesis-rejected', 'ambiguity', 'infrastructure', 'duplicate',
] as const;
export type DiscoveryOutcome = typeof DISCOVERY_OUTCOMES[number];

export function discoveryOutcome(finding: Pick<Finding, 'classification' | 'observed'>): DiscoveryOutcome {
  switch (finding.classification) {
    case 'verified': return 'confirmed';
    case 'suspected': return 'suspected';
    case 'duplicate': return 'duplicate';
    case 'ambiguity': return 'ambiguity';
    default:
      if (finding.observed === 'target-sha-mismatch' || finding.observed.startsWith('run-status=') ||
          finding.observed.startsWith('invalid-evidence=')) return 'infrastructure';
      if (finding.observed.startsWith('oracle-status=')) return 'ambiguity';
      return 'hypothesis-rejected';
  }
}

export function countDiscoveryOutcomes(outcomes: readonly DiscoveryOutcome[]): Readonly<Record<DiscoveryOutcome, number>> {
  const counts = Object.fromEntries(DISCOVERY_OUTCOMES.map(outcome => [outcome, 0])) as Record<DiscoveryOutcome, number>;
  for (const outcome of outcomes) counts[outcome]++;
  return Object.freeze(counts);
}

export function correlateAndDeduplicate(
  entries: readonly { readonly hypothesis: Hypothesis; readonly finding: Finding }[],
): readonly Finding[] {
  const byFingerprint = new Map<string, Finding>();
  const output: Finding[] = [];
  for (const { hypothesis, finding } of entries) {
    const fp = hypothesisFingerprint(hypothesis, finding.observed);
    const existing = byFingerprint.get(fp);
    if (existing && (finding.classification === 'verified' || finding.classification === 'suspected')) {
      output.push(Object.freeze({
        ...finding,
        classification: 'duplicate',
        duplicateOf: existing.id,
        uncertainty: `Normalized fingerprint matched ${existing.id}; correlation does not prove identical root cause.`,
      }));
    } else {
      if (finding.classification === 'verified' || finding.classification === 'suspected') {
        byFingerprint.set(fp, finding);
      }
      output.push(finding);
    }
  }
  return Object.freeze(output);
}
