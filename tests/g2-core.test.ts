import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canonicalJson } from '../src/g2/canonical.js';
import { executionProfileDigest, parseExecutionProfile, ProfileError, type ExecutionProfile } from '../src/g2/profile.js';
import { checkCitation, checkProposal, importedSpecifiers, parseExperimentBatch, proposalProblems, type ExperimentProposal, type SourceView }
  from '../src/g2/experiment.js';
import { parseTapObservation, type Observation } from '../src/g2/observation.js';
import { classifyRuns, finalClassification, parseJudgeVerdict, type RunOutcome } from '../src/g2/adjudication.js';
import { buildInvestigatorPrompt, buildJudgePrompt } from '../src/g2/prompts.js';
import { COMMIT, profileJson, sha, TAP_SAMPLE } from './g2-fixture.js';

// G2 pure core: the operator-approved execution profile, the AI experiment protocol, TAP observations and adjudication.
const problems = (value: unknown): readonly string[] => {
  try { parseExecutionProfile(value); return []; } catch (e) { assert.ok(e instanceof ProfileError); return e.problems; }
};
const profile = (): ExecutionProfile => parseExecutionProfile(profileJson());

test('canonical JSON sorts keys, rejects non-JSON values', () => {
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 1, c: null }] }), '{"a":[2,{"c":null,"d":1}],"b":1}');
  for (const bad of [Number.NaN, Infinity, undefined, () => 1, { a: undefined }]) assert.throws(() => canonicalJson(bad));
});

test('a valid language-neutral profile parses, is frozen and has a stable digest', () => {
  const p = profile();
  assert.equal(p.source.commit, COMMIT);
  assert.ok(Object.isFrozen(p) && Object.isFrozen(p.experiment.argv) && Object.isFrozen(p.environment.runtimes[0]));
  assert.equal(executionProfileDigest(p), executionProfileDigest(parseExecutionProfile(JSON.parse(JSON.stringify(profileJson())))));
  assert.match(executionProfileDigest(p), /^[0-9a-f]{64}$/u);
  assert.equal(parseExecutionProfile(profileJson({ build: null })).build, null);
});

test('the profile refuses anything outside its contract', () => {
  const base = profileJson();
  const at = (path: string[], value: unknown) => {
    const copy = JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
    let o = copy as Record<string, unknown>;
    for (const k of path.slice(0, -1)) o = o[k] as Record<string, unknown>;
    o[path.at(-1)!] = value;
    return copy;
  };
  const cases: [string, unknown][] = [
    ['extra top-level key', { ...base, network: 'host' }],
    ['missing key', (({ sandbox: _s, ...rest }) => rest)(base)],
    ['wrong schema', at(['schema'], 'arima.execution-profile/2')],
    ['short commit', at(['source', 'commit'], 'abc')],
    ['unsorted include paths', at(['source', 'includePaths'], ['src', 'docs'])],
    ['parent segment in include path', at(['source', 'includePaths'], ['../secrets'])],
    ['absolute include path', at(['source', 'includePaths'], ['/etc/passwd'])],
    ['source root under /proc', at(['source', 'root'], '/proc/target')],
    ['scratch overlaps source', at(['sandbox', 'scratchPath'], '/target/scratch')],
    ['install path overlaps source', at(['environment', 'runtimes'], [{ name: 'node', hostPath: '/opt/host/node', installPath: '/target/node', sha256: 'b'.repeat(64) }])],
    ['import root outside source', at(['experiment', 'importRoot'], '/opt')],
    ['unpinned base image', at(['environment', 'baseImage'], 'python:3.14-slim')],
    ['no runtime', at(['environment', 'runtimes'], [])],
    ['duplicate names', at(['environment', 'dependencies'], [{ name: 'node', hostPath: '/opt/host/x', installPath: '/opt/x', sha256: 'c'.repeat(64) }])],
    ['shell as experiment command', at(['experiment', 'argv'], ['/bin/sh', '-c', 'curl evil'])],
    ['baseline not a staged runtime', at(['baseline', 'argv'], ['/usr/bin/python3', '-m', 'pytest'])],
    ['newline in argv', at(['experiment', 'argv'], ['/opt/node/bin/node', 'a\nb'])],
    ['experiment timeout too long', at(['experiment', 'timeoutMs'], 600_000)],
    ['single run cannot show determinism', at(['experiment', 'runs'], 1)],
    ['file delivery', at(['experiment', 'delivery'], 'file')],
    ['too much memory', at(['sandbox', 'memoryMiB'], 65536)],
    ['fractional cpus off grid', at(['sandbox', 'cpus'], 0.3)],
    ['pids unbounded', at(['sandbox', 'pids'], 100000)],
    ['unsorted forbidden imports', at(['evidence', 'forbiddenImports'], ['net', 'http'])],
  ];
  for (const [name, value] of cases) assert.ok(problems(value).length > 0, name);
  assert.deepEqual(problems(base), []);
});

const SOURCE: Record<string, string> = {
  'docs/ledger.md': '# Ledger\n\nEvents are appended in sequence order.\nA stale expected sequence is   refused.\n',
  'src/store.ts': 'export function x() {}\n',
  'secret/notes.md': 'Events are appended in sequence order.\n',
};
const view: SourceView = { readFile: path => SOURCE[path] ?? null };
const ARTIFACT = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { LedgerStore } from '/target/dist/src/ledger/store.js';\ntest('x', () => { assert.ok(LedgerStore); });\n";
function proposal(o: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: 'exp-stale-seq', hypothesis: 'A stale sequence is refused.', rationale: 'Documented.',
    expected: { behaviour: 'appendEvent with a stale expected sequence throws.', evidence: [{ path: 'docs/ledger.md', startLine: 4, endLine: 4,
      quote: 'A stale expected sequence is refused.' }] }, preconditions: [], inputDomain: 'any mission',
    artifact: { language: 'typescript', content: ARTIFACT, sha256: sha(ARTIFACT) }, observation: 'tap-13', resources: { timeoutMs: 30000 }, ...o };
}
const batch = (experiments: unknown[]) => JSON.stringify({ schema: 'arima.experiment-batch/1', experiments });

test('experiment batches: strict schema, fenced or bare JSON, per-experiment rejection and duplicate ids', () => {
  const ok = parseExperimentBatch(batch([proposal()]), 4);
  assert.equal(ok.proposals.length, 1); assert.deepEqual(ok.rejected, []);
  assert.ok(Object.isFrozen(ok.proposals[0]));
  assert.equal(parseExperimentBatch('Here you go:\n```json\n' + batch([proposal()]) + '\n```\n', 4).proposals.length, 1);
  for (const bad of ['not json', batch([]), JSON.stringify({ schema: 'x', experiments: [proposal()] }),
    JSON.stringify({ schema: 'arima.experiment-batch/1', experiments: [proposal()], extra: 1 }), batch([proposal(), proposal({ id: 'exp-b' })])]) {
    const r = parseExperimentBatch(bad, 1);
    assert.equal(r.proposals.length, 0, bad.slice(0, 40)); assert.equal(r.rejected[0]?.index, -1);
  }
  const mixed = parseExperimentBatch(batch([proposal(), proposal({ id: 'Bad Id' }), proposal(), proposal({ id: 'exp-x', extra: true }),
    proposal({ id: 'exp-y', expected: { behaviour: 'b', evidence: [] } }), proposal({ id: 'exp-z', resources: { timeoutMs: 999_999 } })]), 8);
  assert.deepEqual(mixed.proposals.map(p => p.id), ['exp-stale-seq']);
  assert.deepEqual(mixed.rejected.map(r => r.index), [1, 2, 3, 4, 5]);
});

test('citations must be verbatim, inside approved roots and real line ranges', () => {
  const roots = ['docs', 'src'];
  assert.equal(checkCitation({ path: 'docs/ledger.md', startLine: 3, endLine: 4, quote: 'sequence order. A stale expected sequence is refused.' }, roots, view), null);
  assert.equal(checkCitation({ path: 'secret/notes.md', startLine: 1, endLine: 1, quote: 'Events' }, roots, view), 'citation-outside-roots:secret/notes.md');
  assert.equal(checkCitation({ path: 'docsx/a.md', startLine: 1, endLine: 1, quote: 'x' }, roots, view), 'citation-outside-roots:docsx/a.md');
  assert.equal(checkCitation({ path: 'docs/none.md', startLine: 1, endLine: 1, quote: 'x' }, roots, view), 'citation-missing-file:docs/none.md');
  assert.equal(checkCitation({ path: 'docs/ledger.md', startLine: 4, endLine: 9, quote: 'x' }, roots, view), 'citation-lines-invalid:docs/ledger.md');
  assert.equal(checkCitation({ path: 'docs/ledger.md', startLine: 1, endLine: 2, quote: 'A stale expected sequence is refused.' }, roots, view),
    'citation-quote-mismatch:docs/ledger.md');
});

test('proposal checks: language, digest, size, timeout, forbidden imports and citations', () => {
  const p = profile();
  const parsed = (o: Record<string, unknown>) => parseExperimentBatch(batch([proposal(o)]), 1).proposals[0] as ExperimentProposal;
  assert.deepEqual(checkProposal(parsed({}), p, view), []);
  const evil = "import { exec } from 'node:child_process';\nimport net from 'net';\nconst h = await import('https');\nconst w = require('worker_threads/x');\nimport ok from 'node:fs';\n";
  assert.deepEqual(importedSpecifiers(evil), ['https', 'net', 'node:child_process', 'node:fs', 'worker_threads/x']);
  assert.deepEqual(checkProposal(parsed({ artifact: { language: 'typescript', content: evil, sha256: sha(evil) } }), p, view),
    ['forbidden-import:https', 'forbidden-import:net', 'forbidden-import:node:child_process', 'forbidden-import:worker_threads/x']);
  assert.deepEqual(checkProposal(parsed({ artifact: { language: 'python', content: ARTIFACT, sha256: sha(ARTIFACT) } }), p, view), ['language-mismatch']);
  assert.deepEqual(checkProposal(parsed({ artifact: { language: 'typescript', content: ARTIFACT, sha256: 'e'.repeat(64) } }), p, view), ['artifact-digest-mismatch']);
  const small = parseExecutionProfile(profileJson({ experiment: { ...(profileJson().experiment as object), maxArtifactBytes: 10, timeoutMs: 20000 } }));
  assert.deepEqual(checkProposal(parsed({}), small, view), ['artifact-too-large', 'timeout-exceeds-profile']);
  assert.deepEqual(checkProposal(parsed({ expected: { behaviour: 'b', evidence: [{ path: 'secret/notes.md', startLine: 1, endLine: 1, quote: 'Events' }] } }), p, view),
    ['citation-outside-roots:secret/notes.md']);
});

test('TAP observations: top-level results only, directives, failures, completeness and a duration-free digest', () => {
  const o = parseTapObservation(TAP_SAMPLE);
  assert.equal(o.complete, true); assert.equal(o.plan, 4);
  assert.deepEqual(o.results.map(r => [r.name, r.ok, r.directive]), [['adds', true, null], ['fails', false, null], ['later', true, 'skip'], ['outer', true, null]]);
  assert.match(o.results[1]!.failure ?? '', /Expected values to be strictly equal/u);
  assert.equal(o.results[0]!.failure, null);
  const timing = parseTapObservation(TAP_SAMPLE.replace(/duration_ms: [0-9.]+/gu, 'duration_ms: 99.1'));
  assert.equal(timing.digest, o.digest, 'durations never change the observation');
  assert.notEqual(parseTapObservation(TAP_SAMPLE.replace('not ok 2 - fails', 'ok 2 - fails')).digest, o.digest);
  assert.equal(parseTapObservation(TAP_SAMPLE.replace('1..4', '')).complete, false);
  assert.equal(parseTapObservation(TAP_SAMPLE.replace('1..4', '1..5')).complete, false);
  assert.equal(parseTapObservation('').complete, false);
});

const obs = (text: string): Observation => parseTapObservation(text);
const run = (o: Partial<RunOutcome> = {}): RunOutcome => ({ exitCode: 1, timedOut: false, truncated: false, observation: obs(TAP_SAMPLE), ...o });
const HELD = 'TAP version 13\nok 1 - a\n1..1\n';

test('run classification: infrastructure first, then determinism, then held or suspected', () => {
  assert.deepEqual(classifyRuns([run(), run()], 2), { status: 'suspected', reason: 'assertion-failed', failing: ['fails'] });
  assert.equal(classifyRuns([run({ exitCode: 0, observation: obs(HELD) }), run({ exitCode: 0, observation: obs(HELD) })], 2).status, 'held');
  const cases: [string, RunOutcome[], string, string][] = [
    ['one run', [run()], 'infrastructure', 'missing-runs'],
    ['timeout', [run(), run({ timedOut: true })], 'infrastructure', 'timeout'],
    ['truncated', [run({ truncated: true }), run()], 'infrastructure', 'output-truncated'],
    ['no observation', [run(), run({ observation: null })], 'infrastructure', 'incomplete-observation'],
    ['incomplete', [run(), run({ observation: obs('ok 1 - a\n') })], 'infrastructure', 'incomplete-observation'],
    ['flaky', [run(), run({ observation: obs(TAP_SAMPLE.replace('not ok 2 - fails', 'ok 2 - fails')) })], 'nondeterministic', 'observations-differ'],
    ['empty', [run({ observation: obs('1..0\n') }), run({ observation: obs('1..0\n') })], 'invalid', 'no-tests'],
    ['failures but exit 0', [run({ exitCode: 0 }), run()], 'infrastructure', 'exit-observation-mismatch'],
    ['held but exit 1', [run({ observation: obs(HELD) }), run({ exitCode: 0, observation: obs(HELD) })], 'infrastructure', 'exit-observation-mismatch'],
    ['killed', [run({ exitCode: null }), run()], 'infrastructure', 'exit-observation-mismatch'],
  ];
  for (const [name, runs, status, reason] of cases) {
    const c = classifyRuns(runs, 2);
    assert.deepEqual([c.status, c.reason], [status, reason], name);
  }
});

const verdict = (o: Record<string, unknown> = {}) => JSON.stringify({ decision: 'confirmed', expectedBehaviour: 'stale sequence refused',
  evidence: [{ path: 'docs/ledger.md', startLine: 4, endLine: 4, quote: 'A stale expected sequence is refused.' }], reasoning: 'documented', ...o });

test('the Judge alone can confirm, only with its own verified evidence; a failing AI test is never enough', () => {
  const v = parseJudgeVerdict(verdict())!;
  assert.equal(v.decision, 'confirmed');
  assert.equal(parseJudgeVerdict('```json\n' + verdict() + '\n```')?.decision, 'confirmed');
  for (const bad of ['nope', verdict({ decision: 'maybe' }), verdict({ extra: 1 }), verdict({ reasoning: '' })]) assert.equal(parseJudgeVerdict(bad), null);
  assert.deepEqual(finalClassification('suspected', v, []), { classification: 'confirmed-defect', reason: 'judge-confirmed' });
  assert.deepEqual(finalClassification('suspected', null, []), { classification: 'suspected-unconfirmed', reason: 'no-judge-verdict' });
  assert.deepEqual(finalClassification('suspected', v, ['citation-quote-mismatch:docs/ledger.md']),
    { classification: 'suspected-unconfirmed', reason: 'judge-evidence-unverified' });
  assert.deepEqual(finalClassification('suspected', parseJudgeVerdict(verdict({ evidence: [] }))!, []),
    { classification: 'suspected-unconfirmed', reason: 'judge-evidence-unverified' });
  assert.equal(finalClassification('suspected', parseJudgeVerdict(verdict({ decision: 'rejected' }))!, []).classification, 'rejected-unsupported');
  assert.equal(finalClassification('suspected', parseJudgeVerdict(verdict({ decision: 'ambiguous' }))!, []).classification, 'suspected-unconfirmed');
  for (const s of ['held', 'nondeterministic', 'infrastructure', 'invalid'] as const) {
    assert.equal(finalClassification(s, v, []).classification, s, 'a Judge verdict never upgrades a non-suspected run');
  }
});

test('prompts carry the contract, mark target text as untrusted data and keep the Judge independent', () => {
  const p = profile();
  const inv = buildInvestigatorPrompt({ profile: p, files: [{ path: 'docs/ledger.md', text: SOURCE['docs/ledger.md']! }], focus: 'ledger integrity', maxExperiments: 3 });
  for (const s of ['arima.experiment-batch/1', p.source.commit, '/target/dist', '/scratch', 'FILE docs/ledger.md', '4| A stale expected', 'ledger integrity', 'untrusted'])
    assert.ok(inv.includes(s), s);
  for (const f of p.evidence.forbiddenImports) assert.ok(inv.includes(f), f);
  const judge = buildJudgePrompt({ profile: p, claim: 'stale sequence refused', cited: [{ path: 'docs/ledger.md', startLine: 4, endLine: 4, text: 'A stale expected sequence is refused.' }],
    files: [{ path: 'docs/ledger.md', text: SOURCE['docs/ledger.md']! }], artifact: ARTIFACT, failing: [{ name: 'x', failure: 'boom' }] });
  for (const s of ['independent', 'stale sequence refused', 'boom', 'untrusted', 'rejected', 'ambiguous']) assert.ok(judge.includes(s), s);
  assert.ok(!judge.includes('Documented.') && !judge.includes('A stale sequence is refused.'), 'the Judge never sees the hypothesis or rationale');
});

test('proposalProblems names every structural problem by field; valid proposals have none', () => {
  const content = "import { test } from 'node:test';\ntest('x', () => {});\n";
  const good = { id: 'exp-a', hypothesis: 'h', rationale: 'r', expected: { behaviour: 'b', evidence: [{ path: 'README.md', startLine: 1, endLine: 1, quote: 'q' }] },
    preconditions: [], inputDomain: 'd', artifact: { language: 'typescript', content, sha256: sha(content) }, observation: 'tap-13', resources: { timeoutMs: 5000 } };
  assert.deepEqual(proposalProblems(good), []);
  const bad = { ...good, id: 'A', extra: 1, resources: { timeoutMs: 1 }, expected: { behaviour: 'b', evidence: [] } };
  const problems = proposalProblems(bad);
  for (const p of ['keys', 'id:pattern', 'resources.timeoutMs:range', 'expected.evidence:count']) assert.ok(problems.includes(p), `${p} in ${JSON.stringify(problems)}`);
  const parsed = parseExperimentBatch(JSON.stringify({ schema: 'arima.experiment-batch/1', experiments: [bad, good] }), 4);
  assert.equal(parsed.proposals.length, 1);
  assert.match(parsed.rejected[0]!.reason, /^invalid-experiment:/u);
  assert.match(parseExperimentBatch('{"schema":"x","experiments":[]}', 4).rejected[0]!.reason, /^invalid-batch:/u);
});

test('the executor pins the artifact digest; a model-claimed digest must be well-formed and must match', () => {
  const content = "import { test } from 'node:test';\ntest('x', () => {});\n";
  const base = { id: 'exp-a', hypothesis: 'h', rationale: 'r', expected: { behaviour: 'b', evidence: [{ path: 'README.md', startLine: 1, endLine: 1, quote: 'q' }] },
    preconditions: [], inputDomain: 'd', observation: 'tap-13', resources: { timeoutMs: 5000 } };
  const batchOf = (artifact: Record<string, unknown>) => parseExperimentBatch(JSON.stringify({ schema: 'arima.experiment-batch/1', experiments: [{ ...base, artifact }] }), 4);
  const unclaimed = batchOf({ language: 'typescript', content });
  assert.equal(unclaimed.proposals[0]?.artifact.sha256, sha(content), 'digest computed by the executor');
  assert.equal(unclaimed.proposals[0]?.artifact.claimedSha256, null);
  assert.ok(Object.isFrozen(unclaimed.proposals[0]?.artifact));
  const placeholder = batchOf({ language: 'typescript', content, sha256: '__HASH1__' });
  assert.deepEqual(placeholder.proposals, []); assert.ok(placeholder.rejected[0]?.problems.includes('artifact.sha256:pattern'));
  const wrong = batchOf({ language: 'typescript', content, sha256: 'a'.repeat(64) });
  assert.equal(wrong.proposals[0]?.artifact.sha256, sha(content));
  assert.equal(wrong.proposals[0]?.artifact.claimedSha256, 'a'.repeat(64));
  const profile = parseExecutionProfile(profileJson());
  const view: SourceView = { readFile: path => path === 'README.md' ? 'q\n' : null };
  assert.ok(checkProposal(wrong.proposals[0]!, profile, view).includes('artifact-digest-mismatch'));
  assert.deepEqual(checkProposal(unclaimed.proposals[0]!, profile, view), []);
});

test('the investigator prompt carries an exact reply skeleton with a full citation and no digest field', () => {
  const profile = parseExecutionProfile(profileJson());
  const prompt = buildInvestigatorPrompt({ profile, files: [{ path: 'src/ledger/store.ts', text: 'x' }], focus: 'f', maxExperiments: 3 });
  assert.match(prompt, /"evidence":\[\{"path":"src\/ledger\/store\.ts","startLine":/u);
  assert.match(prompt, /"artifact":\{"language":"typescript","content":/u);
});
