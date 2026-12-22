import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runReportCli } from '../src/cli/report.js';
import { LedgerStore } from '../src/ledger/store.js';
import { deriveOutcome } from '../src/report/presentation.js';
import {
  parseProviderDiagnostic,
  readMorningVerdict,
  redactReportText,
  renderMissingLedgerHandover,
  renderMorningVerdict,
  safeHref,
} from '../src/report/morning-verdict.js';

function createFixtureLedger(root: string, missionId: string, state: Parameters<LedgerStore['appendEvent']>[4]['state'] = 'CREATED') {
  const ledger = join(root, `${missionId}.sqlite`);
  const store = new LedgerStore(ledger);
  store.createMission({
    id: missionId,
    baselineSha: 'a'.repeat(40),
    configSha256: 'b'.repeat(64),
    deadlineUtc: '2099-01-01T00:00:00Z',
  });
  return { ledger, store, state };
}

test('Morning Verdict uses stable ledger facts, holds unknown attempts and blocks stale candidate gates', t => {
  const root = mkdtempSync(join(tmpdir(), 'arima-report-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const missionId = 'report-fixture';
  const { ledger, store } = createFixtureLedger(root, missionId);
  try {
    store.reserveInferenceAttempt(missionId, 'unknown-fixture', 50,
      { requestsPerMinute: 10, tokensPerMinute: 10000, requestsPerDay: 10 }, Date.now(), 2);
    store.settleInferenceAttempt(missionId, 'unknown-fixture', 'unknown');
    const checkpoint = { state: 'CREATED', checkpoint: null } as const;
    store.appendEvent(missionId, 0, 'm2.gate', JSON.stringify({ origin: 'live', headSha: 'c'.repeat(40),
      status: 'pass', remediation: 'pass' }), checkpoint);
    store.appendEvent(missionId, 1, 'm2.verdict', JSON.stringify({ headSha: 'd'.repeat(40),
      decision: 'verified', reason: 'all-checks-pass', simulated: false }), checkpoint);
  } finally { store.close(); }
  const projection = readMorningVerdict(ledger, missionId);
  assert.equal(projection.eventCutoff, 2);
  assert.equal(projection.verdict?.decision, 'blocked');
  assert.equal(projection.verdict?.reason, 'report-exact-gate-evidence-missing');
  assert.deepEqual(projection.inference, { counted: 2, reported: 0, unknownReserved: 2, actualCashInr: null });
  assert.equal(projection.counts.accepted, 0);
  assert.equal(projection.counts.blocked, 1);
  assert.equal(projection.counts.verifiedFindings, 0);
  // R04: identical bytes for identical snapshot and options
  const first = renderMorningVerdict(projection);
  const second = renderMorningVerdict(readMorningVerdict(ledger, missionId));
  assert.deepEqual(first, second);
  // R06: injection escaping
  const unsafe = renderMorningVerdict({ ...projection, missionId: '</textarea><script>alert(1)</script>' });
  assert.doesNotMatch(unsafe.html, /<script>alert/u);
  assert.match(unsafe.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/u);
  assert.match(unsafe.markdown, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/u);
});

test('Morning Verdict reads the real night-watch.stop event and falls back to night-watch.start.investigationStopReason', t => {
  const root = mkdtempSync(join(tmpdir(), 'arima-report-nightwatch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const missionId = 'night-watch-stop-reason-fixture';
  const { ledger, store } = createFixtureLedger(root, missionId);
  try {
    const checkpoint = { state: 'COMPLETED', checkpoint: null } as const;
    store.appendEvent(missionId, 0, 'night-watch.start', JSON.stringify({
      nextDueMs: 0, slot: 0, investigationStopReason: 'queue-empty', priorObligations: [],
      upstreamBranch: 'master', sonarBranch: 'm1-baseline', intervalMs: 300000, startedAtMs: 0,
    }), checkpoint);
    store.appendEvent(missionId, 1, 'night-watch.stop', JSON.stringify({
      reason: 'deadline', obligations: [], endedAtMs: 1500000,
    }), checkpoint);
    store.appendEvent(missionId, 2, 'mission.finalized', JSON.stringify({
      terminalState: 'COMPLETED', finalizeReason: null, deferReason: 'queue-empty',
    }), checkpoint);
  } finally { store.close(); }
  const projection = readMorningVerdict(ledger, missionId);
  assert.equal(projection.finish?.investigationStopReason, 'queue-empty');
  assert.equal(projection.finish?.monitoringStopReason, 'deadline');
  const rendered = renderMorningVerdict(projection);
  assert.match(rendered.markdown, /Investigation stop reason queue-empty\./u);
  assert.match(rendered.markdown, /Monitoring stop reason deadline\./u);
  assert.doesNotMatch(rendered.markdown, /Investigation stop reason not recorded/u);
  assert.doesNotMatch(rendered.markdown, /Monitoring stop reason not recorded/u);
});

test('R01-R03 & R08: design system tokens, offline self-containment, print rules, clipboard fallback, and <5s render', t => {
  const root = mkdtempSync(join(tmpdir(), 'arima-report-ds-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const missionId = 'design-fixture';
  const { ledger, store } = createFixtureLedger(root, missionId);
  try {
    store.appendEvent(missionId, 0, 'm2.scout-blocked', JSON.stringify({
      verdict: { decision: 'blocked', reason: 'scout-mcp-unavailable', headSha: null, simulated: false },
    }), { state: 'BASELINED', checkpoint: null });
  } finally { store.close(); }

  const started = performance.now();
  const snap = readMorningVerdict(ledger, missionId);
  const rendered = renderMorningVerdict(snap, {
    repository: 'chukkaboi0608/transitions',
    reportMode: 'fixture',
    artifactLinks: [
      { label: 'Valid artifact', href: 'evidence/summary.json' },
      { label: 'Unsafe JS', href: 'javascript:alert(1)' },
      { label: 'Unsafe data', href: 'data:text/html,<script>alert(1)</script>' },
      { label: 'Safe HTTPS', href: 'https://github.com/chukkaboi0608/arima' },
    ],
  });
  const elapsedMs = performance.now() - started;
  assert.ok(elapsedMs < 5000, `Render took ${elapsedMs}ms (>5000ms R01 limit)`);

  // Exact design system tokens from docs/12-REPORT-DESIGN-SYSTEM.md
  for (const token of ['#0B1220', '#172131', '#E8BA83', '#E2E8F0', '#86EFAC', '#FCA5A5', '#FBBF24', '#94A3B8']) {
    assert.ok(rendered.html.includes(token), `Missing design token ${token}`);
  }
  // Zero external assets / CDNs
  assert.doesNotMatch(rendered.html, /<(?:link|img|script)[^>]+src=["']https?:/iu);
  assert.doesNotMatch(rendered.html, /<link[^>]+href=["']https?:/iu);
  // Safe links only
  assert.ok(rendered.html.includes('href="evidence/summary.json"'));
  assert.ok(rendered.html.includes('href="https://github.com/chukkaboi0608/arima"'));
  assert.doesNotMatch(rendered.html, /javascript:/iu);
  assert.doesNotMatch(rendered.html, /data:text\/html/iu);
  // Accessibility, reduced motion, print, clipboard fallback
  assert.match(rendered.html, /prefers-reduced-motion:reduce/u);
  assert.match(rendered.html, /@media print/u);
  assert.match(rendered.html, /:focus-visible/u);
  assert.match(rendered.html, /id="copy-digest"/u);
  assert.match(rendered.html, /id="digest-text"/u);
  assert.match(rendered.html, /FIXTURE ONLY/u);
  assert.match(rendered.socialDigest, /Human Approval Required/u);
  assert.match(rendered.socialDigest, /Fixture \/ Test Only/u);
});

test('R05 & R07: terminal states, historical attempts separated from current counts, and F15 missing ledger handover', t => {
  const root = mkdtempSync(join(tmpdir(), 'arima-report-states-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // Zero-finding completed
  const zero = createFixtureLedger(root, 'zero-findings');
  try {
    zero.store.appendEvent('zero-findings', 0, 'm2.verdict', JSON.stringify({
      decision: 'blocked', reason: 'no-in-scope-issue', headSha: null, simulated: false,
    }), { state: 'COMPLETED', checkpoint: null });
  } finally { zero.store.close(); }
  const zeroSnap = readMorningVerdict(zero.ledger, 'zero-findings');
  assert.equal(zeroSnap.terminalStatus, 'completed');
  assert.equal(zeroSnap.counts.verifiedFindings, 0);
  assert.match(renderMorningVerdict(zeroSnap).html, /No claim that the target repository is free of defects/u);

  // Stopped & Failed
  const stopped = createFixtureLedger(root, 'stopped-mission');
  try {
    stopped.store.appendEvent('stopped-mission', 0, 'mission.stopped', null, { state: 'STOPPED', checkpoint: null });
  } finally { stopped.store.close(); }
  assert.equal(readMorningVerdict(stopped.ledger, 'stopped-mission').terminalStatus, 'stopped');

  const failed = createFixtureLedger(root, 'failed-mission');
  try {
    failed.store.appendEvent('failed-mission', 0, 'mission.failed', null, { state: 'FAILED', checkpoint: null });
  } finally { failed.store.close(); }
  assert.equal(readMorningVerdict(failed.ledger, 'failed-mission').terminalStatus, 'failed');

  // Mixed / historical attempts not double counted
  const hist = createFixtureLedger(root, 'mixed-history');
  try {
    hist.store.appendEvent('mixed-history', 0, 'm2.verdict', JSON.stringify({
      decision: 'rejected', reason: 'mandatory-regression', headSha: '1'.repeat(40), simulated: false,
    }), { state: 'BASELINED', checkpoint: null });
    hist.store.appendEvent('mixed-history', 1, 'm2.scout-blocked', JSON.stringify({
      verdict: { decision: 'blocked', reason: 'scout-mcp-unavailable', headSha: null, simulated: false },
    }), { state: 'PARTIAL', checkpoint: null });
  } finally { hist.store.close(); }
  const histSnap = readMorningVerdict(hist.ledger, 'mixed-history');
  assert.equal(histSnap.terminalStatus, 'partial');
  assert.equal(histSnap.counts.rejected, 0);
  assert.equal(histSnap.counts.blocked, 1);
  assert.equal(histSnap.counts.historicalAttempts, 1);
  assert.equal(histSnap.caseFiles.filter(c => c.category === 'current').length, 1);
  assert.equal(histSnap.caseFiles.filter(c => c.category === 'historical').length, 1);

  // F15 missing ledger handover
  const handover = renderMissingLedgerHandover('missing-mission', 'SQLITE_CANTOPEN <script>x</script>');
  assert.doesNotMatch(handover.html, /<script>/u);
  assert.match(handover.html, /LEDGER UNAVAILABLE/u);
  assert.equal(JSON.parse(handover.json).metrics, null);
});

test('R06: secret canary redaction and safeHref validation', () => {
  const canaries = [
    'Authorization: Bearer secret_token_1234567890abcdef',
    'ghp_1234567890abcdefghijklmnopqrstuv',
    'sqp_1234567890abcdefghijklmnopqrstuv',
    'sk-proj-1234567890abcdefghijklmnop',
    'AIzaSyD1234567890abcdefghijklmnopqrst',
    'password="superSecretPassword123"',
  ];
  for (const canary of canaries) {
    const scrubbed = redactReportText(canary);
    assert.ok(scrubbed.includes('[REDACTED]'), `Failed to redact canary: ${canary}`);
  }
  assert.equal(safeHref('javascript:alert(1)'), null);
  assert.equal(safeHref('data:text/html,hi'), null);
  assert.equal(safeHref('//evil.example/x'), null);
  assert.equal(safeHref('../secret/file'), null);
  assert.equal(safeHref('/etc/passwd'), null);
  assert.equal(safeHref('https://user:pass@example.com/a'), null);
  assert.equal(safeHref('https://example.com/a'), 'https://example.com/a');
  assert.equal(safeHref('artifacts/case.json'), 'artifacts/case.json');
});

test('Report CLI writes and independently verifies bundle, failing on mismatch or missing file', t => {
  const root = mkdtempSync(join(tmpdir(), 'arima-report-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const missionId = 'cli-report-mission';
  const { ledger, store } = createFixtureLedger(root, missionId);
  try {
    store.appendEvent(missionId, 0, 'm2.scout-blocked', JSON.stringify({
      verdict: { decision: 'blocked', reason: 'scout-mcp-unavailable', headSha: null, simulated: false },
    }), { state: 'BASELINED', checkpoint: null });
  } finally { store.close(); }

  const diagPath = join(root, 'provider-diagnostic.json');
  const diag = {
    schemaVersion: 1,
    missionId,
    sessionId: 'sess_0123456789abcdef',
    tirionVersion: '0.4.0.980+ed94bc524628',
    provider: 'google',
    providerStatus: 'UNAVAILABLE',
    providerReason: 'high demand',
    sourceLogSha256: 'e'.repeat(64),
    providerUsageReported: false,
    reservedRequests: 2,
    verifiedScoutReceipt: false,
    replayed: false,
  };
  writeFileSync(diagPath, JSON.stringify(diag));
  assert.equal(parseProviderDiagnostic(JSON.stringify(diag), missionId).providerStatus, 'UNAVAILABLE');
  assert.throws(() => parseProviderDiagnostic(JSON.stringify({ ...diag, extra: 1 }), missionId));

  const outDir = join(root, 'out');
  const writeRes = runReportCli(['--ledger', ledger, '--mission-id', missionId, '--out', outDir, '--provider-diagnostic', diagPath]);
  assert.equal(writeRes.ok, true);

  const verifyOk = runReportCli(['verify', '--ledger', ledger, '--mission-id', missionId, '--dir', outDir, '--provider-diagnostic', diagPath]);
  assert.equal(verifyOk.ok, true);

  // Tamper one byte in HTML -> verify must fail nonzero
  const htmlPath = join(outDir, 'morning-verdict.html');
  writeFileSync(htmlPath, readFileSync(htmlPath, 'utf8') + '<!-- tamper -->');
  const verifyBad = runReportCli(['verify', '--ledger', ledger, '--mission-id', missionId, '--dir', outDir, '--provider-diagnostic', diagPath]);
  assert.equal(verifyBad.ok, false);
  assert.deepEqual((verifyBad.payload as { mismatches: string[] }).mismatches, ['mismatch:morning-verdict.html']);

  // Missing social digest -> verify must report missing
  rmSync(join(outDir, 'social-digest.md'));
  const verifyMissing = runReportCli(['verify', '--ledger', ledger, '--mission-id', missionId, '--dir', outDir, '--provider-diagnostic', diagPath]);
  assert.equal(verifyMissing.ok, false);
  assert.deepEqual((verifyMissing.payload as { mismatches: string[] }).mismatches,
    ['mismatch:morning-verdict.html', 'missing:social-digest.md']);
});

test('PARTIAL report projects the ledger obligation and the separate investigation and scheduler stops', t => {
  const root = mkdtempSync(join(tmpdir(), 'arima-report-partial-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const missionId = 'partial-obligation';
  const { ledger, store } = createFixtureLedger(root, missionId);
  const checkpoint = { state: 'PARTIAL', checkpoint: null } as const;
  store.appendEvent(missionId, 0, 'g2.stopped', JSON.stringify({ reason: 'batch-limit' }), checkpoint);
  store.appendEvent(missionId, 1, 'mission.finalized', JSON.stringify({
    terminalState: 'PARTIAL', deferReason: 'queue-empty', unmetObligations: ['observation-incomplete:exp-readiness'],
  }), checkpoint);
  store.close();
  const snap = readMorningVerdict(ledger, missionId);
  assert.deepEqual(snap.finish?.unmetObligations, ['observation-incomplete:exp-readiness']);
  const report = renderMorningVerdict(snap);
  for (const output of [report.html, report.markdown]) {
    assert.match(output, /Mission terminal state PARTIAL/u);
    assert.match(output, /Scheduler stop reason queue-empty/u);
    assert.match(output, /Investigation stop reason batch-limit/u);
    assert.match(output, /Monitoring stop reason not recorded/u);
    assert.match(output, /observation-incomplete:exp-readiness/u);
    assert.match(output, /did not produce an admissible complete observation/u);
  }
});

test('a blocked Scout contributes no recovery evidence, while continued work after real reconciliation does', t => {
  const root = mkdtempSync(join(tmpdir(), 'arima-report-recovery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const missionId = 'recovery-evidence';
  const { ledger, store } = createFixtureLedger(root, missionId);
  const checkpoint = { state: 'COMPLETED', checkpoint: null } as const;
  try {
    store.appendEvent(missionId, 0, 'm2.scout-blocked', JSON.stringify({
      verdict: { decision: 'blocked', reason: 'scout-mcp-unavailable', headSha: null, simulated: false },
    }), checkpoint);
    store.appendEvent(missionId, 1, 'g2.adaptive-configured', '{}', checkpoint);
    const degraded = readMorningVerdict(ledger, missionId);
    assert.equal(degraded.recovery.evidence?.status, 'not-exercised');
    assert.equal(degraded.recovery.evidence?.supported, true);
    assert.notEqual(deriveOutcome(degraded), 'recovered');

    store.appendEvent(missionId, 2, 'g2.reconciled', JSON.stringify({ owners: ['owned-container'] }), checkpoint);
    assert.equal(readMorningVerdict(ledger, missionId).recovery.evidence?.status, 'attempted');
    store.appendEvent(missionId, 3, 'g2.experiment-run', JSON.stringify({ experimentId: 'exp-after-resume', batch: 1 }), checkpoint);
    store.appendEvent(missionId, 4, 'mission.host-suspension', '{}', checkpoint);
    const recovered = readMorningVerdict(ledger, missionId);
    assert.equal(recovered.recovery.evidence?.status, 'successful');
    assert.equal(recovered.recovery.evidence?.hostSuspensionRecorded, true);
    assert.equal(deriveOutcome(recovered), 'recovered');
  } finally { store.close(); }
});
