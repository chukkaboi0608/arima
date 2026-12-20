import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ScheduledMissionTask } from '../src/adapters/omega.js';
import { LedgerStore } from '../src/ledger/store.js';
import { loadApprovedProfile, type ProfileApproval } from '../src/g2/approval.js';
import { g2AdaptiveSource, type G2AdaptiveLimits } from '../src/g2/omega-source.js';
import { G2BudgetError, reserveContainer, type G2Docker } from '../src/g2/sandbox.js';
import { executionProfileDigest } from '../src/g2/profile.js';
import { batch, daemon, scripted, setup, signal } from './g2-mission-fixture.js';
import { proposal } from './g2-mission-fixture.js';
import { sha } from './g2-fixture.js';

const MISSION = 'g2-approval-ceiling';
const RUN = { mode: 'normal', origin: 'simulated', omegaRunId: 'run-1', activeInvariants: [] } as const;
const LIMITS: G2AdaptiveLimits = { maxBatches: 10, maxExperimentsPerBatch: 2, maxContainers: 32, maxDockerMs: 3_600_000,
  requestsPerCall: 2, batchEstimateMs: 60_000 };
function art(n: number, marker: string) {
  const content = `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n// ${marker}\ntest('x', () => { const value = ${n}; assert.ok(value > 0); });\n`;
  return { language: 'typescript', content, sha256: sha(content) };
}
const exp = (id: string, n: number) => proposal(id, 'HOLD', { artifact: art(n, 'HOLD') });
type S = ReturnType<typeof setup>;
function open(s: S, store: LedgerStore, docker: G2Docker, limits: Partial<G2AdaptiveLimits> = {}, approval: ProfileApproval = s.approval) {
  if (!store.getMission(MISSION)) store.createMission({ id: MISSION, configSha256: 'c'.repeat(64), baselineSha: s.profile.source.commit,
    deadlineUtc: new Date(Date.now() + 3_600_000).toISOString().replace(/\.\d{3}Z$/u, 'Z') });
  return g2AdaptiveSource({ store, missionId: MISSION, profile: s.profile, approval, repoPath: s.repo, contextPaths: ['README.md', 'src/a.ts'],
    focus: 'ledger integrity', limits: { ...LIMITS, ...limits }, deps: { docker, investigator: scripted([batch(exp('exp-a', 1), exp('exp-b', 2))]).invoke,
      judge: scripted([]).invoke, signal }, deadlineMs: Date.now() + 3_600_000, reserveMs: 1000, nowMs: Date.now });
}
async function runNext(source: ReturnType<typeof g2AdaptiveSource>): Promise<ScheduledMissionTask | undefined> {
  const [task] = source.next(); if (task) await task.execute!(RUN); return task;
}
function files(s: S, rawText?: string) {
  const root = join(s.dir, 'operator'); mkdirSync(root, { mode: 0o700 });
  const profilePath = join(root, 'p.json'), approvalPath = join(root, 'a.json');
  writeFileSync(profilePath, JSON.stringify(s.raw), { mode: 0o600 });
  return { root, profilePath, approvalPath, save(value: unknown, text?: string) {
    writeFileSync(approvalPath, text ?? JSON.stringify(value), { mode: 0o600 });
  } };
}
function approval(s: S, maxContainers: unknown) {
  return { schemaVersion: 1, kind: 'arima-execution-profile-approval', profileSha256: executionProfileDigest(s.profile), approvedBy: 'operator',
    basis: 'test', approvedUtc: '2026-12-20T00:00:00Z', scope: { maxContainers, maxRequests: 8, maxExperiments: 2 } };
}
test('approved container ceiling accepts legacy and new boundaries and rejects invalid values', () => {
  const s = setup();
  try {
    const f = files(s);
    for (const n of [256, 32, 257, 1100, 2048]) {
      const value = approval(s, n); f.save(value); const loaded = loadApprovedProfile(f.profilePath, f.approvalPath, f.root);
      assert.equal(loaded.approval.scope.maxContainers, n);
    }
    for (const n of [2049, 0, -1, 1.5, '64', null]) {
      f.save(approval(s, n)); assert.throws(() => loadApprovedProfile(f.profilePath, f.approvalPath, f.root), /content/u);
    }
    f.save(approval(s, 64), JSON.stringify(approval(s, 64)).replace('"maxContainers":64', '"maxContainers":1e999'));
    assert.throws(() => loadApprovedProfile(f.profilePath, f.approvalPath, f.root), /content/u);
  } finally { s.close(); }
});
test('an existing approval retains its exact file digest', () => {
  const s = setup();
  try {
    const f = files(s); const value = approval(s, 8); value.scope.maxRequests = 8; value.scope.maxExperiments = 2;
    const bytes = JSON.stringify(value); f.save(value); const loaded = loadApprovedProfile(f.profilePath, f.approvalPath, f.root);
    assert.equal(loaded.approval.fileSha256, createHash('sha256').update(bytes).digest('hex'));
    assert.equal(loaded.approval.scope.maxContainers, 8);
  } finally { s.close(); }
});
test('adaptive source refuses limits beyond the bound approval and refuses growing limits on resume', async () => {
  const s = setup(); const store = new LedgerStore(s.ledger); const d = daemon();
  try {
    const bound = { ...s.approval, scope: { ...s.approval.scope, maxContainers: 32 } };
    assert.throws(() => open(s, store, d.docker, { maxContainers: 33 }, bound), /scope exceeded/u);
    await open(s, store, d.docker, { maxContainers: 24 }, { ...bound, scope: { ...bound.scope, maxContainers: 2048 } }).prepare();
    await assert.rejects(open(s, store, d.docker, { maxContainers: 2048 }, { ...bound, scope: { ...bound.scope, maxContainers: 2048 } }).prepare(), /configuration differs/u);
  } finally { store.close(); s.close(); }
});
test('container reservations stop exactly at the limit', async () => {
  const s = setup(); const store = new LedgerStore(s.ledger); const d = daemon();
  try {
    const source = open(s, store, d.docker, { maxContainers: 6, maxExperimentsPerBatch: 2 }); await source.prepare();
    assert.ok(await runNext(source));
    assert.equal(d.experimentStarts(), 4);
    assert.equal(store.listEventsOfKinds(MISSION, ['g2.container-reserved']).length, 6);
    assert.deepEqual(source.next(), []);
    assert.deepEqual(store.listEventsOfKinds(MISSION, ['g2.stopped']).map(e => JSON.parse(e.payload ?? '{}').reason), ['container-budget']);
    assert.throws(() => reserveContainer({ store, missionId: MISSION }, { owner: 'a'.repeat(32), imageId: 'sha256:' + '1'.repeat(64),
      argv: [], stdin: null, purpose: 'test', maxContainers: 6 }), G2BudgetError);
    await source.close();
  } finally { store.close(); s.close(); }
});
