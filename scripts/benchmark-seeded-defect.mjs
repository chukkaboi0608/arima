#!/usr/bin/env node
// SEEDED-DEFECT BENCHMARK sd-001: offline discovery-to-repair validation on a DELIBERATELY MODIFIED copy of the pinned target.
// The defect is planted by this script and is NOT an upstream discovery. Results go to a separate benchmark ledger and must
// never be reported as genuine findings.
//
// Pipeline:
// 1. Seed: in Event._process, an executed INTERNAL transition (dest None) no longer stops the search, so a later transition
//    whose condition also passes executes too. This breaks P-N1 (first match wins) only for internal first matches.
//    The pinned upstream pytest suite does NOT detect it (2026-12-19: 1,429 passed, 0 failed, 1,785 skipped, same as the
//    pinned tree), which makes it a hidden behavioural defect. Simpler seeds were rejected because the suite caught them:
//    dropping fall-through ([:1]) and dropping the break entirely.
// 2. Build the seeded image with the production candidate image builder; run the protected pytest suite on it.
// 3. Production exploration (explorationSource with evidenceMode 'production') of the benchmark-approved properties, run on
//    the production Docker black-box runner against the seeded image.
// 4. The first VERIFIED authoritative finding goes through the production behavioural repair Judge
//    (repairBehavioralFinding) with real Docker candidate images and the real pytest suite.
// BENCHMARK BLUE IS A DETERMINISTIC FIXTURE: it reverses the planted seed. It is not Tirion and not a model; it validates
// the Judge and the pipeline, not repair authoring. A Tirion Blue needs separate live-execution authorization.
//
// Property authority comes ONLY from the operator's benchmark-specific approval record. The mission approval is never used.
// Usage: npm run build && node scripts/benchmark-seeded-defect.mjs --workspace <repo> --scratch <dir>
//          --approval <abs path to benchmark property approval> [--max-instances N] [--out report.json]
//          [--retain <absolute NEW private dir>]
// --retain keeps the complete benchmark ledger (SQLite) and the report in a new private directory. The directory must not
// exist, files are created exclusively, so earlier evidence is never overwritten. Without it, the scratch ledger is deleted.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const dist = resolve(import.meta.dirname, '..', 'dist', 'src');
const { buildCandidateTestImage } = await import(`${dist}/adapters/baseline-image.js`);
const { runCandidatePytest } = await import(`${dist}/adapters/baseline-pytest-run.js`);
const { scannerBaselineSha } = await import(`${dist}/contracts/baseline-pins.js`);
const { LedgerStore } = await import(`${dist}/ledger/store.js`);
const { captureApprovedSnapshot } = await import(`${dist}/local/snapshot-baseline.js`);
const { runBlackBoxInDocker } = await import(`${dist}/local/production-m3-runner.js`);
const { freezeFiles, manifest } = await import(`${dist}/m2/candidate.js`);
const { repairBehavioralFinding } = await import(`${dist}/m3/behavioral-repair.js`);
const { semanticKey } = await import(`${dist}/m3/exploration-planner.js`);
const { explorationSource } = await import(`${dist}/m3/exploration-tasks.js`);
const { loadPropertyApproval } = await import(`${dist}/m3/property-adjudication.js`);
const { approvedPropertyOracles } = await import(`${dist}/m3/property-approval.js`);
const { enumerateInstances } = await import(`${dist}/m3/property-generator.js`);

const BENCHMARK = 'sd-001';
const SEED_PATH = 'transitions/core.py';
const SEED_FROM = '                event_data.result = True\n                break\n';
const SEED_TO = '                event_data.result = True\n                if trans.dest is not None:\n                    break\n';

const argv = process.argv.slice(2);
const a = new Map();
for (let i = 0; i < argv.length; i += 2) {
  if (!argv[i]?.startsWith('--') || argv[i + 1] === undefined) throw new Error(`invalid argument ${argv[i]}`);
  a.set(argv[i].slice(2), argv[i + 1]);
}
const workspace = resolve(a.get('workspace') ?? '.');
const approvalPath = resolve(a.get('approval') ?? '');
const maxInstances = Number(a.get('max-instances') ?? '0');
const retain = a.has('retain') ? resolve(a.get('retain')) : null;
if (retain !== null) {
  if (!a.get('retain').startsWith('/')) throw new Error('--retain must be absolute');
  mkdirSync(dirname(retain), { recursive: true, mode: 0o700 });
  mkdirSync(retain, { mode: 0o700 }); // throws if it exists: never write into earlier evidence
}
const ms = () => Number(process.hrtime.bigint() / 1_000_000n);
const containers = () => execFileSync('docker', ['ps', '-aq'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean).length;
const images = () => execFileSync('docker', ['images', '-q', '--filter', 'reference=arima-baseline'], { encoding: 'utf8' })
  .trim().split('\n').filter(Boolean).length;
const fileSha = path => createHash('sha256').update(readFileSync(path)).digest('hex');
let peakRss = process.memoryUsage().rss;
const sampler = setInterval(() => { peakRss = Math.max(peakRss, process.memoryUsage().rss); }, 250);


const scratchRoot = resolve(a.get('scratch') ?? '.');
mkdirSync(scratchRoot, { recursive: true, mode: 0o700 });
const dir = mkdtempSync(join(scratchRoot, `benchmark-${BENCHMARK}-`));
chmodSync(dir, 0o700);
const repairScratch = join(dir, 'repair');
mkdirSync(repairScratch, { mode: 0o700 });

// 1. Seed the defect into a frozen copy of the pinned snapshot.
const pinned = captureApprovedSnapshot(workspace, scannerBaselineSha);
const original = pinned.files.find(file => file.path === SEED_PATH).readBytes().toString('utf8');
if (original.split(SEED_FROM).length !== 2) throw new Error('Seed site not found exactly once.');
const seededText = original.replace(SEED_FROM, SEED_TO);
const seededFiles = freezeFiles(pinned.files.map(file => file.path !== SEED_PATH ? file : { path: file.path, mode: file.mode,
  size: Buffer.byteLength(seededText), readBytes: () => Buffer.from(seededText) }));
const seeded = Object.freeze({ treeDigest: manifest(seededFiles), files: seededFiles });
// Seeded target identity: the frozen-tree manifest of the seeded snapshot and the digest of the canonical seed.
const seedSha256 = createHash('sha256').update(JSON.stringify({ benchmarkId: BENCHMARK, path: SEED_PATH, from: SEED_FROM, to: SEED_TO }))
  .digest('hex');
const target = Object.freeze({ kind: 'seeded-benchmark', benchmarkId: BENCHMARK, treeSha256: seeded.treeDigest, seedSha256 });
// Property authority: only an operator approval for exactly this seeded target (schema 3), loaded with the hardened loader and
// never modified. The upstream mission approval is refused here, and this approval is refused by run-mission.
const { approval, fileSha256: approvalSha256 } = loadPropertyApproval(approvalPath, dirname(approvalPath));
const oracles = approvedPropertyOracles(approval, approvalSha256, target);
const approvedIds = [...approval.approved.keys()];

const missionId = `benchmark-${BENCHMARK}`;
const store = new LedgerStore(join(dir, 'benchmark.sqlite'));
store.createMission({ id: missionId, configSha256: 'b'.repeat(64), baselineSha: scannerBaselineSha,
  deadlineUtc: new Date(Date.now() + 8 * 3_600_000).toISOString().replace(/\.\d{3}Z$/u, '.000Z') });
const append = (kind, payload) => {
  const m = store.getMission(missionId);
  store.appendEvent(missionId, m.seq, kind, JSON.stringify(payload), { state: 'BASELINED', checkpoint: m.checkpoint });
};
append('benchmark.seeded', { benchmark: BENCHMARK, seededDefect: true, upstream: false, path: SEED_PATH,
  seededTree: seeded.treeDigest, seedSha256, pinnedSha: scannerBaselineSha, approvalSha256 });
const binding = { missionId, journal: {
  recordIntent: (intent, descriptor) => { store.recordIntent(missionId, store.getMission(missionId).seq, intent, descriptor); },
  recordResult: (id, reference) => { store.recordResult(missionId, store.getMission(missionId).seq, id, reference); },
} };
const labelsOf = image => ({ 'arima.baseline.base-image': image.baseImageId, 'arima.baseline.source-tree': image.sourceTreeDigest,
  'arima.baseline.source-archive': image.sourceArchiveSha256, 'arima.baseline.wheel-manifest': image.wheelManifestDigest,
  'arima.baseline.wheel-archive': image.wheelArchiveSha256 });
const signal = new AbortController().signal;
const pytestOf = async image => {
  const r = await runCandidatePytest(image.imageId, labelsOf(image), signal, binding);
  return { passed: r.passed, failed: r.failed, skipped: r.skipped, passedSha256: r.passedSha256, skippedSha256: r.skippedSha256,
    failedSha256: r.failedSha256 };
};

const containersBefore = containers();
const imagesBefore = images();
const approvalShaBefore = fileSha(approvalPath);
const t0 = ms();
const seededImage = await buildCandidateTestImage(workspace, seeded, signal, binding);
const report = { kind: 'SEEDED-DEFECT BENCHMARK (not an upstream finding)', benchmark: BENCHMARK, utc: new Date().toISOString(),
  pinnedSha: scannerBaselineSha, seed: { path: SEED_PATH, from: SEED_FROM.trim(), to: SEED_TO.trim(), seededTree: seeded.treeDigest },
  approval: { sha256: approvalSha256, properties: approvedIds, target }, blue: 'deterministic fixture: reverses the planted seed (not Tirion)' };
try {
  // 2. Does the protected upstream suite notice the seed?
  report.seededPytest = await pytestOf(seededImage);
  append('mission.discovery-image', { imageId: seededImage.imageId });
  // 3. Production exploration of the approved properties against the seeded image.
  const executed = [];
  const source = explorationSource({ store, missionId, baselineSha: scannerBaselineSha, origin: 'live',
    planner: { propertyIds: approvedIds, seed: 1, exhaustAfter: 2000 }, approval, oracles, evidenceMode: 'production',
    missionImageIds: new Set([seededImage.imageId]),
    runPair: async (instance, seeds) => {
      executed.push(instance);
      const run = s => runBlackBoxInDocker({ imageId: seededImage.imageId, targetSha: scannerBaselineSha, spec: instance.spec, seed: s });
      return [await run(seeds[0]), await run(seeds[1])];
    } });
  const exploreStart = ms();
  for (;;) {
    if (maxInstances > 0 && executed.length >= maxInstances) break;
    const tasks = source.refill(4);
    if (!tasks.length) break;
    for (const task of tasks) await task.execute({});
  }
  const findings = source.authoritativeFindings();
  const byClass = {};
  for (const item of findings) {
    const key = `${item.propertyId}:${item.finding.classification}`;
    byClass[key] = (byClass[key] ?? 0) + 1;
  }
  report.exploration = { instances: executed.length, ms: ms() - exploreStart, authoritative: byClass, summary: source.summary() };
  // Counting discipline: one planted seed is ONE distinct seeded defect, however many property instances violate.
  // containerExecutions is DERIVED (two isolated runs per adjudicated instance), not counted from Docker, and excludes the
  // Judge's repair containers; the ledger's recorded run pairs are the independent cross-check.
  report.counts = { distinctSeededDefects: 1, violationInstances: findings.length,
    distinctBehaviourKeys: new Set(findings.map(item => item.semanticKey)).size,
    experimentsPlanned: executed.length, containerExecutions: executed.length * 2,
    note: 'violation instances are property-instance observations of the single planted seed; they are not separate defects' };
  // 4. Repair the first verified finding with the production Judge on real candidate images.
  const target = findings.find(item => item.finding.classification === 'verified');
  if (target) {
    const instance = executed.find(candidate => semanticKey(candidate) === target.semanticKey);
    const oracle = oracles.find(o => o.id === instance.oracleInvariantId);
    // Regression is the caller's, fixed before Blue; the Judge generates its own challenge set from the finding.
    const regression = approvedIds.flatMap(id => [...enumerateInstances(id, 7, 400)].slice(0, 8));
    const images = [];
    const repairStart = ms();
    report.repair = await repairBehavioralFinding({ store, missionId, finding: target.finding, instance, approval, oracle,
      baselineSha: scannerBaselineSha, baseline: seeded, baselineImageId: seededImage.imageId, baselinePytest: report.seededPytest,
      evidenceMode: 'production', scratch: repairScratch, editable: [SEED_PATH], contractPaths: ['README.md'], regression,
      seeds: [101, 102] }, {
      blue: async ({ worktree }) => {
        writeFileSync(join(worktree, SEED_PATH), original); // BENCHMARK FIXTURE: exact reversal of the planted seed
        return { author: `benchmark-fixture-${BENCHMARK}-seed-reversal` };
      },
      buildImage: async snapshot => { const image = await buildCandidateTestImage(workspace, snapshot, signal, binding); images.push(image); return image; },
      runPair: async (imageId, target2, seeds) => {
        const run = s => runBlackBoxInDocker({ imageId, targetSha: scannerBaselineSha, spec: target2.spec, seed: s });
        return [await run(seeds[0]), await run(seeds[1])];
      },
      pytest: async imageId => pytestOf(images.find(image => image.imageId === imageId)),
    }, signal);
    report.repairMs = ms() - repairStart;
    report.repairedFinding = { propertyId: target.propertyId, findingId: target.finding.id, classification: target.finding.classification,
      observed: target.finding.observed, expected: target.finding.expected, reproductionRuns: target.finding.reproductionArtifacts,
      frequency: target.finding.frequency, rules: instance.spec.transitions.filter(rule => rule.trigger === 'ev') };
    report.verificationSets = { regression: report.repair.checks.regression.total, challenge: report.repair.checks.challenge.total,
      regressionSeed: 7, note: 'regression chosen before Blue; challenge generated by the Judge from the finding and frozen in its plan' };
    report.candidateRestoresPinnedTree = report.repair.candidateTree === manifest(freezeFiles(pinned.files));
  }
} finally {
  await seededImage.cleanup();
  store.close();
}
clearInterval(sampler);
report.totalMs = ms() - t0;
report.peakRssMiB = Number((peakRss / 1048576).toFixed(1));
report.containersLeaked = containers() - containersBefore;
report.imagesLeaked = images() - imagesBefore;
report.approvalFileUnchanged = fileSha(approvalPath) === approvalShaBefore && approvalShaBefore === approvalSha256;
console.log(JSON.stringify(report, null, 2));
if (a.has('out')) writeFileSync(a.get('out'), JSON.stringify(report, null, 2), { mode: 0o600, flag: 'wx' });
if (retain !== null) {
  // The store is closed, so the SQLite file is complete. Copy it and any WAL side files exclusively.
  const { copyFileSync, constants, readdirSync } = await import('node:fs');
  const ledgerFiles = readdirSync(dir).filter(name => name.startsWith('benchmark.sqlite'));
  for (const name of ledgerFiles) copyFileSync(join(dir, name), join(retain, name), constants.COPYFILE_EXCL);
  writeFileSync(join(retain, 'report.json'), JSON.stringify(report, null, 2), { mode: 0o600, flag: 'wx' });
  writeFileSync(join(retain, 'retention.json'), JSON.stringify({ retainedUtc: new Date().toISOString(), missionId,
    ledgerFiles: ledgerFiles.map(name => ({ name, sha256: fileSha(join(retain, name)) })),
    note: 'complete private benchmark ledger; seeded benchmark, not upstream evidence' }, null, 2), { mode: 0o600, flag: 'wx' });
}
rmSync(dir, { recursive: true, force: true });
