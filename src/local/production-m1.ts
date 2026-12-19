import { assertM1WorkerMission } from '../adapters/omega.js';
import { assertSonarAssignment, runProductionSonar, type SonarAssignment } from '../adapters/sonar-worker.js';
import { withBaselineCleanup } from '../baseline-cleanup.js';
import { effectiveMissionIdentity } from '../contracts/mission-identity.js';
import { preflightWithPins } from '../contracts/mission.js';
import { LedgerStore, type MissionState } from '../ledger/store.js';
import { runProductionBaseline } from './production-baseline.js';
import { withProductionTirion, type TirionInstallation } from './production-tirion.js';

/** Initialize M1 with immutable effective pins. PREFLIGHT restart is cleanup
 * only, and even a fresh production baseline cannot bypass the worker gate. */
export async function runProductionM1(options: Readonly<{
  baselineWorkspace: string;
  configPath: string;
  approvalPath: string;
  ledgerPath: string;
  assignment: Omit<SonarAssignment, 'schemaPath'>;
  tirion: TirionInstallation;
  signal?: AbortSignal;
  pytestTimeoutCapMs?: number;
}>) {
  const { baselineWorkspace, configPath, approvalPath, ledgerPath, tirion, signal, pytestTimeoutCapMs } = options;
  const { assignment } = options;
  signal?.throwIfAborted();
  assertSonarAssignment(assignment);
  const { config, configSha256: approvedDigest } = preflightWithPins(configPath, approvalPath, Date.now());
  const identity = effectiveMissionIdentity(approvedDigest, config);
  if (identity.inference.providerProfile === 'google' && identity.dataClassification === 'private') {
    throw new Error('Google inference is blocked for private mission data.');
  }
  const pins = { id: assignment.missionId, configSha256: identity.configSha256,
    baselineSha: config.baselineSha, deadlineUtc: config.deadlineUtc };
  const store = new LedgerStore(ledgerPath);
  let state: MissionState | undefined;
  try {
    const mission = store.getMission(pins.id);
    if (mission && (mission.configSha256 !== pins.configSha256 || mission.baselineSha !== pins.baselineSha ||
        mission.deadlineUtc !== pins.deadlineUtc)) throw new Error('Mission pins do not match the ledger.');
    state = mission?.state;
    if (state !== undefined && state !== 'CREATED' && state !== 'PREFLIGHT') assertM1WorkerMission(store, pins);
  } finally { store.close(); }

  if (state !== 'BASELINED') {
    const baseline = await runProductionBaseline(baselineWorkspace, configPath, approvalPath, ledgerPath, pins.id,
      signal, pytestTimeoutCapMs, 'effective-inference-v1');
    if (baseline.state !== 'BASELINED') return baseline;
  }
  signal?.throwIfAborted();
  const baselined = new LedgerStore(ledgerPath);
  return withBaselineCleanup(async () => {
    assertM1WorkerMission(baselined, pins);
    const observation = await withProductionTirion(tirion, identity, {
      operation: assignment.operation, projectKey: config.sonarProjectKey, organization: config.sonarOrganization,
      mode: assignment.mode, deadlineUtc: pins.deadlineUtc,
    }, (launch, schemaPath) => runProductionSonar(baselined, configPath, approvalPath, { ...assignment, schemaPath }, launch, signal));
    return { missionId: pins.id, state: 'BASELINED' as const, observation };
  }, () => baselined.close(), 'Production M1 and ledger close failed.');
}
