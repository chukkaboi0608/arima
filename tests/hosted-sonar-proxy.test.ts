import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test, type TestContext } from 'node:test';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openCurrentSonarLeaseDirectory, runSonarProxyStdio, sonarProxyGrantFile, sonarProxyLeasePrefix, sonarProxyLock } from '../src/local/hosted-sonar-stdio.js';
import { withSonarInvocationGrant } from '../src/local/sonar-invocation-grant.js';
import { createHostedSonarProxy } from '../src/local/hosted-sonar-proxy.js';

const operation = 'search_sonar_issues_in_projects';
const projectKey = 'fixture:project';
const protocolVersion = '2025-03-26';
const sentinel = 'synthetic-header-value-never-live';
const call = { name: operation, arguments: { projectKeys: [projectKey], pageSize: 5 } };
const rpc = (method: string, params?: object) => JSON.stringify({ jsonrpc: '2.0', method,
  ...(method.startsWith('notifications/') ? {} : { id: 'local-id' }), params });
const refused = { message: 'MCP request refused or hosted response invalid.' };

type Fault = 'redirect' | 'id' | 'session' | 'oversize' | 'incomplete-sse' | 'secret' | 'timeout' | 'malformed';
function fixture(fault?: Fault, componentPath?: string, organization?: string) {
  const sent: Array<{ method: string; id?: number; params?: unknown }> = [];
  const expectedCall = componentPath === undefined ? call :
    { name: operation, arguments: { files: [`${projectKey}:${componentPath}`], pageSize: 5 } };
  const syntheticHttp: typeof fetch = async (url, init) => {
    assert.equal(url, 'https://api.sonarqube.us/mcp');
    assert.equal(init?.method, 'POST');
    assert.equal(init?.redirect, 'error');
    assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${sentinel}`);
    assert.equal(new Headers(init?.headers).get('sonarqube_org'), organization ?? null);
    const body = String(init?.body);
    assert.ok(!body.includes(sentinel));
    const request = JSON.parse(body);
    sent.push(request);
    const reply = (result: object, headers?: HeadersInit, id = request.id) =>
      Response.json({ jsonrpc: '2.0', id, result }, { headers });
    switch (request.method) {
      case 'initialize':
        assert.deepEqual(request.params, { protocolVersion, capabilities: {}, clientInfo: { name: 'arima-m1-sonar', version: '1' } });
        return reply({ protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'synthetic hosted Sonar' } },
          { 'mcp-session-id': 'upstream-only' });
      case 'notifications/initialized':
        assert.equal(request.id, undefined);
        assert.equal(new Headers(init?.headers).get('mcp-session-id'), 'upstream-only');
        assert.equal(new Headers(init?.headers).get('mcp-protocol-version'), protocolVersion);
        return new Response(null, { status: 202 });
      case 'ping': return reply({});
      case 'tools/list': return reply({ tools: [{ name: operation, inputSchema: { properties: { files: { type: 'array' } } } },
        { name: 'unassigned' }], nextCursor: 'not-exposed' });
      case 'tools/call': {
        assert.deepEqual(request.params, expectedCall);
        const result = { content: [{ type: 'text', text: 'synthetic observation' }] };
        if (fault === 'redirect') return new Response(null, { status: 307, headers: { location: 'https://invalid.example' } });
        if (fault === 'id') return reply(result, {}, request.id + 1);
        if (fault === 'session') return reply(result, { 'mcp-session-id': 'wrong' });
        if (fault === 'oversize') return new Response('x'.repeat(256 * 1024 + 1));
        if (fault === 'malformed') return new Response('{"jsonrpc":', { headers: { 'content-type': 'application/json' } });
        if (fault === 'secret') return reply({ content: [{ type: 'text', text: sentinel }] });
        if (fault === 'timeout') return new Promise((_, reject) => {
          init!.signal!.addEventListener('abort', () => reject(new Error(sentinel)), { once: true });
        });
        return new Response(`data: ${JSON.stringify({ jsonrpc: '2.0', id: request.id, result })}\n${fault === 'incomplete-sse' ? '' : '\n'}`,
          { headers: { 'content-type': 'text/event-stream' } });
      }
      default: return assert.fail('unexpected upstream method');
    }
  };
  const handle = createHostedSonarProxy({ operation, projectKey, deadlineMs: Date.now() + 5000, componentPath, organization },
    sentinel, syntheticHttp, 50);
  return { handle, sent, syntheticHttp, async ready() {
    await handle(rpc('initialize', { protocolVersion, clientInfo: { name: 'untrusted' }, capabilities: { roots: {} } }));
    assert.equal(await handle(rpc('notifications/initialized')), undefined);
    return handle(rpc('tools/list', { _meta: { progressToken: 'client-only' } }));
  } };
}

test('hosts exactly the assigned tool, forwards only the exact grant, and cannot replay it', async () => {
  const { handle, sent, ready } = fixture();
  await assert.rejects(handle(rpc('tools/list')), refused);
  const tools = JSON.parse((await ready())!).result.tools;
  assert.deepEqual(tools.map((tool: { name: string }) => tool.name), [operation]);
  assert.equal(tools[0].inputSchema.additionalProperties, false);
  assert.deepEqual(tools[0].inputSchema.properties.projectKeys.items, { type: 'string', enum: [projectKey] });
  await handle(rpc('ping'));
  await assert.rejects(handle(rpc('resources/list')), refused);
  await assert.rejects(handle(rpc('tools/list', { cursor: 'not-exposed' })), refused);
  await assert.rejects(handle(rpc('tools/list', { _meta: 'invalid-metadata' })), refused);
  await assert.rejects(handle(rpc('tools/call', { ...call, name: 'unassigned' })), refused);
  await assert.rejects(handle(rpc('tools/call', { ...call, arguments: { ...call.arguments, pageSize: 6 } })), refused);
  await assert.rejects(handle(rpc('tools/call', { ...call, arguments: { ...call.arguments, organization: 'extra' } })), refused);
  await assert.rejects(handle(rpc('tools/call', { ...call, arguments: { ...call.arguments, projectKeys: ['other'] } })), refused);
  await assert.rejects(handle(rpc('ping').replace('"method":', '"method":"ping","method":')), refused);
  await assert.rejects(handle(' '.repeat(8193)), refused);
  const result = (await handle(rpc('tools/call', { ...call, _meta: { progressToken: 'client-only' } })))!;
  assert.match(result, /synthetic observation/);
  assert.ok(!result.includes(sentinel) && !result.includes('upstream-only'));
  await assert.rejects(handle(rpc('tools/call', call)), refused);
  assert.deepEqual(sent.map(request => request.method), ['initialize', 'notifications/initialized', 'tools/list', 'ping', 'tools/call']);
});

test('a file-scoped Scout grant sends only the approved fully qualified component', async () => {
  const file = 'transitions/extensions/states.py';
  const { handle, ready, sent } = fixture(undefined, file, 'approved-org');
  await ready();
  await assert.rejects(handle(rpc('tools/call', call)), refused);
  await assert.rejects(handle(rpc('tools/call', { name: operation, arguments: { files: ['other:states.py'], pageSize: 5 } })), refused);
  await handle(rpc('tools/call', { name: operation, arguments: { files: [`${projectKey}:${file}`], pageSize: 5 } }));
  assert.equal(sent.filter(row => row.method === 'tools/call').length, 1);
});

test('rejects invalid hosted responses without leaking credentials or reopening the grant', async t => {
  for (const fault of ['redirect', 'id', 'session', 'oversize', 'incomplete-sse', 'secret', 'timeout', 'malformed'] as const) {
    await t.test(fault, async () => {
      const keepAlive = setTimeout(() => {}, 1000); // AbortSignal.timeout itself does not keep Node alive.
      try {
        const { handle, sent, ready } = fixture(fault);
        await ready();
        await assert.rejects(handle(rpc('tools/call', call)), refused);
        await assert.rejects(handle(rpc('tools/call', call)), refused);
        assert.equal(sent.filter(request => request.method === 'tools/call').length, 1);
      } finally { clearTimeout(keepAlive); }
    });
  }
});

test('required hosted Sonar handshake fences authentication errors and unavailable responses', async t => {
  for (const status of [401, 403, 503]) {
    await t.test(String(status), async () => {
      let requests = 0;
      const diagnostics: string[] = [];
      const handle = createHostedSonarProxy({ operation, projectKey, deadlineMs: Date.now() + 5000 }, sentinel,
        async () => {
          requests++;
          return new Response(sentinel, { status });
        }, 50, undefined, code => diagnostics.push(code));
      const initialization = rpc('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'fixture' } });
      await assert.rejects(handle(initialization), refused);
      await assert.rejects(handle(initialization), refused);
      await assert.rejects(handle(rpc('tools/list')), refused);
      assert.equal(requests, 1);
      assert.equal(diagnostics.filter(code => code.startsWith('host-response-')).join(), `host-response-${status}`);
      assert.ok(diagnostics.every(code => !code.includes(sentinel)));
    });
  }
});

function roleRoot(t: TestContext) {
  const root = mkdtempSync(fileURLToPath(new URL('./.sonar-role-', import.meta.url)));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const grant = () => ({ operation, projectKey, deadlineMs: Date.now() + 5000 } as const);

test('finds only the active private, owned, non-symlink Sonar lease beneath the role home', async t => {
  const root = roleRoot(t);
  const scope = join(root, 'm1-tirion-fixture');
  const leasePrefix = `${sonarProxyLeasePrefix}`;
  const outside = join(root, 'outside');
  mkdirSync(scope, { mode: 0o700 });
  mkdirSync(outside, { mode: 0o700 });

  await withSonarInvocationGrant(root, grant(), async lease => {
    const leasePath = join(scope, `${leasePrefix}${lease}`);
    mkdirSync(leasePath, { mode: 0o700 });
    const opened = openCurrentSonarLeaseDirectory(root);
    assert.equal(opened.lease, lease);
    opened.close();

    chmodSync(leasePath, 0o755);
    assert.throws(() => openCurrentSonarLeaseDirectory(root));
    chmodSync(leasePath, 0o700);
    chmodSync(scope, 0o755);
    assert.throws(() => openCurrentSonarLeaseDirectory(root));
    chmodSync(scope, 0o700);
    rmSync(leasePath, { recursive: true });
    symlinkSync(outside, leasePath);
    assert.throws(() => openCurrentSonarLeaseDirectory(root));
    assert.deepEqual(readdirSync(outside), []);
  });
});

test('stdio entry point uses the registered directory and refuses a different directory', async t => {
  const root = roleRoot(t), scope = join(root, 'm1-tirion-fixture');
  mkdirSync(scope, { mode: 0o700 });
  const entry = fileURLToPath(new URL('../src/cli/sonar-mcp.js', import.meta.url));
  const run = (cwd: string) => spawnSync(process.execPath, [entry], {
    cwd, env: { ARIMA_SONAR_MCP_BEARER: sentinel }, input: '', encoding: 'utf8', timeout: 4000,
  });
  await withSonarInvocationGrant(root, grant(), async lease => {
    mkdirSync(join(scope, `${sonarProxyLeasePrefix}${lease}`), { mode: 0o700 });
    assert.equal(run(root).status, 0);
    const denied = run(scope);
    assert.equal(denied.status, 1);
    assert.match(denied.stderr, /lease-unavailable/);
    assert.ok(!denied.stderr.includes(sentinel));
  });
});

async function* stdio(...lines: string[]) {
  const bytes = Buffer.from(`${lines.join('\n')}\n`);
  yield bytes.subarray(0, 17);
  yield bytes.subarray(17);
}

test('stdio dispatch keeps the bearer out of files and replies and fences lost calls across restarts', async t => {
  const root = roleRoot(t);
  const { sent, syntheticHttp } = fixture('id');
  const replies: string[] = [];
  const serve = () => runSonarProxyStdio(root, sentinel, stdio(rpc('initialize', { protocolVersion }),
    rpc('notifications/initialized'), rpc('tools/list'), rpc('tools/call', call)),
  async line => { replies.push(line); }, syntheticHttp);
  await withSonarInvocationGrant(root, grant(), async () => {
    const active = join(root, sonarProxyLock);
    assert.equal(lstatSync(active).mode & 0o777, 0o700);
    const grantPath = join(active, sonarProxyGrantFile);
    assert.equal(lstatSync(grantPath).mode & 0o777, 0o600);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(grantPath, 'utf8'))).sort(), ['deadlineMs', 'operation', 'projectKey']);
    assert.ok(!readFileSync(grantPath, 'utf8').includes(sentinel));
    await assert.rejects(withSonarInvocationGrant(root, grant(), async () => assert.fail('concurrent grant dispatched')), /EEXIST/);
    await serve();
    await serve();
    assert.equal(sent.filter(record => record.method === 'tools/call').length, 1);
    assert.equal(replies.filter(line => line.includes('Sonar MCP request refused.')).length, 2);
    assert.ok(replies.every(line => !line.includes(sentinel)));
  });
  assert.equal(existsSync(join(root, sonarProxyLock)), false);
});

test('stdio refuses mode and symlink violations before the transport, and cleanup leaves foreign entries', async t => {
  const root = roleRoot(t);
  const foreign = join(root, 'foreign');
  writeFileSync(foreign, 'operator-owned sentinel', { mode: 0o600 });
  const { sent, syntheticHttp } = fixture();
  const serve = () => runSonarProxyStdio(root, sentinel, stdio(rpc('initialize', { protocolVersion })),
    async () => assert.fail('unexpected stdio reply'), syntheticHttp);
  chmodSync(root, 0o750);
  await assert.rejects(withSonarInvocationGrant(root, grant(), async () => assert.fail('unsafe root admitted')));
  chmodSync(root, 0o700);
  await assert.rejects(withSonarInvocationGrant(root, grant(), async () => {
    const path = join(root, sonarProxyLock, sonarProxyGrantFile);
    chmodSync(path, 0o640);
    await assert.rejects(serve());
    unlinkSync(path);
    symlinkSync(foreign, path);
    await assert.rejects(serve());
  }), /Hosted Sonar grant cleanup failed/);
  assert.equal(readFileSync(foreign, 'utf8'), 'operator-owned sentinel');
  assert.equal(lstatSync(join(root, sonarProxyLock, sonarProxyGrantFile)).isSymbolicLink(), true);
  assert.match(readFileSync(join(root, 'm1-cleanup-failures.jsonl'), 'utf8'), /sonar-grant-cleanup-failed/);
  assert.deepEqual(sent, []);
});
