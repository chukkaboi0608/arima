import { runMissionWorkflow, type BaselineJournal, type BaselineProof, type ProductionBaselineProof } from './adapters/omega.js';
import type { LedgerStore, MissionPins } from './ledger/store.js';

type PreflightProof = Readonly<Omit<MissionPins, 'id'>>;

interface OperatorAdapters<Proof extends BaselineProof> {
  /** Validate operator approval and the pinned checkout; return the pins actually checked. */
  preflight(): PreflightProof | Promise<PreflightProof>;
  /**
   * Attest the SHA of the source actually tested and report verified test counts
   * (testsFailed includes errors). Do not infer success from arbitrary log text.
   * brokerSucceeded requires a clean broker run, including attach, inspect and cleanup;
   * the Docker result's container exit code alone does not establish this.
   * Adapters that do not journal external operations can ignore the second argument.
   */
  baseline(pins: Readonly<MissionPins>, journal: BaselineJournal): Promise<Proof>;
}

type BaselineAdapters =
  (OperatorAdapters<ProductionBaselineProof> & { requireProductionProof: true }) |
  (OperatorAdapters<BaselineProof> & { requireProductionProof?: false });

/** Trusted operator entry point for an M1 run; never called by the PREFLIGHT CLI.
 * Defaults to requiring a fresh CREATED mission; explicit resumeFromPreflight permits
 * continuing an already-reconciled PREFLIGHT checkpoint on the same mission ID and ledger. */
export async function runMissionBaseline(store: LedgerStore, expected: MissionPins,
  adapters: BaselineAdapters, signal?: AbortSignal, resumeFromPreflight = false): Promise<void> {
  signal?.throwIfAborted();
  const { id, configSha256, baselineSha, deadlineUtc } = expected;
  const pins = Object.freeze({ id, configSha256, baselineSha, deadlineUtc });
  // Do not adopt an existing checkpoint that could have come from different steps.
  const mission = store.getMission(id);
  const canStartFresh = mission?.state === 'CREATED' && mission.checkpoint === null;
  const canResumePreflight = resumeFromPreflight && mission?.state === 'PREFLIGHT' && mission.checkpoint !== null &&
    store.listUnresolved(id, '', 1).length === 0;
  if (!canStartFresh && !canResumePreflight) {
    throw new Error('A fresh mission is required for M1 baseline orchestration.');
  }
  let preflightChecked = canResumePreflight;
  const preflight = async () => {
    const checked = await adapters.preflight();
    if (!checked || checked.configSha256 !== configSha256 || checked.baselineSha !== baselineSha ||
        checked.deadlineUtc !== deadlineUtc) throw new Error('Preflight proof does not match the mission pins.');
    preflightChecked = true;
  };
  const baseline = <Proof extends BaselineProof>(operator: OperatorAdapters<Proof>) => (journal: BaselineJournal) => {
    if (!preflightChecked) throw new Error('Preflight proof is required for this run.');
    return operator.baseline(pins, journal);
  };
  await runMissionWorkflow(store, pins, adapters.requireProductionProof
    ? { requireBaselineProof: true, requireProductionProof: true, preflight, baseline: baseline(adapters) }
    : { requireBaselineProof: true, preflight, baseline: baseline(adapters) }, signal);
}
