import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { hashBaselineEvidence } from '../src/adapters/omega.js';
import { runProductionSonar, type IsolatedSonarLauncher, type SonarAssignment, type SonarInvocation } from '../src/adapters/sonar-worker.js';
import { effectiveMissionIdentity } from '../src/contracts/mission-identity.js';
import { DEFAULT_RUNTIME_INFERENCE, type MissionConfig } from '../src/contracts/mission.js';
import { LedgerStore } from '../src/ledger/store.js';
import { runProductionM1 } from '../src/local/production-m1.js';
import { APPROVED_BASELINE_TREE } from '../src/local/snapshot-baseline.js';
import { runMissionBaseline } from '../src/mission-baseline.js';
import { fakeTirionInstallation } from './fake-tirion-installation.js';
import type { TirionInstallation } from '../src/local/production-tirion.js';

const gate = 'get_project_quality_gate_status';
const issues = 'search_sonar_issues_in_projects';
const session = 'sess_0123456789abcdef';
const project = 'synthetic:project';
const missionId = 'sonar-fixture';
const now = Date.parse('2030-01-01T00:00:00Z');
const deadlineUtc = '2030-01-01T06:00:00Z';
const noLaunch: IsolatedSonarLauncher = async () => assert.fail('unexpected launcher invocation');

async function fixture(t: TestContext, inference?: MissionConfig['inference'], legacy = false,
  dataClassification: MissionConfig['dataClassification'] = 'synthetic') {
  t.mock.method(Date, 'now', () => now);
  const dir = mkdtempSync(fileURLToPath(new URL('./.sonar-worker-', import.meta.url)));
  const targetRoot = join(dir, 'target'), operator = join(dir, 'operator');
  mkdirSync(targetRoot);
  mkdirSync(operator, { mode: 0o700 });
  const configPath = join(dir, 'mission.json'), approvalPath = join(operator, 'approval.json');
  const config: MissionConfig = {
    schemaVersion: 1, repository: 'pytransitions/transitions', baselineSha: 'bd42b38f3627e6bca7274fb4d9af2e105f75da7c',
    targetRoot, publicContractPaths: ['README.md'], allowedPaths: ['transitions/core.py'], testProfile: 'pytest',
    deadlineUtc, requestLimit: 50, concurrency: 1, paidInr: 0, publish: false, sonarRegion: 'US',
    sonarProjectKey: project, sonarOrganization: 'synthetic', dataClassification,
    ...(inference === undefined ? {} : { inference }),
  };
  function sign(value: MissionConfig) {
    const raw = `${JSON.stringify(value, null, 2)}\n`;
    const rawDigest = createHash('sha256').update(raw).digest('hex');
    writeFileSync(configPath, raw);
    writeFileSync(approvalPath, JSON.stringify({ schemaVersion: 1, configSha256: rawDigest,
      baselineSha: value.baselineSha, authorized: true }), { mode: 0o600 });
    return rawDigest;
  }
  const approved = sign(config);
  const pins = { id: missionId, baselineSha: config.baselineSha, deadlineUtc,
    configSha256: legacy ? approved : effectiveMissionIdentity(approved, config).configSha256 };
  const open = () => new LedgerStore(join(dir, 'ledger.sqlite'));
  let store = open();
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.createMission(pins);
  const proof = { baselineSha: pins.baselineSha, brokerSucceeded: true, exitCode: 0, testsPassed: 1, testsFailed: 0,
    timedOut: false, oom: false, stdoutTruncated: false, stderrTruncated: false, provenance: {
      imageId: `sha256:${'a'.repeat(64)}`, baseImageId: `sha256:${'b'.repeat(64)}`, sourceTreeDigest: APPROVED_BASELINE_TREE,
      sourceArchiveSha256: 'c'.repeat(64), wheelManifestDigest: 'd'.repeat(64), wheelArchiveSha256: 'e'.repeat(64),
      containerId: 'f'.repeat(64), testsSkipped: 0,
    } };
  await runMissionBaseline(store, pins, { requireProductionProof: true, preflight: () => pins,
    baseline: async () => ({ ...proof, evidenceSha256: hashBaselineEvidence(pins, proof) }) });
  const assignment: SonarAssignment = { missionId, role: 'sonar', operation: gate, mode: 'ask', attemptId: 'first',
    schemaPath: join(dir, 'schema.json') };
  return { config, configPath, approvalPath, approved, pins, roleRoot: operator, sign, reopen() { store.close(); store = open(); },
    coordinate: (tirion: TirionInstallation = { roleRoot: operator, omega: 'invalid', tirion: 'invalid' },
      mode: 'ask' | 'build' = 'ask') => runProductionM1({ baselineWorkspace: dir, configPath, approvalPath,
      ledgerPath: join(dir, 'ledger.sqlite'), assignment: { ...assignment, mode }, tirion }),
    invalidateCheckpoint() {
      const mission = store.getMission(missionId)!;
      store.appendEvent(missionId, mission.seq, 'fixture', null, { state: 'BASELINED', checkpoint: '{}' });
    },
    attempts: () => store.listInferenceAttempts(missionId),
    run: (launch: IsolatedSonarLauncher, change: Partial<SonarAssignment> = {}) =>
      runProductionSonar(store, configPath, approvalPath, { ...assignment, ...change }, launch) };
}

type Event = { type: string; data: Record<string, unknown> };
function capture(call: SonarInvocation, operation: SonarAssignment['operation'],
  alter?: (events: Event[], aggregate: Record<string, unknown>) => void) {
  const stageOne = call.stage === 'investigation';
  const name = `mcp__sonarqube_ci__${operation}`;
  const count = stageOne ? 1 : 0;
  const events: Event[] = [{ type: 'stream_header', data: { schema_version: 1, session_id: session } }];
  if (stageOne) events.push({ type: 'tool_call_started', data: { call_id: 'synthetic', name,
    arguments: operation === gate ? { projectKey: project } : { projectKeys: [project], pageSize: 5 } } },
  { type: 'tool_call_completed', data: { call_id: 'synthetic', tool_name: name, status: 'Success',
    content: { isError: false, text: 'synthetic data' }, cost_hint: { truncated: false },
    receipt: { output_sha256: 'a'.repeat(64) } } });
  events.push({ type: 'run_outcome', data: { outcome: { status: 'completed' } } });
  const aggregate = { session_id: session, schema_version: 1, exit_code: 0, exit_classification: 'success',
    sandbox_degraded: false, approval_bypass: false, outcome: { status: 'completed' },
    final_text: '{"observed":true}', permissions: { mode: 'fail-on-ask', auto_approved: 0, denied: 0 },
    tools: { calls: count, successes: count, errors: 0, denials: 0 }, effective_restrictions: {
      deny_patterns: ['*'], max_model_requests: 1, no_subagents: true, no_memory_auto_save: true,
    }, usage: { turn: { input_tokens: 20, cached_input_tokens: 10, output_tokens: 4,
      provider_request_attempts: 1, subscription_covered_usd_micros: 0 } } };
  alter?.(events, aggregate);
  return { invocationId: call.invocationId, providerProfile: call.settings.providerProfile, baseModel: call.settings.baseModel,
    jsonl: events.map(event => JSON.stringify(event)).join('\n'), aggregate: JSON.stringify(aggregate) };
}

const openai = { providerProfile: 'openai', baseModel: 'gpt-4.1-mini' };
test('only the named operations get an exact one-call Sonar grant; other roles, tools and modes never launch', async t => {
  const f = await fixture(t, { ...openai, tokensPerMinute: 500_000 });
  await assert.rejects(f.run(noLaunch, { role: 'scout' as 'sonar' }), /Unsupported M1 worker assignment/);
  await assert.rejects(f.run(noLaunch, { operation: 'shell' as typeof gate }), /Unsupported M1 worker assignment/);
  await assert.rejects(f.run(noLaunch, { mode: 'plan' as 'ask' }), /Unsupported M1 worker assignment/);
  assert.deepEqual(f.attempts(), []);
  for (const operation of [gate, issues] as const) {
    const result = await f.run(async call => {
      assert.equal(call.stage, 'investigation');
      assert.equal(call.settings.inherit, false);
      assert.equal(call.settings.paidFallback, false);
      assert.equal(call.settings.autoApproval, false);
      assert.deepEqual(call.settings.mcpServers, ['sonarqube_ci']);
      assert.deepEqual(call.settings.mcpCredentialBindings, ['sonarqube_ci']);
      assert.deepEqual(call.settings.toolAllowlist, [{ name: `mcp__sonarqube_ci__${operation}`, maxCalls: 1,
        exactArgumentsJson: JSON.stringify(operation === gate ? { projectKey: project } : { projectKeys: [project], pageSize: 5 }) }]);
      for (const pair of [['--shell-sandbox', 'required'], ['--prompt-permission-mode', 'fail-on-ask'],
        ['--build-provider-profile', openai.providerProfile], ['--build-base-model', openai.baseModel]]) {
        assert.equal(call.args[call.args.indexOf(pair[0]) + 1], pair[1]);
      }
      assert.ok(call.args.includes('--no-subagents') && call.args.includes('--no-memory-auto-save'));
      assert.ok(call.args.includes('--output-schema') && !call.args.includes('--resume'));
      assert.ok(!call.args.includes('--mcp-config'));
      return capture(call, operation);
    }, { mode: 'build', operation, attemptId: operation });
    assert.equal(result.receipt.toolName, `mcp__sonarqube_ci__${operation}`);
    assert.equal(result.resumeUsage, undefined);
  }
});

test('default Gemini Ask resumes the same session with isolated settings and no tools or MCP binding', async t => {
  const f = await fixture(t);
  const calls: SonarInvocation[] = [];
  const result = await f.run(async call => {
    calls.push(call);
    const row = f.attempts().find(attempt => attempt.id === call.invocationId);
    const requests = calls.length === 1 ? 4 : 1;
    assert.equal(row?.status, 'reserved');
    assert.equal(row?.reservedRequests, requests);
    assert.equal(row?.reservedTokens, (32_768 + 1024) * requests);
    assert.equal(call.settings.providerProfile, DEFAULT_RUNTIME_INFERENCE.providerProfile);
    assert.equal(call.settings.baseModel, DEFAULT_RUNTIME_INFERENCE.baseModel);
    assert.ok(!call.args.includes('--build-provider-profile') && !call.args.includes('--build-base-model'));
    if (calls.length === 1) {
      assert.equal(call.schema, undefined);
      assert.deepEqual(call.settings.mcpCredentialBindings, ['sonarqube_ci']);
    } else {
      assert.equal(call.scope, calls[0].scope);
      assert.equal(call.omegaRunId, calls[0].omegaRunId);
      assert.deepEqual(call.args.slice(call.args.indexOf('--resume'), call.args.indexOf('--resume') + 4),
        ['--resume', session, '--deny-tool', '*']);
      assert.ok(call.schema && call.args.includes(`@${call.schema.path}`));
      assert.deepEqual(call.settings.mcpServers, []);
      assert.deepEqual(call.settings.mcpCredentialBindings, []);
      assert.deepEqual(call.settings.toolAllowlist, []);
      assert.equal(call.settings.inherit, false);
    }
    return capture(call, gate);
  });
  assert.equal(calls.length, 2);
  assert.equal(result.receipt.runId, calls[0].omegaRunId);
  assert.equal(result.receipt.receiptSha256, 'a'.repeat(64));
  assert.equal(result.resumeUsage?.cachedInputTokens, 10);
  assert.ok(f.attempts().every(row => row.status === 'succeeded' && row.reportedInputTokens === 20));
});

test('rejects unpaired captures, off-allowlist tool events, invalid usage and tool use on resume', async t => {
  for (const fault of ['invocation', 'session', 'tool', 'usage', 'resume-tool', 'ack'] as const) {
    await t.test(fault, async t => {
      const f = await fixture(t);
      await assert.rejects(f.run(async call => {
        const result = capture(call, gate, (events, aggregate) => {
          if (fault === 'session') aggregate.session_id = 'sess_1111111111111111';
          if (fault === 'tool') events[1].data.name = 'shell';
          if (fault === 'usage') aggregate.usage = { turn: { provider_request_attempts: 0 } };
          if (call.stage === 'schema-resume') {
            if (fault === 'resume-tool') events.splice(1, 0, { type: 'tool_call_started', data: { name: 'shell' } });
            if (fault === 'ack') aggregate.final_text = '{"observed":true,"observed":true}';
          }
        });
        return fault === 'invocation' ? { ...result, invocationId: 'other-invocation' } : result;
      }), /Unpaired|Invalid supervised Sonar receipt|Invalid Sonar acknowledgement/);
      assert.equal(f.attempts().length, fault === 'resume-tool' || fault === 'ack' ? 2 : 1);
      assert.ok(f.attempts().some(row => row.status === (fault === 'ack' ? 'succeeded' : 'unknown')));
    });
  }
});

test('restart rejects changed pins and counts ambiguous dispatch against the next deliberate retry', async t => {
  const f = await fixture(t, { ...openai, requestsPerMinute: 8, tokensPerMinute: 500_000 });
  let scope: string | undefined;
  await assert.rejects(f.run(async call => { scope = call.scope; throw new Error('synthetic reply lost'); }), /Ambiguous/);
  f.reopen();
  assert.equal(f.attempts()[0].status, 'unknown');
  await assert.rejects(f.run(noLaunch), /UNIQUE|constraint/i);
  f.sign({ ...f.config, inference: { ...openai, baseModel: 'other' } });
  await assert.rejects(f.run(noLaunch, { attemptId: 'retry' }), /pins do not match/);
  f.sign(f.config);
  writeFileSync(f.configPath, JSON.stringify(f.config));
  await assert.rejects(f.run(noLaunch, { attemptId: 'retry' }), /Invalid mission preflight/);
  f.sign(f.config);
  await f.run(async call => {
    assert.notEqual(call.scope, scope);
    assert.equal(call.settings.baseModel, openai.baseModel);
    assert.equal(f.attempts().find(row => row.id === call.invocationId)?.status, 'reserved');
    return capture(call, gate);
  }, { attemptId: 'retry' });
  assert.equal(f.attempts().reduce((total, row) => total + row.reservedRequests, 0), 8);
  await assert.rejects(f.run(noLaunch, { attemptId: 'over-budget' }), /Invalid ledger input/);
});

test('legacy byte-only baseline cannot silently acquire effective inference pins', async t => {
  const f = await fixture(t, undefined, true);
  f.reopen();
  assert.equal(f.pins.configSha256, f.approved);
  assert.notEqual(effectiveMissionIdentity(f.approved, f.config).configSha256, f.approved);
  assert.notEqual(effectiveMissionIdentity(f.approved, f.config).configSha256,
    effectiveMissionIdentity(f.approved, { ...f.config, inference: { requestsPerMinute: 14 } }).configSha256);
  await assert.rejects(f.run(noLaunch), /pins do not match/);
  assert.deepEqual(f.attempts(), []);
});

test('Google default fails closed for private Sonar data before any provider reservation or dispatch', async t => {
  const f = await fixture(t, undefined, false, 'private');
  await assert.rejects(f.run(noLaunch), /blocked for private mission data/);
  assert.deepEqual(f.attempts(), []);
});

test('M1 coordinator gates dispatch on the approved identity and a valid production checkpoint', async t => {
  const f = await fixture(t, openai);
  await assert.rejects(f.coordinate(), /Production Tirion contract or capture rejected/);
  f.sign({ ...f.config, inference: { ...openai, baseModel: 'other' } });
  await assert.rejects(f.coordinate(), /pins do not match/);
  f.sign({ ...f.config, dataClassification: 'public' });
  await assert.rejects(f.coordinate(), /pins do not match/);
  f.sign(f.config);
  f.invalidateCheckpoint();
  await assert.rejects(f.coordinate(), /Invalid Omega checkpoint/);
  assert.deepEqual(f.attempts(), []);
});

test('M1 coordinator does not upgrade a legacy baseline', async t => {
  const f = await fixture(t, openai, true);
  await assert.rejects(f.coordinate(), /pins do not match/);
  assert.deepEqual(f.attempts(), []);
});

for (const mode of ['build', 'ask'] as const) {
  test(`concrete ${mode} coordinator supervises one authorized read with private captures`, async t => {
    const provider = mode === 'ask' ? DEFAULT_RUNTIME_INFERENCE : openai;
    const f = await fixture(t, provider);
    const fake = fakeTirionInstallation(f.roleRoot, provider.providerProfile, provider.baseModel);
    const result = await f.coordinate(fake, mode);
    assert.ok('observation' in result);
    assert.equal(result.observation.receipt.toolName, 'mcp__sonarqube_ci__get_project_quality_gate_status');
    const trace = readFileSync(join(f.roleRoot, 'omega-trace'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(trace.map(record => record.resume), mode === 'ask' ? [false, true] : [false]);
    assert.equal(trace[0].childArgs.includes('--config-set'), mode === 'ask');
    assert.equal(trace[0].childArgs.includes('--build-provider-profile'), mode === 'build');
    assert.deepEqual(Object.keys(trace[0].env).sort(), ['HOME', 'TIRION_HOME', 'TMPDIR']);
    assert.match(readFileSync(join(f.roleRoot, 'permission-trace'), 'utf8'), /change_sonar_issue_status/);
    assert.ok(!readdirSync(f.roleRoot).some(name => name.startsWith('m1-tirion-') || name === '.m1-sonar-active'));
    assert.ok(f.attempts().every(attempt => attempt.status === 'succeeded'));
  });
}

test('concrete launcher refuses invalid bootstrap and failed, unpaired, or incomplete captures', async t => {
  for (const fault of ['config', 'registration', 'registration-tools', 'registration-oauth', 'permission', 'mutation', 'envelope', 'nonzero', 'timeout', 'truncated', 'unpaired', 'sandbox']) {
    await t.test(fault, async t => {
      const f = await fixture(t, openai);
      const fake = fakeTirionInstallation(f.roleRoot, openai.providerProfile, openai.baseModel, fault,
        fault === 'timeout' ? 1500 : 5000);
      await assert.rejects(f.coordinate(fake), /Ambiguous supervised Tirion dispatch/);
      const files = readdirSync(f.roleRoot);
      if (['config', 'registration', 'registration-tools', 'registration-oauth', 'permission', 'mutation', 'envelope'].includes(fault)) assert.ok(!files.includes('omega-trace'));
      assert.ok(!files.some(name => name.startsWith('m1-tirion-') || name === '.m1-sonar-active'));
      assert.equal(f.attempts()[0]?.status, 'unknown');
    });
  }
});
