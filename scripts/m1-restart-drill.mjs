// Local Docker drill. Run from a clean, built ARIMA clone.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [mode, config, approval, evidence, workerMission] = process.argv.slice(2);
assert(['interrupt', 'recover', 'resume', 'worker'].includes(mode));
assert([config, approval, evidence].every(isAbsolute));
const workspace = process.cwd();
const modulePath = relative => pathToFileURL(join(workspace, relative)).href;
const { runProductionBaseline } = await import(modulePath('dist/src/local/production-baseline.js'));
const { LedgerStore } = await import(modulePath('dist/src/ledger/store.js'));
const ledger = join(evidence, 'restart.sqlite');
const interruptionFile = join(evidence, 'interruption.json');
const recoveryFile = join(evidence, 'recovery.json');
const resumeFile = join(evidence, 'resume.json');
const childEnv = { PATH: '/usr/bin:/bin', HOME: '/nonexistent', LC_ALL: 'C' };
const write = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
const run = (missionId, signal, resumeFromPreflight = false) => runProductionBaseline(workspace, config, approval, ledger,
  missionId, signal, undefined, 'effective-inference-v1', resumeFromPreflight);

function inspect(kind, ref) {
  const result = spawnSync('/usr/bin/docker', ['--host=unix:///var/run/docker.sock', 'inspect',
    '--type=' + kind, '--format={{json .}}', ref],
  { env: childEnv, encoding: 'utf8', timeout: 5000, maxBuffer: 256 * 1024 });
  if (result.status === 0 && !result.error && !result.signal) return JSON.parse(result.stdout);
  if (result.status === 1 && !result.error && !result.signal && !result.stdout.trim() &&
      /^Error(?::| response from daemon:) No such (?:object|container|image): /u.test(result.stderr)) return;
  throw new Error('Independent inspection of the exact owned resource failed.');
}

function observeIntent(missionId) {
  if (!existsSync(ledger)) return;
  const db = new DatabaseSync(ledger, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='events'").get()) return;
    for (const row of db.prepare("SELECT payload FROM events WHERE missionId=? AND kind='operation-intent' ORDER BY seq").all(missionId)) {
      const { descriptor } = JSON.parse(row.payload);
      if (descriptor?.kind === 'pytest' && /^[a-f0-9]{32}$/u.test(descriptor.owner)) {
        const name = 'arima-baseline-pytest-' + descriptor.owner;
        const live = inspect('container', name);
        if (live?.State?.Running === true && live.Name === '/' + name &&
            /^[a-f0-9]{64}$/u.test(live.Id) && live.Image === descriptor.imageId &&
            live.Config.Labels['arima.baseline.pytest-owner'] === descriptor.owner) {
          return { id: live.Id, imageId: live.Image, owner: descriptor.owner };
        }
      }
    }
  } finally { db.close(); }
}

function state(missionId) {
  const store = new LedgerStore(ledger);
  const db = new DatabaseSync(ledger, { readOnly: true });
  try {
    const mission = store.getMission(missionId);
    assert.equal(mission?.state, 'PREFLIGHT');
    assert(mission.checkpoint && JSON.parse(mission.checkpoint).baselineProof === undefined);
    const counts = db.prepare('SELECT count(*) AS total, sum(resultSeq IS NULL) AS unresolved FROM operations WHERE missionId=?').get(missionId);
    const attempts = store.listInferenceAttempts(missionId);
    assert.equal(attempts.length, 0);
    return { seq: mission.seq, state: mission.state, checkpointSha256: createHash('sha256').update(mission.checkpoint).digest('hex'),
      total: counts.total, unresolved: counts.unresolved };
  } finally { db.close(); store.close(); }
}

function ledgerSnapshot(missionId) {
  const db = new DatabaseSync(ledger, { readOnly: true });
  try {
    const mission = db.prepare('SELECT state, seq FROM missions WHERE id=?').get(missionId);
    const operations = db.prepare('SELECT id, kind, requestSha256, intentSeq, resultSeq, remoteId FROM operations WHERE missionId=? ORDER BY intentSeq')
      .all(missionId).map(row => ({ ...row }));
    const inferenceAttempts = db.prepare('SELECT id, status, reservedRequests FROM inference_attempts WHERE missionId=? ORDER BY id')
      .all(missionId).map(row => ({ ...row }));
    return { state: mission.state, seq: mission.seq, operations, inferenceAttempts };
  } finally { db.close(); }
}

if (mode === 'worker') {
  assert(workerMission);
  const controller = new AbortController();
  process.once('SIGTERM', () => controller.abort());
  await run(workerMission, controller.signal);
} else if (mode === 'interrupt') {
  assert(!existsSync(ledger) && !existsSync(interruptionFile));
  const missionId = 'm1-clean-clone-' + randomBytes(6).toString('hex');
  const worker = spawn(process.execPath, [fileURLToPath(import.meta.url), 'worker', config, approval, evidence, missionId],
    { env: childEnv, cwd: workspace, stdio: ['ignore', 'ignore', 'inherit'] });
  const finished = once(worker, 'exit');
  try {
    const until = performance.now() + 100_000;
    let observed;
    while (!observed && performance.now() < until && worker.exitCode === null && worker.signalCode === null) {
      observed = observeIntent(missionId);
      if (!observed) await setTimeout(100);
    }
    assert(observed && worker.pid);
    assert(worker.kill('SIGKILL'));
    assert.deepEqual(await finished, [null, 'SIGKILL']);
    const checkpoint = state(missionId);
    assert.equal(checkpoint.unresolved, 2);
    const result = { missionId, signal: 'SIGKILL', workerPid: worker.pid, observed, checkpoint };
    write(interruptionFile, result);
    console.log(JSON.stringify(result));
  } finally {
    if (worker.exitCode === null && worker.signalCode === null) {
      worker.kill('SIGTERM');
      await finished;
    }
  }
} else if (mode === 'resume') {
  // Same mission and ledger: continue the reconciled PREFLIGHT checkpoint to BASELINED, then
  // prove a further restart dispatches nothing.
  const { missionId } = JSON.parse(readFileSync(interruptionFile, 'utf8'));
  assert(existsSync(recoveryFile));
  const before = ledgerSnapshot(missionId);
  assert.equal(before.state, 'PREFLIGHT');
  assert(before.operations.every(op => op.resultSeq !== null));
  const resumed = await run(missionId, undefined, true);
  assert.equal(resumed.state, 'BASELINED');
  const after = ledgerSnapshot(missionId);
  assert.equal(after.state, 'BASELINED');
  for (const op of before.operations) assert.deepEqual(after.operations.find(o => o.id === op.id), op);
  assert(after.operations.every(op => op.resultSeq !== null));
  assert.equal(new Set(after.operations.map(op => op.id)).size, after.operations.length);
  assert.deepEqual(after.inferenceAttempts, before.inferenceAttempts);
  await assert.rejects(run(missionId, undefined, true), /fresh mission/u);
  assert.deepEqual(ledgerSnapshot(missionId), after);
  for (const op of after.operations) {
    if (op.kind === 'baseline.pytest') assert.equal(inspect('container', op.remoteId), undefined);
    if (op.kind === 'baseline.image') assert.equal(inspect('image', op.remoteId), undefined);
  }
  const result = { missionId, before: { seq: before.seq, operations: before.operations.length },
    after: { seq: after.seq, operations: after.operations.length, state: after.state },
    testsPassed: resumed.proof.testsPassed, testsFailed: resumed.proof.testsFailed, testsSkipped: resumed.testsSkipped,
    evidenceSha256: resumed.proof.evidenceSha256, inferenceAttempts: after.inferenceAttempts.length };
  if (!existsSync(resumeFile)) write(resumeFile, result);
  console.log(JSON.stringify(result));
} else {
  const interruption = JSON.parse(readFileSync(interruptionFile, 'utf8'));
  const { missionId, observed } = interruption;
  assert.match(missionId, /^m1-clean-clone-[a-f0-9]{12}$/u);
  const before = state(missionId);
  assert.equal(before.checkpointSha256, interruption.checkpoint.checkpointSha256);
  const recovered = await run(missionId);
  assert.equal(recovered.outcome, 'reconciled');
  assert.deepEqual(recovered.unresolvedOperationIds, []);
  assert.equal(inspect('container', observed.id), undefined);
  assert.equal(inspect('image', observed.imageId), undefined);
  const after = state(missionId);
  assert.equal(after.checkpointSha256, before.checkpointSha256);
  assert.equal(after.total, before.total);
  assert.equal(after.unresolved, 0);
  assert.equal(after.seq, before.seq + before.unresolved);
  if (!existsSync(recoveryFile)) write(recoveryFile, { missionId, before, after, recovered });
  console.log(JSON.stringify({ missionId, before, after, recovered }));
}
