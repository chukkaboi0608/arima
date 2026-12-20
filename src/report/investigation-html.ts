import type { InvestigationSections } from './investigation-sections.js';
import { escapeHtml } from './morning-verdict.js';

const esc = (value: string | number): string => escapeHtml(String(value));
const yesNo = (value: boolean): string => value ? 'yes' : 'no';

function glance(s: InvestigationSections, context: { readonly overviewRecorded: boolean | null }): string {
  const f = s.findings;
  const ce = s.contractExploration;
  // Shown only when the overview's discovery counts read "Not recorded" yet this ledger holds evidence from another source.
  const note = context.overviewRecorded === false && (f.adjudications > 0 || ce.experiments > 0)
    ? '<p class="scope-note">The overview above counts only Omega mission-workflow discovery adjudications. This ledger records none, so those counts read "Not recorded" rather than zero. Contract-exploration experiments are counted separately below; they are leads, never findings.</p>'
    : '';
  const contractPlanned = ce.experiments;
  const items: readonly (readonly [string, string | number, string])[] = [
    ['Distinct defects', f.distinctDefects.value ?? 'not determined', f.distinctDefects.basis],
    ['Violation instances', f.violationInstances, 'property instances whose verified adjudication violated the property; many instances can share one defect'],
    ['Distinct behaviour keys', f.distinctBehaviourKeys, 'distinct observed behaviours among the violation instances'],
    ['Experiments adjudicated', f.adjudications, 'property experiments with a recorded adjudication'],
    ['Recorded runs', f.recordedRuns, 'isolated container runs recorded for those experiments (two per experiment)'],
    ['Contract experiments', contractPlanned, `${ce.examples} from documented examples, ${ce.variants} generated variants; leads only, never findings`],
    ['Contract outcomes', ['held', 'ambiguous', 'violated', 'infra'].map(key => `${key}=${ce.byOutcome[key] ?? 0}`).join(', '), 'ambiguous: an exception the contract did not anticipate, often an input outside its stated applicability (not enforced by ARIMA); not a defect'],
    ['Contract behaviour keys', ce.distinctBehaviourKeys, 'distinct exact observed results; differing values count separately, so this measures observation variety, not distinct behaviours or defects'],
    ...(ce.stop ? [['Stop reason', ce.stop.derivedReason, ce.stop.labelCorrected
      ? `recorded label "${ce.stop.recordedLabel}" corrected from durable counts: ${ce.stop.containersReserved} of ${ce.stop.containerCap} containers reserved, ${ce.stop.experimentsPlanned} of ${ce.stop.experimentCap} experiments planned`
      : `${ce.stop.containersReserved} of ${ce.stop.containerCap} containers reserved, ${ce.stop.experimentsPlanned} of ${ce.stop.experimentCap} experiments planned`] as const] : []),
    ...(ce.selectionPolicy !== undefined ? [['Selection policy', ce.selectionPolicy,
      'bound into this mission\'s configuration identity: documented examples round-robin first; novelty by outcome class, not values (not exhaustive semantic coverage); ambiguity bounded'] as const] : []),
    ...(ce.examplesNotRun !== undefined ? [['Documented examples not run', ce.examplesNotRun.length === 0 ? 'none'
      : ce.examplesNotRun.map(x => `${x.contractId} ${x.documented - x.executed} of ${x.documented}`).join(', '),
      'documented examples of approved contracts without a recorded result when the mission stopped'] as const] : []),
    ['Repair verdicts', s.repairs.verdicts.length, 'Judge decisions; see Behavioural repair verdicts'],
  ];
  const rows = items.map(([term, value, definition]) => `<dt>${esc(term)}</dt><dd>${esc(value)}<span class="def">${esc(definition)}</span></dd>`).join('');
  return `<section aria-labelledby="at-a-glance"><h2 id="at-a-glance">At a glance</h2>${note}<dl class="glance">${rows}</dl></section>`;
}
function dossiers(s: InvestigationSections): string {
  const f = s.findings;
  const groups = new Map<string, typeof f.dossiers[number][]>();
  for (const dossier of f.dossiers) {
    const property = dossier.propertyId ?? '(no property)';
    groups.set(property, [...(groups.get(property) ?? []), dossier]);
  }
  const ordered = [...groups].sort(([a, left], [b, right]) => right.length - left.length || (a < b ? -1 : a > b ? 1 : 0));
  let shown = 0;
  const rows = ordered.map(([property, items]) => {
    if (shown >= 25) return '';
    const visible = items.slice(0, Math.min(5, 25 - shown));
    shown += visible.length;
    const articles = visible.map(d => `<article class="dossier"><h4>${esc(d.findingId)}</h4><p>${esc(d.classification)} · ${esc(d.source)} · ${esc(d.propertyId ?? '—')}</p><div>Expected:<pre class="trace">${esc(d.expected)}</pre>Observed:<pre class="trace">${esc(d.observed)}</pre></div><p>Frequency: ${esc(d.frequency ?? 'unknown')} · Runs: ${d.runIds.map(id => `<code title="${esc(id)}">${esc(id.slice(0, 12))}</code>`).join(' ')} · Exploratory: ${esc(d.exploratory ?? '—')}</p></article>`).join('');
    return `<h3>${esc(property)} — ${esc(items.length)} violation instances</h3>${articles}`;
  }).join('');
  const moreCount = f.dossiers.length - shown + f.dossiersOmitted;
  const more = moreCount > 0 ? `<p>… and ${esc(moreCount)} more violation instances in investigation-sections.json</p>` : '';
  return `<section aria-labelledby="dossiers"><h2 id="dossiers">Finding dossiers</h2>${s.seededBenchmark ? '<p class="seeded">SEEDED BENCHMARK: the defect was planted deliberately; it is not an upstream discovery.</p>' : ''}<p>Violation instances: ${esc(f.violationInstances)} · Distinct behaviour keys: ${esc(f.distinctBehaviourKeys)} · Distinct defects: ${esc(f.distinctDefects.value ?? 'not determined')} (${esc(f.distinctDefects.basis)}) · Recorded runs: ${esc(f.recordedRuns)}</p>${rows || '<p>No violation instances were recorded.</p>'}${more}</section>`;
}
function repairs(s: InvestigationSections): string {
  const rows = s.repairs.verdicts.map(v => `<article class="repair"><h3>${esc(v.decision)} · ${esc(v.reason)}</h3><p>Attempt: ${esc(v.attempt)} · Author: ${esc(v.authorKind === 'none' ? 'no author' : v.author ?? '—')}${v.authorKind === 'deterministic-fixture' ? ' <span class="fixture">Deterministic benchmark fixture: validates the Judge, not autonomous repair authoring.</span>' : ''}${v.authorKind === 'runtime-model' ? ' (runtime Tirion Blue; the Judge verified independently)' : ''}</p>${v.authorKind === 'runtime-model' && v.reason === 'remote-gate-not-run' ? (v.remoteGate ? `<p>Exact-candidate remote gate: ${esc(v.remoteGate.decision)} (${esc(v.remoteGate.reason)}); draft PR #${esc(v.remoteGate.pullRequest)} on ${esc(v.remoteGate.repository)}, candidate ${esc(v.remoteGate.candidateSha)}, Sonar analysis ${esc(v.remoteGate.sonarAnalysisId)}, gate ${esc(v.remoteGate.gateStatus)}. Draft only; never merged.</p>` : '<p>All local checks passed; the exact-candidate remote gate has not run, so this candidate is not verified.</p>') : ''}<p>Candidate tree: ${esc(v.candidateTree ?? '—')} · Changed paths: ${esc(v.changedPaths.join(', '))}</p>${v.checks ? `<table><tbody>${[['Baseline reproduced', v.checks.baselineReproduced], ['Candidate fixed', v.checks.candidateFixed], ['Scope', v.checks.scope], ['Integrity', v.checks.integrity], ['pytest', v.checks.pytest], ['Regression', `${v.checks.regression.held}/${v.checks.regression.total}`], ['Challenge', `${v.checks.challenge.held}/${v.checks.challenge.total}`]].map(([k, x]) => `<tr><th>${esc(String(k))}</th><td>${esc(typeof x === 'boolean' ? yesNo(x) : String(x))}</td></tr>`).join('')}</tbody></table>` : '<p>checks unavailable</p>'}</article>`).join('');
  const mission = s.repairs.mission;
  const missionHtml = mission ? `${mission.classification === 'planted-behavioural-defect' ? `<p>Planted behavioural defect (seeded benchmark ${esc(mission.benchmark)}): not an upstream discovery.</p>` : ''}<table><caption>Repair mission (black-box containers)</caption><tbody><tr><th>Black-box containers dispatched / executed</th><td>${esc(mission.containers.dispatched)} / ${esc(mission.containers.executed)}</td></tr><tr><th>Limits (containers / Docker ms / wall ms)</th><td>${esc(mission.limits.maxContainers)} / ${esc(mission.limits.maxDockerMs)} / ${esc(mission.limits.maxWallMs)}</td></tr><tr><th>Docker time recorded (ms)</th><td>${esc(mission.dockerMs)}</td></tr><tr><th>Reconciliation runs</th><td>${esc(mission.reconciliationRuns)}</td></tr><tr><th>Reconciled containers (owner · result)</th><td>${esc(mission.containers.reconciled.map(x => `${x.owner} · ${x.result}`).join(', ') || '—')}</td></tr><tr><th>Seeded image removed</th><td>${esc(mission.seededImageRemoved === null ? 'unknown' : yesNo(mission.seededImageRemoved))}</td></tr></tbody></table>` : '';
  const runtime = s.repairs.runtimeBlue ? `<table><caption>Durable runtime Blue</caption><tbody>${s.repairs.runtimeBlue.map(x => `<tr><td>${esc(x.attempt)}</td><td>${esc(x.author)}</td><td>${esc(x.frozen === null ? 'unresolved: dispatched, outcome unknown' : x.frozen.sessionId ?? '—')}</td><td>${esc(x.frozen?.usage?.providerAttempts ?? 'unknown')} / ${esc(x.maxRequests)}</td><td>${esc(x.promptSha256.slice(0, 16))}</td><td>${esc(x.frozen?.edits ?? 'unknown')}</td><td>${esc(x.frozen?.editsDigest.slice(0, 16) ?? '—')}</td><td>${esc(x.frozen?.candidateTree.slice(0, 16) ?? '—')}</td><td>${esc(x.frozen?.changedPaths.join(', ') ?? '—')}</td></tr>`).join('')}</tbody></table>` : '';
  return `<section aria-labelledby="repairs"><h2 id="repairs">Behavioural repair verdicts</h2>${rows || '<p>No behavioural repair was attempted.</p>'}<p>Deferred repairs: ${esc(s.repairs.deferred)}</p>${missionHtml}${runtime}</section>`;
}
function coverage(s: InvestigationSections): string {
  const property = s.coverage.property.map(x => `<tr><td>${esc(x.propertyId)}</td><td>${esc(x.planned)}</td><td>${esc(x.adjudicated)}</td><td>${esc(x.violations)}</td><td>${yesNo(x.plannerExhausted)}</td></tr>`).join('') || '<tr><td colspan="5">none recorded</td></tr>';
  const contract = s.coverage.contract.map(x => `<tr><td>${esc(x.contractId)}</td><td>${esc(x.approved === null ? 'unknown' : yesNo(x.approved))}</td><td>${esc(x.planned)}</td><td>${esc(x.examples)}</td><td>${esc(x.variants)}</td><td>${esc(Object.entries(x.outcomes).map(([k, n]) => `${k}=${n}`).join(', '))}</td><td>${esc(x.distinctBehaviourKeys)}</td><td>${esc(x.exhaustedBehaviourKeys)}</td></tr>`).join('') || '<tr><td colspan="8">none recorded</td></tr>';
  const caption = `Contract-based exploration${s.contractExploration.approved.source === 'unavailable' ? ' (approved contracts not recorded in this ledger)' : ''}`;
  return `<section aria-labelledby="coverage"><h2 id="coverage">Exploration coverage</h2><table><caption>Property-based exploration</caption><thead><tr><th>property</th><th>planned</th><th>adjudicated</th><th>violations</th><th>planner exhausted (yes/no)</th></tr></thead><tbody>${property}</tbody></table><table><caption>${esc(caption)}</caption><thead><tr><th>contract</th><th>approved</th><th>planned</th><th>examples</th><th>variants</th><th>outcomes</th><th>behaviour keys</th><th>exhausted</th></tr></thead><tbody>${contract}</tbody></table><p class="note">Planner exhausted means the planner's enumerated space for that property was used up; it is not proof of exhaustive coverage.</p></section>`;
}
function adaptiveInvestigation(s: InvestigationSections): string {
  const a = s.adaptive;
  if (!a) return '';
  const counters: readonly (readonly [string, number])[] = [
    ['Proposed',a.counters.proposed],['Structurally valid',a.counters.structurallyValid],['Rejected',a.counters.rejected],
    ['Exact duplicates',a.counters.exactDuplicates],['Behavioural duplicates (heuristic normalisation, not complete semantic equivalence)',a.counters.behaviouralDuplicates],
    ['Novel accepted',a.counters.novelAccepted],['Executed',a.counters.executed],['Held',a.counters.held],['Reproducible failures',a.counters.reproducibleFailures],
    ['Confirmed defects (Judge-confirmed with verified citations)',a.counters.confirmedDefects],['Ambiguous or unsupported',a.counters.ambiguous],
    ['Infrastructure',a.counters.infrastructure],['Nondeterministic',a.counters.nondeterministic],['Invalid',a.counters.invalid],
    ['Containers reserved',a.resources.containersReserved],['Aggregate container time in seconds',a.resources.containerMs/1000],
    ['Investigator calls',a.resources.investigatorCalls],['Judge calls',a.resources.judgeCalls],['Later batches given the earlier-investigation memory',a.memoryOffered],
  ];
  const dl = counters.map(([label,value])=>`<dt>${esc(label)}</dt><dd>${esc(value)}</dd>`).join('');
  const batches = a.batches.map(x=>`<tr><td>${esc(x.batch)}</td><td>${esc(x.investigator)}</td><td>${esc(x.proposed)}</td><td>${esc(x.rejected)}</td><td>${esc(x.novel)}</td><td>${esc(x.exactDuplicates)}</td><td>${esc(x.behaviouralDuplicates)}</td></tr>`).join('') || '<tr><td colspan="7">none recorded</td></tr>';
  const articles = a.experiments.map(x=>`<article><h4>${esc(x.batch)}/${esc(x.experimentId)}</h4><p>Hypothesis (model-written): ${esc(x.hypothesis??'—')}</p><p>Rationale (model-written): ${esc(x.rationale??'—')}</p><p>Expected behaviour: ${esc(x.expectedBehaviour??'—')}</p><p>Cited ranges: ${esc(x.cited.join(', ')||'—')}</p><p>Runs: ${x.runs.map(r=>`run ${esc(r.run)} exit ${esc(r.exitCode??'unknown')}${r.timedOut?' (timed out)':''}; failing: ${esc(r.failing.join(', ')||'—')}`).join(' · ')||'none'}</p><p>Classification: ${esc(x.classification??'—')} · Reason: ${esc(x.reason??'—')} · Judge decision: ${esc(x.judgeDecision??'—')}</p></article>`).join('');
  const rejected = a.rejectedProposals.map(x=>`<li>Batch ${esc(x.batch)} · ${esc(x.id??'—')}: ${esc(x.problems.join(', '))}</li>`).join('');
  const uncited = a.uncited.map(x=>`<tr><td>${esc(x.path)}</td><td>${esc(x.neverCited)}</td><td>${esc(x.totalLines)}</td></tr>`).join('');
  const dossiers = a.experiments.filter(x=>x.classification==='confirmed-defect').map(x=>`<aside><h4>Confirmed defect: ${esc(x.batch)}/${esc(x.experimentId)}</h4><p>Approved scope: profile ${esc(a.profileSha256??'—')}; approval ${esc(a.approvalSha256??'—')}</p><p>Citations: ${esc(x.cited.join(', ')||'—')}</p><p>Experiment identity: exact ${esc(x.exact??'—')}; behavioural ${esc(x.behavioural??'—')}</p><p>Observed: ${esc(x.runs.flatMap(r=>r.failing).join(', ')||'—')}; exit codes ${esc(x.runs.map(r=>String(r.exitCode??'unknown')).join(', '))}</p><p>Expected behaviour: ${esc(x.expectedBehaviour??'—')}</p><p>Reproduction (both runs): ${esc(x.runs.map(r=>`run ${r.run}: exit ${r.exitCode??'unknown'}, ${r.failing.join(', ')||'no failing names'}`).join('; '))}</p><p>Judge disposition: ${esc(x.judgeDecision??'—')} · session ${esc(x.judgeSessionId??'—')}</p><p>Limitation: AI-generated test; confirmed by an independent model Judge against cited repository evidence; not repair-eligible</p></aside>`).join('');
  return `<section aria-labelledby="adaptive-investigation"><h2 id="adaptive-investigation">Adaptive investigation (G2)</h2><p>AI-proposed experiments, executed by the deterministic sandbox and adjudicated by an independent Judge. Model-written text is shown as recorded and is not authoritative. G2 findings are never sent to automatic repair.</p><dl>${dl}</dl><h3>Why it stopped</h3><p>${a.stop?`${esc(a.stop.reason)}; ${esc(a.stop.completedBatches)} completed batches`:'No stop recorded (the stage did not finish)'}</p><table><caption>Batches</caption><thead><tr><th>batch</th><th>investigator</th><th>proposed</th><th>rejected</th><th>novel</th><th>exact dup</th><th>behavioural dup</th></tr></thead><tbody>${batches}</tbody></table>${articles}<h3>Rejected proposals</h3><ul>${rejected}</ul><h3>Source lines never cited</h3><table><thead><tr><th>path</th><th>never cited</th><th>of total lines</th></tr></thead><tbody>${uncited}</tbody></table><p>a count of lines no accepted experiment cited, not a measure of behavioural coverage</p>${dossiers}</section>`;
}
function discovery(s: InvestigationSections): string {
  const rows = s.contractDiscovery.batches.map(x => `<tr><td>${esc(x.batchId)}</td><td>${esc(x.outcome)}</td><td>${esc(x.reason ?? '—')}</td><td>${esc(x.accepted)}</td><td>${esc(x.rejected)}</td><td>${esc(x.requests ?? 'unknown')}</td></tr>`).join('') || '<tr><td colspan="6">none recorded</td></tr>';
  return `<section aria-labelledby="contract-discovery"><h2 id="contract-discovery">Contract discovery</h2><table><thead><tr><th>batch</th><th>outcome</th><th>reason</th><th>accepted</th><th>rejected</th><th>requests</th></tr></thead><tbody>${rows}</tbody></table><p>Proposals recorded: ${esc(s.contractDiscovery.proposalsRecorded)}</p><p class="note">Proposed contracts are not approved contracts; approvals are operator files outside the ledger.</p></section>`;
}
function recovery(s: InvestigationSections): string {
  const rows = s.recoveryTimeline.map(x => `<li>${esc(x.seq)} · ${esc(x.kind)} · ${esc(x.timeUtc)}</li>`).join('');
  const ce = s.contractExploration;
  const starts = ce.processStarts.map(x => `<li>${esc(x.seq)} · ${esc(x.timeUtc)} · ${esc(x.progressEvents)}</li>`).join('');
  const reconciled = ce.reconciliations.map(x => `<li>${esc(x.seq)} · ${esc(x.timeUtc)} · ${esc(x.owner)} · ${esc(x.result)}</li>`).join('');
  const limits = ce.evidenceLimitations.map(x => `<li>${esc(x)}</li>`).join('');
  return `<section aria-labelledby="recovery"><h2 id="recovery">Recovery timeline</h2>${rows ? `<ol>${rows}</ol>` : '<p>No recovery events.</p>'}<h3>Process starts</h3><ul>${starts}</ul><h3>Automated container reconciliation</h3><ul>${reconciled}</ul><h3>Evidence limitations</h3><ul>${limits}</ul></section>`;
}
function provenance(s: InvestigationSections): string {
  const p = s.provenance;
  const list = (items: readonly string[]): string => items.length ? items.map(esc).join(', ') : '—';
  const plans = p.repairPlans.map(x => `${x.findingId}#${x.attempt} ${x.baselineImageId ?? '—'} ${x.baselineTree ?? '—'} ${x.evidenceMode ?? '—'}`);
  const unreadable = Object.entries(s.unreadable).map(([k, n]) => `${k}=${n}`).join(', ');
  return `<section aria-labelledby="provenance"><h2 id="provenance">Evidence provenance</h2><dl><dt>Discovery images</dt><dd>${list(p.discoveryImages)}</dd><dt>Property approval digests</dt><dd>${list(p.propertyApprovalSha256)}</dd><dt>Planner digests</dt><dd>${list(p.explorationPlannerDigests)}</dd><dt>Repair plans</dt><dd>${list(plans)}</dd></dl>${unreadable ? `<p class="warning">Unreadable ledger payloads: ${esc(unreadable)}</p>` : ''}</section>`;
}
export function renderInvestigationSectionsHtml(s: InvestigationSections, context: { readonly overviewRecorded: boolean | null } = { overviewRecorded: null }): string {
  const selection = s.contractExploration.selection;
  const adaptive = selection.recorded > 0
    ? `<p>By mode: ${esc(Object.entries(selection.byMode).map(([key, value]) => `${key}=${value}`).join(', '))}</p><p>By strategy: ${esc(Object.entries(selection.byStrategy).map(([key, value]) => `${key}=${value}`).join(', '))}</p>`
    : `<p>${esc('Per-choice selection reasons were not recorded in this ledger (they are recorded by ARIMA from commit d38e9f6 onward).')}</p>`;
  return [glance(s, context), dossiers(s), repairs(s), coverage(s), adaptiveInvestigation(s), `<section aria-labelledby="adaptive-selection"><h2 id="adaptive-selection">Adaptive selection</h2>${adaptive}</section>`, discovery(s), recovery(s), provenance(s)].join('');
}
