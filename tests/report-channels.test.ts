import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LedgerStore } from '../src/ledger/store.js';
import { buildPresentation, presentationDigest } from '../src/report/presentation.js';
import { readMorningVerdict } from '../src/report/morning-verdict.js';
import { discordPayload, emailMessage, googleChatPayload, webhookPayload } from '../src/report/channels.js';
import type { MorningVerdictPresentation } from '../src/report/presentation.js';

function fixture(t: import('node:test').TestContext): MorningVerdictPresentation {
  const root = mkdtempSync(join(tmpdir(), 'arima-channels-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'fixture.sqlite');
  const store = new LedgerStore(path);
  store.createMission({ id: 'channels-test', baselineSha: 'a'.repeat(40), configSha256: 'b'.repeat(64),
    deadlineUtc: '2099-01-01T00:00:00Z' });
  store.close();
  return buildPresentation(readMorningVerdict(path, 'channels-test'), { generatedAtUtc: '2025-01-01T00:00:00Z' });
}
const assets = { bannerUrl: null, avatarUrl: null };

test('channel summaries agree and represent unknown values safely', t => {
  const p = fixture(t);
  const discord = discordPayload(p, assets);
  const chat = googleChatPayload(p, assets);
  const email = emailMessage(p, assets);
  const hook = webhookPayload(p, 'delivery-123');
  const expected = p.metrics.find(item => item.id === 'confirmed-defects')!.value;
  const text = expected.state === 'value' ? String(expected.value) : expected.state === 'not-recorded' ? 'Not recorded' : 'Unknown';
  assert.equal(discord.embeds[0].fields.find(field => field.name === 'Confirmed defects')!.value, text);
  assert.equal(chat.cardsV2[0].card.sections[1]!.widgets[1]!.decoratedText!.text, text);
  assert.ok(email.text.includes(`Confirmed defects: ${text}`));
  assert.equal(hook.metrics.find(item => item.id === 'confirmed-defects')!.state, expected.state);
  assert.equal(hook.presentationSha256, presentationDigest(p));
  assert.throws(() => webhookPayload(p, 'bad'));
});

test('assets, URL filtering, limits and email escaping', t => {
  const p = { ...fixture(t), nextAction: '<b>@everyone</b>'.repeat(1000), reportUrl: 'http://x', draftPrUrl: 'file:///etc/passwd' };
  const banner = 'https://example.test/banner.png';
  const discord = discordPayload(p, { bannerUrl: banner, avatarUrl: null });
  assert.equal(discord.embeds[0].image?.url, banner);
  assert.deepEqual(discord.allowed_mentions.parse, []);
  assert.ok(discord.embeds[0].fields.length <= 25);
  assert.ok(discord.embeds[0].fields.find(field => field.name === 'Next action')!.value.length <= 1024);
  assert.ok(discord.embeds[0].fields.every(field => field.value !== ''));
  const embed = discord.embeds[0];
  const total = embed.title.length + embed.description.length + embed.author.name.length +
    embed.fields.reduce((sum, field) => sum + field.name.length + field.value.length, 0);
  assert.ok(total <= 6000, `embed text ${total} exceeds Discord's 6000-character limit`);
  assert.ok(!discord.embeds[0].fields.some(field => field.value.includes('@everyone')));
  assert.ok(!JSON.stringify(googleChatPayload(p, { bannerUrl: banner, avatarUrl: null })).includes(banner));
  assert.ok(!JSON.stringify(discordPayload({ ...p, reportUrl: 'javascript:alert(1)' }, assets)).includes('javascript:'));
  const email = emailMessage({ ...p, nextAction: '<b>plain</b>' }, assets);
  assert.ok(!email.html.includes('<script'));
  assert.ok(!email.html.includes('<style'));
  assert.ok(!email.html.includes('<img'));
  assert.ok(email.html.includes('&lt;b&gt;plain&lt;/b&gt;'));
  assert.ok(email.text.includes('Next action: <b>plain</b>'));
  assert.ok(!emailMessage({ ...p, operationCodename: 'x\r\nBcc: x' }, assets).subject.includes('\n'));
});

test('generic webhook preserves non-value metric state without a value', t => {
  const p = fixture(t);
  const changed = { ...p, metrics: p.metrics.map(item => item.id === 'baseline-tests'
    ? { ...item, value: { state: 'unknown' as const } } : item) };
  const hook = webhookPayload(changed, 'delivery-123');
  assert.deepEqual(hook.metrics.find(item => item.id === 'baseline-tests'), {
    id: 'baseline-tests', label: 'Baseline tests passed', state: 'unknown',
  });
  assert.ok(discordPayload(changed, assets).embeds[0].fields.some(field => field.value === 'Unknown'));
  assert.ok(googleChatPayload(changed, assets).cardsV2[0].card.sections[1]!.widgets.some(widget =>
    widget.decoratedText?.text === 'Unknown'));
  assert.ok(emailMessage(changed, assets).text.includes('Baseline tests passed: Unknown'));
});
