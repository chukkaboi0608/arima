import assert from 'node:assert/strict';
import { test } from 'node:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BehavioralRepairInput } from '../src/m3/behavioral-repair.js';
import { LOCAL_PASS_REASON, REPAIR_PLANNED_EVENT, REPAIR_VERDICT_EVENT, repairBehavioralFinding } from '../src/m3/behavioral-repair.js';
import { approvalOf, fixture, signal } from './behavioral-repair-fixture.js';

test('a fixed candidate passes every local check and is held at the remote gate, never verified', async () => {
  const f = await fixture();
  try {
    const result = await repairBehavioralFinding(f.input, f.ports, signal());
    assert.equal(result.decision, 'blocked');
    assert.equal(result.reason, LOCAL_PASS_REASON);
    assert.deepEqual(result.checks, { baselineReproduced: true, candidateFixed: true, scope: true, integrity: true, pytest: true,
      regression: { total: 5, held: 5 }, challenge: { total: 5, held: 5 } });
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
    ['regression-suite', f => f.setPytest({ passed: 9, failed: 1, skipped: 1 })],
    ['regression-suite', f => f.setPytest({ passed: 10, failed: 0, skipped: 2 })],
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
    await assert.rejects(repairBehavioralFinding({ ...g.input, regression: g.input.regression.slice(1) }, g.ports, signal()),
      /Repair plan differs from the recorded plan/u);
  } finally { g.close(); }
});
