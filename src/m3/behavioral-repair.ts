import { eventsOfKinds, type LedgerStore } from '../ledger/store.js';
import type { CapturedSnapshot } from '../local/snapshot-baseline.js';
import { buildCandidate, integrityFailure } from '../m2/candidate.js';
import { digest } from '../m2/contracts.js';
import { isAuthoritativeOracle, type ExperimentResult, type Finding, type Invariant } from './contracts.js';
import { evaluateDerivedChecks, type PropertyApproval } from './property-adjudication.js';
import { canonicalJson, deriveExpectedObservations } from './property-oracle.js';
import type { PropertyInstance } from './property-generator.js';

export const REPAIR_PLANNED_EVENT = 'm3.repair-planned';
export const REPAIR_VERDICT_EVENT = 'm3.repair-verdict';
export const MAX_REPAIR_ATTEMPTS = 2;
/** A candidate that passes every local check still has no remote gate: it is never `verified` here. */
export const LOCAL_PASS_REASON = 'remote-gate-not-run';

export interface PytestOutcome { readonly passed: number; readonly failed: number; readonly skipped: number }
export interface BehavioralRepairPorts {
  /** Blue edits files inside `worktree` only. Its output is untrusted; the Judge checks everything. */
  blue(input: Readonly<{ worktree: string; finding: Finding; propertyStatement: string; reproduction: string;
    editable: readonly string[]; attempt: number }>, signal: AbortSignal): Promise<{ readonly author: string }>;
  /** Builds an image from frozen files; returns its ID and a cleanup that is safe to retry. */
  buildImage(snapshot: CapturedSnapshot, signal: AbortSignal): Promise<{ readonly imageId: string; cleanup(): Promise<void> }>;
  runPair(imageId: string, instance: PropertyInstance, seeds: readonly [number, number], signal: AbortSignal):
    Promise<readonly [ExperimentResult, ExperimentResult]>;
  pytest(imageId: string, signal: AbortSignal): Promise<PytestOutcome>;
}
export interface BehavioralRepairInput {
  readonly store: LedgerStore; readonly missionId: string;
  readonly finding: Finding; readonly instance: PropertyInstance;
  readonly approval: PropertyApproval; readonly oracle: Invariant; readonly baselineSha: string;
  readonly baseline: CapturedSnapshot; readonly baselineImageId: string; readonly baselinePytest: PytestOutcome;
  readonly scratch: string; readonly editable: readonly string[]; readonly contractPaths: readonly string[];
  /** Approved-property instances replayed on the candidate; chosen by the caller BEFORE Blue runs. */
  readonly regression: readonly PropertyInstance[];
  /** Instances from an independent generator seed, never shown to Blue. */
  readonly challenge: readonly PropertyInstance[];
  readonly seeds: readonly [number, number];
}
export type RepairDecision = 'rejected' | 'blocked';
export interface RepairChecks {
  readonly baselineReproduced: boolean; readonly candidateFixed: boolean; readonly scope: boolean; readonly integrity: boolean;
  readonly pytest: boolean; readonly regression: { readonly total: number; readonly held: number };
  readonly challenge: { readonly total: number; readonly held: number };
}
export interface BehavioralRepairResult {
  readonly findingId: string; readonly attempt: number; readonly decision: RepairDecision; readonly reason: string;
  readonly author: string | null; readonly candidateTree: string | null; readonly changedPaths: readonly string[];
  readonly reproductionKey: string; readonly checks: RepairChecks;
}

const freeze = (r: BehavioralRepairResult): BehavioralRepairResult => Object.freeze({ ...r,
  changedPaths: Object.freeze([...r.changedPaths]),
  checks: Object.freeze({ ...r.checks, regression: Object.freeze({ ...r.checks.regression }),
    challenge: Object.freeze({ ...r.checks.challenge }) }) });

function persistedVerdict(raw: string | null, findingId: string): BehavioralRepairResult | null {
  let value: unknown;
  try { value = JSON.parse(raw ?? 'null'); } catch { value = null; }
  const v = value as Partial<BehavioralRepairResult> | null;
  if (!v || typeof v !== 'object') throw new Error('Invalid persisted repair verdict.');
  if (v.findingId !== findingId) return null;
  if (!Number.isSafeInteger(v.attempt) || (v.decision !== 'rejected' && v.decision !== 'blocked') || typeof v.reason !== 'string' ||
      typeof v.reproductionKey !== 'string' || !Array.isArray(v.changedPaths) || !v.checks || typeof v.checks !== 'object') {
    throw new Error('Invalid persisted repair verdict.');
  }
  return freeze(v as BehavioralRepairResult);
}

/** Serial, deterministic Judge for one confirmed behavioural finding. Only `verified` findings of operator-approved
 * properties are eligible: a suspected finding never reaches Blue. */
export async function repairBehavioralFinding(input: BehavioralRepairInput, ports: BehavioralRepairPorts,
  signal: AbortSignal): Promise<BehavioralRepairResult> {
  const { store, missionId, finding, instance } = input;
  const noChecks: RepairChecks = { baselineReproduced: false, candidateFixed: false, scope: false, integrity: false, pytest: false,
    regression: { total: 0, held: 0 }, challenge: { total: 0, held: 0 } };
  const ineligible = () => freeze({ findingId: finding.id, attempt: 0, decision: 'blocked', reason: 'finding-not-repairable',
    author: null, candidateTree: null, changedPaths: [], reproductionKey: '', checks: noChecks });
  if (finding.classification !== 'verified' || finding.baselineSha !== input.baselineSha ||
      !isAuthoritativeOracle(input.oracle, input.baselineSha) || input.oracle.id !== instance.oracleInvariantId ||
      !input.approval.approved.has(instance.propertyId)) return ineligible();
  const derived = deriveExpectedObservations(instance.propertyId, instance.spec, instance.opIndex);
  if (derived === null) return ineligible();
  const reproductionKey = digest([canonicalJson({ propertyId: instance.propertyId, spec: instance.spec, opIndex: instance.opIndex, derived })]);

  const verdicts = [...eventsOfKinds(store, missionId, [REPAIR_VERDICT_EVENT])]
    .map(event => persistedVerdict(event.payload, finding.id)).filter((v): v is BehavioralRepairResult => v !== null);
  const localPass = verdicts.find(v => v.decision === 'blocked' && v.reason === LOCAL_PASS_REASON);
  if (localPass) return localPass;
  if (verdicts.length >= MAX_REPAIR_ATTEMPTS) return verdicts.at(-1)!;
  const attempt = verdicts.length + 1;

  const append = (kind: string, payload: unknown) => {
    const m = store.getMission(missionId)!;
    store.appendEvent(missionId, m.seq, kind, JSON.stringify(payload), { state: m.state, checkpoint: m.checkpoint });
  };
  // The reproduction, regression set and challenge set are frozen and persisted before Blue sees anything.
  const plan = { findingId: finding.id, attempt, reproductionKey, regressionKeys: input.regression.map(i => i.signature),
    challengeKeys: input.challenge.map(i => i.signature), baselineTree: input.baseline.treeDigest, baselineImageId: input.baselineImageId };
  const prior = [...eventsOfKinds(store, missionId, [REPAIR_PLANNED_EVENT])]
    .map(event => JSON.parse(event.payload ?? 'null') as { findingId?: unknown; attempt?: unknown } | null)
    .find(p => p?.findingId === finding.id && p.attempt === attempt);
  if (prior && canonicalJson(prior) !== canonicalJson(plan)) throw new Error('Repair plan differs from the recorded plan.');
  signal.throwIfAborted();
  if (!prior) append(REPAIR_PLANNED_EVENT, plan);

  const checks = { baselineReproduced: false, candidateFixed: false, scope: false, integrity: false, pytest: false,
    regression: { total: input.regression.length, held: 0 }, challenge: { total: input.challenge.length, held: 0 } };
  let author: string | null = null, candidateTree: string | null = null, changedPaths: readonly string[] = [];
  const decide = (decision: RepairDecision, reason: string) => {
    const result = freeze({ findingId: finding.id, attempt, decision, reason, author, candidateTree, changedPaths, reproductionKey, checks });
    append(REPAIR_VERDICT_EVENT, result);
    return result;
  };
  const statuses = async (imageId: string, target: PropertyInstance, expected: NonNullable<typeof derived>) => {
    signal.throwIfAborted();
    const model = target.spec.operations[target.opIndex]!.model;
    const runs = await ports.runPair(imageId, target, input.seeds, signal);
    return runs.map(run => evaluateDerivedChecks(expected, target.opIndex, model, run).status);
  };

  // 1. The defect must reproduce on the mission's baseline image, deterministically, before any repair is attempted.
  const baseline = await statuses(input.baselineImageId, instance, derived);
  if (!baseline.every(status => status === 'violated')) return decide('blocked', 'not-reproduced');
  checks.baselineReproduced = true;

  // 2. Blue authors an isolated candidate; scope and protected-file integrity are checked on the captured tree.
  let candidate: Awaited<ReturnType<typeof buildCandidate>>;
  try {
    candidate = await buildCandidate(input.scratch, input.baseline, input.editable, input.contractPaths, async worktree => {
      author = (await ports.blue({ worktree, finding, propertyStatement: input.oracle.statement,
        reproduction: canonicalJson({ spec: instance.spec, opIndex: instance.opIndex, expected: derived }),
        editable: input.editable, attempt }, signal)).author;
    });
  } catch (error) {
    signal.throwIfAborted(); // an abort propagates; it is not a verdict
    return integrityFailure(error) ? decide('rejected', 'candidate-integrity') : decide('blocked', 'blue-failed');
  }
  candidateTree = candidate.tree;
  changedPaths = candidate.changedPaths;
  checks.integrity = candidate.integrity;
  checks.scope = candidate.scope;
  if (!candidate.integrity) return decide('rejected', 'protected-files-changed');
  if (!candidate.scope) return decide('rejected', 'out-of-scope-edit');

  // 3. Candidate image: reproduction fixed, protected suite, regression replay, independent challenge.
  signal.throwIfAborted();
  const image = await ports.buildImage({ treeDigest: candidate.tree, files: candidate.files }, signal);
  try {
    const fixed = await statuses(image.imageId, instance, derived);
    if (fixed.includes('invalid')) return decide('blocked', 'invalid-evidence');
    if (!fixed.every(status => status === 'held')) return decide('rejected', 'not-fixed');
    checks.candidateFixed = true;
    signal.throwIfAborted();
    const suite = await ports.pytest(image.imageId, signal);
    if (suite.failed !== 0 || suite.skipped > input.baselinePytest.skipped || suite.passed < input.baselinePytest.passed) {
      return decide('rejected', 'regression-suite');
    }
    checks.pytest = true;
    for (const [kind, instances, failure] of [['regression', input.regression, 'behavioural-regression'],
      ['challenge', input.challenge, 'challenge-failed']] as const) {
      for (const target of instances) {
        const expected = deriveExpectedObservations(target.propertyId, target.spec, target.opIndex);
        if (expected === null) return decide('blocked', 'invalid-evidence');
        const outcome = await statuses(image.imageId, target, expected);
        if (outcome.includes('invalid')) return decide('blocked', 'invalid-evidence');
        if (!outcome.every(status => status === 'held')) return decide('rejected', failure);
        checks[kind].held++;
      }
    }
    return decide('blocked', LOCAL_PASS_REASON);
  } finally {
    await image.cleanup();
  }
}
