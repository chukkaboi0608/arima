import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LedgerStore } from '../src/ledger/store.js';
import { artworkSlot } from '../src/report/brand.js';
import { readMorningVerdict } from '../src/report/morning-verdict.js';
import { buildPresentation } from '../src/report/presentation.js';
import { renderVerdictHtml } from '../src/report/verdict-html.js';

function fixture(t: import('node:test').TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'arima-verdict-html-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const missionId = 'html-test';
  const ledger = join(root, 'ledger.sqlite');
  const store = new LedgerStore(ledger);
  store.createMission({ id: missionId, baselineSha: 'a'.repeat(40), configSha256: 'b'.repeat(64), deadlineUtc: '2099-01-01T00:00:00Z' });
  store.close();
  return { ledger, presentation: buildPresentation(readMorningVerdict(ledger, missionId),
    { generatedAtUtc: '2025-01-01T00:00:00Z', draftPrUrl: 'pull/1' }) };
}

const pending = artworkSlot(undefined);

test('renders a standalone accessible verdict document with stateful metric values', t => {
  const { presentation } = fixture(t);
  const html = renderVerdictHtml(presentation, { artwork: pending });
  assert.ok(html.startsWith('<!DOCTYPE html>'));
  assert.doesNotMatch(html, /<link|src="http|url\(http|@import/iu);
  assert.ok(html.includes(presentation.headline));
  assert.ok(html.includes(presentation.subtitle));
  for (const metric of presentation.metrics) assert.ok(html.includes(`data-metric-id="${metric.id}"`));
  const metric = html.match(/<div class="metric" data-metric-id="baseline-tests">([\s\S]*?)<\/div>/u)?.[1] ?? '';
  assert.match(metric, /Not recorded/u);
  assert.doesNotMatch(metric, />0</u);
  assert.match(html, /Banner artwork pending an operator-approved asset\./u);
  assert.doesNotMatch(html, /<img/u);
  assert.match(html, /Draft pull request \(not merged\)/u);
  assert.match(html, /prefers-reduced-motion/u);
  assert.doesNotMatch(html, /infinite/u);
  const injected = renderVerdictHtml({ ...presentation, nextAction: '<script>alert(1)</script>' }, { artwork: pending });
  assert.ok(injected.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.doesNotMatch(injected, /<script>alert/u);
});

test('renders approved inline artwork and simulated status', t => {
  const { ledger } = fixture(t);
  const presentation = buildPresentation(readMorningVerdict(ledger, 'html-test'), { generatedAtUtc: '2025-01-01T00:00:00Z' });
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const artwork = artworkSlot({ mediaType: 'image/png', bytes, alt: 'A <b>portrait</b>', provenance: 'operator supplied', approvedForPublicDistribution: true });
  assert.equal(artwork.state, 'approved');
  if (artwork.state !== 'approved') return;
  const html = renderVerdictHtml({ ...presentation, executionMode: 'simulated' }, { artwork });
  assert.match(html, /<img src="data:image\/png;base64,/u);
  assert.match(html, /alt="A &lt;b&gt;portrait&lt;\/b&gt;"/u);
  assert.match(html, /Simulated evidence/u);
});

test('investigation sections are inserted between the overview and the limitations, and nothing without them', t => {
  const { presentation } = fixture(t);
  const marker = '<section aria-labelledby="dossiers"><h2 id="dossiers">MARKER</h2></section>';
  const without = renderVerdictHtml(presentation, { artwork: pending });
  assert.equal(renderVerdictHtml(presentation, { artwork: pending, sections: '' }), without);
  const withSections = renderVerdictHtml(presentation, { artwork: pending, sections: marker });
  assert.equal(withSections.replace(marker, ''), without);
  const at = withSections.indexOf(marker);
  assert.ok(at > withSections.indexOf('id="overview"') && at < withSections.indexOf('id="limitations"'));
});
