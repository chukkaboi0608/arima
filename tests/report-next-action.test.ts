import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LedgerStore } from '../src/ledger/store.js';
import { artworkSlot } from '../src/report/brand.js';
import { discordPayload, emailMessage, googleChatPayload, webhookPayload } from '../src/report/channels.js';
import { readMorningVerdict } from '../src/report/morning-verdict.js';
import { buildPresentation, RECONCILE_NEXT_ACTION, SIMULATED_NEXT_ACTION } from '../src/report/presentation.js';
import type { MorningVerdictPresentation } from '../src/report/presentation.js';
import { renderVerdictHtml } from '../src/report/verdict-html.js';

const FRESH_GATE = /Obtain fresh authoritative Sonar analysis/u;

function presentationFor(t: import('node:test').TestContext, verdict: { decision: string; simulated: boolean; reason: string },
  unresolved = false): MorningVerdictPresentation {
  const root = mkdtempSync(join(tmpdir(), 'arima-next-action-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledger = join(root, 'l.sqlite'); const missionId = 'next-action';
  const store = new LedgerStore(ledger);
  store.createMission({ id: missionId, baselineSha: 'a'.repeat(40), configSha256: 'b'.repeat(64), deadlineUtc: '2099-01-01T00:00:00Z' });
  store.appendEvent(missionId, 0, 'm2.gate', JSON.stringify({ origin: 'live', headSha: 'c'.repeat(40), status: 'pass', remediation: 'pass' }),
    { state: 'CREATED', checkpoint: null });
  store.appendEvent(missionId, 1, 'm2.verdict', JSON.stringify({ headSha: 'c'.repeat(40), ...verdict }),
    { state: 'COMPLETED', checkpoint: null });
  if (unresolved) store.recordIntent(missionId, 2, { id: 'op-pending', kind: 'notify', requestSha256: 'd'.repeat(64) });
  store.close();
  return buildPresentation(readMorningVerdict(ledger, missionId), { generatedAtUtc: '2026-12-20T07:00:00Z' });
}

/** Every surface the next action reaches, as text. */
function surfaces(p: MorningVerdictPresentation): Record<string, string> {
  const assets = { bannerUrl: null, avatarUrl: null };
  const email = emailMessage(p, assets);
  return {
    html: renderVerdictHtml(p, { artwork: artworkSlot(undefined) }),
    discord: JSON.stringify(discordPayload(p, assets)),
    googleChat: JSON.stringify(googleChatPayload(p, assets)),
    emailText: email.text, emailHtml: email.html,
    webhook: JSON.stringify(webhookPayload(p, 'delivery-1')),
  };
}

for (const reason of ['report-exact-gate-evidence-missing', 'exact-gate-unavailable', 'fixture-reason']) {
  for (const decision of ['verified', 'rejected']) {
    test(`a simulated ${decision} verdict (${reason}) never recommends a fresh gate, on any channel`, t => {
      const p = presentationFor(t, { decision, simulated: true, reason });
      assert.equal(p.nextAction, SIMULATED_NEXT_ACTION);
      for (const [channel, text] of Object.entries(surfaces(p))) {
        assert.doesNotMatch(text, FRESH_GATE, channel);
        assert.ok(text.includes('Simulated evidence only'), channel);
      }
    });
  }
}

test('unresolved external operations take precedence over simulated evidence', t => {
  const p = presentationFor(t, { decision: 'verified', simulated: true, reason: 'exact-gate-unavailable' }, true);
  assert.equal(p.nextAction, RECONCILE_NEXT_ACTION);
  for (const [channel, text] of Object.entries(surfaces(p))) assert.ok(text.includes('Reconcile unresolved owned external'), channel);
});

test('a live verdict whose gate evidence is missing still asks for fresh gate evidence', t => {
  const p = presentationFor(t, { decision: 'blocked', simulated: false, reason: 'exact-gate-unavailable' });
  assert.match(p.nextAction, FRESH_GATE);
  assert.notEqual(p.nextAction, SIMULATED_NEXT_ACTION);
});
