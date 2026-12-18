import { intentDescriptorSha256 } from '../ledger/store.js';
import type { BaselineDockerExecResult } from './baseline-docker-exec.js';
import {
  cleanupBaselineOwnership, validateBaselineOwnershipDescriptor,
  type BaselineOwnershipDescriptor, type BaselineOwnershipTransport,
} from './baseline-ownership.js';
import type { BaselineJournal } from './omega.js';

export type BaselineJournalBinding = Readonly<{ missionId: string; journal: BaselineJournal }>;

export function baselineLifetimeOperation({ kind, owner }: BaselineOwnershipDescriptor) {
  return { id: `baseline-${kind}-${owner}`, kind: `baseline.${kind}` };
}

/** One lifetime, never replayed. The operator must serialize writers of its daemon name/tag. */
export function baselineLifetime(value: BaselineOwnershipDescriptor, transport: BaselineOwnershipTransport,
  binding?: BaselineJournalBinding) {
  const descriptor = validateBaselineOwnershipDescriptor(value);
  const { kind, owner } = descriptor;
  const operation = baselineLifetimeOperation(descriptor);
  let attempted = false, acknowledged = false, cleaned = false;

  return {
    async dispatch(effect: () => Promise<BaselineDockerExecResult>, signal?: AbortSignal) {
      if (attempted) throw new Error('Baseline lifetime was already dispatched.');
      signal?.throwIfAborted();
      if (binding) {
        const requestSha256 = intentDescriptorSha256(binding.missionId, operation, descriptor);
        binding.journal.recordIntent({ ...operation, requestSha256 }, descriptor);
      }
      // Do not attempt cleanup (or write a result) if the durable intent write failed.
      attempted = true;
      const result = await effect();
      // A clean Docker CLI completion acknowledges the daemon request. A rejected,
      // timed out or canceled dispatch may still land after a point-in-time miss.
      acknowledged = result.ok;
      return result;
    },
    async cleanup(verifiedId?: string) {
      if (!attempted || cleaned) return;
      const result = await cleanupBaselineOwnership(descriptor, { verifiedId, quiescent: acknowledged, transport });
      if (result.status === 'unresolved') return;
      // A container may have been renamed. Do not resolve a name-only miss
      // without a separately verified ID. The image lifetime is the tag itself.
      const reference = result.status === 'removed' ? result.id :
        kind === 'image' ? `arima-baseline:${owner}` : verifiedId;
      if (reference === undefined) return;
      binding?.journal.recordResult(operation.id, reference);
      cleaned = true;
    },
  };
}
