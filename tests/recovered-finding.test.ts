import test from 'node:test';
import assert from 'node:assert/strict';
import { adjudicateHypothesis } from '../src/m3/adjudication.js';
import { runSimulatedBlackBoxExperiment } from '../src/m3/black-box-runner.js';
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
