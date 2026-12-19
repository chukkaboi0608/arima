import { count, exact, hex, identifier, invalid, isOrigin, matches, sha, type Origin } from './contracts.js';

export type RunKind = 'rule' | 'regression';
export type CheckedRun = ReturnType<typeof checkedRun>;
export function checkedRun(value: unknown, pins: { revision: string; testHash: string }) {
  const r = exact(value, 'origin', 'revision', 'testHash', 'environment', 'suite', 'artifactId', 'status', 'tests', 'skips');
  if (!isOrigin(r.origin) || r.revision !== pins.revision || !matches(r.revision, sha) || r.testHash !== pins.testHash ||
      !matches(r.testHash, hex) || !matches(r.environment, hex) || !matches(r.suite, hex) || !matches(r.artifactId, hex) ||
      (r.status !== 'pass' && r.status !== 'assertion-failure' && r.status !== 'infra-error' && r.status !== 'oracle-unproven') ||
      !count(r.tests) || !count(r.skips) || r.skips > r.tests) invalid();
  return Object.freeze({ origin: r.origin, revision: r.revision, testHash: r.testHash, environment: r.environment,
    suite: r.suite, artifactId: r.artifactId, status: r.status, tests: r.tests, skips: r.skips });
}

// Only a public oracle identifier and normalized test outcome are disclosed.
// A challenge has no callback into the runner or access to any filesystem path.
export interface ChallengeInput {
  readonly contract: Readonly<{ oracleId: string; invariant: 'authorized-static-rule' }>;
  readonly observation: 'contract-holds' | 'contract-violated' | 'unavailable';
}
export function checkedChallenge(value: unknown, oracleId: string) {
  const r = exact(value, 'oracleId', 'origin', 'status', 'artifactId');
  if (!matches(r.oracleId, identifier) || r.oracleId !== oracleId || !isOrigin(r.origin) ||
      (r.status !== 'pass' && r.status !== 'fail' && r.status !== 'unavailable') || !matches(r.artifactId, hex)) invalid();
  return Object.freeze({ origin: r.origin, status: r.status, artifactId: r.artifactId });
}

export interface LocalChecks {
  readonly headSha: string;
  readonly origin: Origin;
  readonly integrity: boolean;
  readonly scope: boolean;
  readonly baselineRule: readonly [CheckedRun, CheckedRun];
  readonly candidateRule: readonly [CheckedRun, CheckedRun];
  readonly baselineRegression: CheckedRun;
  readonly candidateRegression: CheckedRun;
  readonly challenge: ReturnType<typeof checkedChallenge> | Readonly<{
    origin: Origin; status: 'not-run'; reason: 'local-verification-incomplete';
  }>;
}
export type GateCheck = Readonly<{ origin: Origin; status: 'pass' | 'fail'; remediation: 'pass' | 'fail';
  pr: number; headSha: string; taskId: string; analysisId: string; baseAnalysisId: string; evidenceIds: readonly string[] }>;
export type Verdict = Readonly<{ decision: 'verified' | 'rejected' | 'blocked'; simulated: boolean;
  reason: string; headSha: string | null }>;
export function verdict(decision: Verdict['decision'], simulated: boolean, reason: string, headSha: string | null = null): Verdict {
  return Object.freeze({ decision: decision === 'verified' && simulated ? 'blocked' : decision, simulated,
    reason: decision === 'verified' && simulated ? 'simulated-evidence' : reason, headSha });
}

/** The judge's own precedence restricted to rule evidence: a decision when the candidate's
 * deterministic rule check already rejects or cannot prove remediation, else undefined. */
export function candidateRuleVerdict(baselineRule: readonly CheckedRun[], candidateRule: readonly CheckedRun[],
  headSha: string, origin: Origin): Verdict | undefined {
  if (candidateRule.every(run => run.status === 'pass')) return undefined;
  const runs = [...baselineRule, ...candidateRule];
  const simulated = origin === 'simulated' || runs.some(run => run.origin === 'simulated');
  const decide = (d: Verdict['decision'], reason: string) => verdict(d, simulated, reason, headSha);
  if (runs.some(run => run.status === 'infra-error' || run.environment !== runs[0].environment) ||
      candidateRule.some(run => run.revision !== headSha)) return decide('blocked', 'invalid-execution-evidence');
  if (runs.some(run => run.testHash !== runs[0].testHash || run.suite !== runs[0].suite || run.tests !== 1 || run.skips !== 0)) {
    return decide('blocked', 'invalid-rule-oracle');
  }
  if (baselineRule.some(run => run.status !== 'assertion-failure')) return decide('blocked', 'baseline-not-reproduced');
  if (candidateRule.some(run => run.status === 'oracle-unproven')) return decide('blocked', 'static-oracle-unproven');
  return decide('rejected', 'rule-not-remediated');
}

export function judge(local: LocalChecks, gate?: GateCheck): Verdict {
  const runs = [...local.baselineRule, ...local.candidateRule, local.baselineRegression, local.candidateRegression];
  const simulated = [local.origin, local.challenge.origin, gate?.origin, ...runs.map(r => r.origin)].includes('simulated');
  const decide = (d: Verdict['decision'], reason: string) => verdict(d, simulated, reason, local.headSha);
  if (!local.integrity) return decide('rejected', 'protected-manifest');
  if (!local.scope) return decide('rejected', 'scope');
  if (runs.some(run => run.status === 'infra-error' || run.environment !== runs[0].environment) ||
      local.baselineRule.some(run => run.revision !== runs[0].revision) ||
      local.baselineRegression.revision !== runs[0].revision ||
      [...local.candidateRule, local.candidateRegression].some(run => run.revision !== local.headSha)) {
    return decide('blocked', 'invalid-execution-evidence');
  }
  const rule = [...local.baselineRule, ...local.candidateRule];
  if (rule.some(run => run.testHash !== rule[0].testHash || run.suite !== rule[0].suite || run.tests !== 1 || run.skips !== 0)) {
    return decide('blocked', 'invalid-rule-oracle');
  }
  if (local.baselineRule.some(run => run.status !== 'assertion-failure')) return decide('blocked', 'baseline-not-reproduced');
  if (local.candidateRule.some(run => run.status === 'oracle-unproven')) return decide('blocked', 'static-oracle-unproven');
  if (local.candidateRule.some(run => run.status !== 'pass')) return decide('rejected', 'rule-not-remediated');
  const base = local.baselineRegression, candidate = local.candidateRegression;
  if (base.status !== 'pass' || base.tests <= base.skips || candidate.testHash !== base.testHash) {
    return decide('blocked', 'invalid-regression-baseline');
  }
  if (candidate.status !== 'pass' || candidate.suite !== base.suite || candidate.tests !== base.tests || candidate.skips > base.skips) {
    return decide('rejected', 'mandatory-regression');
  }
  if (local.challenge.status === 'fail') return decide('rejected', 'independent-challenge');
  if (local.challenge.status !== 'pass') return decide('blocked', 'challenge-unavailable');
  if (!gate || gate.headSha !== local.headSha) return decide('blocked', 'exact-gate-unavailable');
  if (gate.remediation !== 'pass') return decide('rejected', 'scanner-rule-still-present');
  if (gate.status !== 'pass') return decide('rejected', 'gate-failed');
  return decide('verified', 'all-checks-pass');
}
