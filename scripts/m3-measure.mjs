#!/usr/bin/env node
// Offline measurement of deterministic exploration on the production Docker runner (P0-B).
//
// Builds the pinned baseline image locally (no network inside containers, no model call, no scanner,
// no publication), plans property instances with the semantic ExplorationPlanner, runs each planned
// instance twice (independent seeds) with the production black-box runner, and evaluates the runs
// against expected observations derived independently by the property oracle. It reports
// throughput, deduplication, observed coverage and resource use.
//
// Property approval for the final catalogue digest is still pending. These outcomes are therefore
// exploratory measurements, never findings: nothing here is adjudicated, counted as a defect or
// used to authorize a repair.
//
// Usage: npm run build && node scripts/m3-measure.mjs --workspace <repo> --instances N
//          [--concurrency 1|2] [--seed S] [--exhaust-after K] [--out file.json]
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const dist = resolve(import.meta.dirname, '..', 'dist', 'src');
const { buildBaselineImage } = await import(`${dist}/adapters/baseline-image.js`);
const { scannerBaselineSha } = await import(`${dist}/contracts/baseline-pins.js`);
const { runBlackBoxInDocker } = await import(`${dist}/local/production-m3-runner.js`);
const { ExplorationPlanner } = await import(`${dist}/m3/exploration-planner.js`);
const { INSTANCE_PROPERTY_IDS } = await import(`${dist}/m3/property-generator.js`);
const { deriveExpectedObservations } = await import(`${dist}/m3/property-oracle.js`);
const { evaluateDerivedChecks } = await import(`${dist}/m3/property-adjudication.js`);
const { experimentFeatures } = await import(`${dist}/m3/interaction.js`);

function args(argv) {
  const out = new Map();
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i]?.startsWith('--') || argv[i + 1] === undefined) throw new Error(`invalid argument ${argv[i]}`);
    out.set(argv[i].slice(2), argv[i + 1]);
  }
  return out;
}
const a = args(process.argv.slice(2));
const workspace = resolve(a.get('workspace') ?? '.');
const instances = Number(a.get('instances') ?? '20');
const concurrency = Number(a.get('concurrency') ?? '1');
const seed = Number(a.get('seed') ?? '1');
const exhaustAfter = Number(a.get('exhaust-after') ?? '2000');
if (!Number.isSafeInteger(instances) || instances < 1 || ![1, 2].includes(concurrency)) throw new Error('invalid limits');

const dockerDf = () => execFileSync('docker', ['system', 'df', '--format', '{{json .}}'], { encoding: 'utf8' })
  .trim().split('\n').map(line => JSON.parse(line));
const ms = () => Number(process.hrtime.bigint() / 1_000_000n);

const before = { df: dockerDf(), rss: process.memoryUsage().rss };
const buildStart = ms();
const image = await buildBaselineImage(workspace, undefined, undefined, scannerBaselineSha);
const buildMs = ms() - buildStart;
console.error(`image ${image.imageId} built in ${buildMs} ms`);

const results = [];
let resultBytes = 0;
let peakRss = process.memoryUsage().rss;
const features = new Map();
try {
  const planner = new ExplorationPlanner({ propertyIds: INSTANCE_PROPERTY_IDS, seed, exhaustAfter });
  const planStart = ms();
  const planned = [...planner.next(instances)];
  const planMs = ms() - planStart;
  const records = planner.drainRecords();
  const queue = [...planned];
  const runStart = ms();
  const worker = async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      const started = ms();
      const runs = [];
      for (const runSeed of [seed * 1000 + item.record.turn * 2, seed * 1000 + item.record.turn * 2 + 1]) {
        runs.push(await runBlackBoxInDocker({ imageId: image.imageId, targetSha: scannerBaselineSha, spec: item.instance.spec, seed: runSeed }));
      }
      const derived = deriveExpectedObservations(item.propertyId, item.instance.spec, item.instance.opIndex);
      const target = item.instance.spec.operations[item.instance.opIndex];
      const outcome = derived === null ? 'not-derivable'
        : runs.some(r => r.status !== 'pass') ? `run-status=${runs.map(r => r.status).join(',')}`
          : runs.map(r => evaluateDerivedChecks(derived, item.instance.opIndex, target.model, r).status).join(',');
      resultBytes += runs.reduce((n, r) => n + Buffer.byteLength(JSON.stringify(r)), 0);
      for (const f of experimentFeatures(item.instance.spec)) features.set(f, (features.get(f) ?? 0) + 1);
      results.push({ turn: item.record.turn, propertyId: item.propertyId, semanticKey: item.semanticKey, outcome, ms: ms() - started });
      peakRss = Math.max(peakRss, process.memoryUsage().rss);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  const runMs = ms() - runStart;
  const summary = planner.summary();
  const outcomes = {};
  for (const r of results) outcomes[r.outcome] = (outcomes[r.outcome] ?? 0) + 1;
  const perInstance = results.map(r => r.ms).sort((x, y) => x - y);
  const report = {
    kind: 'arima-m3-exploration-measurement', evidenceClass: 'offline-local-measurement (exploratory; not findings)',
    targetSha: scannerBaselineSha, imageId: image.imageId, buildMs, concurrency, seed, exhaustAfter,
    planner: { digest: summary.plannerDigest, turns: summary.turns, planned: summary.planned, planMs,
      generationAttempts: Object.values(summary.byProperty).reduce((n, p) => n + p.attempts, 0),
      exhaustionRecords: records.filter(r => r.kind === 'exhausted').length },
    executed: { instances: results.length, runs: results.length * 2, wallMs: runMs,
      instancesPerMinute: Number((results.length / (runMs / 60_000)).toFixed(2)),
      perInstanceMs: { p50: perInstance[Math.floor(perInstance.length / 2)], max: perInstance.at(-1) } },
    outcomes, coveredFeatures: Object.fromEntries([...features].sort()),
    resources: { peakNodeRssMiB: Math.round(peakRss / 2 ** 20), resultJsonBytesPerInstance: Math.round(resultBytes / results.length),
      dockerBefore: before.df, dockerAfter: dockerDf() },
    results,
  };
  const text = JSON.stringify(report, null, 2);
  if (a.has('out')) writeFileSync(a.get('out'), text, { mode: 0o600 });
  const { results: _omit, ...brief } = report;
  console.log(JSON.stringify(brief, null, 2));
} finally {
  await image.cleanup();
}
