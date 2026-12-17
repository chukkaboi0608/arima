import { createHash } from 'node:crypto';
import { runMissionWorkflow } from './adapters/omega.js';
import type { LedgerStore, MissionPins } from './ledger/store.js';

type PreflightProof = Readonly<Omit<MissionPins, 'id'>>;

interface BrokerEvidence {
  readonly baselineSha: string;
  readonly evidenceSha256: string;
  readonly brokerSucceeded: boolean;
  readonly exitCode: number;
  readonly testsPassed: number;
  readonly testsFailed: number;
  readonly timedOut: boolean;
  readonly oom: boolean;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
}

interface OperatorAdapters {
  /** Validate operator approval and the pinned checkout; return the pins actually checked. */
  preflight(): PreflightProof | Promise<PreflightProof>;
  /**
   * Attest the SHA of the source actually tested and report verified test counts
   * (testsFailed includes errors). Do not infer success from arbitrary log text.
   * brokerSucceeded requires a clean broker run, including attach, inspect and cleanup;
   * the Docker result's container exit code alone does not establish this.
   */
  baseline(pins: Readonly<MissionPins>): Promise<BrokerEvidence>;
}

function requireSuccessfulEvidence(pins: Readonly<MissionPins>, evidence: BrokerEvidence): void {
  if (!evidence) throw new Error('Missing baseline broker evidence.');
  const { baselineSha, evidenceSha256, brokerSucceeded, exitCode, testsPassed, testsFailed,
    timedOut, oom, stdoutTruncated, stderrTruncated } = evidence;
  if (baselineSha !== pins.baselineSha || brokerSucceeded !== true || exitCode !== 0 ||
      !Number.isSafeInteger(testsPassed) || testsPassed <= 0 || testsFailed !== 0 ||
      timedOut !== false || oom !== false || stdoutTruncated !== false || stderrTruncated !== false) {
    throw new Error('Unsuccessful or incomplete baseline broker evidence.');
  }
  // SHA-256 of the UTF-8 JSON array below (no spaces). This binds the report
  // to its mission; provenance comes from the trusted adapter, not the hash.
  const digest = createHash('sha256').update(JSON.stringify([
    'm1-baseline-evidence-v1', pins.id, pins.configSha256, baselineSha, pins.deadlineUtc,
    brokerSucceeded, exitCode, testsPassed, testsFailed, timedOut, oom, stdoutTruncated, stderrTruncated,
  ])).digest('hex');
  if (evidenceSha256 !== digest) throw new Error('Invalid baseline evidence digest.');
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
  let baselineChecked = false;
  await runMissionWorkflow(store, pins, {
    preflight: async () => {
      const checked = await adapters.preflight();
      if (!checked || checked.configSha256 !== configSha256 || checked.baselineSha !== baselineSha ||
          checked.deadlineUtc !== deadlineUtc) throw new Error('Preflight proof does not match the mission pins.');
      preflightChecked = true;
    },
    baseline: async () => {
      if (!preflightChecked) throw new Error('Preflight proof is required for this run.');
      requireSuccessfulEvidence(pins, await adapters.baseline(pins));
      baselineChecked = true;
    },
  });
  if (!baselineChecked) throw new Error('Baseline broker evidence is required for this run.');
}
