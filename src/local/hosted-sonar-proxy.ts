import { isDeepStrictEqual } from 'node:util';
import { readSonarWireObject, sonarQuery, sonarTools, type SonarOperation } from '../adapters/sonar-receipt.js';

const hosted = 'https://api.sonarqube.us/mcp';
const requestLimit = 8192;
const responseLimit = 256 * 1024;
const versions = ['2025-03-26', '2025-06-18', '2025-11-25'];
type RecordValue = Record<string, unknown>;

function refuse(): never { throw new Error('MCP request refused or hosted response invalid.'); }
function object(value: unknown): RecordValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) refuse();
  return value as RecordValue;
}
function keys(value: RecordValue, allowed: string[]) {
  if (Object.keys(value).some(key => !allowed.includes(key))) refuse();
}

async function boundedBody(response: Response) {
  const length = response.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > responseLimit)) {
    void response.body?.cancel().catch(() => {});
    refuse();
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const bytes = new Uint8Array(responseLimit);
  let count = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, count));
      if (next.value.length > responseLimit - count) refuse();
      bytes.set(next.value, count);
      count += next.value.length;
    }
  } finally { void reader.cancel().catch(() => {}); }
}

function singleMessage(body: string, type: string) {
  if (type === 'application/json') return readSonarWireObject(body);
  if (type !== 'text/event-stream') refuse();
  const normalized = body.replace(/\r\n/g, '\n');
  if (!normalized.endsWith('\n\n')) refuse();
  let message: string | undefined;
  for (const frame of normalized.split('\n\n')) {
    const data: string[] = [];
    for (const line of frame.split('\n')) {
      if (!line || line.startsWith(':') || line === 'event: message') continue;
      if (!line.startsWith('data:')) refuse();
      data.push(line.slice(5).replace(/^ /, ''));
    }
    if (data.length) {
      if (message !== undefined) refuse();
      message = data.join('\n');
    }
  }
  return readSonarWireObject(message ?? refuse());
}

/** One isolated invocation. Construct only inside the authorization proxy
 * process, after the protected credential binding has been resolved there.
 * The credential is not transport configuration, role state, or a spawn input. */
export function createHostedSonarProxy(grant: Readonly<{ operation: SonarOperation; projectKey: string; deadlineMs: number;
  componentPath?: string; organization?: string }>,
  protectedBearer: string, send: typeof fetch = fetch, timeoutMs = 15_000, claimExclusive?: () => void,
  diagnostic?: (code: string) => void) {
  const { operation, projectKey, deadlineMs, componentPath, organization } = grant;
  if (!Object.hasOwn(sonarTools, operation) || !/^[A-Za-z0-9_.:-]{1,400}(?![\s\S])/.test(projectKey) ||
      (organization !== undefined && !/^[a-z0-9](?:[a-z0-9-]{0,253}[a-z0-9])?(?![\s\S])/.test(organization)) ||
      !/^[A-Za-z0-9_.~+/-]{16,4096}={0,2}(?![\s\S])/.test(protectedBearer) ||
      !Number.isSafeInteger(deadlineMs) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 15_000) refuse();
  const gate = operation === 'get_project_quality_gate_status';
  const exact = sonarQuery(operation, projectKey, componentPath);
  const projectSchema = { type: 'string', enum: [componentPath === undefined ? projectKey : `${projectKey}:${componentPath}`] };
  const properties = gate ? { projectKey: projectSchema } : {
    [componentPath === undefined ? 'projectKeys' : 'files']: { type: 'array', items: projectSchema },
    pageSize: { type: 'integer', enum: [5] },
  };
  let serial = 0, busy = false, claimed = false, advertised = false;
  let phase: 'new' | 'initializing' | 'ready' | 'failed' = 'new';
  let session: string | null = null;
  let version: string | undefined;

  async function upstream(method: string, params?: RecordValue, notification = false) {
    const remaining = Math.min(timeoutMs, deadlineMs - Date.now());
    if (remaining < 1 || serial >= 16) refuse();
    const signal = AbortSignal.timeout(remaining);
    const id = ++serial;
    const body = JSON.stringify({ jsonrpc: '2.0', ...(notification ? {} : { id }), method, ...(params ? { params } : {}) });
    const response = await send(hosted, { method: 'POST', body, redirect: 'error', signal,
      headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json',
        authorization: `Bearer ${protectedBearer}`, ...(organization === undefined ? {} : { SONARQUBE_ORG: organization }),
        ...(session === null ? {} : { 'mcp-session-id': session }),
        ...(version === undefined ? {} : { 'mcp-protocol-version': version }) } });
    const returned = response.headers.get('mcp-session-id');
    if (response.redirected || (response.url && response.url !== hosted) ||
        response.status !== (notification ? 202 : 200) ||
        (returned !== null && (!/^[\x21-\x7e]{1,256}(?![\s\S])/.test(returned) || returned.includes(protectedBearer))) ||
        (method !== 'initialize' && returned !== null && returned !== session)) {
      diagnostic?.(`host-response-${response.status}`);
      void response.body?.cancel().catch(() => {});
      refuse();
    }
    const raw = await boundedBody(response);
    if (notification) { if (raw) refuse(); return {}; }
    const reply = singleMessage(raw, response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? '');
    if (Object.hasOwn(reply, 'error')) { diagnostic?.('host-rpc-error'); refuse(); }
    keys(reply, ['jsonrpc', 'id', 'result']);
    if (reply.jsonrpc !== '2.0' || reply.id !== id || JSON.stringify(reply).includes(protectedBearer)) refuse();
    if (method === 'initialize') session = returned;
    return object(reply.result);
  }

  return async function handle(raw: string): Promise<string | undefined> {
    let attempted = 'unrecognized';
    try {
      if (busy || phase === 'failed' || raw.length > requestLimit || Buffer.byteLength(raw) > requestLimit ||
          raw.includes(protectedBearer) || Date.now() >= deadlineMs) refuse();
      const req = readSonarWireObject(raw);
      keys(req, ['jsonrpc', 'id', 'method', 'params']);
      const { method, id } = req;
      if (typeof method === 'string' && ['initialize', 'notifications/initialized', 'tools/list', 'tools/call',
        'ping', 'server/discover'].includes(method)) attempted = method;
      if (req.jsonrpc !== '2.0' || JSON.stringify(req).includes(protectedBearer) ||
          (method === 'notifications/initialized' ? Object.hasOwn(req, 'id') :
            !(typeof id === 'string' && id.length > 0 && id.length <= 128) && !Number.isSafeInteger(id))) refuse();
      let params = req.params;
      if (params !== undefined) {
        // MCP clients attach protocol metadata such as progress tokens. It
        // never participates in the argument grant or leaves this proxy.
        const { _meta, ...semanticParams } = object(params);
        if (_meta !== undefined) object(_meta);
        params = semanticParams;
      }
      const empty = params === undefined || isDeepStrictEqual(params, {});
      busy = true;
      try {
        let result: RecordValue;
        if (method === 'initialize' && phase === 'new') {
          const init = object(params);
          keys(init, ['protocolVersion', 'capabilities', 'clientInfo']);
          const requested = init.protocolVersion;
          if (typeof requested !== 'string' || !versions.includes(requested)) refuse();
          phase = 'failed'; // Never retry an ambiguous handshake.
          const host = await upstream(method, { protocolVersion: requested, capabilities: {},
            clientInfo: { name: 'arima-m1-sonar', version: '1' } });
          if (host.protocolVersion !== requested || !Object.hasOwn(object(host.capabilities), 'tools') ||
              typeof object(host.serverInfo).name !== 'string' || !object(host.serverInfo).name) refuse();
          version = requested;
          phase = 'initializing';
          result = { protocolVersion: version, capabilities: { tools: {} }, serverInfo: { name: 'sonarqube_ci', version: '1' } };
        } else if (method === 'notifications/initialized' && phase === 'initializing' && empty) {
          phase = 'failed';
          await upstream(method, undefined, true);
          phase = 'ready';
          return undefined;
        } else if (method === 'ping' && phase === 'ready' && empty) {
          const pong = await upstream(method);
          keys(pong, []);
          result = {};
        } else if (method === 'tools/list' && phase === 'ready' && empty) {
          const page = await upstream(method);
          if (!Array.isArray(page.tools) || page.tools.filter(tool => object(tool).name === operation).length !== 1) {
            diagnostic?.('assigned-tool-not-advertised');
            refuse();
          }
          if (componentPath !== undefined) {
            const assigned = object(page.tools.find(tool => object(tool).name === operation));
            const inputs = object(object(assigned.inputSchema).properties);
            if (!Object.hasOwn(inputs, 'files')) refuse();
          }
          advertised = true;
          result = { tools: [{ name: operation, description: 'Read the assigned Sonar project once.',
            inputSchema: { type: 'object', required: Object.keys(exact), additionalProperties: false, properties } }] };
        } else if (method === 'tools/call' && phase === 'ready' && advertised && !claimed &&
            isDeepStrictEqual(params, { name: operation, arguments: exact })) {
          claimed = true; // A lost response cannot reopen the grant.
          claimExclusive?.(); // The stdio entry point also fences proxy restarts.
          const outcome = await upstream(method, { name: operation, arguments: exact });
          if (!Array.isArray(outcome.content) || outcome.content.length === 0 ||
              (outcome.isError !== undefined && outcome.isError !== false) ||
              outcome.content.some(part => { const item = object(part); return item.type !== 'text' || typeof item.text !== 'string'; })) {
            diagnostic?.('host-tool-result-rejected');
            refuse();
          }
          result = { content: outcome.content.map(part => ({ type: 'text', text: object(part).text })), isError: false };
        } else {
          if (method === 'tools/call') diagnostic?.(claimed ? 'tool-grant-already-used' : 'tool-call-outside-grant');
          refuse();
        }
        const reply = JSON.stringify({ jsonrpc: '2.0', id, result });
        if (reply.includes(protectedBearer)) refuse();
        return reply;
      } finally { busy = false; }
    } catch {
      diagnostic?.(`refused-${attempted}`);
      return refuse();
    }
  };
}
