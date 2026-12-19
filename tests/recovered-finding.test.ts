import test from 'node:test';
import assert from 'node:assert/strict';
import { adjudicateHypothesis } from '../src/m3/adjudication.js';
import { runSimulatedBlackBoxExperiment } from '../src/m3/black-box-runner.js';
import type { ExperimentResult } from '../src/m3/contracts.js';
import { expectedRunId } from '../src/m3/property-adjudication.js';
import { recoverDiscovery } from '../src/m3/recovered-finding.js';
import { scannerBaselineSha } from '../src/contracts/baseline-pins.js';
import { hypothesis, oracle } from './omega-durable-scheduler-fixture.js';

const makeValue = async () => {
  const runs = [
    await runSimulatedBlackBoxExperiment(hypothesis.experimentSpec, { targetSha: scannerBaselineSha, seed: 1, runIndex: 0 }),
    await runSimulatedBlackBoxExperiment(hypothesis.experimentSpec, { targetSha: scannerBaselineSha, seed: 2, runIndex: 1 }),
  ] as const;
  const finding = adjudicateHypothesis({ hypothesis, oracle, baselineSha: scannerBaselineSha, runs });
  return { finding, runs };
};

test('recovers a genuine simulated discovery', async () => {
  const value = await makeValue();
  assert.deepEqual(recoverDiscovery({ value, hypothesis, oracle, baselineSha: scannerBaselineSha, origin: 'simulated' })?.finding,
    value.finding);
});

test('rejects invalid recovered discovery evidence', async () => {
  const value = await makeValue();
  const changed = (overrides: Record<string, unknown>) => ({ ...value, ...overrides });
  const bad = [
    changed({ finding: { ...value.finding, classification: 'forged' } }),
    changed({ finding: { ...value.finding, observed: 'forged' } }),
    changed({ runs: [...value.runs].reverse() }),
    changed({ runs: [value.runs[0], { ...value.runs[1], status: 'infra_error' }] }),
    changed({ runs: [value.runs[0], { ...value.runs[1], seed: value.runs[0].seed }] }),
    value, { ...value, runs: undefined }, null, [], 'invalid',
  ];
  for (const candidate of bad) assert.equal(recoverDiscovery({ value: candidate, hypothesis, oracle,
    baselineSha: scannerBaselineSha, origin: candidate === value ? 'live' : 'simulated' }), null);
  const withoutArtifact = { ...value, runs: [value.runs[0], { ...value.runs[1], artifactIds: [] }] };
  assert.equal(recoverDiscovery({ value: withoutArtifact, hypothesis, oracle, baselineSha: scannerBaselineSha, origin: 'simulated' }), null);
  assert.equal(recoverDiscovery({ value, hypothesis, oracle, baselineSha: 'different', origin: 'simulated' }), null);
});

test('a live receipt is evidence only on the mission\'s own pinned discovery image', async () => {
  const image = 'sha256:' + 'd'.repeat(64);
  const sim = await makeValue();
  const runs = sim.runs.map((run, i) => {
    const live = { ...run, origin: 'live' as const, runnerVersion: 'docker-p0-v1', imageDigest: image };
    const id = expectedRunId(live, scannerBaselineSha, hypothesis.experimentSpec, i as 0 | 1);
    return { ...live, id, artifactIds: [`exp:${id}`] };
  }) as unknown as readonly [ExperimentResult, ExperimentResult];
  const value = { finding: adjudicateHypothesis({ hypothesis, oracle, baselineSha: scannerBaselineSha, runs }), runs };
  const recover = (missionImageIds?: ReadonlySet<string>) => recoverDiscovery({ value, hypothesis, oracle,
    baselineSha: scannerBaselineSha, origin: 'live', ...(missionImageIds ? { missionImageIds } : {}) });
  assert.deepEqual(recover(new Set([image]))?.finding, value.finding);
  assert.equal(recover(new Set(['sha256:' + 'e'.repeat(64)])), null); // a different (substituted) image
  assert.equal(recover(new Set()), null); // no image recorded for this mission
  assert.equal(recover(), null);
});
