import { DatabaseSync } from 'node:sqlite';
import { hashBaselineEvidence, type ProductionBaselineProof } from '../adapters/omega.js';
import { MISSION_STATES } from '../ledger/store.js';
import { count, digest, hex, identifier, matches, sha } from '../m2/contracts.js';

const eventName = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/u;
const timestamp = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/u;
const invalid = (): never => { throw new Error('Invalid Morning Verdict evidence.'); };

function object(text: unknown): Record<string, unknown> {
  if (typeof text !== 'string' || Buffer.byteLength(text) > 65536) return invalid();
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid();
  return value as Record<string, unknown>;
}

/** Capture a read-only, consistent M2 ledger projection for offline reporting. */
export function readMorningVerdict(ledgerPath: string, missionId: string) {
  if (!matches(missionId, identifier)) return invalid();
  const db = new DatabaseSync(ledgerPath, { readOnly: true });
  try {
    db.exec('BEGIN');
    const m = db.prepare('SELECT baselineSha,configSha256,state,seq,checkpoint,deadlineUtc FROM missions WHERE id=?').get(missionId);
    if (!m || !matches(m.baselineSha, sha) || !matches(m.configSha256, hex) || !matches(m.deadlineUtc, timestamp) ||
        !MISSION_STATES.some(state => state === m.state) || !count(m.seq, 1000)) return invalid();
    const pins = { id: missionId, baselineSha: m.baselineSha, configSha256: m.configSha256, deadlineUtc: m.deadlineUtc };
    const events = db.prepare('SELECT seq,kind,timestampUtc,payload FROM events WHERE missionId=? ORDER BY seq LIMIT 1001').all(missionId);
    if (events.length !== m.seq) return invalid();
    const timeline = events.map((event, index) => {
      if (event.seq !== index + 1 || !matches(event.kind, eventName) || !matches(event.timestampUtc, timestamp)) return invalid();
      return { seq: event.seq, kind: event.kind, timeUtc: event.timestampUtc };
    });
    const proof = (m.checkpoint === null ? null : object(m.checkpoint).baselineProof) as ProductionBaselineProof | null | undefined;
    let baseline = null;
    if (proof) {
      if (proof.baselineSha !== pins.baselineSha || !count(proof.testsPassed) || !count(proof.testsFailed) ||
          !count(proof.provenance?.testsSkipped) || proof.evidenceSha256 !== hashBaselineEvidence(pins, proof)) return invalid();
      baseline = { passed: proof.testsPassed, failed: proof.testsFailed, skipped: proof.provenance.testsSkipped,
        evidenceSha256: proof.evidenceSha256 };
    }
    const latestFirst = events.slice().reverse();
    const admission = latestFirst.find(event => event.kind === 'm2.scout-admitted');
    let scout = null;
    if (admission) {
      const { evidenceSha256, verdict: _initial, ...body } = object(admission.payload);
      if (body.missionId !== pins.id || body.configSha256 !== pins.configSha256 || body.baselineSha !== pins.baselineSha ||
          !matches(evidenceSha256, hex) || digest(body) !== evidenceSha256) return invalid();
      scout = { event: Number(admission.seq), evidenceSha256 };
    }
    const latest = latestFirst.find(event => ['m2.verdict', 'm2.scout-continuation', 'm2.scout-blocked'].includes(String(event.kind)));
    let verdict = null;
    if (latest) {
      const raw = object(latest.payload);
      const v = (latest.kind === 'm2.verdict' ? raw : raw.verdict) as Record<string, unknown>;
      if (!v || !['blocked', 'verified', 'rejected'].some(value => value === v.decision) ||
          !matches(v.reason, eventName) || (v.headSha !== null && !matches(v.headSha, sha)) || typeof v.simulated !== 'boolean') return invalid();
      const gateEvent = latestFirst.find(event => event.kind === 'm2.gate' && Number(event.seq) < Number(latest.seq));
      const gate = gateEvent ? object(gateEvent.payload) : undefined;
      const exactPass = gate?.headSha === v.headSha && v.headSha !== null && gate?.origin === 'live' &&
        gate.status === 'pass' && gate.remediation === 'pass' && v.simulated === false;
      const stale = v.decision === 'verified' && !exactPass;
      verdict = { event: Number(latest.seq), decision: stale ? 'blocked' : String(v.decision),
        reason: stale ? 'report-exact-gate-evidence-missing' : v.reason, headSha: v.headSha, simulated: v.simulated };
    }
    const operations = db.prepare('SELECT count(*) AS total, coalesce(sum(resultSeq IS NULL),0) AS unresolved FROM operations WHERE missionId=?')
      .get(missionId)!;
    const modelReceipt = (role: 'blue' | 'challenge') => {
      const event = latestFirst.find(entry => entry.kind === 'm2.model-receipt' && object(entry.payload).role === role);
      if (!event) return null;
      const evidenceSha256 = object(event.payload).sha256;
      if (!matches(evidenceSha256, hex)) return invalid();
      return { event: Number(event.seq), evidenceSha256 };
    };
    const candidateArtifact = latestFirst.find(event => event.kind === 'm2.local-artifact' &&
      verdict?.headSha && object(event.payload).headSha === verdict.headSha);
    const candidate = verdict?.headSha ? { sha: verdict.headSha, sealed: Boolean(candidateArtifact),
      generator: verdict.simulated ? 'simulated' : modelReceipt('blue') ? 'tirion' : 'unavailable' } : null;
    const localEvent = latestFirst.find(event => event.kind === 'm2.local');
    let local = null;
    if (localEvent && verdict?.headSha) {
      const localEvidence = object(localEvent.payload);
      if (localEvidence.headSha !== verdict.headSha || localEvidence.origin !== 'live' ||
          typeof localEvidence.integrity !== 'boolean' || typeof localEvidence.scope !== 'boolean') return invalid();
      const regression = localEvidence.candidateRegression as Record<string, unknown>;
      const challenge = localEvidence.challenge as Record<string, unknown>;
      const rule = localEvidence.candidateRule;
      const runStatus = (value: unknown): value is string =>
        ['pass', 'assertion-failure', 'infra-error', 'oracle-unproven'].some(status => status === value);
      if (!regression || regression.revision !== verdict.headSha || !runStatus(regression.status) ||
          !count(regression.tests) || !count(regression.skips, regression.tests) ||
          !challenge || !['pass', 'fail', 'unavailable', 'not-run'].some(status => status === challenge.status) ||
          !Array.isArray(rule) || rule.length !== 2 ||
          !rule.every(run => run?.revision === verdict.headSha && runStatus(run.status))) return invalid();
      local = { event: Number(localEvent.seq), integrity: localEvidence.integrity, scope: localEvidence.scope,
        candidateRule: rule.map(run => String(run.status)),
        candidateRegression: { status: regression.status, tests: regression.tests, skips: regression.skips,
          passed: regression.status === 'pass' ? regression.tests - regression.skips : null },
        challenge: String(challenge.status), challengeReceipt: modelReceipt('challenge') };
    }
    const inference = db.prepare(`SELECT coalesce(sum(max(reservedRequests,coalesce(reportedRequests,0))),0) AS counted,
      coalesce(sum(reportedRequests),0) AS reported,
      coalesce(sum(CASE WHEN reportedRequests IS NULL THEN reservedRequests ELSE 0 END),0) AS unknownReserved
      FROM inference_attempts WHERE missionId=?`).get(missionId)!;
    if (![operations.total, operations.unresolved, inference.counted, inference.reported, inference.unknownReserved]
      .every(value => count(value, Number.MAX_SAFE_INTEGER))) return invalid();
    return { schemaVersion: 1, missionId, baselineSha: pins.baselineSha, ledgerState: m.state, eventCutoff: m.seq,
      baseline, scout, verdict, candidate, local, operations: { total: Number(operations.total), unresolved: Number(operations.unresolved) },
      inference: { counted: Number(inference.counted), reported: Number(inference.reported),
        unknownReserved: Number(inference.unknownReserved), actualCashInr: null }, timeline };
  } finally { db.close(); }
}

const escape = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;').replaceAll("'", '&#39;');

/** Render the same factual snapshot in three formats without a clock, network or model. */
export function renderMorningVerdict(snapshot: ReturnType<typeof readMorningVerdict>) {
  const { baseline, scout, verdict, candidate, local, inference, operations } = snapshot;
  const facts = [
    `Mission ${snapshot.missionId}. Ledger state ${snapshot.ledgerState}, event ${snapshot.eventCutoff}.`,
    `Baseline ${snapshot.baselineSha}.`,
    verdict ? `Verdict ${verdict.decision} (${verdict.reason}), candidate ${verdict.headSha ?? 'unavailable'}.` : 'Verdict pending.',
    ...(candidate?.sealed && candidate.generator === 'tirion' ? ['Tirion generated the candidate and the broker sealed it locally.'] : []),
    baseline ? `Baseline Docker: ${baseline.passed} passed, ${baseline.failed} failed, ${baseline.skipped} skipped. Proof ${baseline.evidenceSha256}.` :
      'Baseline Docker evidence unavailable.',
    ...(scout ? [`Scoped Scout admitted at event ${scout.event}. Evidence ${scout.evidenceSha256}.`] : []),
    ...(local ? [
      `Candidate scope ${local.scope ? 'passed' : 'failed'} and integrity ${local.integrity ? 'passed' : 'failed'}.`,
      `Candidate static checks: ${local.candidateRule.join(', ')}.`,
      local.challengeReceipt
        ? `Independent challenge completed at event ${local.challengeReceipt.event} and returned ${local.challenge}.`
        : `Independent challenge: ${local.challenge}.`,
      `Candidate Docker regression: ${local.candidateRegression.status}, ${local.candidateRegression.passed ?? 'unknown'} passed, ${local.candidateRegression.skips} skipped.`,
    ] : []),
    `${inference.counted} provider attempts counted, ${inference.reported} reported, ${inference.unknownReserved} reserved with unknown usage.`,
    `Actual cash cost is unknown. Owned operations unresolved: ${operations.unresolved} of ${operations.total}.`,
  ];
  const timeline = snapshot.timeline.map(event => `${event.timeUtc} · ${event.seq} · ${event.kind}`);
  const markdown = '# The Morning Verdict\n\n' + facts.map(line => '- ' + escape(line)).join('\n') +
    '\n\n## Ledger events (UTC)\n\n' + timeline.map(line => '- ' + escape(line)).join('\n') + '\n';
  const html = '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>The Morning Verdict</title><style>:root{color-scheme:dark;background:#0b1220;color:#e2e8f0;font:1rem/1.55 system-ui,sans-serif}' +
    'body{margin:auto;max-width:65rem;padding:1rem;overflow-wrap:anywhere}h1{color:#e8ba83}textarea{box-sizing:border-box;width:100%;min-height:8rem}' +
    ':focus-visible{outline:2px solid #e8ba83}@media print{:root{background:white;color:black}h1{color:black}textarea{display:none}}</style>' +
    '<main><h1>The Morning Verdict</h1><ul>' + facts.map(line => `<li>${escape(line)}</li>`).join('') +
    '</ul><details open><summary>Ledger events (UTC)</summary><ol>' + timeline.map(line => `<li>${escape(line)}</li>`).join('') +
    '</ol></details><label for="digest">Selectable Markdown digest</label><textarea id="digest" readonly>' +
    escape(markdown) + '</textarea></main></html>\n';
  return { json: JSON.stringify(snapshot, null, 2) + '\n', markdown, html };
}
