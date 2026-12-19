import { adjudicateHypothesis } from './adjudication.js';
import type { ExperimentResult, Finding, Hypothesis, Invariant } from './contracts.js';
import { expectedRunId } from './property-adjudication.js';
import { canonicalJson } from './property-oracle.js';

export interface RecoveredDiscovery {
  readonly finding: Finding;
  readonly runs: readonly [ExperimentResult, ExperimentResult];
}

/** Validate persisted discovery evidence against the adjudicator and its run receipts. */
export function recoverDiscovery(input: {
  readonly value: unknown;
  readonly hypothesis: Hypothesis;
  readonly oracle: Invariant | undefined;
  readonly baselineSha: string;
  readonly origin: 'live' | 'simulated';
  /** Image identities this mission recorded for its discovery image (mission.discovery-image). A live receipt must name one. */
  readonly missionImageIds?: ReadonlySet<string>;
}): RecoveredDiscovery | null {
  try {
    const plain = (value: unknown): value is Record<string, unknown> => value !== null &&
      typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
    if (!plain(input.value) || !plain(input.value.finding) || !Array.isArray(input.value.runs) || input.value.runs.length !== 2 ||
        !plain(input.value.runs[0]) || !plain(input.value.runs[1])) return null;
    const runs = input.value.runs as unknown as [ExperimentResult, ExperimentResult];
    for (const run of runs) {
      if (typeof run.id !== 'string' || !/^[a-f0-9]{64}$/iu.test(run.id) ||
          (run.origin !== 'live' && run.origin !== 'simulated') || typeof run.targetSha !== 'string' ||
          typeof run.runnerVersion !== 'string' || typeof run.imageDigest !== 'string' ||
          !Number.isSafeInteger(run.seed) || !Number.isSafeInteger(run.timeoutMs) || !Number.isSafeInteger(run.exitCode) ||
          !['pass', 'assertion_failure', 'infra_error', 'timeout', 'rejected'].includes(run.status) ||
          !Array.isArray(run.observations) || !Array.isArray(run.artifactIds) ||
          !run.artifactIds.every((id: unknown) => typeof id === 'string')) return null;
    }
    const [run1, run2] = runs;
    if (run1.origin !== run2.origin || run1.runnerVersion !== run2.runnerVersion || run1.imageDigest !== run2.imageDigest ||
        (input.origin === 'live' && run1.origin !== 'live') ||
        run1.runnerVersion !== (run1.origin === 'live' ? 'docker-p0-v1' : 'simulated-p0-1') ||
        run1.id === run2.id || run1.seed === run2.seed) return null;
    // A live receipt is only evidence for this mission if it ran on the mission's own pinned discovery image.
    if (run1.origin === 'live' && !(input.missionImageIds?.has(run1.imageDigest) ?? false)) return null;
    for (const [i, run] of runs.entries()) {
      if (run.targetSha !== input.baselineSha ||
          run.id !== expectedRunId(run, input.baselineSha, input.hypothesis.experimentSpec, i as 0 | 1) ||
          !run.artifactIds.includes(`exp:${run.id}`)) return null;
    }
    const derived = adjudicateHypothesis({ hypothesis: input.hypothesis, oracle: input.oracle,
      baselineSha: input.baselineSha, runs: [run1, run2] });
    if (canonicalJson(derived) !== canonicalJson(input.value.finding)) return null;
    return Object.freeze({ finding: derived, runs: Object.freeze([run1, run2]) as readonly [ExperimentResult, ExperimentResult] });
  } catch {
    return null;
  }
}
