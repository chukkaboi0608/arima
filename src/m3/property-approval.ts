import type { Invariant } from './contracts.js';
import { PROPERTY_BASELINE_SHA } from './property-catalogue.js';
import { catalogueDigest, findProperty, propertyDefinitionDigest } from './property-oracle.js';
import type { PropertyApproval } from './property-adjudication.js';

/** The oracle invariants an operator approval establishes. Each approved definition must be in the current catalogue with
 * exactly the approved digest, authoritative-candidate, executable and carry an oracleInvariantId. The approval must bind
 * the current catalogue digest and the pinned property baseline. Anything else throws: a partially valid approval is
 * never used. */
export function approvedPropertyOracles(approval: PropertyApproval, approvalFileSha256: string): readonly Invariant[] {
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
      rationale: `Operator property approval ${approvalFileSha256} binds ${def.id} definition ${digest}.` }));
  }
  return Object.freeze(result);
}
