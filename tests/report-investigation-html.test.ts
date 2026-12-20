import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { InvestigationSections } from '../src/report/investigation-sections.js';
import { renderInvestigationSectionsHtml } from '../src/report/investigation-html.js';

function emptySections(): InvestigationSections {
  return { schemaVersion: 1, missionId: 'test', eventCutoff: 0, seededBenchmark: null,
    findings: { adjudications: 0, byClassification: {}, violationInstances: 0, distinctBehaviourKeys: 0,
      distinctDefects: { value: null, basis: 'review required' }, recordedRuns: 0, dossiers: [], dossiersOmitted: 0 },
    repairs: { verdicts: [], deferred: 0 }, coverage: { property: [], contract: [] },
    contractDiscovery: { batches: [], proposalsRecorded: 0, approvals: 'not-recorded-in-ledger' }, recoveryTimeline: [],
    provenance: { discoveryImages: [], propertyApprovalSha256: [], explorationPlannerDigests: [], repairPlans: [] }, unreadable: {} };
}
const dossier = (observed: string, findingId = 'f') => ({ seq: 1, timeUtc: 'now', source: 'property-exploration' as const,
  findingId, propertyId: 'p', classification: 'verified', semanticKey: null, expected: 'expected', observed,
  frequency: null, severity: null, oracleRef: null, runIds: [], exploratory: null, uncertainty: null });

test('escapes dossier values', () => {
  const html = renderInvestigationSectionsHtml({ ...emptySections(), findings: { ...emptySections().findings, dossiers: [dossier('<script>alert(1)</script>')] } });
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.doesNotMatch(html, /<script>/u);
});
test('seed banner only appears for seeded benchmarks', () => {
  assert.doesNotMatch(renderInvestigationSectionsHtml(emptySections()), /SEEDED BENCHMARK/u);
  assert.match(renderInvestigationSectionsHtml({ ...emptySections(), seededBenchmark: { benchmarks: [], seedSha256: [] } }), /SEEDED BENCHMARK/u);
});
test('fixture note is limited to deterministic fixtures', () => {
  const v = { seq: 1, findingId: 'f', attempt: 1, decision: 'rejected', reason: 'reason', author: 'author',
    authorKind: 'deterministic-fixture' as const, candidateTree: null, changedPaths: [], checks: null,
    planDigest: null, evidenceProblem: null };
  assert.match(renderInvestigationSectionsHtml({ ...emptySections(), repairs: { verdicts: [v], deferred: 0 } }), /Deterministic benchmark fixture/u);
  assert.doesNotMatch(renderInvestigationSectionsHtml({ ...emptySections(), repairs: { verdicts: [{ ...v, authorKind: 'recorded-author' }], deferred: 0 } }), /Deterministic benchmark fixture/u);
});
test('unknown defects and omitted dossier count render', () => {
  const empty = emptySections();
  assert.match(renderInvestigationSectionsHtml(empty), /Distinct defects: not determined \(review required\)/u);
  const html = renderInvestigationSectionsHtml({ ...empty, findings: { ...empty.findings,
    dossiers: Array.from({ length: 30 }, (_, i) => dossier('x', `f${i}`)), dossiersOmitted: 5 } });
  assert.equal((html.match(/<article class="dossier">/gu) ?? []).length, 25);
  assert.match(html, /… and 10 more/u);
});
test('section ids render in required order', () => {
  const html = renderInvestigationSectionsHtml(emptySections());
  const ids = [...html.matchAll(/<section aria-labelledby="([^"]+)"/gu)].map(match => match[1]);
  assert.deepEqual(ids, ['dossiers', 'repairs', 'coverage', 'contract-discovery', 'recovery', 'provenance']);
});
