import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { repairBehavioralFinding, type BehavioralRepairPorts, type DurableBlue } from '../src/m3/behavioral-repair.js';
import { readInvestigationSections } from '../src/report/investigation-sections.js';
import { renderInvestigationSectionsHtml } from '../src/report/investigation-html.js';
import { accountedBlackBoxDocker, reconcileRepairMission } from '../src/local/benchmark-repair.js';
import type { BlackBoxDockerExec } from '../src/local/production-m3-runner.js';
import { fixture } from './behavioral-repair-fixture.js';

const blue = (text: string | null): DurableBlue => ({ author: 'tirion-runtime-blue', maxRequests: 1, maxOutputTokens: 16_384,
  limits: { requestsPerMinute: 6, tokensPerMinute: 10_000_000, requestsPerDay: 6 },
  invoke: async () => {
    if (text === null) throw new Error('killed');
    return { outcome: 'completed', text, sessionId: 'sess_0123456789abcdef', problems: [], evidenceSha256: 'e'.repeat(64),
      usage: { providerAttempts: 1, inputTokens: 100, cachedInputTokens: 0, outputTokens: 20 } };
  } });
const FIX = JSON.stringify({ edits: [{ path: 'transitions/core.py', search: 'BUG', replace: 'FIXED' }] });
const append = (f: Awaited<ReturnType<typeof fixture>>, kind: string, payload: unknown) => {
  const { store, missionId } = f.input;
  const m = store.getMission(missionId)!;
  store.appendEvent(missionId, m.seq, kind, JSON.stringify(payload), { state: m.state, checkpoint: m.checkpoint });
};
const sections = (f: Awaited<ReturnType<typeof fixture>>) =>
  readInvestigationSections(join(f.input.scratch, '..', 'm.sqlite'), f.input.missionId, 1_000_000);

test('the Morning Verdict shows the seeded classification, runtime Blue provenance, recovery and the unverified local pass', async () => {
  const f = await fixture();
  try {
    append(f, 'benchmark.seeded', { benchmark: 'sd-001', seededDefect: true, upstream: false, seedSha256: 'f'.repeat(64) });
    append(f, 'repair-mission.configured', { benchmark: 'sd-001', limits: { maxContainers: 56, maxDockerMs: 600000, maxWallMs: 1800000 } });
    const docker = accountedBlackBoxDocker(f.input.store, f.input.missionId, { maxContainers: 56, maxDockerMs: 600000 },
      (async () => ({ ok: true })) as unknown as BlackBoxDockerExec);
    await docker('create', ['--name', `arima-m3-blackbox-${'a'.repeat(32)}`, 'img'], {} as never); // interrupted container
    append(f, 'repair-mission.reconciled', await reconcileRepairMission(f.input.store, f.input.missionId,
      { removeContainer: async () => 'removed', keepOperationIds: new Set() }));
    const { blue: _legacy, ...rest } = f.ports;
    const ports: BehavioralRepairPorts = { ...rest, durableBlue: blue(FIX) };
    const result = await repairBehavioralFinding(f.input, ports, new AbortController().signal);
    const s = sections(f);
    assert.equal(s.repairs.verdicts[0]!.authorKind, 'runtime-model');
    assert.equal(s.repairs.runtimeBlue?.length, 1);
    const entry = s.repairs.runtimeBlue![0]!;
    assert.equal(entry.frozen?.sessionId, 'sess_0123456789abcdef');
    assert.equal(entry.frozen?.candidateTree, result.candidateTree);
    assert.equal(entry.frozen?.edits, 1);
    assert.equal(s.repairs.mission?.classification, 'planted-behavioural-defect');
    assert.deepEqual(s.repairs.mission?.containers.reconciled.map(r => r.result), ['removed']);
    assert.ok(s.recoveryTimeline.some(r => r.kind === 'repair-mission.container-reconciled'));
    assert.deepEqual(s.unreadable, {});
    const html = renderInvestigationSectionsHtml(s);
    for (const text of ['Planted behavioural defect (seeded benchmark sd-001): not an upstream discovery.', 'runtime Tirion Blue',
      'the exact-candidate remote gate has not run, so this candidate is not verified', 'sess_0123456789abcdef']) {
      assert.ok(html.includes(text), text);
    }
    assert.ok(!html.includes('FIXED'), 'edit text is never projected');
  } finally { f.close(); }
});

test('an unresolved runtime Blue dispatch is reported as unknown, never as a candidate', async () => {
  const f = await fixture();
  try {
    const { blue: _legacy, ...rest } = f.ports;
    await assert.rejects(repairBehavioralFinding(f.input, { ...rest, durableBlue: blue(null) }, new AbortController().signal));
    await repairBehavioralFinding(f.input, { ...rest, durableBlue: blue(FIX) }, new AbortController().signal);
    const s = sections(f);
    assert.equal(s.repairs.runtimeBlue![0]!.frozen, null);
    assert.equal(s.repairs.verdicts[0]!.reason, 'blue-uncertain');
    assert.ok(renderInvestigationSectionsHtml(s).includes('unresolved: dispatched, outcome unknown'));
  } finally { f.close(); }
});
