import { runMissionWorkflow, type BaselineProof } from './adapters/omega.js';
import type { LedgerStore, MissionPins } from './ledger/store.js';

type PreflightProof = Readonly<Omit<MissionPins, 'id'>>;

interface OperatorAdapters {
  /** Validate operator approval and the pinned checkout; return the pins actually checked. */
  preflight(): PreflightProof | Promise<PreflightProof>;
  /**
   * Attest the SHA of the source actually tested and report verified test counts
   * (testsFailed includes errors). Do not infer success from arbitrary log text.
   * brokerSucceeded requires a clean broker run, including attach, inspect and cleanup;
   * the Docker result's container exit code alone does not establish this.
   */
  baseline(pins: Readonly<MissionPins>): Promise<BaselineProof>;
}

/** Trusted operator entry point for a fresh M1 run; never called by the PREFLIGHT CLI. */
export async function runMissionBaseline(store: LedgerStore, expected: MissionPins,
  adapters: OperatorAdapters): Promise<void> {
  const { id, configSha256, baselineSha, deadlineUtc } = expected;
  const pins = Object.freeze({ id, configSha256, baselineSha, deadlineUtc });
  // Do not adopt an existing checkpoint that could have come from different steps.
  const mission = store.getMission(id);
  if (mission?.state !== 'CREATED' || mission.checkpoint !== null) {
    throw new Error('A fresh mission is required for M1 baseline orchestration.');
  }
  let preflightChecked = false;
  await runMissionWorkflow(store, pins, {
    requireBaselineProof: true,
    preflight: async () => {
      const checked = await adapters.preflight();
      if (!checked || checked.configSha256 !== configSha256 || checked.baselineSha !== baselineSha ||
          checked.deadlineUtc !== deadlineUtc) throw new Error('Preflight proof does not match the mission pins.');
      preflightChecked = true;
    },
    baseline: async () => {
      if (!preflightChecked) throw new Error('Preflight proof is required for this run.');
      return adapters.baseline(pins);
    },
  });
}
