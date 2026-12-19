import { createHash } from 'node:crypto';
import { constants, closeSync, fstatSync, ftruncateSync, lstatSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { fileURLToPath } from 'node:url';
import { structuredInferencePlan } from '../adapters/inference.js';
import { readSonarWireObject, sonarQuery, sonarTools, validateSonarReceipt, validateSonarSchemaResume, type SonarOperation } from '../adapters/sonar-receipt.js';
import { acknowledgementSchema, sonarReadPrompt, type IsolatedSonarLauncher } from '../adapters/sonar-worker.js';
import { withBaselineCleanup } from '../baseline-cleanup.js';
import type { effectiveMissionIdentity } from '../contracts/mission-identity.js';
import { absoluteLocalPath, fdPath, withDirectory } from './files.js';
import { sonarProxyBearerBinding, sonarProxyLeasePrefix, withPrivateTirionRoleRoot } from './hosted-sonar-stdio.js';
import { withSonarInvocationGrant } from './sonar-invocation-grant.js';
import { completeOmegaStdout, readTirionCapture, runOmegaChild, runTirionChild } from './tirion-process.js';

export interface TirionInstallation {
  readonly roleRoot: string;
  readonly omega: string;
  readonly tirion: string;
  readonly timeoutMs?: number;
}

type Identity = ReturnType<typeof effectiveMissionIdentity>;
const proxyEntry = fileURLToPath(new URL('../cli/sonar-mcp.js', import.meta.url));
const captureLimit = 1024 * 1024;
const brokerLimit = 8 * captureLimit;
const objectId = /^[0-9a-f]{64}(?![\s\S])/;
const sameInode = (a: { ino: bigint; dev: bigint }, b: { ino: bigint; dev: bigint }) => a.ino === b.ino && a.dev === b.dev;
const put = (path: string, value: string) => writeFileSync(path, value, { flag: 'wx', mode: 0o600 });

function refuse(): never { throw new Error('Production Tirion contract or capture rejected.'); }
function obj(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) refuse();
  return value as Record<string, unknown>;
}

const mutation = 'mcp__sonarqube_ci__change_sonar_issue_status';
export function sonarAskConfigSet(profile: string, model: string) {
  return `arima_sonar_${createHash('sha256').update(JSON.stringify([profile, model])).digest('hex').slice(0, 24)}`;
}

function commandData(json: string, command: string) {
  const envelope = readSonarWireObject(json);
  if ((typeof envelope.schema !== 'string' && typeof envelope.schema !== 'number') || envelope.command !== command) refuse();
  return obj(envelope.data);
}

function registration(json: string, root: string) {
  const data = commandData(json, 'mcp.show');
  const empty = (value: unknown) => value == null || value === '' || equal(value, {}) || equal(value, []);
  const tools = data.enabled_tools;
  const expectedTools = Object.keys(sonarTools);
  // Pinned Tirion reports an inert OAuth status object even for a stdio server
  // that authenticates exclusively with its protected environment binding.
  if (data.oauth !== undefined && !equal(data.oauth, { server: 'sonarqube_ci', authenticated: false,
    resource_url: null, issuer: null, client_id: null, has_refresh_token: false, expires_at: null, scopes: [] })) refuse();
  if (data.name !== 'sonarqube_ci' || data.enabled !== true || data.required !== true || data.transport !== 'stdio' ||
      data.permission_default !== 'deny' ||
      data.command !== process.execPath || !equal(data.args, [proxyEntry]) || data.cwd !== root ||
      !Array.isArray(tools) || tools.length !== expectedTools.length || tools.some(tool => typeof tool !== 'string') ||
      expectedTools.some(tool => !tools.includes(tool)) ||
      !equal(data.env_credentials, [sonarProxyBearerBinding]) || !empty(data.env) ||
      !empty(data.http_headers) || !empty(data.env_http_headers) || !empty(data.url) ||
      Object.entries(data).some(([key, value]) => key !== 'env_credentials' && key !== 'oauth' &&
        /env|auth|header|token|secret|credential/i.test(key) && !empty(value))) refuse();
}

function checkAskRoute(root: string, configSet: string, profile: string, model: string) {
  const settings = readTirionCapture(join(root, 'config', 'user-settings.toml'), 64 * 1024);
  // Canonical one-line TOML role pin, in addition to Tirion's strict parser.
  // Reject multiline values so the section cannot be matched inside a string.
  if (settings.includes('"""') || settings.includes("'''")) refuse();
  const marker = `[config_sets.${configSet}.roles]`;
  const lines = settings.split(/\r?\n/u).map(line => line.trim());
  const index = lines.indexOf(marker);
  if (index < 0 || index !== lines.lastIndexOf(marker) ||
      lines.slice(index + 1).find(line => line && !line.startsWith('#')) !== `ask = ${JSON.stringify(`${profile}/${model}`)}`) refuse();
}

function readOmegaCapture(raw: string) {
  const outer = readSonarWireObject(raw), result = obj(outer.result);
  const session = obj(outer.subagentSession).id;
  const stdout = completeOmegaStdout(result);
  if (outer.status !== 'succeeded' || typeof session !== 'string' ||
      !/^subagent_session_[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}(?![\s\S])/i.test(session) ||
      result.status !== 'succeeded' || result.exitCode !== 0 || result.cancelled !== false || result.timedOut !== false ||
      !stdout?.endsWith('\n')) refuse();
  return stdout;
}

const localSafety = 'schema_version = 1\n[permissions.shell_sandbox]\nhide_credentials_from_commands = true\nlocal_ipc = "closed"\n';
const readPermissions = `\n[permissions]\nallow = ${JSON.stringify(Object.values(sonarTools).map(tool => `MCP(${tool})`))}\n`;
const disableServer = '\n[mcp.servers.sonarqube_ci]\nenabled = false\n';

function writeMissionLocalSettings(root: string, path: string, previous: string, settings: string) {
  const prefix = `${root}/workspaces/`;
  if (!path.startsWith(prefix) || !/^workspace-[a-f0-9]{32}\/config\/local-settings\.toml$/u.test(path.slice(prefix.length))) refuse();
  withDirectory(dirname(path), parent => {
    const file = `${fdPath(parent)}/local-settings.toml`;
    if (readTirionCapture(file, 64 * 1024) !== previous) refuse();
    const fd = openSync(file, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd, { bigint: true });
      if (!stat.isFile() || stat.uid !== BigInt(process.getuid!()) || stat.nlink !== 1n || (stat.mode & 0o7777n) !== 0o600n ||
          !sameInode(stat, lstatSync(file, { bigint: true }))) refuse();
      writeFileSync(fd, settings);
      ftruncateSync(fd, Buffer.byteLength(settings));
    } finally { closeSync(fd); }
  });
}

export async function withProductionTirion<T>(installation: TirionInstallation, identity: Identity,
  authorized: Readonly<{ operation: SonarOperation; projectKey: string; mode: 'ask' | 'build'; deadlineUtc: string;
    componentPath?: string; organization?: string }>,
  run: (launch: IsolatedSonarLauncher, schemaPath: string) => Promise<T>): Promise<T> {
  const { roleRoot, omega, tirion, timeoutMs = 70_000 } = installation;
  const { providerProfile, baseModel } = identity.inference;
  const { operation, projectKey, mode, deadlineUtc, componentPath, organization } = authorized;
  if (![roleRoot, omega, tirion].every(absoluteLocalPath) || !Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 70_000 ||
      !Object.hasOwn(sonarTools, operation) || !/^[A-Za-z0-9_.:-]{1,400}(?![\s\S])/.test(projectKey) ||
      (mode !== 'build' && mode !== 'ask') || (providerProfile === 'google' && identity.dataClassification === 'private')) refuse();
  const rootStamp = withPrivateTirionRoleRoot(roleRoot, fd => fstatSync(fd, { bigint: true }));
  const verifyRoot = (fd: number) => { if (!sameInode(rootStamp, fstatSync(fd, { bigint: true }))) refuse(); };
  const scope = mkdtempSync(join(roleRoot, 'm1-tirion-'));
  const scopeStamp = lstatSync(scope, { bigint: true });
  const workspace = join(scope, 'workspace'), sessions = join(scope, 'sessions'), scratch = join(scope, 'tmp');
  const schemaPath = join(scope, 'acknowledgement.json');
  const firstRequests = componentPath === undefined ? 4 : 2;
  const plan = structuredInferencePlan(identity.inference, schemaPath, firstRequests, mode === 'build' ? 'build-flags' : 'isolated-settings');
  const base = ['--in-process', '--mode', mode, '--access', 'workspace', '--shell-sandbox', 'required',
    '--prompt-permission-mode', 'fail-on-ask', '--no-subagents', '--no-memory-auto-save'];
  const configSet = mode === 'ask' ? sonarAskConfigSet(providerProfile, baseModel) : undefined;
  const configArgs = configSet ? ['--config-set', configSet] : [];
  const askStartupArgs = configSet ? ['--build-provider-profile', providerProfile, '--build-base-model', baseModel] : [];
  const env = { HOME: roleRoot, TIRION_HOME: roleRoot, TMPDIR: scratch };
  const passEnv = Object.keys(env).flatMap(name => ['--pass-env', name]);
  const tool = sonarTools[operation];
  const exactArgumentsJson = JSON.stringify(sonarQuery(operation, projectKey, componentPath));
  const deadline = Date.parse(deadlineUtc);
  let scopeKey: string | undefined, omegaRun: string | undefined, session: string | undefined;
  let localSettingsPath: string | undefined;
  let readPermissionsInstalled = false;
  let active = false, finished = false;
  async function cleanup() {
    withPrivateTirionRoleRoot(roleRoot, fd => {
      verifyRoot(fd);
      try {
        if (localSettingsPath && readPermissionsInstalled) {
          writeMissionLocalSettings(roleRoot, localSettingsPath, localSafety + readPermissions, localSafety + disableServer);
        }
        const ownedPath = `${fdPath(fd)}/${scope.slice(roleRoot.length + 1)}`;
        const entry = lstatSync(ownedPath, { bigint: true });
        if (!entry.isDirectory() || !sameInode(scopeStamp, entry)) refuse();
        rmSync(ownedPath, { recursive: true });
      } catch {
        const log = openSync(`${fdPath(fd)}/m1-cleanup-failures.jsonl`,
          constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
        try {
          const stat = fstatSync(log);
          if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o600) refuse();
          writeFileSync(log, '{"event":"tirion-scope-cleanup-failed"}\n');
        } finally { closeSync(log); }
        throw new Error('Tirion scope cleanup failed.');
      }
    });
  }
  return withBaselineCleanup(async () => {
    if (scopeStamp.uid !== BigInt(process.getuid!()) || (scopeStamp.mode & 0o7777n) !== 0o700n) refuse();
    for (const dir of [workspace, sessions, scratch]) mkdirSync(dir, { mode: 0o700 });
    put(join(workspace, 'tirion-settings.toml'), '');
    put(schemaPath, acknowledgementSchema);
    return run(async invocation => {
      if (active || finished) refuse();
      const first = invocation.stage === 'investigation';
      const route = first ? plan.stageOneArgs : session && plan.stageTwoArgs?.(session);
      const expectedSchema = !first || plan.strategy === 'single-stage';
      if (!route || invocation.role !== 'sonar' || !objectId.test(invocation.scope) || !objectId.test(invocation.invocationId) ||
          invocation.deadlineUtc !== deadlineUtc || (first ? scopeKey !== undefined : invocation.stage !== 'schema-resume' ||
            invocation.scope !== scopeKey || invocation.omegaRunId !== omegaRun) ||
          !equal(invocation.args, [...base, ...route, '--prompt', '-']) ||
          !equal(invocation.schema, expectedSchema ? { path: schemaPath, contents: acknowledgementSchema } : undefined) ||
          !equal(invocation.settings, { inherit: false, providerProfile, baseModel, paidFallback: false, autoApproval: false,
            mcpServers: first ? ['sonarqube_ci'] : [], mcpCredentialBindings: first ? ['sonarqube_ci'] : [],
            toolAllowlist: first ? [{ name: tool, exactArgumentsJson, maxCalls: 1 }] : [],
            maxInputTokensPerRequest: 32768, maxOutputTokensPerRequest: 1024 })) refuse();
      const prompt = first ? sonarReadPrompt(tool, exactArgumentsJson, expectedSchema, componentPath !== undefined) :
        'Return only {"observed":true} for the completed observation. Do not call any tools.';
      if (invocation.prompt !== prompt) refuse();
      active = true; scopeKey = invocation.scope; omegaRun = invocation.omegaRunId;
      let phase = 'role setup';
      try {
        const stage = join(scope, first ? 'investigation' : 'resume');
        mkdirSync(stage, { mode: 0o700 });
        const stageDeadline = Math.min(deadline, Date.now() + timeoutMs);
        function remaining() {
          const ms = stageDeadline - Date.now();
          if (!Number.isSafeInteger(ms) || ms < 50 || invocation.signal?.aborted) refuse();
          return ms;
        }
        const inspect = (name: string, argv: string[]) => runTirionChild(tirion, [...configArgs, ...argv], { cwd: workspace, env,
          output: join(stage, name), timeout: remaining(), limit: 64 * 1024, signal: invocation.signal });
        phase = 'role configuration';
        if (configSet) checkAskRoute(roleRoot, configSet, providerProfile, baseModel);
        if (first) {
          const local = commandData(await inspect('local-init.json', ['config', 'init', '--local', '--json']), 'config.init');
          if (local.scope !== 'local' || typeof local.path !== 'string' || typeof local.contents !== 'string') refuse();
          localSettingsPath = local.path;
          writeMissionLocalSettings(roleRoot, localSettingsPath, local.contents, localSafety + readPermissions);
          readPermissionsInstalled = true;
        } else {
          if (!localSettingsPath) refuse();
          writeMissionLocalSettings(roleRoot, localSettingsPath, localSafety + readPermissions, localSafety + disableServer);
          readPermissionsInstalled = false;
        }
        const validation = commandData(await inspect('config-validation.json', ['config', 'validate', '--strict', '--json']), 'config.validate');
        if (validation.ok !== true && validation.valid !== true && validation.status !== 'ok') refuse();
        const inventory = readSonarWireObject(await inspect('mcp-inventory.json', ['mcp', 'list', '--json']));
        if (inventory.command !== 'mcp.list' || !Array.isArray(inventory.data) || inventory.data.length !== 1) refuse();
        const server = obj(inventory.data[0]);
        if (server.name !== 'sonarqube_ci' || server.enabled !== first || server.required !== true) refuse();
        const execute = async (lease?: string) => {
          phase = 'Omega child';
          const resultFile = join(stage, 'result.json');
          const tmp = lease ? join(scope, `${sonarProxyLeasePrefix}${lease}`) : scratch;
          if (lease) mkdirSync(tmp, { mode: 0o700 });
          const ms = remaining();
          const argv = [...configArgs, ...askStartupArgs, ...base, ...route, ...(first ? ['--allow-tool', tool] : []),
            '--session-storage-dir', sessions, '--timeout', String(Math.max(1, Math.floor(ms / 1000) - 2)),
            '--format', 'jsonl', '--result-file', resultFile, '--prompt', '-'];
          const outer = await runOmegaChild(omega, ['subagent', 'run', '--store', join(stage, 'omega-store'),
            '--command', tirion, ...argv.map(arg => `--arg=${arg}`), ...passEnv, '--task', prompt, '--cwd', workspace,
            '--timeout-ms', String(Math.max(1, ms - 25)), '--json'], { cwd: workspace,
            env: { ...env, TMPDIR: tmp }, output: join(stage, 'omega.json'), timeout: ms,
            limit: brokerLimit, resultFile, resultLimit: captureLimit, signal: invocation.signal });
          if (Date.now() >= stageDeadline || invocation.signal?.aborted) refuse();
          phase = 'Tirion receipt';
          const jsonl = readOmegaCapture(outer), aggregate = readTirionCapture(resultFile, captureLimit);
          const result = readSonarWireObject(aggregate), restrictions = obj(result.effective_restrictions);
          if (restrictions.no_subagents !== true || restrictions.no_memory_auto_save !== true ||
              restrictions.max_model_requests !== (first ? firstRequests : 1) ||
              result.provider !== providerProfile || result.configured_model !== baseModel || result.effective_model !== baseModel) refuse();
          const parsed = first ? validateSonarReceipt(jsonl, aggregate, invocation.omegaRunId, operation, projectKey, componentPath) :
            validateSonarSchemaResume(jsonl, aggregate, session!);
          const maxRequests = first ? firstRequests : 1;
          if (parsed.usage.providerAttempts > maxRequests || parsed.usage.inputTokens > 32768 * maxRequests ||
              parsed.usage.outputTokens > 1024 * maxRequests) refuse();
          if ('sessionId' in parsed) session = parsed.sessionId;
          return { invocationId: invocation.invocationId, providerProfile, baseModel, jsonl, aggregate };
        };
        if (!first) return await execute();
        return await withSonarInvocationGrant(roleRoot, { operation, projectKey, deadlineMs: stageDeadline, componentPath, organization }, async lease => {
          phase = 'MCP registration';
          registration(await inspect('registration.json', ['mcp', 'show', 'sonarqube_ci', '--json']), roleRoot);
          const permission = async (file: string, target: string, decision: 'Allow' | 'Deny') => {
            const data = commandData(await inspect(file, ['permissions', 'check', 'mcp', '--target', target, '--json']), 'permissions.check');
            if (data.normalized_target !== target || data.decision !== decision) refuse();
          };
          phase = 'MCP permissions';
          await permission('permission-read.json', tool, 'Allow');
          await permission('permission-mutation.json', mutation, 'Deny');
          return execute(lease);
        });
      } catch (error) {
        finished = true;
        throw new Error(`Production Tirion failed at ${phase}.`, { cause: error });
      } finally {
        active = false;
        if (!first || plan.strategy === 'single-stage') finished = true;
      }
    }, schemaPath);
  }, cleanup, 'Production Tirion and workspace cleanup failed.');
}
