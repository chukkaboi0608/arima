import { createHash } from 'node:crypto';
import type { LedgerStore } from '../ledger/store.js';
import { eventsOfKinds } from '../ledger/store.js';
import {
  discordPayload, emailMessage, googleChatPayload, webhookPayload,
  type ChannelAssets,
} from './channels.js';
import type { MorningVerdictPresentation } from './presentation.js';

export type Channel = 'discord' | 'google-chat' | 'email' | 'webhook';
export interface Destination { readonly id: string; readonly channel: Channel; readonly url: string }
export interface NotifyConfig {
  readonly enabled: boolean;
  readonly dryRun: boolean;
  readonly destinations: readonly Destination[];
  readonly timeoutMs?: number;
}
export interface Transport {
  vet?(url: string): Promise<string | null>;
  post(url: string, body: string, contentType: string, signal: AbortSignal):
    Promise<{ readonly status: number; readonly receipt: string | null }>;
}
export type DeliveryState = 'pending' | 'reserved' | 'delivered' | 'failed' | 'uncertain' | 'dry-run' | 'disabled' | 'refused';
export interface DeliveryOutcome {
  readonly destinationId: string;
  readonly channel: Channel;
  readonly deliveryId: string;
  readonly state: DeliveryState;
  readonly reason: string | null;
}

const digest = (value: string): string => createHash('sha256').update(value).digest('hex');
const idFor = (missionId: string, eventKey: string, channel: Channel, destinationId: string): string =>
  `n${digest(`${missionId}\n${eventKey}\n${channel}\n${destinationId}`).slice(0, 39)}`;

export function validateDestination(d: Destination): string | null {
  if (!/^[a-z0-9-]{1,40}$/u.test(d.id)) return 'invalid-destination-id';
  if (d.channel === 'email') return /^smtp-relay:[a-z0-9-]{1,40}$/u.test(d.url) ? null : 'invalid-email-relay';
  let url: URL;
  try { url = new URL(d.url); } catch { return 'invalid-url'; }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || url.username || url.password || /^\[|\]$/u.test(host) ||
      /^\d{1,3}(?:\.\d{1,3}){3}$/u.test(host) || host === 'localhost' || host.endsWith('.local') ||
      host.endsWith('.internal')) return 'unsafe-url';
  if (d.channel === 'discord' && !(['discord.com', 'discordapp.com'].includes(host) && url.pathname.startsWith('/api/webhooks/'))) {
    return 'invalid-discord-webhook';
  }
  if (d.channel === 'google-chat' && !(host === 'chat.googleapis.com' && url.pathname.startsWith('/v1/spaces/'))) {
    return 'invalid-google-chat-webhook';
  }
  if (!['discord', 'google-chat', 'webhook'].includes(d.channel)) return 'invalid-channel';
  return null;
}

export function deliveryStates(store: LedgerStore, missionId: string, ids: readonly string[]): ReadonlyMap<string, DeliveryState> {
  const wanted = new Set(ids);
  const unresolved = new Set<string>();
  for (let page = store.listUnresolved(missionId); page.length > 0;
    page = store.listUnresolved(missionId, page[page.length - 1]!.id)) for (const item of page) unresolved.add(item.id);
  const results = new Set([...eventsOfKinds(store, missionId, ['operation-result'])].flatMap(event => {
    try { const parsed = JSON.parse(event.payload ?? 'null') as { id?: unknown };
      return typeof parsed.id === 'string' ? [parsed.id] : []; } catch { return []; }
  }));
  const failed = new Set([...eventsOfKinds(store, missionId, ['notification.failed'])].flatMap(event => {
    try { const parsed = JSON.parse(event.payload ?? 'null') as { deliveryId?: unknown };
      return typeof parsed.deliveryId === 'string' ? [parsed.deliveryId] : []; } catch { return []; }
  }));
  const states = new Map<string, DeliveryState>();
  for (const id of wanted) {
    // A definite rejection resolves the operation with a failed receipt; it is checked before delivery.
    if (failed.has(id)) states.set(id, 'failed');
    else if (results.has(id)) states.set(id, 'delivered');
    else if (unresolved.has(id)) states.set(id, 'uncertain');
    else states.set(id, 'pending');
  }
  return states;
}

export async function dispatchMorningVerdict(input: {
  store: LedgerStore; missionId: string; eventKey: string; presentation: MorningVerdictPresentation;
  assets: ChannelAssets; config: NotifyConfig | undefined; transport: Transport; signal: AbortSignal;
}): Promise<readonly DeliveryOutcome[]> {
  const { store, missionId, eventKey, presentation: p, assets, config, transport, signal } = input;
  if (!config || !config.enabled) return (config?.destinations ?? []).map(d => ({
    destinationId: d.id, channel: d.channel, deliveryId: idFor(missionId, eventKey, d.channel, d.id),
    state: 'disabled', reason: null,
  }));
  const outcomes: DeliveryOutcome[] = [];
  const timeoutMs = Math.max(1000, Math.min(30000, config.timeoutMs ?? 10000));
  for (const d of config.destinations) {
    const deliveryId = idFor(missionId, eventKey, d.channel, d.id);
    const refused = validateDestination(d);
    if (refused) { outcomes.push({ destinationId: d.id, channel: d.channel, deliveryId, state: 'refused', reason: refused }); continue; }
    if (d.channel === 'email' && !config.dryRun) {
      outcomes.push({ destinationId: d.id, channel: d.channel, deliveryId, state: 'refused', reason: 'email-transport-not-configured' });
      continue;
    }
    const body = d.channel === 'discord' ? JSON.stringify(discordPayload(p, assets))
      : d.channel === 'google-chat' ? JSON.stringify(googleChatPayload(p, assets))
      : d.channel === 'webhook' ? JSON.stringify(webhookPayload(p, deliveryId))
      : JSON.stringify(emailMessage(p, assets));
    if (config.dryRun) { outcomes.push({ destinationId: d.id, channel: d.channel, deliveryId, state: 'dry-run', reason: digest(body) }); continue; }
    const state = deliveryStates(store, missionId, [deliveryId]).get(deliveryId)!;
    if (state === 'delivered' || state === 'failed' || state === 'uncertain') {
      outcomes.push({ destinationId: d.id, channel: d.channel, deliveryId, state, reason: null }); continue;
    }
    const unsafe = transport.vet ? await transport.vet(d.url).catch(() => 'vet-failed') : null;
    if (unsafe !== null) {
      outcomes.push({ destinationId: d.id, channel: d.channel, deliveryId, state: 'refused', reason: unsafe });
      continue;
    }
    let mission = store.getMission(missionId);
    if (!mission) throw new Error('Mission not found.');
    try {
      store.recordIntent(missionId, mission.seq, { id: deliveryId, kind: 'notify', requestSha256: digest(body) });
    } catch {
      outcomes.push({ destinationId: d.id, channel: d.channel, deliveryId, state: 'uncertain', reason: null }); continue;
    }
    try {
      // A ref'd, always-cleared timer: AbortSignal.timeout is unref'd and would let a hung transport outlive its bound.
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(new Error('notification timeout')), timeoutMs);
      const response = await transport.post(d.url, body, 'application/json; charset=utf-8',
        AbortSignal.any([signal, deadline.signal])).finally(() => clearTimeout(timer));
      mission = store.getMission(missionId)!;
      if (response.status >= 200 && response.status < 300) {
        store.recordResult(missionId, mission.seq, deliveryId, response.receipt ?? `http-${response.status}`);
        outcomes.push({ destinationId: d.id, channel: d.channel, deliveryId, state: 'delivered', reason: null });
      } else if (response.status >= 400 && response.status < 500) {
        // Definitely not accepted: record the failure, then resolve the operation so it is not counted as unresolved.
        store.appendEvent(missionId, mission.seq, 'notification.failed', JSON.stringify({ deliveryId, reason: 'http-4xx' }),
          { state: mission.state, checkpoint: mission.checkpoint });
        store.recordResult(missionId, store.getMission(missionId)!.seq, deliveryId, `failed:http-${response.status}`);
        outcomes.push({ destinationId: d.id, channel: d.channel, deliveryId, state: 'failed', reason: 'http-4xx' });
      } else outcomes.push({ destinationId: d.id, channel: d.channel, deliveryId, state: 'uncertain',
        reason: response.status >= 500 ? 'http-5xx' : 'timeout-or-network' });
    } catch {
      outcomes.push({ destinationId: d.id, channel: d.channel, deliveryId, state: 'uncertain', reason: 'timeout-or-network' });
    }
  }
  return outcomes;
}
