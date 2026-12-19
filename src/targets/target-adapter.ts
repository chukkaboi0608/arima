import type { PropertyApproval, ApprovalTarget } from '../m3/property-adjudication.js';
import type { ExperimentResult, ExperimentSpec, Invariant } from '../m3/contracts.js';
import type { SimulatedFault } from '../m3/black-box-runner.js';
import type { BlackBoxDockerExec } from '../local/production-m3-runner.js';

/** Identity of the adapter that interprets a target. Bound into evidence and (later) approvals. */
export interface TargetAdapterIdentity {
  readonly adapterId: string;
  readonly adapterVersion: string;
  readonly repository: string;
  readonly component: string;
  readonly catalogueSha256: string;
}
export interface TargetAdapter<P extends string = string> {
  readonly identity: TargetAdapterIdentity;
  /** Property ids this adapter can generate instances for, in planner order. */
  readonly propertyIds: readonly P[];
  /** Oracles authorized by an approval for one target; throws exactly as approvedPropertyOracles does. */
  approvedOracles(approval: PropertyApproval, approvalFileSha256: string, target: ApprovalTarget): readonly Invariant[];
  /** One live run inside the pinned image. */
  runLive(options: Readonly<{
    imageId: string;
    targetSha: string;
    spec: ExperimentSpec;
    seed: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    docker?: BlackBoxDockerExec;
  }>): Promise<ExperimentResult>;
  /** One simulated run projected onto the production trace vocabulary (fixture missions and tests only). */
  runSimulated(spec: ExperimentSpec, options: Readonly<{
    targetSha: string;
    seed: number;
    timeoutMs?: number;
    runIndex?: number;
    fault?: SimulatedFault;
  }>): ExperimentResult;
}
