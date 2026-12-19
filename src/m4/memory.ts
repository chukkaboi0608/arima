import { validateInvariant, type Invariant } from '../m3/contracts.js';

export interface RejectedPathRecord {
  readonly fingerprint: string;
  readonly reason: string;
  readonly baselineSha: string;
  readonly missionId: string;
}

export interface MemorySnapshot {
  readonly schemaVersion: 1;
  readonly invariants: readonly Invariant[];
  readonly knownFindingFingerprints: readonly string[];
  readonly rejectedPaths: readonly RejectedPathRecord[];
}

export interface LoadedMemory {
  readonly activeInvariants: readonly Invariant[];
  readonly staleInvariants: readonly Invariant[];
  readonly knownFindingFingerprints: ReadonlySet<string>;
  readonly rejectedPathFingerprints: ReadonlySet<string>;
}

/** Cross-run engineering memory (P10 / T14).
 * Revalidates invariants against the current pinned baseline SHA, marking mismatches stale,
 * and exposes known fingerprints / rejected paths to avoid duplicate work across runs. */
export function loadMemoryForBaseline(snapshot: MemorySnapshot, currentBaselineSha: string): LoadedMemory {
  if (snapshot.schemaVersion !== 1) {
    throw new Error('Unsupported memory schema version.');
  }
  const activeInvariants: Invariant[] = [];
  const staleInvariants: Invariant[] = [];
  for (const raw of snapshot.invariants) {
    const inv = validateInvariant(raw);
    if (inv.applicableSha !== currentBaselineSha || inv.status === 'stale') {
      staleInvariants.push(Object.freeze({
        ...inv,
        status: 'stale',
        rationale: inv.applicableSha !== currentBaselineSha
          ? `Invalidated: applicable SHA ${inv.applicableSha} != current baseline ${currentBaselineSha}.`
          : inv.rationale,
      }));
    } else {
      activeInvariants.push(inv);
    }
  }
  const knownFindingFingerprints = new Set(snapshot.knownFindingFingerprints);
  const rejectedPathFingerprints = new Set(
    snapshot.rejectedPaths
      .filter(p => p.baselineSha === currentBaselineSha)
      .map(p => p.fingerprint),
  );
  return Object.freeze({
    activeInvariants: Object.freeze(activeInvariants),
    staleInvariants: Object.freeze(staleInvariants),
    knownFindingFingerprints,
    rejectedPathFingerprints,
  });
}
