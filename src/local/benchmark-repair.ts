import type { LedgerStore, LedgerEvent, ExternalOperation } from '../ledger/store.js';
import type { Finding } from '../m3/contracts.js';
import { ExplorationPlanner, plannerDigest, semanticKey, type PlannerOptions, type PlannerRecord } from '../m3/exploration-planner.js';
import type { InstancePropertyId, PropertyInstance } from '../m3/property-generator.js';
import { validateBaselineOwnershipDescriptor, cleanupBaselineOwnership } from '../adapters/baseline-ownership.js';
import type { BlackBoxDockerExec } from './production-m3-runner.js';
import { performance } from 'node:perf_hooks';

export const REPAIR_MISSION_CONTAINER_DISPATCHED = 'repair-mission.container-dispatched';
export const REPAIR_MISSION_CONTAINER = 'repair-mission.container';
export const REPAIR_MISSION_CONTAINER_RECONCILED = 'repair-mission.container-reconciled';
export const REPAIR_MISSION_DOCKER_TIME = 'repair-mission.docker-time';

function append(store: LedgerStore, id: string, kind: string, payload: unknown): void {
  const m = store.getMission(id)!;
  store.appendEvent(id, m.seq, kind, JSON.stringify(payload), { state: m.state, checkpoint: m.checkpoint });
}
function events(store: LedgerStore, id: string, kinds: readonly string[]): LedgerEvent[] {
  const result: LedgerEvent[] = [];
  let seq = 0;
  while (true) {
    const page = store.listEventsOfKinds(id, kinds, seq, 1000);
    result.push(...page);
    if (page.length < 1000) return result;
    seq = page[page.length - 1]!.seq;
  }
}
function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function parsed(event: LedgerEvent): Record<string, unknown> {
  try { return object(JSON.parse(event.payload ?? 'null')) ?? {}; } catch { return {}; }
}

export function hydrateRecordedFinding(source: LedgerStore, sourceMissionId: string, findingId: string,
  planner: PlannerOptions): Readonly<{ propertyId: InstancePropertyId; finding: Finding; instance: PropertyInstance;
  semanticKey: string; plannerDigest: string }> {
  const matches = events(source, sourceMissionId, ['m3.property-adjudicated']).map(e => parsed(e))
    .filter(p => p.findingId === findingId);
  if (matches.length !== 1) throw new Error('Recorded finding not found.');
  const payload = matches[0]!;
  const finding = object(payload.finding) as unknown as Finding | null;
  if (!finding || finding.classification !== 'verified' || finding.id !== findingId) throw new Error('Recorded finding not found.');
  const digest = plannerDigest(planner);
  const records = events(source, sourceMissionId, ['m3.exploration-planned']).map(event => {
    const p = parsed(event);
    if (p.plannerDigest !== digest) throw new Error('Planner differs from the recorded exploration.');
    return p as unknown as PlannerRecord;
  });
  const planned = new ExplorationPlanner(planner).hydrate(records).find(item =>
    item.record.turn === payload.turn && item.record.attempt === payload.attempt && item.propertyId === payload.propertyId);
  const instance = planned?.instance;
  const key = payload.semanticKey;
  if (!planned || !instance || typeof key !== 'string' || planned.semanticKey !== key || semanticKey(instance) !== key ||
      finding.hypothesisIds[0] !== `prop-${instance.signature.slice(0, 16)}`) {
    throw new Error('Recorded finding does not match its planned instance.');
  }
  return { propertyId: planned.propertyId, finding, instance, semanticKey: key, plannerDigest: digest };
}

export interface RepairMissionLimits { readonly maxContainers: number; readonly maxDockerMs: number }
export function containerUsage(store: LedgerStore, missionId: string): Readonly<{ containers: number; dockerMs: number }> {
  const all = events(store, missionId, ['operation-intent', REPAIR_MISSION_CONTAINER_DISPATCHED, REPAIR_MISSION_CONTAINER, REPAIR_MISSION_DOCKER_TIME]);
  let containers = 0, dockerMs = 0;
  for (const event of all) {
    const p = parsed(event);
    if (event.kind === REPAIR_MISSION_CONTAINER_DISPATCHED) containers++;
    if (event.kind === REPAIR_MISSION_CONTAINER || event.kind === REPAIR_MISSION_DOCKER_TIME) {
      if (typeof p.ms === 'number' && Number.isFinite(p.ms)) dockerMs += p.ms;
    }
    if (event.kind === 'operation-intent' && (p.kind === 'baseline.installer' || p.kind === 'baseline.pytest')) containers++;
  }
  return { containers, dockerMs };
}
export function requireContainerBudget(store: LedgerStore, missionId: string, limits: RepairMissionLimits, needed: number): void {
  const usage = containerUsage(store, missionId);
  if (usage.containers + needed > limits.maxContainers) throw new Error('Repair mission container budget exhausted.');
  if (usage.dockerMs >= limits.maxDockerMs) throw new Error('Repair mission Docker time budget exhausted.');
}
export function accountedBlackBoxDocker(store: LedgerStore, missionId: string, limits: RepairMissionLimits,
  exec: BlackBoxDockerExec): BlackBoxDockerExec {
  const starts = new Map<string, number>();
  return async (command, args, options) => {
    if (command === 'create') {
      const nameIndex = args.findIndex((arg, i) => arg === '--name' && args[i + 1] !== undefined);
      const name = nameIndex >= 0 ? args[nameIndex + 1]! : '';
      const owner = /^arima-m3-blackbox-([a-f0-9]{32})$/u.exec(name)?.[1];
      if (!owner) throw new Error('Black-box container owner missing.');
      requireContainerBudget(store, missionId, limits, 1);
      append(store, missionId, REPAIR_MISSION_CONTAINER_DISPATCHED, { owner, kind: 'blackbox' });
      starts.set(owner, performance.now());
      return exec(command, args, options);
    }
    if (command === 'start') {
      const owner = /([a-f0-9]{32})$/u.exec(args.at(-1) ?? '')?.[1];
      if (!owner) throw new Error('Black-box container owner missing.');
      const result = await exec(command, args, options);
      const started = starts.get(owner);
      append(store, missionId, REPAIR_MISSION_CONTAINER, { owner, kind: 'blackbox', ms: started === undefined ? 0 : Math.max(0, Math.round(performance.now() - started)),
        ok: result.ok, timedOut: result.timedOut === true, aborted: result.aborted === true });
      return result;
    }
    return exec(command, args, options);
  };
}
export function recordDockerTime(store: LedgerStore, missionId: string, kind: 'image-build' | 'pytest', ms: number): void {
  if (!Number.isInteger(ms) || ms < 0) throw new Error('Invalid Docker time.');
  append(store, missionId, REPAIR_MISSION_DOCKER_TIME, { kind, ms });
}

export async function reconcileRepairMission(store: LedgerStore, missionId: string, options: Readonly<{
  removeContainer(name: string): Promise<'removed' | 'absent'>; keepOperationIds: ReadonlySet<string>;
}>): Promise<Readonly<{ containers: readonly { owner: string; result: string }[]; operations: readonly { id: string; result: string }[] }>> {
  const dispatched = events(store, missionId, [REPAIR_MISSION_CONTAINER_DISPATCHED]);
  const completed = new Set(events(store, missionId, [REPAIR_MISSION_CONTAINER, REPAIR_MISSION_CONTAINER_RECONCILED]).map(e => parsed(e).owner));
  const containers: { owner: string; result: string }[] = [];
  const seen = new Set<unknown>();
  for (const event of dispatched) {
    const owner = parsed(event).owner;
    if (typeof owner !== 'string' || completed.has(owner) || seen.has(owner)) continue;
    seen.add(owner);
    const result = await options.removeContainer(`arima-m3-blackbox-${owner}`);
    append(store, missionId, REPAIR_MISSION_CONTAINER_RECONCILED, { owner, result });
    containers.push({ owner, result });
  }
  const unresolved: ExternalOperation[] = [];
  let after = '';
  while (true) {
    const page = store.listUnresolved(missionId, after, 100);
    unresolved.push(...page);
    if (page.length < 100) break;
    after = page[page.length - 1]!.id;
  }
  const operations: { id: string; result: string }[] = [];
  for (const kind of ['baseline.pytest', 'baseline.installer', 'baseline.image']) {
    for (const operation of unresolved.filter(op => op.kind === kind && !options.keepOperationIds.has(op.id))) {
      const descriptor = validateBaselineOwnershipDescriptor(store.getIntentDescriptor(missionId, operation.id));
      const result = await cleanupBaselineOwnership(descriptor, { oneShotRecovery: true });
      if (result.status === 'removed') store.recordResult(missionId, store.getMission(missionId)!.seq, operation.id, result.id);
      operations.push({ id: operation.id, result: result.status });
    }
  }
  return { containers, operations };
}
