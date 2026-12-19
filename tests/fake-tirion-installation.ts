import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sonarAskConfigSet } from '../src/local/production-tirion.js';

export function fakeTirionInstallation(root: string, profile: string, model: string, fault = '', timeoutMs = 5000) {
  const omega = join(root, 'fake omega.cjs'), tirion = join(root, 'fake tirion.cjs');
  const proxy = fileURLToPath(new URL('../src/cli/sonar-mcp.js', import.meta.url));
  const set = sonarAskConfigSet(profile, model);
  const tool = 'mcp__sonarqube_ci__get_project_quality_gate_status';
  const source = String.raw`
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const args = process.argv.slice(2);
const val = (name) => args[args.indexOf(name) + 1];
const emit = value => fs.writeSync(1,JSON.stringify(value) + '\n');
const session = 'sess_0123456789abcdef';
const root = process.env.TIRION_HOME;
const key = require('node:crypto').createHash('sha256').update(process.cwd()).digest('hex').slice(0,32);
const local = path.join(root,'workspaces','workspace-'+key,'config','local-settings.toml');
const stamp = (file, value) => fs.appendFileSync(path.join(root,file),JSON.stringify(value)+'\n',{mode:0o600});
assert.deepEqual(Object.keys(process.env).sort(), ['HOME','TIRION_HOME','TMPDIR']);
assert.equal(process.env.HOME, root);
if (args[0] === 'subagent') {
  assert.equal(args[1],'run');
  const pass = args.flatMap((item,i)=>item === '--pass-env' ? [args[i+1]] : []);
  assert.deepEqual(pass, ['HOME','TIRION_HOME','TMPDIR']);
  const childArgs = args.filter(a=>a.startsWith('--arg=')).map(a=>a.slice(6));
  const resume = childArgs.includes('--resume');
  stamp('omega-trace', {childArgs,resume,task:val('--task'), env:process.env});
  if (fault === 'timeout') { setInterval(()=>{},1000); }
  else if (fault === 'nonzero') { process.exitCode=5; }
  else {
    const child = spawnSync(val('--command'), childArgs, {shell:false,cwd:val('--cwd'),env:process.env, encoding:'utf8'});
    if (child.status !== 0) { process.stderr.write(child.stderr); process.exitCode=6; }
    else emit({status:'succeeded', subagentSession:{id:'subagent_session_12345678-1234-1234-1234-123456789abc'},
      result:{status:'succeeded',exitCode:0,cancelled:false,timedOut:false,stdout:child.stdout,stderr:'',
        evidence:{stdoutBytes:Buffer.byteLength(child.stdout)+(fault==='truncated'?1:0),stderrBytes:0}}});
  }
} else {
  let rest = args;
  if (rest[0] === '--config-set') { assert.equal(rest[1], configSet); rest=rest.slice(2); }
  const wrap = data => emit({schema:1,command:fault==='envelope'?'unexpected.command':rest[0]+'.'+rest[1],data});
  if (rest[0] === 'config' && rest[1] === 'init') {
    assert.deepEqual(rest,['config','init','--local','--json']);
    fs.mkdirSync(path.dirname(local),{recursive:true,mode:0o700});
    const contents = '# fixture\n';
    fs.writeFileSync(local,contents,{flag:'wx',mode:0o600});
    wrap({scope:'local',path:local,contents});
  } else if (rest[0] === 'config') {
    assert.deepEqual(rest,['config','validate','--strict','--json']);
    wrap({ok:fault!=='config'});
  } else if (rest[0] === 'mcp' && rest[1] === 'list') {
    const disabled = fs.readFileSync(local,'utf8').includes('enabled = false');
    wrap([{name:'sonarqube_ci',enabled:!disabled,required:true}]);
  } else if (rest[0] === 'mcp') {
    assert.deepEqual(rest,['mcp','show','sonarqube_ci','--json']);
    wrap({name:'sonarqube_ci',enabled:true,required:true,transport:'stdio',permission_default:'deny',command:process.execPath,args:[proxy],cwd:root,
      enabled_tools:fault==='registration-tools' ? ['get_project_quality_gate_status','get_project_quality_gate_status'] :
        ['get_project_quality_gate_status','search_sonar_issues_in_projects'],
      env:fault==='registration'?{unexpected:'synthetic'}:{},env_credentials:['ARIMA_SONAR_MCP_BEARER'],http_headers:{},env_http_headers:{},
      oauth:{server:'sonarqube_ci',authenticated:fault==='registration-oauth',resource_url:null,issuer:null,client_id:null,
        has_refresh_token:false,expires_at:null,scopes:[]}});
  } else if (rest[0] === 'permissions') {
    const target=val('--target');
    stamp('permission-trace',target);
    wrap({normalized_target:target,decision:target===tool ? (fault==='permission'?'Ask':'Allow') : (fault==='mutation'?'Allow':'Deny')});
  } else {
    for (const [flag,value] of [['--shell-sandbox','required'],['--prompt-permission-mode','fail-on-ask'],['--format','jsonl']]) assert.equal(val(flag),value);
    const resume = rest.includes('--resume');
    for (const flag of ['--no-subagents','--no-memory-auto-save']) assert.ok(rest.includes(flag));
    assert.equal(fs.statSync(process.cwd()).mode & 0o777,0o700);
    assert.equal(fs.statSync('tirion-settings.toml').mode & 0o777,0o600);
    const sessions = val('--session-storage-dir');
    const grantFile = path.join(root,'.m1-sonar-active','grant.json');
    if (resume) {
      assert.equal(val('--resume'),session); assert.equal(val('--deny-tool'),'*');
      assert.equal(val('--output-schema-retries'),'0'); assert.ok(!args.includes('--allow-tool'));
      assert.ok(!fs.existsSync(grantFile));
      assert.match(fs.readFileSync(local,'utf8'),/enabled = false/);
      assert.equal(fs.readFileSync(path.join(sessions,'test-session'),'utf8'),session);
    } else {
      assert.equal(val('--allow-tool'),tool);
      assert.ok(fs.readFileSync(local,'utf8').includes('MCP('+tool+')'));
      assert.match(path.basename(process.env.TMPDIR),/^sonar-lease-/);
      const grant = JSON.parse(fs.readFileSync(grantFile,'utf8'));
      assert.equal(grant.projectKey,'synthetic:project');
      assert.equal(grant.operation,'get_project_quality_gate_status');
      fs.writeFileSync(path.join(sessions,'test-session'),session,{mode:0o600});
    }
    const count = resume ? 0 : 1;
    emit({type:'stream_header',data:{schema_version:1,session_id:session}});
    if (!resume) {
      emit({type:'tool_call_started',data:{call_id:'fixture',name:tool,arguments:{projectKey:'synthetic:project'}}});
      emit({type:'tool_call_completed',data:{call_id:'fixture',tool_name:tool,status:'Success',content:{isError:false,text:'synthetic'},cost_hint:{truncated:false},receipt:{output_sha256:'a'.repeat(64)}}});
    }
    emit({type:'run_outcome',data:{outcome:{status:'completed'}}});
    fs.writeFileSync(val('--result-file'), JSON.stringify({schema_version:1,session_id:fault==='unpaired'?'other':session,
      provider:profile,configured_model:model,effective_model:fault==='model-route'?'unexpected':model,
      outcome:{status:'completed'},exit_code:0,exit_classification:'success',final_text:'{"observed":true}',
      sandbox_degraded:fault==='sandbox',approval_bypass:false,permissions:{mode:'fail-on-ask',auto_approved:0,denied:0},
      tools:{calls:count,successes:count,errors:0,denials:0},effective_restrictions:{deny_patterns:resume?['*']:[],
        max_model_requests:resume?1:4,no_subagents:true,no_memory_auto_save:true},usage:{turn:{input_tokens:20,output_tokens:5,
        cached_input_tokens:0,provider_request_attempts:1,subscription_covered_usd_micros:0}}}),{mode:0o600});
  }
}
`;
  const script = `#!${process.execPath}\nconst {proxy,configSet,tool,fault,profile,model}=${JSON.stringify({ proxy, configSet: set, tool, fault, profile, model })};\n${source}`;
  for (const file of [omega, tirion]) { writeFileSync(file, script); chmodSync(file, 0o700); }
  mkdirSync(join(root, 'config'), { mode: 0o700 });
  writeFileSync(join(root, 'config', 'user-settings.toml'), `[config_sets.${set}.roles]\nask = ${JSON.stringify(`${profile}/${model}`)}\n`, { mode: 0o600 });
  return { roleRoot: root, omega, tirion, timeoutMs };
}
