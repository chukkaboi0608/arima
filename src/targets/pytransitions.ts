import { runBlackBoxInDocker } from '../local/production-m3-runner.js';
import { productionTraceView, runSimulatedBlackBoxExperiment } from '../m3/black-box-runner.js';
import { approvedPropertyOracles } from '../m3/property-approval.js';
import { INSTANCE_PROPERTY_IDS, type InstancePropertyId } from '../m3/property-generator.js';
import { catalogueDigest } from '../m3/property-oracle.js';
import type { TargetAdapter } from './target-adapter.js';

const adapter: TargetAdapter<InstancePropertyId> = {
  identity: Object.freeze({
    adapterId: 'pytransitions-state-machine',
    adapterVersion: '1',
    repository: 'pytransitions/transitions',
    component: 'transitions.core',
    catalogueSha256: catalogueDigest(),
  }),
  propertyIds: INSTANCE_PROPERTY_IDS,
  approvedOracles: approvedPropertyOracles,
  runLive: runBlackBoxInDocker,
  runSimulated: (spec, { targetSha, seed, runIndex, fault, timeoutMs }) => productionTraceView(
    runSimulatedBlackBoxExperiment(spec, { targetSha, seed, ...(timeoutMs !== undefined ? { timeoutMs } : {}), runIndex,
      ...(fault ? { fault } : {}) })),
};
/** PyTransitions reference adapter #1: composes the existing modules unchanged (no behaviour change). */
export const PYTRANSITIONS_ADAPTER: TargetAdapter<InstancePropertyId> = Object.freeze(adapter);
