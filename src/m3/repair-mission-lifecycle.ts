// The r2 repair finalized in CREATED because its driver never durably baselined seeded evidence.
// Baseline repair missions before dispatch, and never leave a mission non-terminal after finalization.
import type { LedgerStore, MissionState } from '../ledger/store.js';
import { canTransitionMissionState } from '../m4/scheduler.js';

export const REPAIR_PREFLIGHT_EVENT = 'repair-mission.preflight';
export const REPAIR_BASELINED_EVENT = 'repair-mission.baselined';
export const REPAIR_UNFINISHED_EVENT = 'repair-mission.unfinished';

const TERMINAL_STATES: ReadonlySet<MissionState> = new Set(['COMPLETED', 'PARTIAL', 'FAILED', 'STOPPED']);

export function baselineRepairMission(store: LedgerStore, missionId: string): MissionState {
  let mission = store.getMission(missionId);
  if (!mission) throw new Error(`Unknown mission: ${missionId}`);
  if (TERMINAL_STATES.has(mission.state) || (mission.state !== 'CREATED' && mission.state !== 'PREFLIGHT')) return mission.state;

  const image = store.listEventsOfKinds(missionId, ['repair-mission.seeded-image']).at(-1);
  const pytest = store.listEventsOfKinds(missionId, ['repair-mission.seeded-pytest']).at(-1);
  if (!image || !pytest) throw new Error('Repair mission baseline evidence missing.');

  if (mission.state === 'CREATED') {
    store.appendEvent(missionId, mission.seq, REPAIR_PREFLIGHT_EVENT, JSON.stringify({ seededImageSeq: image.seq }),
      { state: 'PREFLIGHT', checkpoint: mission.checkpoint });
    mission = store.getMission(missionId)!;
  }
  store.appendEvent(missionId, mission.seq, REPAIR_BASELINED_EVENT,
    JSON.stringify({ seededImageSeq: image.seq, seededPytestSeq: pytest.seq }),
    { state: 'BASELINED', checkpoint: mission.checkpoint });
  return 'BASELINED';
}

export function finishRepairMission(store: LedgerStore, missionId: string): MissionState {
  const mission = store.getMission(missionId);
  if (!mission) throw new Error(`Unknown mission: ${missionId}`);
  if (TERMINAL_STATES.has(mission.state)) return mission.state;
  if (!canTransitionMissionState(mission.state, 'FAILED')) throw new Error(`Cannot finalize mission from ${mission.state}.`);
  store.appendEvent(missionId, mission.seq, REPAIR_UNFINISHED_EVENT,
    JSON.stringify({ reason: 'non-terminal-after-finalization', state: mission.state }),
    { state: 'FAILED', checkpoint: mission.checkpoint });
  return 'FAILED';
}
