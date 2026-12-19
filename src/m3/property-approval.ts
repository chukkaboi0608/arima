import type { Invariant } from './contracts.js';
import { PROPERTY_BASELINE_SHA } from './property-catalogue.js';
import { catalogueDigest, findProperty, propertyDefinitionDigest } from './property-oracle.js';
import { sameApprovalTarget, type ApprovalTarget, type PropertyApproval } from './property-adjudication.js';

/** The oracle invariants an operator approval establishes. Each approved definition must be in the current catalogue with
 * exactly the approved digest, authoritative-candidate, executable and carry an oracleInvariantId. The approval must bind
 * the current catalogue digest, the pinned property baseline and the caller's target. Anything else throws: a partially valid
 * approval is never used. */
export function approvedPropertyOracles(approval: PropertyApproval, approvalFileSha256: string,
  target: ApprovalTarget): readonly Invariant[] {
  // An approval authorizes exactly one target: an upstream approval never authorizes a seeded tree, and a benchmark approval
  // authorizes only the seeded tree (and seed) it names, never the upstream target or another benchmark.
  if (!sameApprovalTarget(approval.target, target)) throw new Error('Property approval does not bind this target.');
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
          : ` for SEEDED BENCHMARK ${approval.target.benchmarkId} tree ${approval.target.treeSha256} only (not upstream).`) }));
  }
  return Object.freeze(result);
}
