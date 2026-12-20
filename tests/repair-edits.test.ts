import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyRepairEdits, buildRepairPrompt, MAX_EDIT_FIELD_BYTES, MAX_PROMPT_BYTES, MAX_REPAIR_EDITS, MAX_REPLY_BYTES, parseRepairEdits,
  RepairEditError, repairEditsDigest, type RepairEditProblem,
} from '../src/m3/repair-edits.js';

const P = 'transitions/core.py';
const reply = (edits: unknown) => JSON.stringify({ edits });
const problem = (fn: () => unknown, expected: RepairEditProblem) =>
  assert.throws(fn, (error: unknown) => error instanceof RepairEditError && error.problem === expected, expected);

test('parse: exact shape, limits and scope', () => {
  const edits = parseRepairEdits(reply([{ replace: 'b', path: P, search: 'a' }]), [P]);
  assert.deepEqual(edits, [{ path: P, search: 'a', replace: 'b' }]);
  assert.ok(Object.isFrozen(edits) && Object.isFrozen(edits[0]));
  problem(() => parseRepairEdits('not json', [P]), 'malformed');
  problem(() => parseRepairEdits('[]', [P]), 'malformed');
  problem(() => parseRepairEdits(JSON.stringify({ edits: [], x: 1 }), [P]), 'malformed');
  problem(() => parseRepairEdits(reply([]), [P]), 'malformed');
  problem(() => parseRepairEdits(reply([{ path: P, search: 'a' }]), [P]), 'malformed');
  problem(() => parseRepairEdits(reply([{ path: P, search: 'a', replace: 'b', why: 'x' }]), [P]), 'malformed');
  problem(() => parseRepairEdits(reply([{ path: P, search: '', replace: 'b' }]), [P]), 'malformed');
  problem(() => parseRepairEdits(reply([{ path: P, search: 'a', replace: 1 }]), [P]), 'malformed');
  problem(() => parseRepairEdits(reply([{ path: P, search: 'a\0', replace: 'b' }]), [P]), 'malformed');
  problem(() => parseRepairEdits(reply(Array.from({ length: MAX_REPAIR_EDITS + 1 }, (_, i) => ({ path: P, search: `s${i}`, replace: 'r' }))), [P]), 'oversized');
  problem(() => parseRepairEdits(reply([{ path: P, search: 'x'.repeat(MAX_EDIT_FIELD_BYTES + 1), replace: 'b' }]), [P]), 'oversized');
  problem(() => parseRepairEdits(' '.repeat(MAX_REPLY_BYTES + 1), [P]), 'oversized');
  problem(() => parseRepairEdits(reply([{ path: 'tests/test_core.py', search: 'a', replace: 'b' }]), [P]), 'out-of-scope');
  problem(() => parseRepairEdits(reply([{ path: '../transitions/core.py', search: 'a', replace: 'b' }]), [P]), 'out-of-scope');
});

test('apply: every edit is validated against the original text before anything is applied', () => {
  const sources = new Map([[P, 'one two three']]);
  const changed = applyRepairEdits(sources, [{ path: P, search: 'three', replace: '3' }, { path: P, search: 'one', replace: '1' }]);
  assert.deepEqual([...changed], [[P, '1 two 3']]);
  assert.equal(sources.get(P), 'one two three'); // the baseline is never modified
  problem(() => applyRepairEdits(sources, []), 'malformed');
  problem(() => applyRepairEdits(sources, [{ path: 'other.py', search: 'one', replace: '1' }]), 'out-of-scope');
  problem(() => applyRepairEdits(sources, [{ path: P, search: 'four', replace: '4' }]), 'not-found');
  problem(() => applyRepairEdits(new Map([[P, 'aa aa']]), [{ path: P, search: 'aa', replace: 'b' }]), 'ambiguous');
  problem(() => applyRepairEdits(new Map([[P, 'aaa']]), [{ path: P, search: 'aa', replace: 'b' }]), 'ambiguous'); // overlapping occurrences
  problem(() => applyRepairEdits(sources, [{ path: P, search: 'one two', replace: 'x' }, { path: P, search: 'two three', replace: 'y' }]), 'overlapping');
  problem(() => applyRepairEdits(sources, [{ path: P, search: 'one', replace: 'x' }, { path: P, search: 'one', replace: 'y' }]), 'overlapping');
  problem(() => applyRepairEdits(sources, [{ path: P, search: 'one', replace: 'one' }]), 'no-op');
  // A valid first edit is never applied when a later edit is invalid.
  problem(() => applyRepairEdits(sources, [{ path: P, search: 'one', replace: '1' }, { path: P, search: 'zzz', replace: 'z' }]), 'not-found');
  assert.deepEqual([...applyRepairEdits(sources, [{ path: P, search: 'one', replace: 'on' }, { path: P, search: ' two', replace: 'E' }])],
    [[P, 'onE three']]); // touching ranges are allowed
});

test('digest and prompt: deterministic, bounded and limited to the approved inputs', () => {
  const a = [{ path: P, search: 'a', replace: 'b' }];
  assert.equal(repairEditsDigest(a), repairEditsDigest([{ path: P, search: 'a', replace: 'b' }]));
  assert.notEqual(repairEditsDigest(a), repairEditsDigest([{ path: P, search: 'a', replace: 'c' }]));
  const input = { findingId: 'f', propertyId: 'P-N1', propertyStatement: 'S', expected: 'E', observed: 'O', reproduction: 'R', attempt: 1,
    files: [{ path: P, source: 'code' }] };
  const prompt = buildRepairPrompt(input);
  const data = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as Record<string, unknown>;
  assert.deepEqual(Object.keys(data), ['finding', 'propertyStatement', 'reproduction', 'attempt', 'files']);
  assert.deepEqual(data.finding, { id: 'f', propertyId: 'P-N1', expected: 'E', observed: 'O' });
  assert.throws(() => buildRepairPrompt({ ...input, files: [] }));
  assert.throws(() => buildRepairPrompt({ ...input, attempt: 3 }));
  assert.throws(() => buildRepairPrompt({ ...input, files: [{ path: P, source: 'x'.repeat(MAX_PROMPT_BYTES) }] }));
});
