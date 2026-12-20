#!/usr/bin/env node
// SEEDED-DEFECT BENCHMARK sd-001, LIVE REPAIR. The defect is planted (a deliberately modified copy of the pinned target); it
// is NOT an upstream discovery. One existing verified finding from the retained SD-001 ledger is repaired by the runtime
// Tirion Blue (tool-free; it receives only the finding, property statement, reproduction and seeded source) and judged by the
// independent behavioural repair Judge. No remote action of any kind: no push, branch, PR or Sonar call. The remote gate is
// out of scope, so the best possible local outcome is the Judge's 'remote-gate-not-run'.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, rmSync, statfsSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const d = p => import(join(root, 'dist/src', p));
const { buildCandidateTestImage } = await d('adapters/baseline-image.js');
const { runCandidatePytest } = await d('adapters/baseline-pytest-run.js');
const { scannerBaselineSha } = await d('contracts/baseline-pins.js');
const { LedgerStore } = await d('ledger/store.js');
const { captureApprovedSnapshot } = await d('local/snapshot-baseline.js');
const { runBlackBoxInDocker } = await d('local/production-m3-runner.js');
const { execBaselineDocker } = await d('adapters/baseline-docker-exec.js');
const { freezeFiles, manifest } = await d('m2/candidate.js');
const { productionRepairBlue } = await d('local/production-repair-blue.js');
const { accountedBlackBoxDocker, containerUsage, recordDockerTime, reconcileRepairMission, requireContainerBudget } = await d('local/benchmark-repair.js');
const { repairSource } = await d('m3/repair-tasks.js');
const { enumerateInstances } = await d('m3/property-generator.js');
const { loadPropertyApproval } = await d('m3/property-adjudication.js');
const { approvedPropertyOracles } = await d('m3/property-approval.js');
const { preflightDiscoveryTirion } = await d('local/production-discovery-tirion.js');
const { runScheduledMissionWorkflow } = await d('adapters/omega.js');
const { baselineRepairMission, finishRepairMission } = await d('m3/repair-mission-lifecycle.js');
const { openMissionTaskJournal } = await d('adapters/omega-durable.js');
const { devAccounting, runtimeSettlement } = await import(join(root, 'scripts/tirion-dev.mjs'));

const BENCHMARK = 'sd-001', SEED_PATH = 'transitions/core.py';
const SEED_FROM = '                event_data.result = True\n                break\n';
const SEED_TO = '                event_data.result = True\n                if trans.dest is not None:\n                    break\n';
const argv = process.argv.slice(2), args = new Map();
for (let i = 0; i < argv.length; i += 2) {
  if (!argv[i]?.startsWith('--') || argv[i + 1] === undefined || args.has(argv[i].slice(2))) { console.error('invalid arguments'); process.exit(2); }
  args.set(argv[i].slice(2), argv[i + 1]);
}
const required = ['workspace','approval','source-ledger','finding','out','mission-id','authorization','max-containers','max-docker-ms','max-wall-ms'];
const allowed = new Set([...required, 'resume', 'check-only']);
if (required.some(k => !args.has(k)) || [...args.keys()].some(k => !allowed.has(k)) || args.has('resume') && args.get('resume') !== 'true' || args.has('check-only') && (args.get('check-only') !== 'true' || args.has('resume'))) {
  console.error('usage: node scripts/benchmark-repair.mjs --workspace <repo> --approval <abs> --source-ledger <abs> --finding <id> --out <abs dir> --mission-id <id> --authorization <id> --max-containers <n> --max-docker-ms <n> --max-wall-ms <n> [--resume]'); process.exit(2);
}
const absolute = k => args.get(k).startsWith('/');
const out = resolve(args.get('out')), resume = args.has('resume');
const limits = { maxContainers: Number(args.get('max-containers')), maxDockerMs: Number(args.get('max-docker-ms')) };
const maxWallMs = Number(args.get('max-wall-ms'));
if (['workspace','approval','source-ledger','out'].some(k => !absolute(k)) ||
    !Number.isInteger(limits.maxContainers) || limits.maxContainers < 1 || limits.maxContainers > 120 ||
    !Number.isInteger(limits.maxDockerMs) || limits.maxDockerMs < 1 || limits.maxDockerMs > 600000 ||
    !Number.isInteger(maxWallMs) || maxWallMs < 1 || maxWallMs > 1800000) { console.error('invalid paths or limits'); process.exit(2); }
if (resume ? !existsSync(out) : existsSync(out)) { console.error('output directory does not match resume mode'); process.exit(2); }
if (!resume) mkdirSync(out, { mode: 0o700 });
const shaFile = p => createHash('sha256').update(readFileSync(p)).digest('hex');
const sha = text => createHash('sha256').update(text).digest('hex');
const writePrivate = (name, text) => writeFileSync(join(out, name), text, { mode: 0o600, flag: 'wx' });
const append = (store, id, kind, payload) => { const m = store.getMission(id); store.appendEvent(id, m.seq, kind, JSON.stringify(payload), { state: m.state, checkpoint: m.checkpoint }); };
const workspace = resolve(args.get('workspace')), approvalPath = resolve(args.get('approval')), sourcePath = resolve(args.get('source-ledger'));
const DEV_HOME = '/home/bharathchukka/.local/share/arima/tirion/dev-role';
const inst = { tirion: '/home/bharathchukka/.local/bin/tirion', home: DEV_HOME, configSet: 'arima_dev_chatgpt', providerProfile: 'chatgpt', receiptProvider: 'openai_codex', model: 'gpt-6-luna', scratch: join(out, 'blue-scratch'), timeoutSeconds: 600 };
const config = { kind: 'sd-001-live-repair', benchmark: BENCHMARK, findingId: args.get('finding'), sourceLedgerSha256: shaFile(sourcePath), seededTree: null, seedSha256: null, approvalSha256: shaFile(approvalPath), limits: { maxContainers: limits.maxContainers, maxDockerMs: limits.maxDockerMs, maxWallMs }, runtimeRequests: 6, requestsPerBlueCall: 1, provider: 'chatgpt', model: inst.model, authorization: args.get('authorization'), regression: { seed: 7, poolPerProperty: 8, size: 8, selection: 'round-robin subset of the earlier SD-001 regression set (the approved plan: 8 instances); the full 24-instance set needs about 84 containers' } };
const retention = JSON.parse(readFileSync(join(dirname(sourcePath), 'retention.json'), 'utf8'));
if (retention.ledgerFiles?.[0]?.sha256 !== config.sourceLedgerSha256) throw new Error('source ledger is not the retained ledger');
const copyPath = join(out, 'source-ledger-copy.sqlite');
if (resume) { if (shaFile(copyPath) !== config.sourceLedgerSha256) throw new Error('source ledger copy changed'); }
else {
  copyFileSync(sourcePath, copyPath, 0); // exclusive evidence directory makes this a one-time copy
  const wal = `${sourcePath}-wal`;
  if (existsSync(wal) && readFileSync(wal).length) copyFileSync(wal, `${copyPath}-wal`, 0);
}
const { approval, fileSha256: approvalSha256 } = loadPropertyApproval(approvalPath, dirname(approvalPath));
const pinned = captureApprovedSnapshot(workspace, scannerBaselineSha);
const original = pinned.files.find(file => file.path === SEED_PATH).readBytes().toString('utf8');
if (original.split(SEED_FROM).length !== 2) throw new Error('seed site not found exactly once');
const seededText = original.replace(SEED_FROM, SEED_TO);
const seededFiles = freezeFiles(pinned.files.map(file => file.path !== SEED_PATH ? file : { path: file.path, mode: file.mode, size: Buffer.byteLength(seededText), readBytes: () => Buffer.from(seededText) }));
const seeded = Object.freeze({ treeDigest: manifest(seededFiles), files: seededFiles });
const seedSha256 = sha(JSON.stringify({ benchmarkId: BENCHMARK, path: SEED_PATH, from: SEED_FROM, to: SEED_TO }));
config.seededTree = seeded.treeDigest; config.seedSha256 = seedSha256;
// The configuration is hashed only once every field is known (seeded tree and seed digest included).
const configSha256 = sha(JSON.stringify(config));
if (resume) {
  const saved = JSON.parse(readFileSync(join(out, 'config.json'), 'utf8'));
  if (saved.configSha256 !== configSha256) { console.error('configuration differs'); process.exit(2); }
} else writePrivate('config.json', JSON.stringify({ config, configSha256 }));
const target = Object.freeze({ kind: 'seeded-benchmark', benchmarkId: BENCHMARK, treeSha256: seeded.treeDigest, seedSha256 });
const oracles = approvedPropertyOracles(approval, approvalSha256, target), approvedIds = [...approval.approved.keys()];
const source = new LedgerStore(copyPath);
const seedEvent = source.listEventsOfKinds('benchmark-sd-001', ['benchmark.seeded'])[0];
const seedPayload = JSON.parse(seedEvent?.payload ?? '{}');
if (seedPayload.seededTree !== seeded.treeDigest || seedPayload.seedSha256 !== seedSha256 || seedPayload.approvalSha256 !== approvalSha256) throw new Error('seed evidence does not match retained ledger');
const { hydrateRecordedFinding } = await d('local/benchmark-repair.js');
const confirmed = hydrateRecordedFinding(source, 'benchmark-sd-001', args.get('finding'), { propertyIds: approvedIds, seed: 1, exhaustAfter: 2000 });
if (!oracles.some(o => o.id === confirmed.instance.oracleInvariantId)) throw new Error('approved oracle missing');
if (!existsSync(inst.scratch)) mkdirSync(inst.scratch, { mode: 0o700 });
const preflight = preflightDiscoveryTirion(inst, 'oauth');
// --check-only true: verify evidence, seed, finding, oracle and the Tirion preflight (no model request), then stop before any
// reservation, mission ledger, container or provider call.
if (args.get('check-only') === 'true') {
  console.log(JSON.stringify({ checkOnly: true, findingId: confirmed.finding.id, propertyId: confirmed.propertyId,
    instanceSignature: confirmed.instance.signature, seededTree: seeded.treeDigest, seedSha256, approvalSha256, configSha256,
    regressionInstances: 8, preflight }));
  source.close();
  process.exit(0);
}
const LEDGER = join(DEV_HOME, 'dev-ledger.jsonl'), LOCK = join(DEV_HOME, 'dev-lane.lock'), runId = `runtime-sd001-repair-${args.get('mission-id')}`;
let records = existsSync(LEDGER) ? readFileSync(LEDGER, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
if (!records.some(r => r.event === 'reserved' && r.id === runId)) {
  const day = new Date().toISOString().slice(0,10), accounting = devAccounting(records, day, 'chatgpt');
  if (accounting.providerLimitReported || accounting.charged + 6 > 750) throw new Error('development lane daily cap unavailable');
  let lock; try { lock = openSync(LOCK, 'wx', 0o600); } catch { throw new Error('development lane lock held'); }
  try {
    writeSync(lock, runId); fsyncSync(lock);
    // Re-read under the lock: the reservation is appended only while the lane lock is held.
    records = existsSync(LEDGER) ? readFileSync(LEDGER, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
    const again = devAccounting(records, day, 'chatgpt');
    if (again.providerLimitReported || again.charged + 6 > 750) throw new Error('development lane daily cap unavailable');
    const fd = openSync(LEDGER, 'a', 0o600);
    try { writeSync(fd, `${JSON.stringify({ event:'reserved', id:runId, day, provider:'chatgpt', model:inst.model, reserved:6, complex:false, label:'runtime-sd001-repair', kind:'runtime-behavioural-repair', authorization:args.get('authorization'), utc:new Date().toISOString() })}\n`); fsyncSync(fd); } finally { closeSync(fd); }
  } finally { closeSync(lock); rmSync(LOCK); }
}
const ledgerPath = join(out, 'ledger.sqlite'), store = new LedgerStore(ledgerPath), missionId = args.get('mission-id');
let mission = store.getMission(missionId), journal;
if (!mission) {
  store.createMission({ id:missionId, configSha256, baselineSha:scannerBaselineSha, deadlineUtc:new Date(Date.now()+maxWallMs+600000).toISOString().replace(/\.\d{3}Z$/u,'.000Z') });
  append(store, missionId, 'benchmark.seeded', { benchmark:BENCHMARK, seededDefect:true, upstream:false, classification:'planted-behavioural-defect', path:SEED_PATH, seededTree:seeded.treeDigest, seedSha256, pinnedSha:scannerBaselineSha, approvalSha256 });
  append(store, missionId, 'repair-mission.configured', config);
} else if (mission.configSha256 !== configSha256) throw new Error('mission configuration differs');
mission = store.getMission(missionId);
const terminal = ['COMPLETED','PARTIAL','FAILED','STOPPED'];
if (terminal.includes(mission.state)) {
  const old = store.listEventsOfKinds(missionId, ['repair-mission.stopped']).at(-1);
  console.log(JSON.stringify({ missionId, terminalState:mission.state, decision:old ? JSON.parse(old.payload).verdict?.decision ?? null : null, reason:old ? JSON.parse(old.payload).verdict?.reason ?? null : null, ...containerUsage(store,missionId), inferenceAttempts:store.listInferenceAttempts(missionId) }));
  process.exit(0);
}
const journalPath = join(out,'ledger.omega-journal.sqlite');
if (store.listEventsOfKinds(missionId,['mission.task-attempt']).length && !existsSync(journalPath)) throw new Error('Omega task journal missing');
journal = await openMissionTaskJournal(journalPath); chmodSync(journalPath,0o600);
const binding = { missionId, journal:{ recordIntent:(intent,descriptor)=>store.recordIntent(missionId,store.getMission(missionId).seq,intent,descriptor), recordResult:(id,reference)=>store.recordResult(missionId,store.getMission(missionId).seq,id,reference) } };
const labelsOf = image => ({ 'arima.baseline.base-image':image.baseImageId, 'arima.baseline.source-tree':image.sourceTreeDigest, 'arima.baseline.source-archive':image.sourceArchiveSha256, 'arima.baseline.wheel-manifest':image.wheelManifestDigest, 'arima.baseline.wheel-archive':image.wheelArchiveSha256 });
const firstEvent = store.listEventsOfKinds(missionId, ['benchmark.seeded'])[0];
const deadlineUtc = new Date(Date.parse(firstEvent.timestampUtc) + maxWallMs).toISOString();
const controller = new AbortController(), timer = setTimeout(() => controller.abort(), Math.max(0,Date.parse(deadlineUtc)-Date.now())); timer.unref?.();
// The wall-clock cap is enforced by the abort timer above. The scheduler withholds its 15-minute finalization reserve
// from its own deadline, which is meant for overnight missions; with the cap as that deadline no 15-minute repair task
// could ever be admitted. Its planning deadline is therefore the cap plus that reserve, so a task is admitted only when
// its estimate fits in the time left before the hard cap.
const schedulerDeadlineUtc = new Date(Date.parse(deadlineUtc) + 15 * 60_000).toISOString();
const abort = () => controller.abort(); process.once('SIGINT',abort); process.once('SIGTERM',abort);
let seededImage, seededLabels, baselinePytest, failure = null, finalSummary;
const dockerText = capture => capture?.bytes ? capture.bytes.toString('utf8') : '';
const small = { timeoutMs: 15000, stdoutLimitBytes: 64 * 1024, stderrLimitBytes: 4096 };
try {
  const imageEvent = store.listEventsOfKinds(missionId,['repair-mission.seeded-image']).at(-1);
  // Resume: reconcile everything a crashed process owned BEFORE anything new is dispatched. Nothing is refunded.
  if (resume) {
    const keep = new Set(imageEvent ? JSON.parse(imageEvent.payload).operationIds : []);
    const summary=await reconcileRepairMission(store,missionId,{ removeContainer:async name=>{ const r=await execBaselineDocker('rm',['--force',name],small); if(r.ok)return 'removed'; if(/No such (object|container)/u.test(dockerText(r.stderr)))return 'absent'; throw new Error('container reconciliation failed'); }, keepOperationIds:keep });
    append(store,missionId,'repair-mission.reconciled',summary);
  }
  if (imageEvent) {
    const p=JSON.parse(imageEvent.payload); seededImage={ imageId:p.imageId }; seededLabels=p.labels;
    // Read-only inspection (the restricted baseline Docker wrapper allows only owned-tag removal for images).
    const labels=JSON.parse(execFileSync('/usr/bin/docker',['image','inspect','--format','{{json .Config.Labels}}',p.imageId],{ encoding:'utf8', stdio:['ignore','pipe','pipe'], timeout:15000 }).trim());
    for (const [k,v] of Object.entries(p.labels)) if (labels?.[k] !== v) throw new Error('seeded image labels differ');
  } else {
    requireContainerBudget(store,missionId,limits,1); const start=Date.now(); seededImage=await buildCandidateTestImage(workspace,seeded,controller.signal,binding);
    seededLabels=labelsOf(seededImage);
    recordDockerTime(store,missionId,'image-build',Date.now()-start); append(store,missionId,'repair-mission.seeded-image',{ imageId:seededImage.imageId, labels:seededLabels, operationIds:store.listUnresolved(missionId,'',100).filter(o=>o.kind==='baseline.image').map(o=>o.id) });
  }
  const pytestEvent=store.listEventsOfKinds(missionId,['repair-mission.seeded-pytest']).at(-1);
  if (pytestEvent) baselinePytest=JSON.parse(pytestEvent.payload);
  else { requireContainerBudget(store,missionId,limits,1); const start=Date.now(); const r=await runCandidatePytest(seededImage.imageId,seededLabels,controller.signal,binding); recordDockerTime(store,missionId,'pytest',Date.now()-start); baselinePytest={ passed:r.passed,failed:r.failed,skipped:r.skipped,passedSha256:r.passedSha256,skippedSha256:r.skippedSha256,failedSha256:r.failedSha256 }; append(store,missionId,'repair-mission.seeded-pytest',baselinePytest); }
  if (!existsSync(join(out,'repair-scratch'))) mkdirSync(join(out,'repair-scratch'),{mode:0o700});
  // The earlier SD-001 regression pool (seed 7, 8 per property), minus the reproduction, taken round-robin across the
  // approved properties until the approved size of 8: chosen before Blue runs and never shown to Blue.
  const pools=approvedIds.map(id=>[...enumerateInstances(id,7,400)].slice(0,8).filter(i=>i.signature!==confirmed.instance.signature));
  const regression=[]; for (let k=0; regression.length<8 && k<8; k++) for (const pool of pools) if (regression.length<8 && pool[k]) regression.push(pool[k]);
  const images=new Map();
  baselineRepairMission(store,missionId);
  const tasks=repairSource({ store,missionId,approval,oracles,evidenceMode:'production',confirmed:()=>[{...confirmed}],context:async()=>({ ports:{
    durableBlue:{ author:'tirion-runtime-blue',maxRequests:1,maxOutputTokens:16384,limits:{requestsPerMinute:6,tokensPerMinute:2000000,requestsPerDay:6},invoke:productionRepairBlue(inst,raw=>writePrivate(`raw-blue-receipt-${Date.now()}.json`,raw)) },
    buildImage:async(snapshot,s)=>{ requireContainerBudget(store,missionId,limits,1); const t=Date.now(),im=await buildCandidateTestImage(workspace,snapshot,s,binding); recordDockerTime(store,missionId,'image-build',Date.now()-t); images.set(im.imageId,im); return im; },
    runPair:async(imageId,target2,seeds,s)=>{ const docker=accountedBlackBoxDocker(store,missionId,limits,execBaselineDocker); const run=seed=>runBlackBoxInDocker({imageId,targetSha:scannerBaselineSha,spec:target2.spec,seed,signal:s,docker}); return [await run(seeds[0]),await run(seeds[1])]; },
    pytest:async(imageId,s)=>{ requireContainerBudget(store,missionId,limits,1); const t=Date.now(),r=await runCandidatePytest(imageId,labelsOf(images.get(imageId)),s,binding); recordDockerTime(store,missionId,'pytest',Date.now()-t); return {passed:r.passed,failed:r.failed,skipped:r.skipped,passedSha256:r.passedSha256,skippedSha256:r.skippedSha256,failedSha256:r.failedSha256}; }
  },baselineSha:scannerBaselineSha,baseline:seeded,baselineImageId:seededImage.imageId,baselinePytest,approval,scratch:join(out,'repair-scratch'),editable:[SEED_PATH],contractPaths:['README.md'],regression,seeds:[101,102]}) });
  // Omega admits only deterministic discovery tasks through exploration refill; behavioural repair is offered after
  // exploration (the run-mission stage order). There is no exploration in this mission, so it closes at once.
  const scheduled=await runScheduledMissionWorkflow(store,{id:missionId,configSha256:mission.configSha256,baselineSha:mission.baselineSha,deadlineUtc:mission.deadlineUtc},{requestLimit:6,deadlineUtc:schedulerDeadlineUtc,dataClassification:'private'},{origin:'live',tasks:[],taskJournal:journal,signal:controller.signal,exploration:{refill:()=>[],afterExploration:()=>tasks.refill(4)},resources:()=>{ const disk=statfsSync(out); const bytes=['ledger.sqlite','ledger.sqlite-wal','ledger.omega-journal.sqlite'].reduce((n,f)=>{ try { return n+statSync(join(out,f)).size; } catch { return n; } },0); return {activeExperimentContainers:0,activeRepairWorkers:0,missionStorageBytes:bytes,freeDiskBytes:Number(disk.bavail)*Number(disk.bsize)}; }});
  void scheduled;
  finishRepairMission(store,missionId);
} catch(e) { failure=e; }
finally {
  clearTimeout(timer); process.removeListener('SIGINT',abort); process.removeListener('SIGTERM',abort);
  mission=store.getMission(missionId); const verdict=store.listEventsOfKinds(missionId,['m3.repair-verdict']).at(-1); const payload={terminalState:mission.state,verdict:verdict?JSON.parse(verdict.payload):null,usage:containerUsage(store,missionId),inference:store.listInferenceAttempts(missionId)};
  append(store,missionId,'repair-mission.stopped',payload);
  if (!failure && terminal.includes(payload.terminalState)) {
    // A held lane lock leaves the run outstanding (charged its whole reservation); a later resume settles it.
    let lock; try { lock = openSync(LOCK, 'wx', 0o600); } catch { failure = new Error('development lane lock held: the runtime reservation stays outstanding'); }
    if (lock !== undefined) try {
      writeSync(lock, runId); fsyncSync(lock);
      const records = existsSync(LEDGER) ? readFileSync(LEDGER, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
      const frozen = store.listEventsOfKinds(missionId, ['m3.repair-candidate-frozen']).at(-1);
      const settlement = runtimeSettlement(records, runId, { attempts: payload.inference, outcome: payload.verdict?.reason ?? null,
        sessionId: frozen ? JSON.parse(frozen.payload).sessionId : null, utc: new Date().toISOString() });
      if (settlement !== null) { const fd = openSync(LEDGER, 'a', 0o600); try { writeSync(fd, `${JSON.stringify(settlement)}\n`); fsyncSync(fd); } finally { closeSync(fd); } }
    } finally { closeSync(lock); rmSync(LOCK); }
  }
  if (!failure && terminal.includes(payload.terminalState) && seededImage) {
    // Owned-resource cleanup: the seeded image lifetime is resolved only by a verified removal.
    // The seeded image is removed through its owned lifetime (exact owned tag), which records the operation result.
    const ids=JSON.parse(store.listEventsOfKinds(missionId,['repair-mission.seeded-image']).at(-1).payload).operationIds;
    const final=await reconcileRepairMission(store,missionId,{ removeContainer:async()=>'absent', keepOperationIds:new Set() });
    const removed=ids.every(id=>final.operations.some(o=>o.id===id && o.result==='removed'));
    append(store,missionId,'repair-mission.seeded-image-removed',{ imageId:seededImage.imageId, removed, operations:final.operations });
  }
  finalSummary={ missionId,terminalState:store.getMission(missionId).state,decision:payload.verdict?.decision??null,reason:payload.verdict?.reason??null,containers:payload.usage.containers,dockerMs:payload.usage.dockerMs,inferenceAttempts:payload.inference };
  try { await journal.close(); } catch {}
  store.close(); source.close();
}
if (failure) { console.error(failure.message ?? String(failure)); process.exitCode=3; }
else {
  writePrivate('summary.json',JSON.stringify(finalSummary)); console.log(JSON.stringify(finalSummary));
}
