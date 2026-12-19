#!/usr/bin/env node
// Offline measurement of the PRODUCTION scheduler path for deterministic exploration (P0-B).
//
// Unlike scripts/m3-measure.mjs, which drives the runner directly, this script drives the real mission path:
// - runScheduledMissionWorkflow;
// - the durable Omega task journal (one step per instance);
// - the ledger-backed ExplorationPlanner refill;
// - adjudication;
// - the production black-box Docker runner on a locally built, pinned baseline image.
// The mission ledger and journal are throwaway files in a scratch directory. No model or provider is called, no
// scanner runs, nothing is published, and there is no repair stage: the only tasks are exploration tasks.
//
// The catalogue is not operator-approved, so every adjudication is an ambiguity: these are measurements, never findings.
//
// Usage: npm run build && node scripts/m3-measure-scheduler.mjs --workspace <repo> --scratch <dir>
//          [--seed S] [--max-instances N] [--out file.json]
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const dist = resolve(import.meta.dirname, '..', 'dist', 'src');
const { buildBaselineImage } = await import(`${dist}/adapters/baseline-image.js`);
const { baselinePins, scannerBaselineSha } = await import(`${dist}/contracts/baseline-pins.js`);
const { runBlackBoxInDocker } = await import(`${dist}/local/production-m3-runner.js`);
const { runScheduledMissionWorkflow } = await import(`${dist}/adapters/omega.js`);
const { openMissionTaskJournal } = await import(`${dist}/adapters/omega-durable.js`);
const { LedgerStore, eventsOfKinds } = await import(`${dist}/ledger/store.js`);
const { explorationSource } = await import(`${dist}/m3/exploration-tasks.js`);
const { INSTANCE_PROPERTY_IDS } = await import(`${dist}/m3/property-generator.js`);
const { DEFAULT_RESOURCE_LIMITS } = await import(`${dist}/m4/scheduler.js`);

const argv = process.argv.slice(2);
const a = new Map();
for (let i = 0; i < argv.length; i += 2) {
  if (!argv[i]?.startsWith('--') || argv[i + 1] === undefined) throw new Error(`invalid argument ${argv[i]}`);
  a.set(argv[i].slice(2), argv[i + 1]);
}
const workspace = resolve(a.get('workspace') ?? '.');
const scratchRoot = resolve(a.get('scratch') ?? '.');
const seed = Number(a.get('seed') ?? '1');
const maxInstances = Number(a.get('max-instances') ?? '0'); // 0: run to saturation
const ms = () => Number(process.hrtime.bigint() / 1_000_000n);
const containers = () => execFileSync('docker', ['ps', '-aq'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean).length;

mkdirSync(scratchRoot, { recursive: true, mode: 0o700 });
const dir = mkdtempSync(join(scratchRoot, 'measure-scheduler-'));
const ledgerPath = join(dir, 'mission.sqlite');
const journalPath = join(dir, 'mission.omega-journal.sqlite');
const deadlineUtc = new Date(Date.now() + 8 * 3_600_000).toISOString().replace(/\.\d{3}Z$/u, '.000Z');
const config = { schemaVersion: 1, repository: baselinePins[scannerBaselineSha].repository, baselineSha: scannerBaselineSha,
  targetRoot: join(dir, 'target'), publicContractPaths: ['README.md'], allowedPaths: ['transitions/core.py'], testProfile: 'pytest',
  deadlineUtc, requestLimit: 1, concurrency: 1, paidInr: 0, publish: false, sonarRegion: 'US',
  sonarProjectKey: baselinePins[scannerBaselineSha].sonar.project, sonarOrganization: baselinePins[scannerBaselineSha].sonar.organization,
  dataClassification: 'public' };
const pins = { id: 'measure-scheduler-001', configSha256: createHash('sha256').update(JSON.stringify(config)).digest('hex'),
  baselineSha: scannerBaselineSha, deadlineUtc };

const containersBefore = containers();
const buildStart = ms();
const image = await buildBaselineImage(workspace, undefined, undefined, scannerBaselineSha);
const buildMs = ms() - buildStart;
process.on('exit', () => { try { execFileSync('docker', ['rmi', '-f', image.imageId], { stdio: 'ignore' }); } catch { /* removed */ } });
const store = new LedgerStore(ledgerPath);
store.createMission(pins);
store.appendEvent(pins.id, store.getMission(pins.id).seq, 'measure.baselined', '{}', { state: 'BASELINED', checkpoint: null });
store.appendEvent(pins.id, store.getMission(pins.id).seq, 'mission.discovery-image', JSON.stringify({ imageId: image.imageId }),
  { state: 'BASELINED', checkpoint: null });
const journal = await openMissionTaskJournal(journalPath);
let peakRss = process.memoryUsage().rss;
const sampler = setInterval(() => { peakRss = Math.max(peakRss, process.memoryUsage().rss); }, 250);
let started = 0;
const source = explorationSource({ store, missionId: pins.id, baselineSha: scannerBaselineSha, origin: 'live',
  planner: { propertyIds: INSTANCE_PROPERTY_IDS, seed, exhaustAfter: 2000 }, approval: null, oracles: [], evidenceMode: 'production',
  runPair: async (instance, seeds, signal) => {
    started++;
    if (started % 50 === 0) console.error(`${started} instances started`);
    const run = s => runBlackBoxInDocker({ imageId: image.imageId, targetSha: scannerBaselineSha, spec: instance.spec, seed: s,
      ...(signal ? { signal } : {}) });
    return [await run(seeds[0]), await run(seeds[1])];
  } });
const stop = new AbortController();
const missionStart = ms();
let result;
try {
  result = await runScheduledMissionWorkflow(store, pins, config, { origin: 'live', tasks: [], taskJournal: journal,
    signal: stop.signal,
    exploration: { refill: n => {
      if (maxInstances > 0 && started >= maxInstances) { stop.abort(); return []; }
      return source.refill(n);
    } },
    resources: () => ({ activeExperimentContainers: 0, activeRepairWorkers: 0,
      missionStorageBytes: statSync(ledgerPath).size, freeDiskBytes: DEFAULT_RESOURCE_LIMITS.minFreeDiskBytes + 1 }) });
} finally {
  clearInterval(sampler);
}
const missionMs = ms() - missionStart;
const kinds = new Map();
for (const event of eventsOfKinds(store, pins.id, ['m3.property-adjudicated'])) {
  const p = JSON.parse(event.payload);
  kinds.set(p.exploratory, (kinds.get(p.exploratory) ?? 0) + 1);
}
const summary = source.summary();
journal.close();
store.close(); // closing checkpoints the SQLite WAL, so the sizes below are durable data, not preallocated log
const sizes = Object.fromEntries([['ledger', ledgerPath], ['journal', journalPath]].map(([k, p]) => {
  let total = 0;
  for (const suffix of ['', '-wal', '-shm']) { try { total += statSync(p + suffix).size; } catch { /* absent */ } }
  return [k, total];
}));
const eventsPerInstance = (() => {
  const check = new LedgerStore(ledgerPath);
  try {
    let n = 0;
    for (let after = 0; ;) { const page = check.listEvents(pins.id, after, 100); if (!page.length) break; n += page.length; after = page.at(-1).seq; }
    return Number((n / Math.max(1, summary.adjudicated)).toFixed(2));
  } finally { check.close(); }
})();
await image.cleanup();
const report = {
  kind: 'offline production-scheduler measurement (not a mission, not findings)', utc: new Date().toISOString(),
  baselineSha: scannerBaselineSha, imageBuildMs: buildMs, seed, terminalState: result?.terminalState,
  planned: summary.planned, adjudicated: summary.adjudicated,
  saturated: Object.entries(summary.byProperty).filter(([, v]) => v.exhausted).map(([k]) => k),
  byProperty: Object.fromEntries(Object.entries(summary.byProperty).map(([k, v]) => [k, v.planned])),
  exploratoryOutcomes: Object.fromEntries(kinds), missionMs,
  instancesPerMinute: Number((summary.adjudicated / (missionMs / 60_000)).toFixed(2)),
  peakRssMiB: Number((peakRss / 1048576).toFixed(1)), storageBytes: sizes,
  storageBytesPerInstance: Math.round((sizes.ledger + sizes.journal) / Math.max(1, summary.adjudicated)),
  ledgerEventsPerInstance: eventsPerInstance,
  containersLeaked: containers() - containersBefore,
};
console.log(JSON.stringify(report, null, 2));
if (a.has('out')) writeFileSync(a.get('out'), JSON.stringify(report, null, 2), { mode: 0o600 });
rmSync(dir, { recursive: true, force: true });
