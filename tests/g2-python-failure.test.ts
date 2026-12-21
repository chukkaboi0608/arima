import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { classifyRuns, type RunOutcome } from '../src/g2/adjudication.js';
import { parseTapObservation } from '../src/g2/observation.js';
import { buildInvestigatorPrompt } from '../src/g2/prompts.js';
import { executionProfileDigest, parseExecutionProfile } from '../src/g2/profile.js';
import { g2AdaptiveSource, type G2AdaptiveLimits } from '../src/g2/omega-source.js';
import { LedgerStore } from '../src/ledger/store.js';
import { batch, daemon, proposal, scripted, setup, signal, verdict } from './g2-mission-fixture.js';
import { sha } from './g2-fixture.js';

// Python failure reporting (live-accept-a1: a failing case printed `not ok` but exited 0, so it could never reach the
// Judge). Fixtures are real Python scripts executed by python3; their output goes through the actual parser and
// classifier. Controlled regression evidence only: no fixture is a target finding. Written by Claude Code (Opus 5.5).

const PASS = `def test_holds():\n    assert 1 + 1 == 2\n\nprint("TAP version 13")\ntry:\n    test_holds()\n    print("ok 1 - holds")\nexcept BaseException as e:\n    print("not ok 1 - holds")\n    print("  error: " + type(e).__name__ + ": " + str(e))\n    raise SystemExit(1)\nprint("1..1")\n`;
/** The required contract: every case reported, an indented error line, exit 1 when any case fails. */
const FAIL = `def test_ready():\n    observed = True\n    assert observed is False, "expected False, observed True"\n\ndef test_other():\n    assert True\n\nfailed = False\nprint("TAP version 13")\nfor n, case in enumerate([test_ready, test_other], 1):\n    try:\n        case()\n        print("ok %d - %s" % (n, case.__name__))\n    except BaseException as e:\n        failed = True\n        print("not ok %d - %s" % (n, case.__name__))\n        print("  error: %s: %s" % (type(e).__name__, str(e)[:300]))\nprint("1..2")\nraise SystemExit(1 if failed else 0)\n`;
/** The live-accept-a1 shape: failure printed, exit status 0. */
const FAIL_EXIT0 = FAIL.replace('raise SystemExit(1 if failed else 0)\n', '');
/** The live-short-g2-1b shape: a test defined and never called. */
const SILENT = `def test_never_called():\n    assert False\n`;
/** A failing case without a plan line: an incomplete observation, whatever the exit status. */
const MALFORMED = `print("TAP version 13")\nprint("not ok 1 - unplanned")\nprint("  error: AssertionError: no plan")\nraise SystemExit(1)\n`;

function execute(script: string): { stdout: string; exitCode: number } {
  const r = spawnSync('python3', ['-I', '-'], { input: script, encoding: 'utf8', timeout: 20_000 });
  assert.equal(r.error, undefined, 'python3 must be available to run the executable fixtures');
  return { stdout: r.stdout, exitCode: r.status ?? -1 };
}
const outcome = (r: { stdout: string; exitCode: number }): RunOutcome =>
  ({ exitCode: r.exitCode, timedOut: false, truncated: false, observation: parseTapObservation(r.stdout) });
const classify = (script: string) => { const r = execute(script); return { r, c: classifyRuns([outcome(r), outcome(execute(script))], 2) }; };

test('executed python fixtures: passing is held, failing with exit 1 is suspected, exit 0 or no output or no plan is infrastructure', () => {
  assert.deepEqual(classify(PASS).c, { status: 'held', reason: 'all-held', failing: [] });
  const failing = classify(FAIL);
  assert.equal(failing.r.exitCode, 1);
  assert.deepEqual(failing.c, { status: 'suspected', reason: 'assertion-failed', failing: ['test_ready'] });
  const observation = parseTapObservation(failing.r.stdout);
  assert.equal(observation.complete, true);
  assert.deepEqual(observation.results.map(x => [x.name, x.ok, x.failure]),
    [['test_ready', false, 'AssertionError: expected False, observed True'], ['test_other', true, null]],
    'every case is reported and the parser extracts the error line');
  const exit0 = classify(FAIL_EXIT0);
  assert.equal(exit0.r.exitCode, 0);
  assert.deepEqual(exit0.c, { status: 'infrastructure', reason: 'exit-observation-mismatch', failing: [] }, 'the mismatch rule is unchanged');
  const silent = classify(SILENT);
  assert.deepEqual([silent.r.exitCode, silent.r.stdout], [0, '']);
  assert.deepEqual(silent.c.status, 'infrastructure');
  assert.equal(silent.c.reason, 'incomplete-observation', 'empty output is never held');
  const malformed = classify(MALFORMED);
  assert.equal(malformed.r.exitCode, 1, 'a non-zero exit alone proves nothing');
  assert.deepEqual(malformed.c, { status: 'infrastructure', reason: 'incomplete-observation', failing: [] });
});

test('the python prompt requires every case reported, an error line under each failure and exit status 1 on failure', () => {
  const s = setup();
  try {
    const raw = s.raw as unknown as { experiment: Record<string, unknown> };
    const python = parseExecutionProfile({ ...s.raw, experiment: { ...raw.experiment, language: 'python' } });
    const prompt = buildInvestigatorPrompt({ profile: python, files: [{ path: 'README.md', text: 'x' }], focus: 'f', maxExperiments: 2 });
    assert.match(prompt, /executable plain Python script/u);
    assert.match(prompt, /every case is reported even when one fails/u);
    assert.match(prompt, /directly under every not ok line an indented line "  error: <ExceptionType>: <message>"/u);
    assert.match(prompt, /exit with status 0 only when every case passed and with status 1 \(raise SystemExit\(1\)\) when any case failed/u);
    assert.doesNotMatch(buildInvestigatorPrompt({ profile: s.profile, files: [{ path: 'README.md', text: 'x' }], focus: 'f', maxExperiments: 2 }),
      /SystemExit/u, 'the typescript prompt is unchanged');
  } finally { s.close(); }
});

const MISSION = 'g2-python-failure-m';
const RUN = { mode: 'normal', origin: 'simulated', omegaRunId: 'run-1', activeInvariants: [] } as const;
const LIMITS: G2AdaptiveLimits = { maxBatches: 1, maxExperimentsPerBatch: 2, maxContainers: 32, maxDockerMs: 3_600_000,
  requestsPerCall: 2, batchEstimateMs: 60_000 };
function pythonArtifact(content: string) {
  return { language: 'python', content, sha256: sha(content) };
}

test('Judge path, controlled evidence: an executed python failure reaches the independent Judge with its error text; a malformed one never does', async () => {
  const s = setup();
  const store = new LedgerStore(s.ledger);
  try {
    const profile = parseExecutionProfile({ ...s.raw, experiment: { ...s.profile.experiment, language: 'python' } });
    const approval = { ...s.approval, profileSha256: executionProfileDigest(profile) };
    const executed: string[] = [];
    const d = daemon({ experimentOutput: text => {
      assert.ok(text === FAIL || text === MALFORMED, 'only controlled Python fixtures may execute here');
      executed.push(text);
      return execute(text);
    } });
    store.createMission({ id: MISSION, configSha256: 'c'.repeat(64), baselineSha: s.profile.source.commit,
      deadlineUtc: new Date(Date.now() + 3_600_000).toISOString().replace(/\.\d{3}Z$/u, 'Z') });
    const judge = scripted([verdict('confirmed')]); // exactly one Judge call is allowed
    const source = g2AdaptiveSource({ store, missionId: MISSION, profile, approval, repoPath: s.repo,
      contextPaths: ['README.md', 'src/a.ts'], focus: 'ledger integrity', limits: LIMITS,
      deps: { docker: d.docker, investigator: scripted([batch(proposal('exp-fail', 'FAILPY', { artifact: pythonArtifact(FAIL) }),
        proposal('exp-malformed', 'MALFORMEDPY', { artifact: pythonArtifact(MALFORMED) }))]).invoke, judge: judge.invoke, signal },
      deadlineMs: Date.now() + 3_600_000, reserveMs: 1000, nowMs: Date.now });
    await source.prepare();
    await source.next()[0]!.execute!(RUN);
    const findings = Object.fromEntries(store.listEventsOfKinds(MISSION, ['g2.finding'])
      .map(e => JSON.parse(e.payload ?? '{}') as Record<string, unknown>).map(x => [x.experimentId, x.classification]));
    assert.deepEqual(findings, { 'exp-fail': 'confirmed-defect', 'exp-malformed': 'infrastructure' },
      'the Judge is reachable for a valid failure; a malformed observation cannot become a finding');
    assert.deepEqual(executed, [FAIL, FAIL, MALFORMED, MALFORMED]);
    assert.equal(judge.prompts.length, 1);
    assert.match(judge.prompts[0]!, /- test_ready: AssertionError: expected False, observed True/u, 'the parsed error reaches the Judge');
    assert.ok(source.obligations().includes('observation-incomplete:exp-malformed'));
  } finally { store.close(); s.close(); }
});
