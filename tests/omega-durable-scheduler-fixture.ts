import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runScheduledMissionWorkflow, type ScheduledMissionTask } from '../src/adapters/omega.js';
import { openMissionTaskJournal } from '../src/adapters/omega-durable.js';
import { baselinePins, scannerBaselineSha } from '../src/contracts/baseline-pins.js';
import type { MissionConfig } from '../src/contracts/mission.js';
import { LedgerStore, type MissionPins } from '../src/ledger/store.js';
import type { Hypothesis, Invariant } from '../src/m3/contracts.js';
import { DEFAULT_RESOURCE_LIMITS } from '../src/m4/scheduler.js';
import { runSimulatedBlackBoxExperiment } from '../src/m3/black-box-runner.js';
import { explorationSource } from '../src/m3/exploration-tasks.js';
import { semanticKey, type PlannerOptions } from '../src/m3/exploration-planner.js';
import type { PropertyInstance } from '../src/m3/property-generator.js';

export const BLACK_BOX_OP = 'discovery-hyp-start-dest';
export const EXTERNAL_OP = 'external-effect-1';

export const oracle: Invariant = { id: 'inv-start-dest', statement: 'start from idle must enter active', component: 'transitions.core',
  sourceType: 'contract', sourceRef: 'README.md#states', applicableSha: scannerBaselineSha, status: 'approved',
  rationale: 'Authoritative contract for transition destination.' };
export const hypothesis: Hypothesis = { id: 'hyp-start-dest', role: 'black-red', sessionId: 'br-sess-001', component: 'transitions.core',
  expected: 'state becomes active', oracleInvariantId: oracle.id,
  experimentSpec: { schemaVersion: 1, states: ['idle', 'active', 'broken'], initialState: 'idle',
    transitions: [{ trigger: 'start', source: 'idle', dest: 'active' }], queued: false, modelIds: ['m1'],
    operations: [{ op: 'trigger', model: 'm1', trigger: 'start' }] },
  failurePredicate: { opIndex: 0, field: 'state', expectedValue: 'active' }, estimatedEffort: 1, novelty: 2,
  rationale: 'Verify deterministic transition reaches expected destination state.' };

export type KillPoint = 'none' | 'before-step:black' | 'after-step:black' | 'after-adjudication:black' | 'before-external-dispatch' |
  'after-external-dispatch' | 'after-receipt' | 'after-step:external';

type MissionFile = { config: MissionConfig; pins: MissionPins };

export function missionConfig(dir: string): MissionConfig {
  return {
    schemaVersion: 1, repository: 'chukkaboi0608/transitions', baselineSha: scannerBaselineSha,
    targetRoot: join(dir, 'target'), publicContractPaths: ['README.md'], allowedPaths: ['transitions/core.py'],
    testProfile: 'pytest', deadlineUtc: new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString(),
    requestLimit: 5, concurrency: 1, paidInr: 0, publish: false, sonarRegion: 'US',
    sonarProjectKey: baselinePins[scannerBaselineSha].sonar.project,
    sonarOrganization: baselinePins[scannerBaselineSha].sonar.organization, dataClassification: 'synthetic'
  };
}

export function createMission(dir: string): void {
  const config = missionConfig(dir);
  const configSha256 = createHash('sha256').update(JSON.stringify(config)).digest('hex');
  const pins: MissionPins = { id: 'omega-durable-001', configSha256, baselineSha: scannerBaselineSha,
    deadlineUtc: config.deadlineUtc };
  const store = new LedgerStore(join(dir, 'mission.sqlite'));
  store.createMission(pins);
  store.appendEvent(pins.id, store.getMission(pins.id)!.seq, 'test.baselined', '{}', { state: 'BASELINED', checkpoint: null });
  store.close();
  writeFileSync(join(dir, 'mission.json'), JSON.stringify({ config, pins }), { mode: 0o600 });
}

export async function runMission(dir: string, kill: KillPoint, reconcile: boolean) {
  const { config, pins } = JSON.parse(readFileSync(join(dir, 'mission.json'), 'utf8')) as MissionFile;
  const store = new LedgerStore(join(dir, 'mission.sqlite'));
  const journal = await openMissionTaskJournal(join(dir, 'task.omega-journal.sqlite'));
  const effectsPath = join(dir, 'effects.log');
  const receipt = join(dir, 'receipt');
  const blackTask: ScheduledMissionTask = {
    id: BLACK_BOX_OP, operationId: BLACK_BOX_OP, kind: 'discovery', requiresAi: false,
    estimatedDurationMs: 1000, novel: true,
    priority: { impact: 3, evidenceConfidence: 2, novelty: 2, riskRelevance: 2, estimatedEffort: 1,
      repeatPenalty: 0, rationale: 'black-box' }, blackBox: { hypothesis, oracle }
  };
  const externalTask: ScheduledMissionTask = {
    id: EXTERNAL_OP, operationId: EXTERNAL_OP, kind: 'discovery', requiresAi: false,
    estimatedDurationMs: 1000, novel: true,
    priority: { impact: 1, evidenceConfidence: 1, novelty: 1, riskRelevance: 1, estimatedEffort: 1,
      repeatPenalty: 0, rationale: 'external' },
    execute: async () => {
      if (kill === 'before-external-dispatch') process.kill(process.pid, 'SIGKILL');
      appendFileSync(effectsPath, 'dispatch\n');
      if (kill === 'after-external-dispatch') process.kill(process.pid, 'SIGKILL');
      writeFileSync(receipt, 'receipt');
      if (kill === 'after-receipt') process.kill(process.pid, 'SIGKILL');
      return { status: 'completed' };
    },
    ...(reconcile ? { reconcileIndeterminate: () => existsSync(receipt) ? 'completed' as const :
      existsSync(effectsPath) ? 'uncertain' as const : 'not-started' as const } : {})
  };
  const result = await runScheduledMissionWorkflow(store, pins, config, {
    origin: 'simulated', tasks: [blackTask, externalTask],
    resources: () => ({ activeExperimentContainers: 0, activeRepairWorkers: 0, missionStorageBytes: 1024,
      freeDiskBytes: DEFAULT_RESOURCE_LIMITS.minFreeDiskBytes + 1024 }),
    taskJournal: journal,
    boundaryProbe: (boundary, operationId) => {
      if ((kill === `${boundary}:black` && operationId === BLACK_BOX_OP) ||
          (kill === `${boundary}:external` && operationId === EXTERNAL_OP)) process.kill(process.pid, 'SIGKILL');
    }
  });
  journal.close();
  store.close();
  return result;
}

export function ledgerEvents(dir: string): { kind: string; payload: Record<string, unknown> }[] {
  const store = new LedgerStore(join(dir, 'mission.sqlite'));
  const id = 'omega-durable-001';
  const events: { kind: string; payload: Record<string, unknown> }[] = [];
  let afterSeq = 0;
  for (;;) {
    const page = store.listEvents(id, afterSeq, 100);
    if (page.length === 0) break;
    for (const event of page) events.push({ kind: event.kind, payload: JSON.parse(event.payload ?? 'null') as Record<string, unknown> });
    afterSeq = page[page.length - 1]!.seq;
  }
  store.close();
  return events;
}

export const effects = (dir: string) => existsSync(join(dir, 'effects.log')) ?
  readFileSync(join(dir, 'effects.log'), 'utf8').split('\n').filter(Boolean).length : 0;

export type ExploreKill = 'none' | 'after-plan' | 'during-run' | 'after-adjudication' | 'after-step';
export const EXPLORE_PLANNER: PlannerOptions = { propertyIds: ['P-I4-internal-keeps-state', 'P-I5-reflexive-same-state'], seed: 7, exhaustAfter: 30 };

export async function runExplorationMission(dir: string, kill: ExploreKill) {
  const { config, pins } = JSON.parse(readFileSync(join(dir, 'mission.json'), 'utf8')) as MissionFile;
  const store = new LedgerStore(join(dir, 'mission.sqlite'));
  const journal = await openMissionTaskJournal(join(dir, 'task.omega-journal.sqlite'));
  let killed = false;
  const die = (): void => {
    if (!killed) { killed = true; process.kill(process.pid, 'SIGKILL'); }
  };
  const source = explorationSource({ store, missionId: pins.id, baselineSha: scannerBaselineSha, origin: 'simulated',
    planner: EXPLORE_PLANNER, approval: null, oracles: [], evidenceMode: 'fixture',
    onAdjudicated: () => { if (kill === 'after-adjudication') die(); },
    runPair: async (instance: PropertyInstance, seeds) => {
      const key = semanticKey(instance)!;
      appendFileSync(join(dir, 'pairs.log'), `start ${key}\n`);
      const first = runSimulatedBlackBoxExperiment(instance.spec, { targetSha: scannerBaselineSha, seed: seeds[0], runIndex: 0 });
      if (kill === 'during-run') die();
      const second = runSimulatedBlackBoxExperiment(instance.spec, { targetSha: scannerBaselineSha, seed: seeds[1], runIndex: 1 });
      appendFileSync(join(dir, 'pairs.log'), `done ${key}\n`);
      return [first, second] as const;
    } });
  const result = await runScheduledMissionWorkflow(store, pins, config, { origin: 'simulated', tasks: [],
    resources: () => ({ activeExperimentContainers: 0, activeRepairWorkers: 0, missionStorageBytes: 1024,
      freeDiskBytes: DEFAULT_RESOURCE_LIMITS.minFreeDiskBytes + 1024 }), taskJournal: journal,
    exploration: { refill: n => {
      const tasks = source.refill(n);
      if (kill === 'after-plan' && tasks.length > 0) die();
      return tasks;
    } }, boundaryProbe: (boundary, operationId) => {
      if (kill === 'after-step' && boundary === 'after-step' && operationId.startsWith('explore-')) die();
    } });
  journal.close();
  store.close();
  return result;
}

export function pairLog(dir: string): { started: string[]; done: string[] } {
  const lines = existsSync(join(dir, 'pairs.log')) ? readFileSync(join(dir, 'pairs.log'), 'utf8').split('\n').filter(Boolean) : [];
  return { started: lines.filter(line => line.startsWith('start ')).map(line => line.slice(6)),
    done: lines.filter(line => line.startsWith('done ')).map(line => line.slice(5)) };
}
