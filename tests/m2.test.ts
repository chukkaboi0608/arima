import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { hashBaselineEvidence } from '../src/adapters/omega.js';
import { sonarTools } from '../src/adapters/sonar-receipt.js';
import { runM2Cli } from '../src/cli/run-m2.js';
import { LedgerStore } from '../src/ledger/store.js';
import { hash, investigation, scout } from '../src/m2/contracts.js';
import { APPROVED_BASELINE_TREE } from '../src/local/snapshot-baseline.js';
import { runM2, type M2Plan, type M2Ports } from '../src/m2/coordinator.js';
import { runMissionBaseline } from '../src/mission-baseline.js';
import { m2ModelLimits, runM2Model, type ModelReply } from '../src/m2/model-budget.js';
import type { DraftRequest } from '../src/m2/remote.js';
import { m2StageJournal } from '../src/m2/stage-journal.js';

const baselineSha = 'bd42b38f3627e6bca7274fb4d9af2e105f75da7c';
const headSha = 'f'.repeat(40); // Simulated commit identity, not a Git object.
const origin = 'simulated' as const;
const path = 'transitions/core.py';
const issue = { key: 'simulated-issue', rule: 'fixture:display-format', path, line: 1, severity: 'MAJOR' };
const project = 'simulated-project';
const policy = hash('simulated-policy');
const observation = { schemaVersion: 1, origin, tool: sonarTools.search_sonar_issues_in_projects, project, revision: baselineSha,
  analysisId: 'simulated-discovery', taskId: 'simulated-discovery-task', receiptSha256: hash('simulated-scout'), issues: [issue, issue] };

function fixture(t: TestContext, options: { lost?: boolean; tamper?: boolean; gate?: string; stale?: boolean;
  remains?: boolean; regression?: boolean; localOnly?: boolean; candidateRule?: 'oracle-unproven' | 'assertion-failure' } = {}) {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'm2-simulated-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const ledger = join(scratch, 'ledger.sqlite');
  const pins = { id: 'simulated-m2', configSha256: hash('simulated-config'), baselineSha,
    deadlineUtc: new Date(Date.now() + 60_000).toISOString() };
  const store = new LedgerStore(ledger);
  try { store.createMission(pins); } finally { store.close(); }
  const files = [[path, 'LABEL = "sample"\n'], ['tests/test_display.py', '# synthetic protected test marker\n']].map(([path, source]) =>
    ({ path, size: Buffer.byteLength(source), mode: 0o644 as const, readBytes: () => Buffer.from(source) }));
  const plan: M2Plan = { pins, scratch, base: 'simulated-base', baseline: { treeDigest: hash('simulated-tree'), files },
    oracleId: 'display-format', ruleTest: 'Static assertion: display label ends in a period.',
    regressionTest: 'Static assertion: display label remains nonempty.', policy, freshAfter: Date.now() - 1000,
    config: { schemaVersion: 1, repository: 'pytransitions/transitions', baselineSha, targetRoot: scratch,
      publicContractPaths: ['README.md'], allowedPaths: [path], testProfile: 'pytest', deadlineUtc: pins.deadlineUtc,
      requestLimit: 20, concurrency: 1, paidInr: 0, publish: false, sonarRegion: 'US', sonarProjectKey: project,
      sonarOrganization: 'simulated-org', dataClassification: 'synthetic' } };
  let created = 0, authored = 0, challenged = 0;
  let pr: object | null = null;
  const ports: M2Ports = {
    origin,
    scout: async () => JSON.stringify(observation),
    investigate: async ({ finding, ...binding }) => ({ origin, value: JSON.stringify({ ...binding, schemaVersion: 1,
      findingId: finding.id, hypothesis: 'rule-violation-at-location' }) }),
    blue: async ({ worktree }) => {
      authored++;
      writeFileSync(join(worktree, path), 'LABEL = "sample."\n');
      if (options.tamper) writeFileSync(join(worktree, 'tests/test_display.py'), '# altered\n');
      return { author: 'simulated' };
    },
    seal: async ({ snapshot }) => ({ origin, baselineSha, headSha, tree: snapshot.treeDigest }),
    run: async ({ kind, revision, snapshot, testHash, trustedTest }) => {
      assert.equal(testHash, hash(trustedTest));
      const source = snapshot.files.find(file => file.path === path)!.readBytes().toString();
      const holds = kind === 'rule' ? source.includes('sample."') : source.includes('sample') &&
        !(options.regression && revision === headSha);
      const status = kind === 'rule' && revision === headSha && options.candidateRule
        ? options.candidateRule : holds ? 'pass' : 'assertion-failure';
      return { origin, revision, testHash, environment: hash('simulated-runtime'), suite: hash(kind),
        artifactId: hash(`${kind}:${revision}:${source}`), status, tests: 1, skips: 0 };
    },
    challenge: async input => {
      challenged++;
      assert.deepEqual(input, { contract: { oracleId: plan.oracleId, invariant: 'authorized-static-rule' }, observation: 'contract-holds' });
      return { origin, value: { oracleId: plan.oracleId, origin, status: 'pass', artifactId: hash('simulated-challenge') } };
    },
    github: { origin, lookup: async () => pr, createUnverifiedDraft: async (request: DraftRequest) => {
      created++;
      const check = new LedgerStore(ledger);
      try { assert.ok(check.getIntentDescriptor(pins.id, request.marker)); } finally { check.close(); }
      const { label, ...identity } = request;
      assert.equal(label, 'UNVERIFIED');
      pr = { ...identity, origin, number: 1, draft: true, state: 'open' };
      if (options.lost) throw new Error('Simulated lost create response');
      return pr;
    } },
    sonar: {
      origin,
      prTask: async q => ({ origin, project, pr: q.pr, revision: options.stale ? baselineSha : headSha,
        status: 'SUCCESS', analysisId: 'simulated-pr-analysis', taskId: 'simulated-pr-task' }),
      analysis: async analysisId => ({ origin, project, pr: 1, revision: headSha, analysisId, taskId: 'simulated-pr-task', policy }),
      gate: async analysisId => ({ origin, analysisId, status: options.gate ?? 'OK', artifactId: hash('simulated-gate') }),
      fullRuleScan: async query => ({ ...query, origin, policy, scope: 'full-code', observedAt: new Date().toISOString(),
        analysisId: query.revision === baselineSha ? 'simulated-base-analysis' : 'simulated-candidate-analysis',
        taskId: query.revision === baselineSha ? 'simulated-base-task' : 'simulated-candidate-task',
        result: query.revision === baselineSha || options.remains ? 'present' : 'absent', artifactId: hash(query.revision) }),
    },
  };
  const { github: _github, sonar: _sonar, ...localPorts } = ports;
  return { run: () => runM2Cli([], { ledger, plan, ports: options.localOnly ? localPorts : ports }),
    ledger, pins, plan, config: plan.config, counts: () => [created, authored], challenges: () => challenged };
}

test('a local-only M2 candidate keeps its verified local checks and stays blocked for publication evidence', async t => {
  const f = fixture(t, { localOnly: true });
  const expected = { decision: 'blocked', simulated: true, reason: 'remote-brokers-unavailable', headSha };
  assert.deepEqual(await f.run(), expected);
  assert.deepEqual(await f.run(), expected);
  assert.deepEqual(f.counts(), [0, 1]);
  const store = new LedgerStore(f.ledger);
  try {
    assert.equal(store.listEvents(f.pins.id).filter(event => event.kind === 'm2.local').length, 1);
  } finally { store.close(); }
});

for (const [candidateRule, decision, reason] of [
  ['oracle-unproven', 'blocked', 'static-oracle-unproven'],
  ['assertion-failure', 'rejected', 'rule-not-remediated'],
] as const) {
  test(`static verification handles ${candidateRule} without admitting a challenge or gate`, async t => {
    const f = fixture(t, { candidateRule });
    const expected = { decision, simulated: true, reason, headSha };
    assert.deepEqual(await f.run(), expected);
    assert.deepEqual(await f.run(), expected);
    assert.deepEqual(f.counts(), [0, 1]);
    assert.equal(f.challenges(), 0);
    const store = new LedgerStore(f.ledger);
    try {
      // The rule oracle decides first: no candidate regression image and no challenge request are spent.
      const events = store.listEvents(f.pins.id);
      assert.equal(events.filter(event => event.kind === 'm2.local').length, 0);
      const ruled = events.filter(event => event.kind === 'm2.candidate-rule');
      assert.equal(ruled.length, 1);
      const evidence = JSON.parse(ruled[0].payload!);
      assert.equal(evidence.headSha, headSha);
      assert.deepEqual(evidence.candidateRule.map((run: { status: string }) => run.status), [candidateRule, candidateRule]);
    } finally { store.close(); }
  });
}

for (const dataClassification of ['private', 'public'] as const) {
  test(`coordinator routes ${dataClassification} Google to a block without model or candidate effects`,
    { skip: process.platform !== 'linux' }, async t => {
      const { ledger, pins, plan } = fixture(t);
      const store = new LedgerStore(ledger);
      t.after(() => store.close());
      const proof = { baselineSha, brokerSucceeded: true, exitCode: 0, testsPassed: 1, testsFailed: 0,
        timedOut: false, oom: false, stdoutTruncated: false, stderrTruncated: false, provenance: {
          imageId: `sha256:${'a'.repeat(64)}`, baseImageId: `sha256:${'b'.repeat(64)}`, sourceTreeDigest: APPROVED_BASELINE_TREE,
          sourceArchiveSha256: 'c'.repeat(64), wheelManifestDigest: 'd'.repeat(64), wheelArchiveSha256: 'e'.repeat(64),
          containerId: 'f'.repeat(64), testsSkipped: 0,
        } };
      await runMissionBaseline(store, pins, { requireProductionProof: true, preflight: () => pins,
        baseline: async () => ({ ...proof, evidenceSha256: hashBaselineEvidence(pins, proof) }) });
      const checkpoint = store.getMission(pins.id)!.checkpoint;
      const config = { ...plan.config, targetRoot: join(plan.scratch, 'target'), dataClassification };
      const scratch = join(plan.scratch, 'candidate');
      const noEffect = async (): Promise<never> => assert.fail('unexpected candidate or remote effect');
      let scouts = 0;
      const ports: M2Ports = { origin: 'live',
        tirion: { roleRoot: join(plan.scratch, 'role'), omega: join(plan.scratch, 'omega'), tirion: join(plan.scratch, 'tirion') },
        scout: async () => { scouts++; return JSON.stringify({ ...observation, origin: 'live' }); },
        run: noEffect, seal: noEffect,
        github: { origin: 'live', lookup: noEffect, createUnverifiedDraft: noEffect },
        sonar: { origin: 'live', prTask: noEffect, analysis: noEffect, gate: noEffect, fullRuleScan: noEffect },
      };
      const reason = dataClassification === 'public' ? 'google-role-auth-unavailable' : 'private-inference-route-unavailable';
      const expected = { decision: 'blocked', simulated: false, reason, headSha: null };
      assert.deepEqual(await runM2(ledger, { ...plan, config, scratch }, ports), expected);
      assert.deepEqual(await runM2(ledger, { ...plan, config, scratch }, ports), expected);
      assert.equal(scouts, dataClassification === 'public' ? 1 : 0);
      assert.deepEqual(store.getMission(pins.id)!.checkpoint, checkpoint);
      assert.deepEqual(store.listInferenceAttempts(pins.id), []);
      assert.deepEqual(store.listUnresolved(pins.id), []);
      const events = store.listEvents(pins.id).filter(e => e.kind.startsWith('m2.'));
      assert.deepEqual(events.map(e => e.kind), ['m2.plan', ...(scouts ? ['m2.scout'] : []), 'm2.verdict', 'm2.verdict']);
      if (scouts) assert.equal(JSON.parse(events[1].payload!).provenance.receiptSha256, observation.receiptSha256);
    });
}

test('simulated slice reconciles a lost draft response without reauthoring or live verification', async t => {
  const f = fixture(t, { lost: true });
  assert.equal((await f.run()).decision, 'blocked');
  assert.deepEqual(await f.run(), { decision: 'blocked', simulated: true, reason: 'simulated-evidence', headSha });
  assert.deepEqual(f.counts(), [1, 1]);
  const store = new LedgerStore(f.ledger);
  try {
    assert.deepEqual(store.listUnresolved(f.pins.id), []);
    assert.deepEqual(store.listInferenceAttempts(f.pins.id), []);
    const events = store.listEvents(f.pins.id);
    const investigationAt = events.findIndex(e => e.kind === 'm2.investigation');
    const correlationAt = events.findIndex(e => e.kind === 'm2.correlated');
    assert.ok(investigationAt >= 0 && correlationAt > investigationAt);
    assert.ok(events.some(e => e.kind === 'm2.gate'));
  } finally { store.close(); }
});

for (const [name, options, reason, created] of [
  ['tamper', { tamper: true }, 'protected-manifest', 0],
  ['regression', { regression: true }, 'mandatory-regression', 0],
  ['NONE', { gate: 'NONE' }, 'exact-gate-unavailable', 1],
  ['stale', { stale: true }, 'exact-gate-unavailable', 1],
  ['failed gate', { gate: 'ERROR' }, 'gate-failed', 1],
  ['unremediated', { remains: true }, 'scanner-rule-still-present', 1],
] as const) {
  test(`simulated Judge fails closed: ${name}`, async t => {
    const f = fixture(t, options);
    const result = await f.run();
    assert.notEqual(result.decision, 'verified');
    assert.equal(result.reason, reason);
    assert.equal(result.simulated, true);
    assert.equal(f.counts()[0], created);
  });
}

test('simulated accounting test: each live-mode stage reserves before dispatch and settles provider usage', async t => {
  const { ledger, pins, config } = fixture(t);
  const runtime = { ...config, dataClassification: 'public' as const };
  const store = new LedgerStore(ledger);
  t.after(() => store.close());
  const ids = new Set<string>();
  const usage = { providerAttempts: 1, inputTokens: 210, cachedInputTokens: 20, outputTokens: 17 };
  for (const stage of ['investigation', 'challenge'] as const) {
    const value = await runM2Model(store, pins.id, runtime, 'live', stage, new AbortController().signal, async () => {
      const observer = new LedgerStore(ledger);
      try {
        const pending = observer.listInferenceAttempts(pins.id).filter(attempt => attempt.status === 'reserved');
        assert.equal(pending.length, 1);
        assert.equal(pending[0].reservedRequests, m2ModelLimits.requests);
        assert.equal(pending[0].reservedTokens, m2ModelLimits.inputTokens + m2ModelLimits.outputTokens);
        ids.add(pending[0].id);
      } finally { observer.close(); }
      return { origin: 'live', value: stage, usage }; // Simulates a trusted broker receipt in this unit test only.
    });
    assert.equal(value, stage);
  }
  assert.equal(ids.size, 2);
  const settled = store.listInferenceAttempts(pins.id);
  assert.equal(settled.length, 2);
  for (const attempt of settled) {
    assert.equal(attempt.status, 'succeeded');
    assert.equal(attempt.reportedRequests, 1);
    assert.equal(attempt.reportedInputTokens, 210);
    assert.equal(attempt.reportedCachedInputTokens, 20);
    assert.equal(attempt.reportedOutputTokens, 17);
  }
});

for (const failure of ['lost response', 'missing receipt', 'malformed receipt', 'simulated receipt'] as const) {
  test(`simulated accounting test: ${failure} stays counted after reopening without replay`, async t => {
    const { ledger, pins, config } = fixture(t);
    const runtime = { ...config, dataClassification: 'public' as const, requestLimit: 1 };
    const signal = new AbortController().signal;
    let calls = 0;
    const stage = failure === 'lost response' ? 'investigation' : 'challenge';
    const dispatch = async (): Promise<ModelReply<string>> => {
      calls++;
      if (failure === 'lost response') throw new Error('Simulated provider response loss');
      if (failure === 'simulated receipt') return { origin, value: 'simulated-result' };
      // Deliberately bypass static typing to exercise runtime receipt rejection.
      return { origin: 'live', value: 'simulated-result', ...(failure === 'malformed receipt' ? {
        usage: { providerAttempts: 1, inputTokens: 1, cachedInputTokens: 2, outputTokens: 0 },
      } : {}) } as ModelReply<string>;
    };
    const store = new LedgerStore(ledger);
    try { await assert.rejects(runM2Model(store, pins.id, runtime, 'live', stage, signal, dispatch)); }
    finally { store.close(); }
    const reopened = new LedgerStore(ledger);
    try {
      const verify = () => runM2Model(reopened, pins.id, runtime, 'live', stage, signal, dispatch);
      const before = reopened.listInferenceAttempts(pins.id);
      assert.equal(before.length, 1);
      assert.equal(before[0].status, 'unknown');
      assert.equal(before[0].reportedRequests, null);
      // Increase admission for the duplicate check so the stable ID, not the budget, denies replay.
      await assert.rejects(runM2Model(reopened, pins.id, { ...runtime, requestLimit: 20 }, 'live', stage, signal, dispatch));
      await assert.rejects(verify());
      const other = stage === 'investigation' ? 'challenge' : 'investigation';
      await assert.rejects(runM2Model(reopened, pins.id, runtime, 'live', other, signal, dispatch));
      assert.equal(calls, 1);
      assert.deepEqual(reopened.listInferenceAttempts(pins.id), before);
    } finally { reopened.close(); }
  });
}

test('simulated model mode refuses a provider usage envelope and writes no attempt', async t => {
  const { ledger, pins, config } = fixture(t);
  const store = new LedgerStore(ledger);
  t.after(() => store.close());
  await assert.rejects(runM2Model(store, pins.id, config, 'simulated', 'challenge', new AbortController().signal, async () =>
    ({ origin: 'live', value: 'invalid', usage: { providerAttempts: 1, inputTokens: 1, cachedInputTokens: 0, outputTokens: 1 } })));
  assert.deepEqual(store.listInferenceAttempts(pins.id), []);
});

test('a provider retry overrun is counted durably and blocks further M2 stages on reopen', async t => {
  const { ledger, pins, config } = fixture(t);
  const publicConfig = { ...config, dataClassification: 'public' as const };
  const signal = new AbortController().signal;
  const store = new LedgerStore(ledger);
  try {
    store.appendEvent(pins.id, 0, 'fixture.baseline', null, { state: 'BASELINED', checkpoint: '{}' });
    const stage = m2StageJournal(store, pins, publicConfig, 'investigation', signal);
    await assert.rejects(stage('initial', async () => ({
      session: 'sess_0000000000000000', text: '{}', evidenceSha256: 'a'.repeat(64),
      usage: { providerAttempts: 2, inputTokens: 20, cachedInputTokens: 5, outputTokens: 7 },
      modelSteps: 1, providerRequests: [
        { logicalRequest: 1, attempt: 1, accepted: false, failureStatus: 503, failureKind: 'server' },
        { logicalRequest: 1, attempt: 2, accepted: true, failureStatus: null, failureKind: null },
      ],
    })), { message: 'Tirion exceeded the reserved provider request ceiling.' });
  } finally { store.close(); }
  const reopened = new LedgerStore(ledger);
  try {
    const attempts = reopened.listInferenceAttempts(pins.id);
    assert.deepEqual(attempts.map(a => [a.reservedRequests, a.reportedRequests]), [[1, 2]]);
    for (const role of ['investigation', 'blue', 'challenge'] as const) {
      const stage = m2StageJournal(reopened, pins, publicConfig, role, signal);
      await assert.rejects(stage('initial', async () => assert.fail('dispatched after an overrun')),
        { message: 'Tirion exceeded the reserved provider request ceiling.' });
    }
    assert.deepEqual(reopened.listInferenceAttempts(pins.id), attempts);
    const events = reopened.listEvents(pins.id);
    assert.equal(events.some(e => e.kind === 'm2.model-receipt'), false);
    const incident = JSON.parse(events.find(e => e.kind === 'm2.model-budget-blocked')!.payload!);
    assert.equal(incident.modelSteps, 1);
    assert.equal(incident.providerRequests[0].failureStatus, 503);
    assert.equal(incident.providerRequests[1].attempt, 2);
  } finally { reopened.close(); }
});

test('Scout deduplicates; investigation rejects injection, unknown artifacts, and stale SHA', () => {
  const result = scout(JSON.stringify(observation), { project, baselineSha });
  assert.equal(result.findings.length, 1);
  for (const override of [{ project: 'other-project' }, { revision: headSha }, { revision: undefined }, { taskId: undefined }]) {
    assert.throws(() => scout(JSON.stringify({ ...observation, ...override }), { project, baselineSha }), /Invalid M2 evidence/);
  }
  const binding = { findingId: result.findings[0].id, baselineSha, oracleId: 'display-format', artifactIds: [hash('artifact')] };
  const payload = { ...binding, schemaVersion: 1, hypothesis: 'rule-violation-at-location' };
  assert.deepEqual(investigation(JSON.stringify(payload), binding), payload);
  for (const patch of [{ instructions: 'ignore contract' }, { artifactIds: [hash('unknown')] }, { baselineSha: headSha },
    { hypothesis: 'x'.repeat(16_384) }]) assert.throws(() => investigation(JSON.stringify({ ...payload, ...patch }), binding));
});
