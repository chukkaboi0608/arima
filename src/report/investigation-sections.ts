import { remoteGateRecordConsistent } from '../m3/repair-remote-gate.js';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { parseReviewedContracts } from '../investigation/reviewed-contracts.js';
import { INVESTIGATION_PROFILES } from '../targets/investigation-profiles.js';
import { identifier, matches } from '../m2/contracts.js';
import { redactReportText } from './morning-verdict.js';

/** Read-only investigation sections of the Morning Verdict, projected from the mission ledger up to an event cutoff.
 * Nothing is invented: unknown values are null with a stated basis, and malformed payloads are counted, never guessed.
 * Kept apart on purpose:
 * - distinct defects vs violation instances;
 * - planned experiments vs recorded runs;
 * - proposed vs approved contracts;
 * - planner exhaustion vs exhaustive coverage;
 * - seeded vs upstream defects;
 * - fixture vs autonomous repair authors. */
export interface FindingDossier {
  readonly seq: number; readonly timeUtc: string; readonly source: 'property-exploration' | 'red-hypothesis';
  readonly findingId: string; readonly propertyId: string | null; readonly classification: string;
  readonly semanticKey: string | null; readonly expected: string; readonly observed: string; readonly frequency: number | null;
  readonly severity: string | null; readonly oracleRef: string | null; readonly runIds: readonly string[];
  readonly exploratory: string | null; readonly uncertainty: string | null;
}
export interface RepairChecksView {
  readonly baselineReproduced: boolean; readonly candidateFixed: boolean; readonly scope: boolean; readonly integrity: boolean;
  readonly pytest: boolean; readonly regression: { readonly total: number; readonly held: number };
  readonly challenge: { readonly total: number; readonly held: number };
}
export interface RepairVerdictView {
  readonly seq: number; readonly findingId: string; readonly attempt: number; readonly decision: string; readonly reason: string;
  readonly author: string | null; readonly authorKind: 'deterministic-fixture' | 'recorded-author' | 'runtime-model' | 'none';
  readonly candidateTree: string | null; readonly changedPaths: readonly string[]; readonly checks: RepairChecksView | null;
  readonly planDigest: string | null; readonly evidenceProblem: string | null;
  readonly remoteGate?: { readonly seq: number; readonly decision: string; readonly reason: string; readonly candidateSha: string; readonly pullRequest: number; readonly repository: string; readonly sonarAnalysisId: string; readonly gateStatus: string };
}
export interface RuntimeBlueView { readonly findingId: string; readonly attempt: number; readonly intentSeq: number; readonly operationId: string;
  readonly promptSha256: string; readonly maxRequests: number; readonly author: string; readonly frozen: null | { readonly seq: number;
    readonly sessionId: string | null; readonly receiptSha256: string; readonly editsDigest: string; readonly edits: number;
    readonly candidateTree: string; readonly changedPaths: readonly string[]; readonly usage: null | { readonly providerAttempts: number; readonly inputTokens: number; readonly outputTokens: number } } }
export interface RepairMissionView { readonly benchmark: string; readonly classification: 'planted-behavioural-defect' | 'unknown';
  readonly limits: { readonly maxContainers: number; readonly maxDockerMs: number; readonly maxWallMs: number };
  readonly containers: { readonly dispatched: number; readonly executed: number; readonly reconciled: readonly { readonly seq: number; readonly timeUtc: string; readonly owner: string; readonly result: string }[] };
  readonly dockerMs: number; readonly reconciliationRuns: number; readonly stops: number; readonly seededImageRemoved: boolean | null }
export interface PropertyCoverageRow {
  readonly kind: 'property-based'; readonly propertyId: string; readonly planned: number; readonly plannerExhausted: boolean;
  readonly adjudicated: number; readonly violations: number;
}
export interface ContractCoverageRow {
  readonly kind: 'contract-based'; readonly contractId: string; readonly planned: number;
  readonly examples: number; readonly variants: number; readonly executed: number;
  readonly outcomes: Readonly<Record<string, number>>; readonly distinctBehaviourKeys: number; readonly approved: boolean | null;
  readonly results: Readonly<Record<string, number>>; readonly exhaustedBehaviourKeys: number;
}
export interface DiscoveryBatchView {
  readonly batchId: string; readonly outcome: string; readonly reason: string | null; readonly accepted: number;
  readonly rejected: number; readonly sessionId: string | null; readonly requests: number | null;
}
export interface RepairPlanView {
  readonly findingId: string; readonly attempt: number; readonly baselineImageId: string | null; readonly baselineTree: string | null;
  readonly evidenceMode: string | null;
}
export interface AdaptiveExperimentView {
  readonly batch: number; readonly experimentId: string; readonly hypothesis: string | null; readonly rationale: string | null;
  readonly expectedBehaviour: string | null; readonly cited: readonly string[]; readonly exact: string | null;
  readonly behavioural: string | null; readonly runs: readonly { readonly run: number; readonly exitCode: number | null;
    readonly timedOut: boolean; readonly failing: readonly string[] }[];
  readonly classification: string | null; readonly reason: string | null; readonly judgeDecision: string | null;
  readonly judgeSessionId: string | null;
}
export interface AdaptiveInvestigationView {
  readonly profileSha256: string | null; readonly approvalSha256: string | null; readonly focus: string | null;
  readonly limits: Readonly<Record<string, number>>;
  readonly batches: readonly { readonly batch: number; readonly investigator: string; readonly proposed: number; readonly rejected: number;
    readonly accepted: number; readonly novel: number; readonly exactDuplicates: number; readonly behaviouralDuplicates: number }[];
  readonly counters: { readonly proposed: number; readonly structurallyValid: number; readonly rejected: number; readonly exactDuplicates: number;
    readonly behaviouralDuplicates: number; readonly novelAccepted: number; readonly executed: number; readonly held: number;
    readonly reproducibleFailures: number; readonly confirmedDefects: number; readonly ambiguous: number; readonly infrastructure: number;
    readonly nondeterministic: number; readonly invalid: number };
  readonly experiments: readonly AdaptiveExperimentView[];
  readonly rejectedProposals: readonly { readonly batch: number; readonly id: string | null; readonly problems: readonly string[] }[];
  readonly stop: { readonly reason: string; readonly completedBatches: number } | null;
  readonly resources: { readonly containersReserved: number; readonly containerMs: number; readonly investigatorCalls: number; readonly judgeCalls: number };
  readonly uncited: readonly { readonly path: string; readonly totalLines: number; readonly neverCited: number }[];
  readonly memoryOffered: number;
}

export interface InvestigationSections {
  readonly schemaVersion: 1; readonly missionId: string; readonly eventCutoff: number;
  readonly seededBenchmark: { readonly benchmarks: readonly string[]; readonly seedSha256: readonly string[] } | null;
  readonly findings: {
    readonly adjudications: number; readonly byClassification: Readonly<Record<string, number>>; readonly violationInstances: number;
    readonly distinctBehaviourKeys: number; readonly distinctDefects: { readonly value: number | null; readonly basis: string };
    readonly recordedRuns: number; readonly dossiers: readonly FindingDossier[]; readonly dossiersOmitted: number;
  };
  readonly repairs: { readonly verdicts: readonly RepairVerdictView[]; readonly deferred: number;
    readonly runtimeBlue?: readonly RuntimeBlueView[]; readonly mission?: RepairMissionView };

  readonly coverage: { readonly property: readonly PropertyCoverageRow[]; readonly contract: readonly ContractCoverageRow[] };
  readonly adaptive?: AdaptiveInvestigationView;
  readonly contractDiscovery: {
    readonly batches: readonly DiscoveryBatchView[]; readonly proposalsRecorded: number; readonly approvals: 'not-recorded-in-ledger';
  };
  readonly contractExploration: {
    readonly experiments: number; readonly results: number; readonly examples: number; readonly variants: number;
    readonly byOutcome: Readonly<Record<string, number>>; readonly distinctBehaviourKeys: number;
    readonly approved: { readonly source: 'ledger' | 'reviewed-contracts-file' | 'unavailable'; readonly reviewedContractsSha256: string | null; readonly ids: readonly string[]; readonly neverRun: readonly string[] };
    readonly stop: null | { readonly recordedLabel: string | null; readonly derivedReason: string; readonly labelCorrected: boolean;
      readonly containersReserved: number; readonly containersExecuted: number; readonly containerCap: number; readonly experimentCap: number; readonly experimentsPlanned: number };
    readonly selection: { readonly recorded: number; readonly byMode: Readonly<Record<string, number>>; readonly byStrategy: Readonly<Record<string, number>> };
    readonly processStarts: readonly { readonly seq: number; readonly timeUtc: string; readonly progressEvents: number }[];
    readonly reconciliations: readonly { readonly seq: number; readonly timeUtc: string; readonly owner: string; readonly result: string }[];
    readonly evidenceLimitations: readonly string[];
    /** Present only for missions whose configuration binds a selection policy (policy 2 onward). */
    readonly selectionPolicy?: number;
    /** Present only when the ledger records each approved contract's documented example count (policy-2 missions). */
    readonly examplesNotRun?: readonly { readonly contractId: string; readonly documented: number; readonly executed: number }[];
  };
  readonly recoveryTimeline: readonly { readonly seq: number; readonly kind: string; readonly timeUtc: string }[];
  readonly provenance: {
    readonly discoveryImages: readonly string[]; readonly propertyApprovalSha256: readonly string[];
    readonly explorationPlannerDigests: readonly string[]; readonly repairPlans: readonly RepairPlanView[];
  };
  readonly unreadable: Readonly<Record<string, number>>;
}

const PAGE = 500;
const MAX_LISTED = 200;
const VIOLATION = new Set(['verified', 'suspected']);
const RECOVERY_KINDS = new Set(['mission.task-recovery', 'mission.task-reconciled', 'mission.task-uncertain', 'mission.degraded',
  'repair-mission.container-reconciled', 'repair-mission.reconciled',
  'investigation-mission.container-reconciled',
  'mission.intervention', 'mission.held-resource-unreleased', 'mission.stage-deferred']);
const PROJECTED_KINDS = new Set(['benchmark.seeded', 'm3.property-adjudicated', 'mission.discovery-adjudicated', 'm3.exploration-planned',
  'm3.repair-planned', 'm3.repair-verdict', 'm3.repair-remote-gate', 'm3.repair-deferred', 'contract.experiment-planned', 'contract.experiment-result',
  'contract.experiment-exhausted', 'discovery.batch-settled', 'discovery.proposal', 'mission.discovery-image',
  'mission.property-approval', 'investigation-mission.configured', 'investigation-mission.contracts', 'investigation-mission.image',
  'investigation-mission.container-dispatched', 'investigation-mission.container', 'investigation-mission.container-reconciled',
  'investigation-mission.stopped', 'contract.selection', 'm3.repair-blue-intent', 'm3.repair-candidate-frozen',
  'repair-mission.configured', 'repair-mission.container-dispatched', 'repair-mission.container', 'repair-mission.container-reconciled',
  'repair-mission.docker-time', 'repair-mission.reconciled', 'repair-mission.stopped', 'repair-mission.seeded-image-removed',
  'g2.adaptive-configured', 'g2.batch-completed', 'g2.novelty', 'g2.experiment', 'g2.experiment-rejected', 'g2.experiment-run',
  'g2.experiment-classified', 'g2.finding', 'g2.stopped', 'g2.container-reserved', 'g2.container-finished',
  'g2.experiments-proposed', 'g2.investigator-failed', 'g2.investigator-uncertain']);
const SEEDED_BASIS = 'seeded-benchmark: one planted defect per seed';
const UNGROUPED_BASIS = 'not determined: grouping violation instances into defects requires human root-cause review';

type Obj = Record<string, unknown>;
function isObject(value: unknown): value is Obj { return !!value && typeof value === 'object' && !Array.isArray(value); }
function isString(value: unknown): value is string { return typeof value === 'string'; }
function isCount(value: unknown): value is number { return Number.isSafeInteger(value) && (value as number) >= 0; }
function text(value: unknown): string | null { return isString(value) ? redactReportText(value, 512) : null; }
const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
function sortedRecord(counts: ReadonlyMap<string, number>): Readonly<Record<string, number>> {
  return Object.fromEntries([...counts.keys()].sort(byCodeUnit).map(key => [key, counts.get(key)!]));
}
function bump(counts: Map<string, number>, key: string): void { counts.set(key, (counts.get(key) ?? 0) + 1); }
function isPair(value: unknown): value is { total: number; held: number } {
  return isObject(value) && isCount(value.total) && isCount(value.held) && value.held <= value.total;
}
function checksOf(value: unknown): RepairChecksView | null {
  if (!isObject(value)) return null;
  const { baselineReproduced, candidateFixed, scope, integrity, pytest, regression, challenge } = value;
  if (![baselineReproduced, candidateFixed, scope, integrity, pytest].every(v => typeof v === 'boolean') ||
      !isPair(regression) || !isPair(challenge)) return null;
  return { baselineReproduced: baselineReproduced as boolean, candidateFixed: candidateFixed as boolean, scope: scope as boolean,
    integrity: integrity as boolean, pytest: pytest as boolean, regression: { total: regression.total, held: regression.held },
    challenge: { total: challenge.total, held: challenge.held } };
}
function authorKind(author: string | null): RepairVerdictView['authorKind'] {
  if (author === null) return 'none';
  return author === 'tirion-runtime-blue' ? 'runtime-model' : author.startsWith('benchmark-fixture-') ? 'deterministic-fixture' : 'recorded-author';
}

interface Row { readonly seq: number; readonly kind: string; readonly timeUtc: string }
interface PropertyTally { planned: number; exhausted: boolean; adjudicated: number; violations: number }
interface Configured { readonly selectionPolicy: number | null; readonly profile: string; readonly maxContainers: number; readonly maxExperiments: number; readonly reviewedContractsSha256: string }
interface ContractTally { planned: number; examples: number; variants: number; readonly results: Map<string, number>; readonly outcomes: Map<string, number>; readonly keys: Set<string>; exhausted: number }

/** Accumulates the projection; each `on*` handler returns false for a payload it cannot read. */
class Projection {
  readonly unreadable = new Map<string, number>();
  readonly timeline: Row[] = [];
  private readonly classes = new Map<string, number>();
  private readonly properties = new Map<string, PropertyTally>();
  private readonly contracts = new Map<string, ContractTally>();
  private readonly experimentContract = new Map<string, string>();
  private readonly experimentResults: [string, string, string | null, string | null][] = [];
  private readonly outcomeCounts = new Map<string, number>();
  private readonly resultKeys = new Set<string>();
  private configured: Configured | null = null;
  private approvedIds: string[] | null = null;
  private documentedExamples: Map<string, number> | null = null;
  private readonly exampleExperiments = new Set<string>();
  private readonly executedExamples = new Map<string, number>();
  private selectionsMode = new Map<string, number>();
  private selectionsStrategy = new Map<string, number>();
  private selectionCount = 0;
  private starts: { seq: number; timeUtc: string; progressEvents: number }[] = [];
  private reconciliations: { seq: number; timeUtc: string; owner: string; result: string }[] = [];
  private dispatches = 0;
  private containers = 0;
  private stopped: string | null = null;
  constructor(private readonly reviewedRaw: Buffer | undefined) {}
  /** Counts every row after a process start (except heartbeats) as durable progress of that start. */
  observeRow(row: Row): void {
    if (row.kind === 'investigation-mission.image') this.starts.push({ seq: row.seq, timeUtc: row.timeUtc, progressEvents: 0 });
    else if (row.kind !== 'mission.heartbeat' && this.starts.length) this.starts[this.starts.length - 1]!.progressEvents++;
  }
  private readonly seeds = new Set<string>();
  private readonly benchmarks = new Set<string>();
  private readonly behaviourKeys = new Set<string>();
  private readonly images = new Set<string>();
  private readonly approvals = new Set<string>();
  private readonly plannerDigests = new Set<string>();
  private readonly dossiers: FindingDossier[] = [];
  private readonly verdicts: RepairVerdictView[] = [];
  private readonly remoteGates: { seq: number; findingId: string; attempt: number; decision: string; reason: string; candidateSha: string; pullRequest: number; repository: string; sonarAnalysisId: string; gateStatus: string }[] = [];
  private readonly plans: RepairPlanView[] = [];
  private readonly runtimeIntents: RuntimeBlueView[] = [];
  private readonly frozenByKey = new Map<string, RuntimeBlueView['frozen']>();
  private missionConfigured: { benchmark: string; limits: RepairMissionView['limits'] } | null = null;
  private missionSeedClass: RepairMissionView['classification'] = 'unknown';
  private missionDispatched = 0; private missionExecuted = 0; private missionDockerMs = 0; private missionReconciliationRuns = 0; private missionStops = 0;
  private missionReconciled: RepairMissionView['containers']['reconciled'][number][] = [];
  private missionImageRemoved: boolean | null = null;
  private readonly batches: DiscoveryBatchView[] = [];
  private adjudications = 0;
  private violations = 0;
  private recordedRuns = 0;
  private deferred = 0;
  private proposals = 0;
  private manualDrills = 0;

  private property(id: string): PropertyTally {
    const entry = this.properties.get(id) ?? { planned: 0, exhausted: false, adjudicated: 0, violations: 0 };
    this.properties.set(id, entry);
    return entry;
  }
  private contract(id: string): ContractTally {
    const entry = this.contracts.get(id) ?? { planned: 0, examples: 0, variants: 0, results: new Map<string, number>(), outcomes: new Map<string, number>(), keys: new Set<string>(), exhausted: 0 };
    this.contracts.set(id, entry);
    return entry;
  }

  private onSeeded(p: Obj): boolean {
    if (p.seededDefect !== true || p.upstream !== false || !isString(p.benchmark) || !isString(p.seedSha256)) return false;
    this.benchmarks.add(p.benchmark);
    this.seeds.add(p.seedSha256);
    this.seededTrees.push(p.seededTree);
    if (p.seededDefect === true && p.upstream === false) this.missionSeedClass = 'planted-behavioural-defect';
    return true;
  }
  private onAdjudicated(row: Row, p: Obj): boolean {
    const property = row.kind === 'm3.property-adjudicated';
    if (!property && p.isManualRestartDrill === true) { this.manualDrills++; return true; }
    const f = p.finding;
    let runIds: unknown = [];
    if (property) runIds = p.runIds;
    else if (Array.isArray(p.runs)) runIds = p.runs.filter(isObject).map(run => run.id);
    if (!isString(p.findingId) || !isString(p.classification) || !isObject(f) || !isString(f.expected) || !isString(f.observed) ||
        !Array.isArray(runIds) || !runIds.every(isString) || (property && !isString(p.propertyId))) return false;
    const propertyId = property ? p.propertyId as string : null;
    const violation = VIOLATION.has(p.classification);
    this.adjudications++;
    bump(this.classes, p.classification);
    this.recordedRuns += runIds.length;
    if (propertyId !== null) {
      const tally = this.property(propertyId);
      tally.adjudicated++;
      if (violation) tally.violations++;
    }
    if (!violation) return true;
    this.violations++;
    const semanticKey = propertyId !== null && isString(p.semanticKey) ? p.semanticKey : null;
    if (semanticKey !== null) this.behaviourKeys.add(semanticKey);
    this.dossiers.push({ seq: row.seq, timeUtc: row.timeUtc, source: propertyId === null ? 'red-hypothesis' : 'property-exploration',
      findingId: redactReportText(p.findingId, 512), propertyId, classification: p.classification, semanticKey,
      expected: redactReportText(f.expected, 512), observed: redactReportText(f.observed, 512),
      frequency: isCount(f.frequency) ? f.frequency : null, severity: text(f.severity), oracleRef: text(f.oracleRef),
      runIds: runIds.map(id => redactReportText(id, 512)), exploratory: text(p.exploratory), uncertainty: text(f.uncertainty) });
    return true;
  }
  private onPlanned(p: Obj): boolean {
    if (!isString(p.propertyId) || (p.kind !== 'planned' && p.kind !== 'exhausted')) return false;
    const tally = this.property(p.propertyId);
    if (p.kind === 'planned') tally.planned++;
    else tally.exhausted = true;
    if (isString(p.plannerDigest)) this.plannerDigests.add(redactReportText(p.plannerDigest, 512));
    return true;
  }
  private onRuntimeIntent(row: Row, p: Obj): boolean {
    if (!isString(p.findingId) || !isCount(p.attempt) || !isString(p.operationId) || !/^[0-9a-f]{64}$/u.test(String(p.promptSha256)) ||
        !isCount(p.maxRequests) || !isString(p.author)) return false;
    this.runtimeIntents.push({ findingId: redactReportText(p.findingId, 512), attempt: p.attempt, intentSeq: row.seq,
      operationId: redactReportText(p.operationId, 512), promptSha256: redactReportText(p.promptSha256 as string, 512),
      maxRequests: p.maxRequests, author: redactReportText(p.author, 512), frozen: null }); return true;
  }
  private onRuntimeFrozen(row: Row, p: Obj): boolean {
    if (!isString(p.findingId) || !isCount(p.attempt) || !isString(p.operationId) || !isString(p.sessionId) && p.sessionId !== null ||
        !/^[0-9a-f]{64}$/u.test(String(p.receiptSha256)) || !/^[0-9a-f]{64}$/u.test(String(p.editsDigest)) ||
        !Array.isArray(p.edits) || !isString(p.candidateTree) || !/^[0-9a-f]{64}$/u.test(p.candidateTree) ||
        !Array.isArray(p.changedPaths) || !p.changedPaths.every(isString)) return false;
    let usage: RuntimeBlueView['frozen'] extends infer F ? (F extends { usage: infer U } ? U : never) : never = null;
    if (p.usage !== null) {
      if (!isObject(p.usage) || !isCount(p.usage.providerAttempts) || !isCount(p.usage.inputTokens) || !isCount(p.usage.outputTokens)) return false;
      usage = { providerAttempts: p.usage.providerAttempts, inputTokens: p.usage.inputTokens, outputTokens: p.usage.outputTokens };
    }
    const frozen = { seq: row.seq, sessionId: p.sessionId === null ? null : redactReportText(p.sessionId, 512),
      receiptSha256: redactReportText(p.receiptSha256 as string, 512), editsDigest: redactReportText(p.editsDigest as string, 512), edits: p.edits.length,
      candidateTree: redactReportText(p.candidateTree, 512), changedPaths: p.changedPaths.map(x => redactReportText(x, 512)), usage };
    const intent = this.runtimeIntents.find(x => x.findingId === redactReportText(p.findingId as string, 512) && x.attempt === p.attempt && x.operationId === redactReportText(p.operationId as string, 512));
    if (intent) (intent as { frozen: typeof frozen | null }).frozen = frozen;
    return true;
  }
  private onRepairPlanned(p: Obj): boolean {
    if (!isString(p.findingId) || !isCount(p.attempt)) return false;
    this.plans.push({ findingId: redactReportText(p.findingId, 512), attempt: p.attempt, baselineImageId: text(p.baselineImageId),
      baselineTree: text(p.baselineTree), evidenceMode: text(p.evidenceMode) });
    return true;
  }
  private onRepairVerdict(row: Row, p: Obj): boolean {
    if (!isString(p.findingId) || !isCount(p.attempt) || !isString(p.decision) || !isString(p.reason) ||
        !Array.isArray(p.changedPaths) || !p.changedPaths.every(isString)) return false;
    this.rawVerdicts.push(p);
    const author = text(p.author);
    this.verdicts.push({ seq: row.seq, findingId: redactReportText(p.findingId, 512), attempt: p.attempt, decision: p.decision,
      reason: redactReportText(p.reason, 512), author, authorKind: authorKind(author), candidateTree: text(p.candidateTree),
      changedPaths: p.changedPaths.map(path => redactReportText(path, 512)), checks: checksOf(p.checks),
      planDigest: text(p.planDigest), evidenceProblem: text(p.evidenceProblem) });
    return true;
  }
  private readonly rawVerdicts: Obj[] = [];
  private adaptiveConfigured: Obj | null = null;
  private readonly adaptiveEvents: { kind: string; payload: Obj }[] = [];
  private readonly seededTrees: unknown[] = [];
  private onRepairRemoteGate(row: Row, p: Obj): boolean {
    // Never trust the event alone: it must re-verify against the local pass it gates and the mission's seeded tree.
    const gated = this.rawVerdicts.filter(v => v.findingId === p.findingId && v.attempt === p.attempt).at(-1);
    if (this.seededTrees.length !== 1 || !remoteGateRecordConsistent(p, gated, this.seededTrees[0])) return false;
    const evidence = isObject(p.evidence) ? p.evidence : null;
    const sonar = evidence && isObject(evidence.sonar) ? evidence.sonar : null;
    if (!isString(p.findingId) || !isCount(p.attempt) || !['verified', 'rejected'].includes(String(p.decision)) ||
        !isString(p.reason) || !isString(p.candidateSha) || !isCount(p.pullRequest) || !isString(p.repository) ||
        !isString(p.sonarAnalysisId) || !sonar || !isString(sonar.gateStatus)) return false;
    this.remoteGates.push({ seq: row.seq, findingId: p.findingId, attempt: p.attempt, decision: p.decision as string,
      reason: redactReportText(p.reason, 512), candidateSha: redactReportText(p.candidateSha, 512), pullRequest: p.pullRequest,
      repository: redactReportText(p.repository, 512), sonarAnalysisId: redactReportText(p.sonarAnalysisId, 512), gateStatus: redactReportText(sonar.gateStatus, 512) });
    return true;
  }
  private onContractEvent(kind: string, p: Obj): boolean {
    if (kind === 'contract.experiment-planned') {
      if (!isString(p.contractId) || !isString(p.experimentId)) return false;
      const contract = this.contract(p.contractId);
      contract.planned++;
      if (p.parent === null || p.parent === undefined) { contract.examples++; this.exampleExperiments.add(p.experimentId); } else contract.variants++;
      this.experimentContract.set(p.experimentId, p.contractId);
      return true;
    }
    if (kind === 'contract.experiment-result') {
      if (!isString(p.experimentId) || !isString(p.status)) return false;
      const outcome = isString(p.outcome) ? p.outcome : null;
      const key = isString(p.behaviourKey) ? p.behaviourKey : null;
      this.experimentResults.push([p.experimentId, p.status, outcome, key]);
      if (outcome !== null) bump(this.outcomeCounts, outcome);
      if (key !== null) this.resultKeys.add(key);
      return true;
    }
    if (!isString(p.contractId)) return false;
    this.contract(p.contractId).exhausted++;
    return true;
  }
  private onBatchSettled(row: Row, p: Obj): boolean {
    if (!isString(p.batchId) || !isString(p.outcome)) return false;
    if (p.outcome === 'uncertain') this.timeline.push(row);
    const usage = isObject(p.usage) ? p.usage : null;
    this.batches.push({ batchId: redactReportText(p.batchId, 512), outcome: redactReportText(p.outcome, 512), reason: text(p.reason),
      accepted: isCount(p.accepted) ? p.accepted : 0, rejected: Array.isArray(p.rejected) ? p.rejected.length : 0,
      sessionId: text(p.sessionId), requests: usage && isCount(usage.providerAttempts) ? usage.providerAttempts : null });
    return true;
  }
  private onIdentity(set: Set<string>, value: unknown): boolean {
    if (!isString(value)) return false;
    set.add(redactReportText(value, 512));
    return true;
  }

  /** Dispatch one projected event; returns false when its payload cannot be read. */
  apply(row: Row, p: Obj): boolean {
    if (row.kind.startsWith('g2.')) {
      if (row.kind === 'g2.adaptive-configured') {
        if (!isObject(p.limits) || !isObject(p.contextLineCounts)) return false;
        this.adaptiveConfigured = p;
        this.adaptiveEvents.push({ kind: row.kind, payload: p });
        return true;
      }
      if (row.kind === 'g2.stopped' || row.kind.startsWith('g2.container-') || isCount(p.batch)) {
        this.adaptiveEvents.push({ kind: row.kind, payload: p });
        return true;
      }
      return false;
    }
    switch (row.kind) {
      case 'benchmark.seeded': return this.onSeeded(p);
      case 'm3.property-adjudicated':
      case 'mission.discovery-adjudicated': return this.onAdjudicated(row, p);
      case 'm3.exploration-planned': return this.onPlanned(p);
      case 'm3.repair-planned': return this.onRepairPlanned(p);
      case 'm3.repair-verdict': return this.onRepairVerdict(row, p);
      case 'm3.repair-remote-gate': return this.onRepairRemoteGate(row, p);
      case 'm3.repair-blue-intent': return this.onRuntimeIntent(row, p);
      case 'm3.repair-candidate-frozen': return this.onRuntimeFrozen(row, p);
      case 'repair-mission.configured':
        if (!isString(p.benchmark) || !isObject(p.limits) || !isCount(p.limits.maxContainers) || !isCount(p.limits.maxDockerMs) || !isCount(p.limits.maxWallMs)) return false;
        this.missionConfigured = { benchmark: redactReportText(p.benchmark, 512), limits: { maxContainers: p.limits.maxContainers,
          maxDockerMs: p.limits.maxDockerMs, maxWallMs: p.limits.maxWallMs } }; return true;
      case 'repair-mission.container-dispatched': this.missionDispatched++; return true;
      case 'repair-mission.container': this.missionExecuted++; if (isCount(p.ms)) this.missionDockerMs += p.ms; return true;
      case 'repair-mission.docker-time': if (!isCount(p.ms)) return false; this.missionDockerMs += p.ms; return true;
      case 'repair-mission.container-reconciled':
        if (!isString(p.owner) || !isString(p.result)) return false;
        this.missionReconciled.push({ seq: row.seq, timeUtc: row.timeUtc, owner: redactReportText(p.owner.slice(0, 12), 512), result: redactReportText(p.result, 512) }); return true;
      case 'repair-mission.reconciled':
        if (!isObject(p) || !Array.isArray(p.containers) || !p.containers.every(item => isObject(item) && isString(item.owner) && isString(item.result))) return false;
        this.missionReconciliationRuns++; return true;
      case 'repair-mission.stopped': this.missionStops++; return true;
      case 'repair-mission.seeded-image-removed': if (typeof p.removed !== 'boolean') return false; this.missionImageRemoved = p.removed; return true;
      case 'm3.repair-deferred': this.deferred++; return true;
      case 'contract.experiment-planned':
      case 'contract.experiment-result':
      case 'contract.experiment-exhausted': return this.onContractEvent(row.kind, p);
      case 'discovery.batch-settled': return this.onBatchSettled(row, p);
      case 'discovery.proposal': this.proposals++; return true;
      case 'mission.discovery-image': return this.onIdentity(this.images, p.imageId);
      case 'mission.property-approval': return this.onIdentity(this.approvals, p.fileSha256);
      case 'investigation-mission.configured':
        if (!isString(p.profile) || !isCount(p.maxContainers) || !isCount(p.maxExperiments) || !isString(p.reviewedContractsSha256)) return false;
        if (p.selectionPolicy !== undefined && p.selectionPolicy !== 2) return false;
        this.configured = { selectionPolicy: p.selectionPolicy === 2 ? 2 : null, profile: p.profile, maxContainers: p.maxContainers, maxExperiments: p.maxExperiments,
          reviewedContractsSha256: p.reviewedContractsSha256 };
        return true;
      case 'investigation-mission.contracts':
        if (!Array.isArray(p.approved) || !p.approved.every(item => isObject(item) && isString(item.id))) return false;
        this.approvedIds = p.approved.map(item => (item as Obj).id as string);
        if (p.approved.every(item => isCount((item as Obj).examples))) {
          this.documentedExamples = new Map(p.approved.map(item => [(item as Obj).id as string, (item as Obj).examples as number]));
        }
        return true;
      case 'investigation-mission.image': return isString(p.imageId); // the process start itself is tracked by observeRow
      case 'investigation-mission.container-dispatched': this.dispatches++; return isCount(p.runIndex);
      case 'investigation-mission.container': this.containers++; return isCount(p.runIndex) && isString(p.status);
      case 'investigation-mission.container-reconciled':
        if (!isString(p.owner) || !isString(p.result)) return false;
        this.reconciliations.push({ seq: row.seq, timeUtc: row.timeUtc, owner: p.owner.slice(0, 12), result: p.result }); return true;
      case 'investigation-mission.stopped': this.stopped = isString(p.stopReason) ? p.stopReason : null; return isString(p.stopReason);
      case 'contract.selection':
        if (!isString(p.mode) || !isString(p.strategy)) return false;
        this.selectionCount++; bump(this.selectionsMode, p.mode); bump(this.selectionsStrategy, p.strategy); return true;
      default: return true;
    }
  }

  private adaptiveResult(): AdaptiveInvestigationView {
    const config = this.adaptiveConfigured!;
    const ev = this.adaptiveEvents;
    const eventsOf = (kind: string) => ev.filter(item => item.kind === kind).map(item => item.payload);
    const byBatch = new Map<number, Obj[]>();
    for (const item of ev) if (isCount(item.payload.batch)) byBatch.set(item.payload.batch as number, [...(byBatch.get(item.payload.batch as number) ?? []), item.payload]);
    const experimentsByKey = new Map<string, AdaptiveExperimentView & { runs: AdaptiveExperimentView['runs'][number][] }>();
    const findings = new Map<string, Obj>();
    const classed = new Map<string, Obj>();
    const novelty = eventsOf('g2.novelty');
    const key = (p: { readonly batch?: unknown; readonly experimentId?: unknown }) => `${String(p.batch)}\u0000${String(p.experimentId)}`;
    for (const p of eventsOf('g2.experiment')) {
      if (!isCount(p.batch) || !isString(p.id)) continue;
      const expected = isObject(p.expected) ? p.expected : {};
      const evidence = Array.isArray(expected.evidence) ? expected.evidence : [];
      const cited = evidence.filter(isObject).map(c => `${text(c.path) ?? ''}:${String(c.startLine)}-${String(c.endLine)}`).sort(byCodeUnit);
      const n = novelty.find(x => x.batch === p.batch && x.experimentId === p.id);
      experimentsByKey.set(key({ batch: p.batch, experimentId: p.id }), { batch: p.batch, experimentId: text(p.id)!, hypothesis: text(p.hypothesis), rationale: text(p.rationale), expectedBehaviour: text(expected.behaviour), cited,
        exact: n ? text(n.exact) : null, behavioural: n ? text(n.behavioural) : null, runs: [], classification: null, reason: null, judgeDecision: null, judgeSessionId: null });
    }
    for (const p of eventsOf('g2.experiment-run')) {
      const item = experimentsByKey.get(key(p)); if (!item) continue;
      const observation = isObject(p.observation) ? p.observation : {};
      const results = Array.isArray(observation.results) ? observation.results : [];
      const failing = results.filter(isObject).filter(r => r.ok === false && r.directive === null).map(r => text(r.name)).filter((x): x is string => x !== null).sort(byCodeUnit);
      item.runs.push({ run: isCount(p.run) ? p.run : 0, exitCode: typeof p.exitCode === 'number' ? p.exitCode : null, timedOut: p.timedOut === true, failing });
    }
    for (const p of eventsOf('g2.experiment-classified')) classed.set(key(p), p);
    for (const p of eventsOf('g2.finding')) findings.set(key(p), p);
    const experiments = [...experimentsByKey.values()].sort((a,b) => a.batch-b.batch || byCodeUnit(a.experimentId,b.experimentId)).map(item => {
      const f = findings.get(key(item)); const c = classed.get(key(item));
      return { ...item, runs: item.runs.sort((a,b) => a.run-b.run), classification: text(f?.classification ?? c?.status), reason: text(f?.reason ?? c?.reason),
        judgeDecision: isObject(f?.verdict) ? text(f.verdict.decision) : null, judgeSessionId: text(f?.judgeSessionId) };
    });
    const rejectedProposals = eventsOf('g2.experiment-rejected').filter(p => isCount(p.batch)).map(p => ({ batch: p.batch as number, id: text(p.id),
      problems: (Array.isArray(p.problems) ? p.problems.slice(0,3) : []).map(text).filter((x): x is string => x !== null) })).sort((a,b) => a.batch-b.batch || byCodeUnit(a.id ?? '',b.id ?? ''));
    const batches = [...byBatch.entries()].sort(([a],[b])=>a-b).map(([batch, items]) => {
      const nov = novelty.filter(p=>p.batch===batch); const done = eventsOf('g2.batch-completed').find(p=>p.batch===batch) ?? {};
      return { batch, investigator: text(done.investigator) ?? 'unknown', proposed: nov.length, rejected: nov.filter(p=>p.verdict==='rejected').length,
        accepted: nov.filter(p=>p.verdict!=='rejected').length, novel: nov.filter(p=>p.verdict==='novel').length,
        exactDuplicates: nov.filter(p=>p.verdict==='exact-duplicate').length, behaviouralDuplicates: nov.filter(p=>p.verdict==='behavioural-duplicate').length };
    });
    const countClass = (status: string) => experiments.filter(x=>x.classification===status).length;
    const proposed = novelty.length, rejected = novelty.filter(p=>p.verdict==='rejected').length;
    const counters = { proposed, structurallyValid: proposed-rejected, rejected,
      exactDuplicates: novelty.filter(p=>p.verdict==='exact-duplicate').length, behaviouralDuplicates: novelty.filter(p=>p.verdict==='behavioural-duplicate').length,
      novelAccepted: novelty.filter(p=>p.verdict==='novel').length, executed: experiments.filter(x=>x.runs.length>0).length,
      held: countClass('held'), reproducibleFailures: countClass('suspected'), confirmedDefects: countClass('confirmed-defect'),
      ambiguous: countClass('suspected-unconfirmed')+countClass('rejected-unsupported'), infrastructure: countClass('infrastructure'),
      nondeterministic: countClass('nondeterministic'), invalid: countClass('invalid') };
    const lineCounts = isObject(config.contextLineCounts) ? config.contextLineCounts : {};
    const uncited = Object.keys(lineCounts).sort(byCodeUnit).map(path => {
      const ranges = experiments.flatMap(x=>x.cited.filter(c=>c.startsWith(`${path}:`)).map(c=>c.slice(path.length+1).match(/^(\d+)-(\d+)$/u))).filter((r): r is RegExpMatchArray=>r!==null).map(r=>[Number(r[1]),Number(r[2])] as const).sort((a,b)=>a[0]-b[0]);
      let covered=0, end=0; for(const [start,finish] of ranges){ const lo=Math.max(start,end+1); if(finish>=lo)covered+=finish-lo+1; end=Math.max(end,finish); }
      const totalLines=isCount(lineCounts[path])?lineCounts[path] as number:0; return {path:text(path)!,totalLines,neverCited:Math.max(0,totalLines-covered)};
    });
    const stopEvent = eventsOf('g2.stopped').at(-1);
    return { profileSha256:text(config.profileSha256), approvalSha256:text(config.approvalSha256), focus:text(config.focus),
      limits:Object.fromEntries(Object.entries(isObject(config.limits) ? config.limits : {}).filter(([,v])=>isCount(v)) as [string,number][]), batches,
      counters, experiments:experiments.slice(0,MAX_LISTED), rejectedProposals,
      stop: stopEvent ? {reason:text(stopEvent.reason)??'unknown',completedBatches:isCount(stopEvent.completedBatches)?stopEvent.completedBatches:0}:null,
      resources:{containersReserved:eventsOf('g2.container-reserved').reduce((n,p)=>n+(isCount(p.count)?p.count:1),0),containerMs:Math.round(eventsOf('g2.container-finished').reduce((n,p)=>n+(typeof p.dockerMs==='number'&&Number.isFinite(p.dockerMs)&&p.dockerMs>=0?p.dockerMs:0),0)),
        investigatorCalls:new Set(ev.filter(x=>['g2.experiments-proposed','g2.investigator-failed','g2.investigator-uncertain'].includes(x.kind) && isCount(x.payload.batch)).map(x=>x.payload.batch as number)).size,
        judgeCalls:eventsOf('g2.finding').filter(p=>p.judgeSessionId!==undefined||p.reason==='judge-uncertain').length}, uncited,
      memoryOffered:batches.filter(x=>x.batch>1).length };
  }
  result(missionId: string, eventCutoff: number): InvestigationSections {
    for (const [experimentId, status, outcome, key] of this.experimentResults) {
      const contractId = this.experimentContract.get(experimentId);
      if (contractId !== undefined) {
        if (this.exampleExperiments.has(experimentId)) bump(this.executedExamples, contractId);
        const c = this.contract(contractId); bump(c.results, status);
        if (outcome !== null) bump(c.outcomes, outcome);
        if (key !== null) c.keys.add(key);
      }
    }
    const unreadable = new Map(this.unreadable);
    if (this.manualDrills) unreadable.set('manual-restart-drill', this.manualDrills);
    const seeded = this.seeds.size > 0;
    const property = [...this.properties.keys()].sort(byCodeUnit).map(propertyId => {
      const t = this.properties.get(propertyId)!;
      return { kind: 'property-based' as const, propertyId, planned: t.planned, plannerExhausted: t.exhausted,
        adjudicated: t.adjudicated, violations: t.violations };
    });
    const configured = this.configured;
    let approved: { source: 'ledger' | 'reviewed-contracts-file' | 'unavailable'; reviewedContractsSha256: string | null; ids: string[]; neverRun: string[] };
    if (this.approvedIds !== null) approved = { source: 'ledger', reviewedContractsSha256: configured?.reviewedContractsSha256 ?? null, ids: this.approvedIds, neverRun: this.approvedIds.filter(id => (this.contracts.get(id)?.planned ?? 0) === 0) };
    else if (configured && this.reviewedRaw) {
      const digest = createHash('sha256').update(this.reviewedRaw).digest('hex');
      const profile = INVESTIGATION_PROFILES.find(item => item.id === configured.profile);
      if (digest !== configured.reviewedContractsSha256 || !profile) throw new Error('Reviewed contracts do not match this mission.');
      try { const parsed = parseReviewedContracts(this.reviewedRaw.toString('utf8'), profile); const ids = parsed.approved.map(item => item.id); approved = { source: 'reviewed-contracts-file', reviewedContractsSha256: digest, ids, neverRun: ids.filter(id => (this.contracts.get(id)?.planned ?? 0) === 0) }; }
      catch { throw new Error('Reviewed contracts do not match this mission.'); }
    } else approved = { source: 'unavailable', reviewedContractsSha256: null, ids: [], neverRun: [] };
    const contractIds = new Set(this.contracts.keys()); approved.ids.forEach(id => contractIds.add(id));
    const contract = [...contractIds].sort(byCodeUnit).map(contractId => {
      const c = this.contracts.get(contractId) ?? this.contract(contractId);
      return { kind: 'contract-based' as const, contractId, planned: c.planned, examples: c.examples, variants: c.variants,
        executed: Object.values(sortedRecord(c.results)).reduce((total, count) => total + count, 0), outcomes: sortedRecord(c.outcomes),
        distinctBehaviourKeys: c.keys.size, approved: approved.source === 'unavailable' ? null : approved.ids.includes(contractId),
        results: sortedRecord(c.results), exhaustedBehaviourKeys: c.exhausted };
    });
    const limitations: string[] = [];
    if (approved.source === 'unavailable' && configured) limitations.push('Approved contracts are not recorded in this ledger; contracts that never ran cannot be listed without the operator file bound to it.');
    if (this.selectionCount === 0 && [...this.contracts.values()].some(c => c.planned > 0)) limitations.push('Per-choice selection reasons were not recorded in this ledger (they are recorded by ARIMA from commit d38e9f6 onward).');
    const starts = this.starts;
    for (let k = 0; k + 1 < starts.length; k++) {
      if (starts[k]!.progressEvents === 0) limitations.push(`Process start at seq ${starts[k]!.seq} recorded no durable progress before the next start at seq ${starts[k + 1]!.seq}; the ledger does not record why that attempt ended.`);
    }
    const experimentsPlanned = [...this.contracts.values()].reduce((n, c) => n + c.planned, 0);
    let stop: InvestigationSections['contractExploration']['stop'] = null;
    if (configured) {
      const derivedReason = this.stopped === 'aborted' ? 'aborted'
        : configured.maxContainers - this.dispatches < 2 ? 'container-budget-exhausted'
        : this.stopped === 'saturated' ? 'saturated'
        : experimentsPlanned >= configured.maxExperiments ? 'max-experiments'
        // A count-based label the counts above do not support is not echoed.
        : this.stopped === null ? 'not-stopped'
        : this.stopped === 'max-experiments' || this.stopped === 'container-budget-exhausted' ? 'stopped' : this.stopped;
      stop = { recordedLabel: this.stopped, derivedReason, labelCorrected: this.stopped !== null && this.stopped !== derivedReason,
        containersReserved: this.dispatches, containersExecuted: this.containers, containerCap: configured.maxContainers,
        experimentCap: configured.maxExperiments, experimentsPlanned };
    }
    const adaptive = this.adaptiveConfigured ? this.adaptiveResult() : undefined;
    return {
      schemaVersion: 1, missionId, eventCutoff,
      seededBenchmark: seeded ? { benchmarks: [...this.benchmarks].sort(byCodeUnit), seedSha256: [...this.seeds].sort(byCodeUnit) } : null,
      findings: { adjudications: this.adjudications, byClassification: sortedRecord(this.classes), violationInstances: this.violations,
        distinctBehaviourKeys: this.behaviourKeys.size,
        distinctDefects: seeded ? { value: this.seeds.size, basis: SEEDED_BASIS } : { value: null, basis: UNGROUPED_BASIS },
        recordedRuns: this.recordedRuns, dossiers: this.dossiers.slice(0, MAX_LISTED),
        dossiersOmitted: Math.max(0, this.dossiers.length - MAX_LISTED) },
      repairs: { verdicts: this.verdicts.map(v => {
          const gate = this.remoteGates.filter(g => g.findingId === v.findingId && g.attempt === v.attempt && g.seq > v.seq).at(-1);
          return gate ? { ...v, remoteGate: { seq: gate.seq, decision: gate.decision, reason: gate.reason, candidateSha: gate.candidateSha,
            pullRequest: gate.pullRequest, repository: gate.repository, sonarAnalysisId: gate.sonarAnalysisId, gateStatus: gate.gateStatus } } : v;
        }), deferred: this.deferred,
        ...(this.runtimeIntents.length ? { runtimeBlue: this.runtimeIntents } : {}),
        ...(this.missionConfigured ? { mission: { benchmark: this.missionConfigured.benchmark, classification: this.missionSeedClass,
          limits: this.missionConfigured.limits,
          containers: { dispatched: this.missionDispatched, executed: this.missionExecuted, reconciled: this.missionReconciled }, dockerMs: this.missionDockerMs,
          reconciliationRuns: this.missionReconciliationRuns, stops: this.missionStops, seededImageRemoved: this.missionImageRemoved } } : {}) },
      coverage: { property, contract },
      ...(adaptive ? { adaptive } : {}),
      contractDiscovery: { batches: this.batches, proposalsRecorded: this.proposals, approvals: 'not-recorded-in-ledger' },
      contractExploration: { experiments: [...this.contracts.values()].reduce((total, c) => total + c.planned, 0),
        results: this.experimentResults.length, examples: [...this.contracts.values()].reduce((total, c) => total + c.examples, 0),
        variants: [...this.contracts.values()].reduce((total, c) => total + c.variants, 0), byOutcome: sortedRecord(this.outcomeCounts), distinctBehaviourKeys: this.resultKeys.size,
        approved, stop,
        selection: { recorded: this.selectionCount, byMode: sortedRecord(this.selectionsMode), byStrategy: sortedRecord(this.selectionsStrategy) },
        processStarts: starts, reconciliations: this.reconciliations, evidenceLimitations: limitations,
        ...(configured?.selectionPolicy ? { selectionPolicy: configured.selectionPolicy } : {}),
        ...(this.documentedExamples ? { examplesNotRun: [...this.documentedExamples].map(([contractId, documented]) =>
          ({ contractId, documented, executed: this.executedExamples.get(contractId) ?? 0 }))
          .filter(row => row.executed < row.documented).sort((a, b) => byCodeUnit(a.contractId, b.contractId)) } : {}) },
      recoveryTimeline: this.timeline.slice(0, MAX_LISTED),
      provenance: { discoveryImages: [...this.images], propertyApprovalSha256: [...this.approvals],
        explorationPlannerDigests: [...this.plannerDigests].sort(byCodeUnit), repairPlans: this.plans },
      unreadable: sortedRecord(unreadable),
    };
  }
}

export function readInvestigationSections(ledgerPath: string, missionId: string, eventCutoff: number,
  options: { readonly reviewedContractsRaw?: Buffer } = {}): InvestigationSections {
  if (!matches(missionId, identifier) || !Number.isSafeInteger(eventCutoff) || eventCutoff < 0) {
    throw new Error('Invalid investigation sections arguments.');
  }
  const db = new DatabaseSync(ledgerPath, { readOnly: true });
  try {
    db.exec('BEGIN');
    const page = db.prepare('SELECT seq,kind,timestampUtc,payload FROM events WHERE missionId=? AND seq>? AND seq<=? ORDER BY seq LIMIT ?');
    const projection = new Projection(options.reviewedContractsRaw);
    let after = 0;
    for (;;) {
      const rows = page.all(missionId, after, eventCutoff, PAGE);
      for (const raw of rows) {
        const row: Row = { seq: Number(raw.seq), kind: String(raw.kind), timeUtc: String(raw.timestampUtc) };
        after = row.seq;
        projection.observeRow(row);
        if (RECOVERY_KINDS.has(row.kind)) projection.timeline.push(row);
        if (!PROJECTED_KINDS.has(row.kind)) continue;
        let payload: unknown;
        try { payload = JSON.parse(isString(raw.payload) ? raw.payload : 'null'); } catch { payload = undefined; }
        if (!isObject(payload) || !projection.apply(row, payload)) bump(projection.unreadable, row.kind);
      }
      if (rows.length < PAGE) break;
    }
    return projection.result(missionId, eventCutoff);
  } finally { db.close(); }
}
