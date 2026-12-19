import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { MissionConfig } from '../src/contracts/mission.js';
import { productionM2Models, simulatedM2ModelLaunch } from '../src/local/production-m2-models.js';
import type { RunStage } from '../src/m2/stage-journal.js';

const omegaChild = String.raw`
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const a = process.argv.slice(2);
const value = key => a[a.indexOf(key) + 1];
assert.deepEqual(a.slice(0, 2), ['subagent', 'run']);
assert.ok(a.includes('--json') && !a.includes('--inherit-env'));
assert.equal(value('--task'), 'Execute isolated M2 turn.');
assert.equal(value('--cwd'), process.cwd());
assert.ok(!JSON.stringify(a).includes('FIXTURE_SECRET_SOURCE'));
const keys = a.flatMap((v, i) => v === '--pass-env' ? [a[i + 1]] : []);
assert.deepEqual(keys, ['HOME','TIRION_HOME','TMPDIR']);
assert.deepEqual(Object.keys(process.env).sort(), keys);
const child = spawnSync(value('--command'), a.filter(x => x.startsWith('--arg=')).map(x => x.slice(6)), {
  cwd: value('--cwd'), env: Object.fromEntries(keys.map(k => [k, process.env[k]])),
  shell: false, input: 'OMEGA_STDIN_MUST_NOT_REACH_TIRION', encoding: 'utf8', maxBuffer: 65536,
});
if (child.error) throw child.error;
const ok = child.status === 0;
process.stdout.write(JSON.stringify({status:ok ? 'succeeded' : 'failed',
  subagentSession:{id:'subagent_session_12345678-1234-1234-1234-123456789abc'},
  result:{status:ok ? 'succeeded' : 'failed', exitCode:child.status, cancelled:false,timedOut:false,
    stdout:child.stdout,stderr:child.stderr,
    evidence:{stdoutBytes:Buffer.byteLength(child.stdout),stderrBytes:Buffer.byteLength(child.stderr)}}}));
`;

const tirionChild = String.raw`
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { dirname, basename, join } = require('node:path');
const args = process.argv.slice(2);
const value = key => { assert.ok(args.includes(key), key); return args[args.indexOf(key) + 1]; };
const home = process.env.HOME, scope = dirname(process.cwd());
assert.deepEqual(Object.keys(process.env).sort(), ['HOME','TIRION_HOME','TMPDIR']);
assert.equal(process.env.TIRION_HOME, home);
assert.equal(process.env.TMPDIR, join(scope, 'tmp'));
assert.equal(process.cwd(), join(scope, 'workspace'));
assert.deepEqual(fs.readdirSync(process.cwd()), ['tirion-settings.toml']);
assert.equal(fs.readFileSync('tirion-settings.toml', 'utf8'), '');
const credentials = join(home, 'auth', 'provider-credentials.json');
const direct = fs.existsSync(credentials);
if (direct) {
  assert.equal(dirname(scope), home);
  const command = args.slice(2,4).join('.');
  if (args[0] === '--version') {
    process.stdout.write(fs.existsSync(join(home,'version-canary')) ?
      'tirion 0.0.0\n' : 'tirion 0.4.0.980+ed94bc524628\n');
    process.exit(0);
  }
  if (command === 'config.dump') {
    process.stdout.write('[provider_profiles.google]\n'
      + 'request_max_retries = ' + (fs.existsSync(join(home,'retry-canary'))?'1':'0') + '\n'
      + 'stream_reconnect_max_retries_without_progress = 0\n'
      + 'stream_connect_failure_retry_window_ms = 0\ncapacity_retry_window_ms = 0\n');
    process.exit(0);
  }
  const native = {
    'config.validate':{ok:true},
    'config.show':{value:'google/gemini-3.5-flash-lite',source:'user'},
    'mcp.list':fs.existsSync(join(home,'mcp-canary'))?[{name:'unexpected'}]:[],
    'auth.list':[{profile:'google',scope:'User',active:true,path:credentials}],
    'auth.status':{statuses:[{provider:'google',status:'ok',effective_source:'stored (User)',file_backed:true,
      env_set:false,fallback_env_set:false,credentials_json_env_set:false,oauth:false}]},
  };
  if (Object.hasOwn(native,command)) {
    process.stdout.write(JSON.stringify({schema:1,command,data:native[command]}));
    process.exit(0);
  }
} else {
  assert.equal(dirname(home), scope);
  assert.deepEqual(fs.readdirSync(home), ['config']);
  assert.deepEqual(fs.readdirSync(join(home,'config')), ['user-settings.toml']);
  assert.equal(fs.readFileSync(join(home,'config','user-settings.toml'), 'utf8'),
    '[config_sets.arima_m2.roles]\nask = "google/gemini-3.5-flash-lite"\n');
}
assert.equal(value('--config-set'), 'arima_m2');
assert.equal(value('--mode'), 'ask');
assert.equal(value('--build-provider-profile'), 'google');
assert.equal(value('--build-base-model'), 'gemini-3.5-flash-lite');
assert.equal(value('--shell-sandbox'), 'required');
assert.equal(value('--prompt-permission-mode'), 'fail-on-ask');
assert.equal(value('--deny-tool'), '*');
assert.equal(value('--max-model-requests'), '1');
if (direct) assert.equal(value('--max-output-tokens'), '4096');
assert.equal(value('--format'), 'result-json');
assert.equal(value('--prompt'), '-');
assert.ok(args.includes('--no-subagents') && args.includes('--no-memory-auto-save'));
assert.ok(!args.some(x => /^--(?:allow-|mcp)/.test(x)));
assert.ok(!JSON.stringify(args).includes('FIXTURE_SECRET_SOURCE'));
const prompt = fs.readFileSync(0, 'utf8');
const role = basename(scope).match(/^m2-(investigation|blue|challenge|white-red|black-red)-/)[1];
assert.equal(value('--session-storage-dir'), join(scope, 'sessions'));
const session = 'sess_' + createHash('sha256').update(role).digest('hex').slice(0, 16);
const state = join(value('--session-storage-dir'), session);
const resume = args.includes('--resume');
assert.equal(args.includes('--output-schema'), resume || direct);
const payload = role === 'white-red' || role === 'black-red' ? {hypotheses:[]} :
  role === 'challenge' ? {oracleId:'fixture', status:'pass'} :
  role === 'blue' ? {path:'transitions/core.py', source:'LABEL = "fixed"\n'} :
  {schemaVersion:1,findingId:'fixture-finding',baselineSha:'a'.repeat(40),oracleId:'fixture',
   hypothesis:'rule-violation-at-location',artifactIds:['b'.repeat(64)]};
if (resume || direct) {
  assert.equal(value('--output-schema-retries'), '0');
  assert.equal(value('--output-schema'), '@' + join(scope, 'schema.json'));
  const schema = JSON.parse(fs.readFileSync(value('--output-schema').slice(1), 'utf8'));
  // Mirror Tirion 0.4.0, which refuses any other JSON Schema keyword before dispatch.
  const allowed = ['type','properties','required','additionalProperties','items','enum','anyOf'];
  const walk = node => { if (Array.isArray(node)) return node.forEach(walk); if (!node || typeof node !== 'object') return;
    for (const [k, v] of Object.entries(node)) { if (!allowed.includes(k)) { process.stderr.write('unsupported JSON Schema keyword ' + k); process.exit(2); }
      if (k === 'properties') Object.values(v).forEach(walk); else if (k === 'items' || k === 'anyOf') walk(v); } };
  walk(schema);
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required.sort(), Object.keys(payload).sort());
}
if (resume) {
  assert.equal(value('--resume'), session);
  assert.equal(fs.readFileSync(state, 'utf8'), role);
  assert.equal(prompt, 'Return only the structured JSON for the preceding task. No tools.');
} else {
  assert.deepEqual(fs.readdirSync(value('--session-storage-dir')), []);
  fs.writeFileSync(state, role, {flag:'wx'});
  const data = JSON.parse(prompt.split('\n').at(-1));
  if (role === 'blue') {
    assert.deepEqual(Object.keys(data).sort(), ['baselineSha','finding','oracleId','source','testHash']);
    assert.equal(data.source, 'FIXTURE_SECRET_SOURCE');
  } else if (role === 'white-red') {
    assert.deepEqual(Object.keys(data).sort(), ['approvedInvariants','baselineSha','exploration','runnerInterface','sourceOutline','testNames']);
  } else if (role === 'black-red') {
    assert.deepEqual(Object.keys(data).sort(), ['approvedInvariants','baselineSha','exploration','publicContract','runnerInterface']);
    assert.ok(!prompt.includes('FIXTURE_SECRET_SOURCE'));
  } else if (role === 'challenge') assert.deepEqual(data, {
    contract:{oracleId:'fixture',invariant:'authorized-static-rule'},observation:'contract-holds',
  });
  else assert.deepEqual(Object.keys(data).sort(), ['artifactIds','baselineSha','finding','oracleId']);
}
const usage = {input_tokens:10,cached_input_tokens:3,output_tokens:5,provider_request_attempts:1};
const sessionOverrun = fs.existsSync(join(home,'session-overrun-canary'));
process.stdout.write(JSON.stringify({session_id:session,schema_version:1,provider:'google',model_steps:sessionOverrun?2:1,
  configured_model:'gemini-3.5-flash-lite',effective_model:fs.existsSync(join(home,'model-route-canary'))?'unapproved':'gemini-3.5-flash-lite',
  exit_code:0,exit_classification:'success',outcome:{status:'completed'},sandbox_degraded:false,approval_bypass:false,
  final_text:resume || direct ? JSON.stringify(payload) : 'analysis',permissions:{mode:'fail-on-ask',denied:0,auto_approved:0},
  tools:{calls:0,successes:0,errors:0,denials:0},
  effective_restrictions:{max_model_requests:1,no_subagents:true,no_memory_auto_save:true,deny_patterns:['*']},
  usage:{turn:usage,session:sessionOverrun?{...usage,input_tokens:20,output_tokens:10,provider_request_attempts:2}:usage}}));
`;

function fixture(t: TestContext) {
  const root = mkdtempSync('/tmp/arima-m2-model-fixture-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const roleRoot = join(root, 'roles'), scratch = join(root, 'scratch'), targetRoot = join(root, 'target');
  mkdirSync(roleRoot, { mode: 0o700 });
  const omega = join(root, 'fake-omega.cjs'), tirion = join(root, 'fake-tirion.cjs');
  for (const [file, code] of [[omega, omegaChild], [tirion, tirionChild]]) {
    const shebang = file === omega ? '/usr/bin/env nonexistent-node' : process.execPath;
    writeFileSync(file, `#!${shebang}\n${code}`, { mode: 0o700 });
  }
  // A required Sonar registration canary in the parent home must not be loaded.
  mkdirSync(join(roleRoot, 'config'), { mode: 0o700 });
  writeFileSync(join(roleRoot, 'config', 'user-settings.toml'), '# SONAR_REQUIRED_MCP_CANARY', { mode: 0o600 });
  const installation = { roleRoot, omega, tirion };
  const config = { targetRoot, dataClassification: 'synthetic', deadlineUtc: new Date(Date.now() + 60_000).toISOString() } as MissionConfig;
  return { installation, config, scratch, root, roleRoot, models: simulatedM2ModelLaunch(installation, config, scratch) };
}

const linuxOnly = { skip: process.platform !== 'linux' };
const signal = new AbortController().signal;
const input = { finding: { id: 'fixture-finding', path: 'transitions/core.py', key: 'simulated', rule: 'fixture:format',
  severity: 'MAJOR' as const, line: 1 }, baselineSha: 'a'.repeat(40), oracleId: 'fixture' };
const investigation = { ...input, artifactIds: ['b'.repeat(64)] };

test('simulated Omega executes the stdin trampoline and Tirion; Gemini resumes each separate role session', linuxOnly, async t => {
  const { models, roleRoot } = fixture(t);
  const stages: { stage: string; session: string; evidence: string }[] = [];
  const run: RunStage = async (stage, dispatch) => {
    const receipt = await dispatch();
    assert.deepEqual(receipt.usage, { providerAttempts: 1, inputTokens: 10, cachedInputTokens: 3, outputTokens: 5 });
    stages.push({ stage, session: receipt.session, evidence: receipt.evidenceSha256 });
    return receipt;
  };
  assert.equal((await models.investigate(investigation, run, signal)).findingId, input.finding.id);
  const blue = { ...input, testHash: 'c'.repeat(64), source: 'FIXTURE_SECRET_SOURCE', worktree: 'not forwarded' };
  assert.equal(await models.blue(blue, run, signal), 'LABEL = "fixed"\n');
  const challenge = await models.challenge({ contract: { oracleId: 'fixture', invariant: 'authorized-static-rule' },
    observation: 'contract-holds' }, run, signal);
  assert.equal(challenge.status, 'pass');
  assert.equal(challenge.origin, 'simulated');
  assert.deepEqual(stages.map(x => x.stage), ['initial', 'resume', 'initial', 'resume', 'initial', 'resume']);
  assert.equal(new Set(stages.map(x => x.session)).size, 3);
  assert.equal(new Set(stages.map(x => x.evidence)).size, 6);
  for (const i of [0, 2, 4]) assert.equal(stages[i].session, stages[i + 1].session);
  assert.deepEqual(readdirSync(roleRoot), ['config']);
});

test('production does not reuse Sonar HOME or launch without verified native Google auth', linuxOnly, t => {
  const { installation, config, scratch, roleRoot, root } = fixture(t);
  const publicConfig = { ...config, dataClassification: 'public' as const };
  assert.throws(() => productionM2Models(installation, config, scratch), /Invalid M2 evidence/);
  assert.throws(() => productionM2Models(installation, { ...config, dataClassification: 'private' }, scratch), /Invalid M2 evidence/);
  assert.throws(() => productionM2Models(installation, publicConfig, scratch), { reason: 'google-role-auth-unavailable' });
  const separate = join(root, 'model-auth');
  const symlink = join(root, 'alias');
  mkdirSync(separate, { mode: 0o700 });
  symlinkSync(roleRoot, symlink);
  for (const modelAuthRoot of [roleRoot, join(roleRoot, 'child'), symlink, join(root, 'missing')]) {
    assert.throws(() => productionM2Models({ ...installation, modelAuthRoot }, publicConfig, scratch),
      { reason: 'model-auth-root-invalid' });
  }
  chmodSync(separate, 0o755);
  assert.throws(() => productionM2Models({ ...installation, modelAuthRoot: separate }, publicConfig, scratch),
    { reason: 'model-auth-root-invalid' });
  chmodSync(separate, 0o700);
  assert.throws(() => productionM2Models({ ...installation, modelAuthRoot: separate }, publicConfig, scratch),
    { reason: 'model-auth-provisioning-unverified' });
  assert.deepEqual(readdirSync(separate), []);
  assert.deepEqual(readdirSync(roleRoot), ['config']);
});

test('the conditioned M2 launcher checks native auth and blocks an effective MCP registration before dispatch', linuxOnly, async t => {
  const { installation, config, scratch, root } = fixture(t);
  const modelAuthRoot = join(root, 'model-only');
  for (const sub of ['', 'auth', 'config']) mkdirSync(join(modelAuthRoot, sub), { mode: 0o700 });
  writeFileSync(join(modelAuthRoot, 'auth', 'provider-credentials.json'), '{}', { mode: 0o600 });
  const configPath = join(modelAuthRoot, 'config', 'user-settings.toml');
  const configText = [
    'schema_version = 1', '[provider_profiles]', '[provider_profiles.google]',
    'request_max_retries = 0', 'stream_reconnect_max_retries_without_progress = 0',
    'stream_connect_failure_retry_window_ms = 0', 'capacity_retry_window_ms = 0',
    '[provider_profiles.google.authentication]', '[provider_profiles.google.authentication.primary]',
    'source = "stored"', 'scope = "user"', `key = "TIRION_CREDENTIAL_${'A'.repeat(32)}"`,
    '[config_sets.arima_m2.roles]', 'ask = "google/gemini-3.5-flash-lite"', '',
  ].join('\n');
  writeFileSync(configPath, configText.replace('request_max_retries = 0', 'request_max_retries = 1'), { mode: 0o600 });
  const createModels = () => productionM2Models({ ...installation, modelAuthRoot },
    { ...config, dataClassification: 'public' }, scratch);
  assert.throws(createModels, { reason: 'model-request-policy-unverified' });
  writeFileSync(configPath, configText);
  const models = createModels();
  for (const name of ['version-canary', 'retry-canary']) {
    const marker = join(modelAuthRoot, name);
    writeFileSync(marker, '');
    await assert.rejects(models.investigate(investigation, async () => assert.fail('dispatched with unverified request policy'), signal),
      { reason: 'model-request-policy-unverified' });
    rmSync(marker);
  }
  writeFileSync(join(modelAuthRoot, 'mcp-canary'), '');
  await assert.rejects(models.investigate(investigation, async () => assert.fail('dispatched with MCP'), signal),
    { reason: 'model-auth-provisioning-unverified' });
  rmSync(join(modelAuthRoot, 'mcp-canary'));
  writeFileSync(join(modelAuthRoot, 'model-route-canary'), '');
  await assert.rejects(models.investigate(investigation, (_stage, dispatch) => dispatch(), signal), /Invalid M2 evidence/);
  rmSync(join(modelAuthRoot, 'model-route-canary'));
  assert.equal((await models.investigate(investigation, (_stage, dispatch) => dispatch(), signal)).findingId, input.finding.id);
  writeFileSync(join(modelAuthRoot, 'session-overrun-canary'), '');
  await assert.rejects(models.investigate(investigation, async (_stage, dispatch) => {
    const receipt = await dispatch();
    assert.equal(receipt.modelSteps, 2);
    assert.equal(receipt.usage.providerAttempts, 2);
    assert.equal(receipt.usage.inputTokens, 20);
    throw new Error('fixture budget guard');
  }, signal), /fixture budget guard/);
});

for (const tamper of ['mode', 'inode', 'symlink', 'root moved'] as const) {
  test(`simulated cleanup refuses changed ownership boundary: ${tamper}`, linuxOnly, async t => {
    const { models, root, roleRoot } = fixture(t);
    let marker = '', recordRoot = roleRoot;
    const run: RunStage = async (name, dispatch) => {
      const receipt = await dispatch();
      if (name === 'resume') {
        const entry = readdirSync(roleRoot).find(x => x.startsWith('m2-investigation-'))!;
        const scope = join(roleRoot, entry);
        let retained = scope;
        if (tamper === 'mode') chmodSync(scope, 0o755);
        else if (tamper === 'root moved') {
          recordRoot = join(root, 'moved-root');
          renameSync(roleRoot, recordRoot);
          mkdirSync(roleRoot, { mode: 0o700 });
          retained = join(recordRoot, entry);
        } else {
          renameSync(scope, join(roleRoot, 'moved-scope'));
          if (tamper === 'inode') mkdirSync(scope, { mode: 0o700 });
          else {
            retained = join(root, 'outside');
            mkdirSync(retained, { mode: 0o700 });
            symlinkSync(retained, scope);
          }
        }
        marker = join(retained, 'retain');
        writeFileSync(marker, 'not owned for deletion');
      }
      return receipt;
    };
    await assert.rejects(models.investigate(investigation, run, signal), /M2 Tirion scope cleanup failed/);
    assert.equal(readFileSync(marker, 'utf8'), 'not owned for deletion');
    assert.deepEqual(JSON.parse(readFileSync(join(recordRoot, 'm2-cleanup-failures.jsonl'), 'utf8')),
      { event: 'm2-scope-cleanup-failed', role: 'investigation' });
  });
}

test('White Red and Black Red run as separate tool-denied sessions with strict schemas and role-scoped inputs', linuxOnly, async t => {
  const { models } = fixture(t);
  const stages: { stage: string; session: string }[] = [];
  const run: RunStage = async (stage, dispatch) => {
    const receipt = await dispatch();
    stages.push({ stage, session: receipt.session });
    return receipt;
  };
  const exploration = { minimumFeatures: 2, featureCatalogue: ['queued: q'], experiments: 0, coveredFeaturePairs: [], uncoveredFeatures: ['queued'] };
  const base = { baselineSha: 'a'.repeat(40), runnerInterface: 'runner', approvedInvariants: [{ id: 'inv', statement: 's', component: 'c' }],
    exploration };
  const white = await models.whiteRed({ ...base, sourceOutline: 'class Machine:', testNames: ['test_x'] }, run, signal);
  const black = await models.blackRed({ ...base, publicContract: '# Transitions' }, run, signal);
  assert.deepEqual(JSON.parse(white.text), { hypotheses: [] });
  assert.deepEqual(JSON.parse(black.text), { hypotheses: [] });
  assert.notEqual(white.session, black.session);
  assert.deepEqual(stages.map(x => x.stage), ['initial', 'resume', 'initial', 'resume']);
});

test('model output schemas use only keywords Tirion accepts; others are refused before any reservation', async t => {
  const { assertTirionOutputSchema, redRoleOutputSchema } = await import('../src/local/production-m2-models.js');
  assert.doesNotThrow(() => assertTirionOutputSchema(redRoleOutputSchema()));
  for (const bad of [{ type: 'array', maxItems: 3, items: { type: 'string' } }, { type: 'integer', minimum: 0 },
    { type: 'object', properties: { a: { type: 'integer', maximum: 3 } } }]) assert.throws(() => assertTirionOutputSchema(bad));
  const { models } = fixture(t);
  let dispatched = 0;
  const run: RunStage = async (_stage, dispatch) => { dispatched++; return dispatch(); };
  const base = { baselineSha: 'a'.repeat(40), runnerInterface: 'runner', approvedInvariants: [],
    exploration: { minimumFeatures: 2, featureCatalogue: [], experiments: 0, coveredFeaturePairs: [], uncoveredFeatures: [] } };
  await models.whiteRed({ ...base, sourceOutline: 'class Machine:', testNames: [] }, run, signal);
  assert.equal(dispatched, 2);
});
