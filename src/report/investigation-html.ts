import type { InvestigationSections } from './investigation-sections.js';
import { escapeHtml } from './morning-verdict.js';

const esc = (value: string | number): string => escapeHtml(String(value));
const yesNo = (value: boolean): string => value ? 'yes' : 'no';

function dossiers(s: InvestigationSections): string {
  const f = s.findings;
  const rows = f.dossiers.slice(0, 25).map(d => `<article class="dossier"><h3>${esc(d.findingId)}</h3><p>${esc(d.classification)} · ${esc(d.source)} · ${esc(d.propertyId ?? '—')}</p><p>Expected: ${esc(d.expected)} · Observed: ${esc(d.observed)}</p><p>Frequency: ${esc(d.frequency ?? 'unknown')} · Runs: ${esc(d.runIds.join(', '))} · Exploratory: ${esc(d.exploratory ?? '—')}</p></article>`).join('');
  const more = f.dossiers.length > 25 ? `<p>… and ${esc(f.dossiers.length - 25 + f.dossiersOmitted)} more violation instances in investigation-sections.json</p>` : '';
  return `<section aria-labelledby="dossiers"><h2 id="dossiers">Finding dossiers</h2>${s.seededBenchmark ? '<p class="seeded">SEEDED BENCHMARK: the defect was planted deliberately; it is not an upstream discovery.</p>' : ''}<p>Violation instances: ${esc(f.violationInstances)} · Distinct behaviour keys: ${esc(f.distinctBehaviourKeys)} · Distinct defects: ${esc(f.distinctDefects.value ?? 'not determined')} (${esc(f.distinctDefects.basis)}) · Recorded runs: ${esc(f.recordedRuns)}</p>${rows || '<p>No violation instances were recorded.</p>'}${more}</section>`;
}
function repairs(s: InvestigationSections): string {
  const rows = s.repairs.verdicts.map(v => `<article class="repair"><h3>${esc(v.decision)} · ${esc(v.reason)}</h3><p>Attempt: ${esc(v.attempt)} · Author: ${esc(v.authorKind === 'none' ? 'no author' : v.author ?? '—')}${v.authorKind === 'deterministic-fixture' ? ' <span class="fixture">Deterministic benchmark fixture: validates the Judge, not autonomous repair authoring.</span>' : ''}</p><p>Candidate tree: ${esc(v.candidateTree ?? '—')} · Changed paths: ${esc(v.changedPaths.join(', '))}</p>${v.checks ? `<table><tbody>${[['Baseline reproduced', v.checks.baselineReproduced], ['Candidate fixed', v.checks.candidateFixed], ['Scope', v.checks.scope], ['Integrity', v.checks.integrity], ['pytest', v.checks.pytest], ['Regression', `${v.checks.regression.held}/${v.checks.regression.total}`], ['Challenge', `${v.checks.challenge.held}/${v.checks.challenge.total}`]].map(([k, x]) => `<tr><th>${esc(String(k))}</th><td>${esc(typeof x === 'boolean' ? yesNo(x) : String(x))}</td></tr>`).join('')}</tbody></table>` : '<p>checks unavailable</p>'}</article>`).join('');
  return `<section aria-labelledby="repairs"><h2 id="repairs">Behavioural repair verdicts</h2>${rows || '<p>No behavioural repair was attempted.</p>'}<p>Deferred repairs: ${esc(s.repairs.deferred)}</p></section>`;
}
function coverage(s: InvestigationSections): string {
  const property = s.coverage.property.map(x => `<tr><td>${esc(x.propertyId)}</td><td>${esc(x.planned)}</td><td>${esc(x.adjudicated)}</td><td>${esc(x.violations)}</td><td>${yesNo(x.plannerExhausted)}</td></tr>`).join('') || '<tr><td colspan="5">none recorded</td></tr>';
  const contract = s.coverage.contract.map(x => `<tr><td>${esc(x.contractId)}</td><td>${esc(x.planned)}</td><td>${esc(Object.entries(x.results).map(([k, n]) => `${k}=${n}`).join(', '))}</td><td>${esc(x.exhaustedBehaviourKeys)}</td></tr>`).join('') || '<tr><td colspan="4">none recorded</td></tr>';
  return `<section aria-labelledby="coverage"><h2 id="coverage">Exploration coverage</h2><table><caption>Property-based exploration</caption><thead><tr><th>property</th><th>planned</th><th>adjudicated</th><th>violations</th><th>planner exhausted (yes/no)</th></tr></thead><tbody>${property}</tbody></table><table><caption>Contract-based exploration</caption><thead><tr><th>contract</th><th>planned experiments</th><th>results</th><th>exhausted behaviour keys</th></tr></thead><tbody>${contract}</tbody></table><p class="note">Planner exhausted means the planner's enumerated space for that property was used up; it is not proof of exhaustive coverage.</p></section>`;
}
function discovery(s: InvestigationSections): string {
  const rows = s.contractDiscovery.batches.map(x => `<tr><td>${esc(x.batchId)}</td><td>${esc(x.outcome)}</td><td>${esc(x.reason ?? '—')}</td><td>${esc(x.accepted)}</td><td>${esc(x.rejected)}</td><td>${esc(x.requests ?? 'unknown')}</td></tr>`).join('') || '<tr><td colspan="6">none recorded</td></tr>';
  return `<section aria-labelledby="contract-discovery"><h2 id="contract-discovery">Contract discovery</h2><table><thead><tr><th>batch</th><th>outcome</th><th>reason</th><th>accepted</th><th>rejected</th><th>requests</th></tr></thead><tbody>${rows}</tbody></table><p>Proposals recorded: ${esc(s.contractDiscovery.proposalsRecorded)}</p><p class="note">Proposed contracts are not approved contracts; approvals are operator files outside the ledger.</p></section>`;
}
function recovery(s: InvestigationSections): string {
  const rows = s.recoveryTimeline.map(x => `<li>${esc(x.seq)} · ${esc(x.kind)} · ${esc(x.timeUtc)}</li>`).join('');
  return `<section aria-labelledby="recovery"><h2 id="recovery">Recovery timeline</h2>${rows ? `<ol>${rows}</ol>` : '<p>No recovery events.</p>'}</section>`;
}
function provenance(s: InvestigationSections): string {
  const p = s.provenance;
  const list = (items: readonly string[]): string => items.length ? items.map(esc).join(', ') : '—';
  const plans = p.repairPlans.map(x => `${x.findingId}#${x.attempt} ${x.baselineImageId ?? '—'} ${x.baselineTree ?? '—'} ${x.evidenceMode ?? '—'}`);
  const unreadable = Object.entries(s.unreadable).map(([k, n]) => `${k}=${n}`).join(', ');
  return `<section aria-labelledby="provenance"><h2 id="provenance">Evidence provenance</h2><dl><dt>Discovery images</dt><dd>${list(p.discoveryImages)}</dd><dt>Property approval digests</dt><dd>${list(p.propertyApprovalSha256)}</dd><dt>Planner digests</dt><dd>${list(p.explorationPlannerDigests)}</dd><dt>Repair plans</dt><dd>${list(plans)}</dd></dl>${unreadable ? `<p class="warning">Unreadable ledger payloads: ${esc(unreadable)}</p>` : ''}</section>`;
}
export function renderInvestigationSectionsHtml(s: InvestigationSections): string {
  return [dossiers(s), repairs(s), coverage(s), discovery(s), recovery(s), provenance(s)].join('');
}
