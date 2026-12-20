import assert from 'node:assert/strict';
import { test } from 'node:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BehavioralRepairInput } from '../src/m3/behavioral-repair.js';
import { eventsOfKinds } from '../src/ledger/store.js';
import {
  LOCAL_PASS_REASON, MIN_CHALLENGE_INSTANCES, REPAIR_PLANNED_EVENT, REPAIR_VERDICT_EVENT, repairBehavioralFinding, repairChallengeSet,
} from '../src/m3/behavioral-repair.js';
import { approvalOf, fixture, signal, simulate, suiteOf } from './behavioral-repair-fixture.js';

test('a fixed candidate passes every local check and is held at the remote gate, never verified', async () => {
  const f = await fixture();
  try {
    const result = await repairBehavioralFinding(f.input, f.ports, signal());
    assert.equal(result.decision, 'blocked');
    assert.equal(result.reason, LOCAL_PASS_REASON);
    assert.deepEqual(result.checks, { baselineReproduced: true, candidateFixed: true, scope: true, integrity: true, pytest: true,
      regression: { total: 8, held: 8 }, challenge: { total: 8, held: 8 } });
    assert.deepEqual(result.changedPaths, ['transitions/core.py']);
    assert.equal(result.author, 'test-blue');
    assert.deepEqual(f.kinds(), [REPAIR_PLANNED_EVENT, REPAIR_VERDICT_EVENT]); // plan frozen before Blue, verdict after
    assert.deepEqual(f.calls.cleaned, f.calls.images); // every candidate image is cleaned up
    // A later call returns the recorded local pass and never re-runs Blue.
    assert.deepEqual(await repairBehavioralFinding(f.input, f.ports, signal()), result);
    assert.equal(f.calls.blue, 1);
  } finally { f.close(); }
});

test('suspected, foreign-baseline and unapproved findings never reach Blue and nothing is persisted', async () => {
  const f = await fixture();
  try {
    const inputs: BehavioralRepairInput[] = [
      { ...f.input, finding: { ...f.input.finding, classification: 'suspected' } },
      { ...f.input, finding: { ...f.input.finding, baselineSha: 'f'.repeat(40) } },
      { ...f.input, approval: approvalOf('P-N1-first-match-wins') },
    ];
    for (const input of inputs) assert.equal((await repairBehavioralFinding(input, f.ports, signal())).reason, 'finding-not-repairable');
    assert.equal(f.calls.blue, 0);
    assert.deepEqual(f.kinds(), []);
  } finally { f.close(); }
});

test('the Judge rejects protected edits, unfixed candidates, suite failures and new skips', async () => {
  const cases: readonly (readonly [string, (f: Awaited<ReturnType<typeof fixture>>) => void])[] = [
    ['protected-files-changed', f => f.setBlue(worktree => {
      writeFileSync(join(worktree, 'transitions/core.py'), 'FIXED');
      writeFileSync(join(worktree, 'tests/test_core.py'), 'weakened');
    })],
    ['not-fixed', f => f.setBlue(worktree => writeFileSync(join(worktree, 'transitions/core.py'), 'STILL-BUG'))],
    // The suite is compared by exact test identity, not by counts:
    ['regression-suite', f => f.setPytest(suiteOf(['t.py::a'], ['t.py::s'], ['t.py::b']))], // a failure
    ['regression-suite', f => f.setPytest(suiteOf(['t.py::a'], ['t.py::s', 't.py::b']))], // a newly skipped test
    ['regression-suite', f => f.setPytest(suiteOf(['t.py::a', 't.py::c'], ['t.py::s']))], // same counts, different tests
  ];
  for (const [reason, arrange] of cases) {
    const f = await fixture();
    try {
      arrange(f);
      const result = await repairBehavioralFinding(f.input, f.ports, signal());
      assert.equal(result.decision, 'rejected', reason);
      assert.equal(result.reason, reason);
      assert.deepEqual(f.calls.cleaned, f.calls.images);
    } finally { f.close(); }
  }
});

test('a finding that does not reproduce on the baseline image is blocked before Blue runs', async () => {
  const f = await fixture();
  try {
    const result = await repairBehavioralFinding({ ...f.input, baselineImageId: 'img-CLEAN' }, f.ports, signal());
    assert.deepEqual([result.decision, result.reason], ['blocked', 'not-reproduced']);
    assert.equal(f.calls.blue, 0);
  } finally { f.close(); }
});

test('repair attempts are bounded, durable and bound to their frozen plan; an abort is not a verdict', async () => {
  const f = await fixture();
  try {
    f.setBlue(worktree => writeFileSync(join(worktree, 'transitions/core.py'), 'STILL-BUG'));
    const first = await repairBehavioralFinding(f.input, f.ports, signal());
    const second = await repairBehavioralFinding(f.input, f.ports, signal());
    assert.deepEqual([first.attempt, second.attempt], [1, 2]);
    f.setBlue(worktree => writeFileSync(join(worktree, 'transitions/core.py'), 'FIXED'));
    assert.deepEqual(await repairBehavioralFinding(f.input, f.ports, signal()), second); // budget spent: last verdict stands
    assert.equal(f.calls.blue, 2);
  } finally { f.close(); }
  const g = await fixture();
  try {
    const controller = new AbortController();
    g.setBlue(() => { controller.abort(); throw new Error('aborted'); });
    await assert.rejects(repairBehavioralFinding(g.input, g.ports, controller.signal));
    assert.deepEqual(g.kinds(), [REPAIR_PLANNED_EVENT]);
    await assert.rejects(repairBehavioralFinding({ ...g.input, regression: [...g.input.regression].reverse() }, g.ports, signal()),
      /Repair plan differs from the recorded plan/u);
  } finally { g.close(); }
});

test('every observation validates both receipts: seeds, independence, identity and evidence origin', async () => {
  const cases: readonly (readonly [string, string, (f: Awaited<ReturnType<typeof fixture>>) => BehavioralRepairInput])[] = [
    ['swapped seeds', 'baseline:invalid-evidence=seed-mismatch', f => {
      f.ports.runPair = async (image, target, seeds) => simulate(image, target, [seeds[1], seeds[0]]);
      return f.input;
    }],
    ['one run reported twice', 'baseline:invalid-evidence=receipt-mismatch', f => {
      f.ports.runPair = async (image, target, seeds) => { const [run] = simulate(image, target, seeds); return [run, run]; };
      return f.input;
    }],
    ['simulated receipts in a production mission', 'baseline:invalid-evidence=simulated-run',
      f => ({ ...f.input, evidenceMode: 'production' })],
    // The baseline is genuine; the candidate stage answers with receipts of a different experiment.
    ['receipts of another experiment', 'candidate:invalid-evidence=receipt-mismatch', f => {
      const other = f.input.regression[0]!;
      f.ports.runPair = async (image, target, seeds) => simulate(image, image.includes('BUG') ? target : other, seeds);
      return f.input;
    }],
  ];
  for (const [name, problem, arrange] of cases) {
    const f = await fixture();
    try {
      const result = await repairBehavioralFinding(arrange(f), f.ports, signal());
      assert.deepEqual([result.decision, result.reason, result.evidenceProblem], ['blocked', 'invalid-evidence', problem], name);
      assert.equal(f.calls.blue, problem.startsWith('baseline:') ? 0 : 1, name);
    } finally { f.close(); }
  }
});

test('recovered repair history must be one contiguous, plan-bound sequence; forged or inconsistent verdicts are refused', async () => {
  // A genuine local pass supplies the recorded plan and verdict that are replayed (or forged) into fresh ledgers.
  const f = await fixture();
  let plan: string, verdict: Record<string, unknown>;
  try {
    await repairBehavioralFinding(f.input, f.ports, signal());
    const events = [...eventsOfKinds(f.input.store, f.input.missionId, [REPAIR_PLANNED_EVENT, REPAIR_VERDICT_EVENT])];
    plan = events[0]!.payload!;
    verdict = JSON.parse(events[1]!.payload!) as Record<string, unknown>;
  } finally { f.close(); }
  const checks = verdict.checks as Record<string, unknown>;
  const histories: readonly (readonly [string, readonly (readonly [string, string])[]])[] = [
    ['verdict without a plan', [[REPAIR_VERDICT_EVENT, JSON.stringify(verdict)]]],
    ['duplicate verdict', [[REPAIR_PLANNED_EVENT, plan], [REPAIR_VERDICT_EVENT, JSON.stringify(verdict)],
      [REPAIR_VERDICT_EVENT, JSON.stringify(verdict)]]],
    ['verdict bound to another plan', [[REPAIR_PLANNED_EVENT, plan],
      [REPAIR_VERDICT_EVENT, JSON.stringify({ ...verdict, planDigest: 'f'.repeat(64) })]]],
    ['local pass with a failed check', [[REPAIR_PLANNED_EVENT, plan],
      [REPAIR_VERDICT_EVENT, JSON.stringify({ ...verdict, checks: { ...checks, pytest: false } })]]],
    ['local pass with an empty challenge', [[REPAIR_PLANNED_EVENT, plan],
      [REPAIR_VERDICT_EVENT, JSON.stringify({ ...verdict, checks: { ...checks, challenge: { total: 0, held: 0 } } })]]],
    ['reason with the wrong decision', [[REPAIR_PLANNED_EVENT, plan],
      [REPAIR_VERDICT_EVENT, JSON.stringify({ ...verdict, decision: 'rejected' })]]],
    ['unknown reason', [[REPAIR_PLANNED_EVENT, plan], [REPAIR_VERDICT_EVENT, JSON.stringify({ ...verdict, reason: 'verified' })]]],
    ['attempt out of order', [[REPAIR_PLANNED_EVENT, JSON.stringify({ ...JSON.parse(plan) as object, attempt: 2 })]]],
    ['plan repeated after its verdict', [[REPAIR_PLANNED_EVENT, plan], [REPAIR_VERDICT_EVENT, JSON.stringify(verdict)],
      [REPAIR_PLANNED_EVENT, plan]]],
  ];
  for (const [name, history] of histories) {
    const g = await fixture();
    try {
      for (const [kind, payload] of history) {
        const m = g.input.store.getMission(g.input.missionId)!;
        g.input.store.appendEvent(g.input.missionId, m.seq, kind, payload, { state: m.state, checkpoint: m.checkpoint });
      }
      await assert.rejects(repairBehavioralFinding(g.input, g.ports, signal()), /Invalid persisted repair record/u, name);
      assert.equal(g.calls.blue, 0, name);
    } finally { g.close(); }
  }
  // Positive control: the genuine history recovers as the recorded verdict without re-running Blue.
  const h = await fixture();
  try {
    for (const [kind, payload] of [[REPAIR_PLANNED_EVENT, plan], [REPAIR_VERDICT_EVENT, JSON.stringify(verdict)]] as const) {
      const m = h.input.store.getMission(h.input.missionId)!;
      h.input.store.appendEvent(h.input.missionId, m.seq, kind, payload, { state: m.state, checkpoint: m.checkpoint });
    }
    assert.equal((await repairBehavioralFinding(h.input, h.ports, signal())).reason, LOCAL_PASS_REASON);
    assert.equal(h.calls.blue, 0);
  } finally { h.close(); }
});

test('verification must be meaningful: thin, duplicated or self-referential sets are refused before Blue runs', async () => {
  const f = await fixture();
  try {
    const { regression, instance } = f.input;
    for (const input of [
      { ...f.input, regression: regression.slice(0, 7) },
      { ...f.input, regression: [...regression.slice(0, 7), regression[0]!] },
      { ...f.input, regression: [...regression.slice(0, 7), instance] }, // the reproduction is not regression evidence
      { ...f.input, seeds: [11, 11] as const },
    ]) assert.equal((await repairBehavioralFinding(input, f.ports, signal())).reason, 'insufficient-verification-set');
    assert.equal(f.calls.blue, 0);
    assert.deepEqual(f.kinds(), []);
  } finally { f.close(); }
});

test('the Judge generates its own challenge set, disjoint from regression and recorded in the plan before Blue', async () => {
  const f = await fixture();
  try {
    const exclude = new Set([...f.input.regression.map(i => i.signature), f.input.instance.signature]);
    const challenge = repairChallengeSet(f.input.finding, f.input.approval, exclude);
    assert.ok(challenge.instances.length >= MIN_CHALLENGE_INSTANCES);
    assert.ok(challenge.instances.every(i => !exclude.has(i.signature)));
    assert.deepEqual(repairChallengeSet(f.input.finding, f.input.approval, exclude), challenge); // deterministic per finding
    let blueInput = '';
    f.setBlue(worktree => writeFileSync(join(worktree, 'transitions/core.py'), 'FIXED'));
    const blue = f.ports.blue!;
    f.ports.blue = async (input, s) => { blueInput = JSON.stringify(input); return blue(input, s); };
    await repairBehavioralFinding(f.input, f.ports, signal());
    const [planned] = [...eventsOfKinds(f.input.store, f.input.missionId, [REPAIR_PLANNED_EVENT])];
    assert.deepEqual(JSON.parse(planned!.payload!).challengeKeys, challenge.instances.map(i => i.signature));
    assert.ok(challenge.instances.every(i => !blueInput.includes(i.signature)), 'Blue never sees the challenge set');
  } finally { f.close(); }
  // A candidate that fixes the reproduction and the regression set but breaks a challenge instance is rejected.
  const g = await fixture();
  try {
    const keys = new Set(repairChallengeSet(g.input.finding, g.input.approval,
      new Set([...g.input.regression.map(i => i.signature), g.input.instance.signature])).instances.map(i => i.signature));
    const genuine = g.ports.runPair;
    g.ports.runPair = async (image, target, seeds, s) => genuine(keys.has(target.signature) ? 'img-BUG' : image, target, seeds, s);
    const result = await repairBehavioralFinding(g.input, g.ports, signal());
    assert.deepEqual([result.decision, result.reason, result.checks.regression.held], ['rejected', 'challenge-failed', 8]);
  } finally { g.close(); }
});
