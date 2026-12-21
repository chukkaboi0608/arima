import type { LedgerStore, Mission } from '../ledger/store.js';

/** Read-only evidence returned by a trusted fixed-origin adapter. Persisted observations contain IDs only. */
export type WatchObservation =
  | Readonly<{ lane: 'github'; headSha: string }>
  | Readonly<{ lane: 'sonar'; analysisId: string; gate: 'OK' | 'ERROR' | 'WARN' | 'NONE' }>;

export interface WatchClock {
  now(): number;
  mono(): number;
  wait(ms: number, signal?: AbortSignal): Promise<void>;
}

const SHA = /^[a-f0-9]{40}$/;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const LIMIT = 84;

function safeObservation(value: WatchObservation): boolean {
  if (!value || typeof value !== 'object') return false;
  return value.lane === 'github' ? SHA.test(value.headSha) : value.lane === 'sonar' &&
    ID.test(value.analysisId) && ['OK', 'ERROR', 'WARN', 'NONE'].includes(value.gate);
}

/** Event-backed, bounded slot bookkeeping. Intent is durable before a caller performs a GET. */
export class NightWatchSource {
  constructor(private readonly store: LedgerStore, private readonly mission: Mission) {}

  private append(kind: string, payload: unknown): void {
    const current = this.store.getMission(this.mission.id);
    if (!current) throw new Error('Night Watch mission disappeared.');
    this.store.appendEvent(current.id, current.seq, kind, JSON.stringify(payload),
      { state: current.state, checkpoint: current.checkpoint });
  }

  events() {
    return this.store.listEventsOfKinds(this.mission.id,
      ['night-watch.started', 'night-watch.intent', 'night-watch.completed', 'night-watch.stopped'], 0, 1000);
  }

  start(stopReason: string, nextDueMs: number): void {
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(stopReason) || !Number.isSafeInteger(nextDueMs)) throw new Error('Invalid watch start.');
    if (this.events().some(event => event.kind === 'night-watch.started')) return;
    this.append('night-watch.started', { stopReason, nextDueUtc: new Date(nextDueMs).toISOString() });
  }

  begin(slot: number, dueMs: number): void {
    if (!Number.isInteger(slot) || slot < 0 || slot >= LIMIT || !Number.isSafeInteger(dueMs)) throw new Error('Watch slot cap reached.');
    const events = this.events();
    const completed = events.filter(event => event.kind === 'night-watch.completed').length;
    const intents = events.filter(event => event.kind === 'night-watch.intent').length;
    if (slot !== intents || intents !== completed) throw new Error('Watch slot is already pending or consumed.');
    this.append('night-watch.intent', { slot, dueUtc: new Date(dueMs).toISOString() });
  }

  complete(slot: number, observations: readonly WatchObservation[], nextDueMs: number): void {
    if (observations.length > 2 || observations.some(value => !safeObservation(value)) || !Number.isSafeInteger(nextDueMs)) {
      throw new Error('Invalid watch observations.');
    }
    const intents = this.events().filter(event => event.kind === 'night-watch.intent');
    const completed = this.events().filter(event => event.kind === 'night-watch.completed');
    if (intents.length !== completed.length + 1 || JSON.parse(intents.at(-1)!.payload ?? 'null').slot !== slot) {
      throw new Error('No matching watch intent.');
    }
    this.append('night-watch.completed', { slot, observations, nextDueUtc: new Date(nextDueMs).toISOString() });
  }

  stop(reason: string, obligations: readonly string[]): void {
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(reason) || obligations.length > 16 || obligations.some(x => !/^[a-z][a-z0-9-]{0,63}$/.test(x))) {
      throw new Error('Invalid watch stop.');
    }
    this.append('night-watch.stopped', { reason, obligations });
  }
}

export const NIGHT_WATCH_SLOT_LIMIT = LIMIT;
