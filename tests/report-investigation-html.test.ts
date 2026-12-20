import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { InvestigationSections } from '../src/report/investigation-sections.js';
import { renderInvestigationSectionsHtml } from '../src/report/investigation-html.js';

function emptySections(): InvestigationSections {
  return { schemaVersion: 1, missionId: 'test', eventCutoff: 0, seededBenchmark: null,
    findings: { adjudications: 0, byClassification: {}, violationInstances: 0, distinctBehaviourKeys: 0,
      distinctDefects: { value: null, basis: 'review required' }, recordedRuns: 0, dossiers: [], dossiersOmitted: 0 },
    repairs: { verdicts: [], deferred: 0 }, coverage: { property: [], contract: [] },
    contractDiscovery: { batches: [], proposalsRecorded: 0, approvals: 'not-recorded-in-ledger' },
    contractExploration: { experiments: 0, results: 0, examples: 0, variants: 0, byOutcome: {}, distinctBehaviourKeys: 0,
      approved: { source: 'unavailable', reviewedContractsSha256: null, ids: [], neverRun: [] }, stop: null,
      selection: { recorded: 0, byMode: {}, byStrategy: {} }, processStarts: [], reconciliations: [], evidenceLimitations: [] }, recoveryTimeline: [],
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
    // Six properties with five instances each: five shown per property until the overall cap of 25.
    dossiers: Array.from({ length: 30 }, (_, i) => ({ ...dossier('x', `f${i}`), propertyId: `P-${i % 6}` })), dossiersOmitted: 5 } });
  assert.equal((html.match(/<article class="dossier">/gu) ?? []).length, 25);
  assert.match(html, /… and 10 more/u);
});
test('scope note reflects overview and ledger adjudication counts', () => {
  const sections = { ...emptySections(), findings: { ...emptySections().findings, adjudications: 2 } };
  const note = 'The overview above counts only Omega mission-workflow discovery adjudications';
  assert.ok(renderInvestigationSectionsHtml(sections, { overviewRecorded: false }).includes(note));
  assert.ok(!renderInvestigationSectionsHtml(sections).includes(note));
  // A recorded overview, even one that counted zero, is a real result: no note excuses it.
  assert.ok(!renderInvestigationSectionsHtml(sections, { overviewRecorded: true }).includes(note));
  assert.ok(!renderInvestigationSectionsHtml(emptySections(), { overviewRecorded: false }).includes(note));
});
test('glance terms are ordered', () => {
  const html = renderInvestigationSectionsHtml(emptySections());
  const terms = ['Distinct defects', 'Violation instances', 'Distinct behaviour keys', 'Experiments adjudicated', 'Recorded runs', 'Contract experiments', 'Repair verdicts'];
  const positions = terms.map(term => html.indexOf(`<dt>${term}</dt>`));
  assert.ok(positions.every(position => position >= 0), 'every term is present');
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
});
test('groups dossiers and limits articles per property and overall', () => {
  const empty = emptySections();
  const items = [...Array.from({ length: 7 }, (_, i) => ({ ...dossier('x', `a${i}`), propertyId: 'P-A' })),
    ...Array.from({ length: 2 }, (_, i) => ({ ...dossier('x', `b${i}`), propertyId: 'P-B' }))];
  const html = renderInvestigationSectionsHtml({ ...empty, findings: { ...empty.findings, dossiers: items } });
  assert.ok(html.indexOf('P-A — 7 violation instances') < html.indexOf('P-B — 2 violation instances'));
  assert.equal((html.match(/<article class="dossier">/gu) ?? []).length, 7);
  assert.match(html, /… and 2 more/u);
  assert.equal((html.match(/<article class="dossier"><h4>a/gu) ?? []).length, 5, 'at most five per property');
  assert.doesNotMatch(html, /<p>(?:(?!<\/p>).)*<pre/su, 'no pre element inside a paragraph');
});
test('run ids are abbreviated with full id in title', () => {
  const id = 'a'.repeat(64);
  const empty = emptySections();
  const html = renderInvestigationSectionsHtml({ ...empty, findings: { ...empty.findings, dossiers: [{ ...dossier('x'), runIds: [id] }] } });
  assert.ok(html.includes(`<code title="${id}">${id.slice(0, 12)}</code>`));
});
test('section ids render in required order', () => {
  const html = renderInvestigationSectionsHtml(emptySections());
  const ids = [...html.matchAll(/<section aria-labelledby="([^"]+)"/gu)].map(match => match[1]);
  assert.deepEqual(ids, ['at-a-glance', 'dossiers', 'repairs', 'coverage', 'adaptive-selection', 'contract-discovery', 'recovery', 'provenance']);
});
