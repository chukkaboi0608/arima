import { escapeHtml } from './morning-verdict.js';
import type { Availability, MorningVerdictPresentation, PresentationMetric } from './presentation.js';
import { presentationDigest } from './presentation.js';

export interface ChannelAssets {
  readonly bannerUrl: string | null;
  readonly avatarUrl: string | null;
}

export interface DiscordEmbedField {
  readonly name: string;
  readonly value: string;
  readonly inline: boolean;
}

export interface DiscordWebhookPayload {
  readonly username: 'ARIMA';
  readonly avatar_url?: string;
  readonly allowed_mentions: { readonly parse: readonly [] };
  readonly embeds: readonly [{ readonly title: string; readonly description: string; readonly color: number;
    readonly author: { readonly name: string }; readonly image?: { readonly url: string };
    readonly fields: readonly DiscordEmbedField[]; readonly url?: string }];
}

export interface GoogleChatWidget {
  readonly decoratedText?: { readonly topLabel: string; readonly text: string };
  readonly textParagraph?: { readonly text: string };
  readonly buttonList?: { readonly buttons: readonly { readonly text: string; readonly onClick: { readonly openLink: { readonly url: string } } }[] };
}

export interface GoogleChatPayload {
  readonly cardsV2: readonly [{ readonly cardId: 'morning-verdict'; readonly card: { readonly header: {
    readonly title: string; readonly subtitle: string; readonly imageUrl?: string; readonly imageType: 'CIRCLE'
  }; readonly sections: readonly { readonly widgets: readonly GoogleChatWidget[] }[] } }];
}

export interface EmailMessage { readonly subject: string; readonly text: string; readonly html: string }

export interface GenericWebhookPayload {
  readonly schema: 'arima.morning-verdict.v2'; readonly deliveryId: string; readonly missionId: string;
  readonly generatedAtUtc: string; readonly outcome: MorningVerdictPresentation['outcome'];
  readonly executionMode: MorningVerdictPresentation['executionMode'];
  readonly target: { readonly repository: string | null; readonly baselineSha: string };
  readonly metrics: readonly { readonly id: string; readonly label: string; readonly state: Availability<unknown>['state'];
    readonly value?: number | string | boolean }[];
  readonly nextAction: string; readonly reportUrl: string | null; readonly draftPrUrl: string | null;
  readonly presentationSha256: string;
}

const metricIds = ['distinct-behaviours', 'confirmed-defects', 'verified-repairs', 'baseline-tests'];
const safeUrl = (value: string | null | undefined): string | undefined =>
  value?.startsWith('https://') ? value : undefined;

export function metricText(p: MorningVerdictPresentation, id: string): string {
  const metric = p.metrics.find(item => item.id === id);
  if (!metric) return 'Unknown';
  if (metric.value.state !== 'value') return metric.value.state === 'unknown' ? 'Unknown' :
    metric.value.state === 'not-evaluated' ? 'Not evaluated' : metric.value.state === 'not-recorded' ? 'Not recorded' : 'Not applicable';
  return String(metric.value.value);
}

const metric = (p: MorningVerdictPresentation, id: string): PresentationMetric | undefined => p.metrics.find(item => item.id === id);
const escapeDiscord = (value: string): string => value.replace(/[\\*_~`|>@]/gu, char => char === '@' ? '@\u200b' : `\\${char}`);
const truncate = (value: string, max: number): string => value.length <= max ? value : `${value.slice(0, max - 1)}…`;
const nonempty = (value: string): string => value || '—';
const target = (p: MorningVerdictPresentation): string => p.target.repository.state === 'value'
  ? p.target.repository.value : 'Repository not recorded';
const unattended = (p: MorningVerdictPresentation): string => p.unattended.state !== 'value' ? 'Not evaluated' :
  `${(p.unattended.value.longestContinuousMs / 3600000).toFixed(1)} hours; ${p.unattended.value.qualifiesSixHours ? 'qualifies' : 'does not qualify'}`;
const embedTextLength = (fields: readonly DiscordEmbedField[], p: MorningVerdictPresentation): number =>
  'The Morning Verdict'.length + `${p.headline} ${p.subtitle}`.length +
  escapeDiscord(p.operationCodename ?? `Mission ${p.missionId}`).length +
  fields.reduce((sum, field) => sum + field.name.length + field.value.length, 0);

const metricRows = (p: MorningVerdictPresentation) => metricIds.map(id => {
  const found = metric(p, id);
  return { label: found?.label ?? id, value: metricText(p, id) };
});

export function discordPayload(p: MorningVerdictPresentation, assets: ChannelAssets): DiscordWebhookPayload {
  const raw: DiscordEmbedField[] = [
    { name: 'Outcome', value: p.outcome, inline: true },
    { name: 'Target', value: escapeDiscord(target(p)), inline: true },
    { name: 'Baseline', value: `\`${p.target.baselineSha.slice(0, 12)}\``, inline: true },
    { name: 'Mode', value: p.executionMode, inline: true },
    { name: 'Unattended', value: unattended(p), inline: true },
    ...metricRows(p).map(row => ({ name: row.label, value: row.value, inline: true })),
    { name: 'Next action', value: escapeDiscord(p.nextAction), inline: false },
  ];
  const draft = safeUrl(p.draftPrUrl);
  if (draft) raw.push({ name: 'Draft pull request (not merged)', value: draft, inline: true });
  const report = safeUrl(p.reportUrl);
  // Discord limits: field name 256, value 1024, at most 25 fields, 6000 characters of text in total (Next action yields first).
  let fields = raw.slice(0, 25).map(field => ({ ...field, name: truncate(field.name, 256), value: nonempty(truncate(field.value, 1024)) }));
  const excess = embedTextLength(fields, p) - 6000;
  if (excess > 0) {
    fields = fields.map(field => field.name !== 'Next action' ? field
      : { ...field, value: nonempty(truncate(field.value, Math.max(1, field.value.length - excess))) });
  }
  const embed = { title: truncate('The Morning Verdict', 256), description: truncate(`${p.headline} ${p.subtitle}`, 4096),
    color: 0xA71930, author: { name: truncate(escapeDiscord(p.operationCodename ?? `Mission ${p.missionId}`), 256) }, fields,
    ...(safeUrl(assets.bannerUrl) ? { image: { url: safeUrl(assets.bannerUrl)! } } : {}), ...(report ? { url: report } : {}) };
  return { username: 'ARIMA', ...(safeUrl(assets.avatarUrl) ? { avatar_url: safeUrl(assets.avatarUrl)! } : {}),
    allowed_mentions: { parse: [] }, embeds: [embed] };
}

export function googleChatPayload(p: MorningVerdictPresentation, assets: ChannelAssets): GoogleChatPayload {
  const base = [ ['Outcome', p.outcome], ['Target', target(p)], ['Baseline', p.target.baselineSha.slice(0, 12)],
    ['Mode', p.executionMode], ['Unattended', unattended(p)] ];
  const metrics = metricRows(p).map(row => [row.label, row.value]);
  const buttons = [ ['Open report', safeUrl(p.reportUrl)], ['Draft pull request (not merged)', safeUrl(p.draftPrUrl)] ]
    .filter((item): item is [string, string] => item[1] !== undefined)
    .map(([text, url]) => ({ text, onClick: { openLink: { url } } }));
  const sections: { widgets: GoogleChatWidget[] }[] = [
    { widgets: base.map(([topLabel, text]) => ({ decoratedText: { topLabel, text } })) },
    { widgets: metrics.map(([topLabel, text]) => ({ decoratedText: { topLabel, text } })) },
    { widgets: [{ textParagraph: { text: escapeHtml(p.nextAction) } }] },
  ];
  if (buttons.length) sections.push({ widgets: [{ buttonList: { buttons } }] });
  return { cardsV2: [{ cardId: 'morning-verdict', card: { header: { title: 'ARIMA · The Morning Verdict', subtitle: p.subtitle,
    ...(safeUrl(assets.avatarUrl) ? { imageUrl: safeUrl(assets.avatarUrl)! } : {}), imageType: 'CIRCLE' }, sections } }] };
}

const outcomeLabels: Record<MorningVerdictPresentation['outcome'], string> = {
  'verified-repair': 'Verified repair awaiting review', 'rejected-repair': 'Repair rejected',
  'no-confirmed-defects': 'No confirmed defects', 'defects-unrepaired': 'Confirmed defects', partial: 'Mission incomplete',
  failed: 'Mission failed', recovered: 'Recovered after interruption',
};
const escapeHtmlText = (value: string): string => value.replace(/[&<>"']/gu, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);

export function emailMessage(p: MorningVerdictPresentation, assets: ChannelAssets): EmailMessage {
  const rows = [['Target', target(p)], ['Baseline', p.target.baselineSha.slice(0, 12)], ['Mode', p.executionMode],
    ['Unattended', unattended(p)], ...metricRows(p).map(row => [row.label, row.value]), ['Next action', p.nextAction],
    ['Limitations', p.limitations.join('; ') || 'None']];
  const links = [['Report', safeUrl(p.reportUrl)], ['Draft pull request (not merged)', safeUrl(p.draftPrUrl)]]
    .filter((item): item is [string, string] => item[1] !== undefined);
  const text = [p.headline, p.subtitle, ...rows.map(([label, value]) => `${label}: ${value}`),
    ...(links.length ? links.map(([label, url]) => `${label}: ${url}`) : ['No published report link.'])].join('\n');
  const img = safeUrl(assets.bannerUrl);
  const content = rows.map(([label, value]) => `<tr><th style="text-align:left;padding:6px">${escapeHtmlText(label)}</th><td style="padding:6px">${escapeHtmlText(value)}</td></tr>`).join('');
  const html = `<table style="width:100%;border-collapse:collapse"><tr><td style="background:#111317;color:#E6E8EC;padding:16px">${img ? `<img src="${escapeHtmlText(img)}" alt="ARIMA Morning Verdict banner">` : 'The Morning Verdict'}</td></tr><tr><td><h1>${escapeHtmlText(p.headline)}</h1><p>${escapeHtmlText(p.subtitle)}</p><table>${content}</table>${links.map(([label, url]) => `<p>${escapeHtmlText(label)}: <a href="${escapeHtmlText(url)}">${escapeHtmlText(url)}</a></p>`).join('')}${links.length ? '' : '<p>No published report link.</p>'}</td></tr></table>`;
  const name = p.operationCodename ?? p.missionId;
  return { subject: `[ARIMA] ${outcomeLabels[p.outcome]}: ${name}`.replace(/[\r\n]/gu, ''), text, html };
}

export function webhookPayload(p: MorningVerdictPresentation, deliveryId: string): GenericWebhookPayload {
  if (!/^[a-z0-9][a-z0-9-]{7,127}$/u.test(deliveryId)) throw new Error('Invalid deliveryId');
  const repository = p.target.repository.state === 'value' ? p.target.repository.value : null;
  return { schema: 'arima.morning-verdict.v2', deliveryId, missionId: p.missionId, generatedAtUtc: p.generatedAtUtc,
    outcome: p.outcome, executionMode: p.executionMode, target: { repository, baselineSha: p.target.baselineSha },
    metrics: p.metrics.map(item => ({ id: item.id, label: item.label, state: item.value.state,
      ...(item.value.state === 'value' ? { value: item.value.value } : {}) })), nextAction: p.nextAction,
    reportUrl: safeUrl(p.reportUrl) ?? null, draftPrUrl: safeUrl(p.draftPrUrl) ?? null, presentationSha256: presentationDigest(p) };
}
