import type { Invariant } from './contracts.js';
import { PROPERTY_BASELINE_SHA } from './property-catalogue.js';
import { catalogueDigest, findProperty, propertyDefinitionDigest } from './property-oracle.js';
import { sameApprovalTarget, type ApprovalTarget, type PropertyApproval } from './property-adjudication.js';

/** Frozen identity of PyTransitions reference adapter #1 at the pinned commit (manifest recorded 2026-12-19, SD-001). */
export const PYTRANSITIONS_V1_TARGET = Object.freeze({ kind: 'repository', repository: 'pytransitions/transitions',
  commitSha: PROPERTY_BASELINE_SHA, treeSha256: 'f268a7cd476d331a26114dec716cce5d4bda95e33bbfe5ab1f7c90d33c2ad5d2',
  adapterId: 'pytransitions-state-machine', adapterVersion: '1' } as const);
/** Does an approval's own target authorize the requested target? Exact match, plus ONE documented compatibility rule:
 * a legacy upstream approval (schema 2) authorizes exactly PYTRANSITIONS_V1_TARGET and nothing else. */
export function approvalAuthorizes(approvalTarget: ApprovalTarget, requested: ApprovalTarget): boolean {
  return sameApprovalTarget(approvalTarget, requested) || (approvalTarget.kind === 'upstream' && requested.kind === 'repository' &&
    sameApprovalTarget(requested, PYTRANSITIONS_V1_TARGET));
}

/** The oracle invariants an operator approval establishes. Each approved definition must be in the current catalogue with
 * exactly the approved digest, authoritative-candidate, executable and carry an oracleInvariantId. The approval must bind
 * the current catalogue digest, the pinned property baseline and the caller's target. Anything else throws: a partially valid
 * approval is never used. */
export function approvedPropertyOracles(approval: PropertyApproval, approvalFileSha256: string,
  target: ApprovalTarget): readonly Invariant[] {
  // An approval authorizes exactly one target: an upstream approval never authorizes a seeded tree, and a benchmark approval
  // authorizes only the seeded tree (and seed) it names, never the upstream target or another benchmark.
  if (!approvalAuthorizes(approval.target, target)) throw new Error('Property approval does not bind this target.');
  if (approval.baselineSha !== PROPERTY_BASELINE_SHA || approval.catalogueSha256 !== catalogueDigest()) {
    throw new Error('Property approval does not bind the current catalogue.');
  }
  const seen = new Set<string>();
  const result: Invariant[] = [];
  for (const [id, approvedDigest] of approval.approved) {
    const def = findProperty(id);
    const digest = def === undefined ? undefined : propertyDefinitionDigest(def);
    if (def === undefined || digest !== approvedDigest || def.authority !== 'authoritative-candidate' ||
        !def.executable || def.oracleInvariantId === null || seen.has(def.oracleInvariantId)) {
      throw new Error('Property approval does not bind the current catalogue.');
    }
    seen.add(def.oracleInvariantId);
    result.push(Object.freeze({ id: def.oracleInvariantId, statement: def.statement, component: 'transitions.core',
      sourceType: 'contract', sourceRef: def.support.join('; '), applicableSha: approval.baselineSha, status: 'approved',
      rationale: `Operator property approval ${approvalFileSha256} binds ${def.id} definition ${digest}` +
        (approval.target.kind === 'upstream' ? ' for the pinned upstream target.'
          : approval.target.kind === 'seeded-benchmark' ? ` for SEEDED BENCHMARK ${approval.target.benchmarkId} tree ${approval.target.treeSha256} only (not upstream).`
            : ` for ${approval.target.repository} commit ${approval.target.commitSha} tree ${approval.target.treeSha256}.`) }));
  }
  return Object.freeze(result);
}
