import type { SimulatedFault } from '../m3/black-box-runner.js';
import type { RepairContext } from '../m3/repair-tasks.js';

/** Production stage ports for run-mission. Tests replace this module at resolution, like the baseline and M2 stages.
 * A live behavioural Blue (Tirion) is not authorized for missions, so production never provides a repair context:
 * every confirmed finding's repair is recorded as deferred. */
export async function behavioralRepairContext(_signal: AbortSignal): Promise<RepairContext | null> {
  return null;
}

/** Production simulated missions inject no simulator fault. */
export function simulatedMissionFault(): SimulatedFault | undefined {
  return undefined;
}
