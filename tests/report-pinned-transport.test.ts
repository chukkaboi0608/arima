import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LedgerStore } from '../src/ledger/store.js';
import { readMorningVerdict } from '../src/report/morning-verdict.js';
import { dispatchMorningVerdict, type Transport } from '../src/report/notify.js';
import { isPublicAddress, pinnedHttpsTransport } from '../src/report/pinned-transport.js';
import { buildPresentation } from '../src/report/presentation.js';

const publicAnswer = [{ address: '93.184.216.34', family: 4 as const }];

test('public address classification', () => {
  for (const address of ['93.184.216.34', '2606:4700::1111']) assert.equal(isPublicAddress(address), true);
  for (const address of ['10.0.0.1', '127.0.0.1', '169.254.169.254', '100.64.0.1', '192.168.1.1',
    '172.31.255.255', '0.0.0.0', '::1', 'fe80::1', 'fd00::1', '::ffff:10.0.0.1', '2001:db8::1', 'not-an-ip']) {
    assert.equal(isPublicAddress(address), false, address);
  }
});

test('vet rejects unsafe URL and DNS answers', async () => {
  const safe = pinnedHttpsTransport({ lookup: async () => publicAnswer });
  assert.equal(await safe.vet?.('http://x.example/'), 'unsafe-url');
  assert.equal(await safe.vet?.('https://user:p@x.example/'), 'unsafe-url');
  assert.equal(await safe.vet?.('https://[::1]/'), 'unsafe-url');
  assert.equal(await pinnedHttpsTransport({ lookup: async () => [] }).vet?.('https://x.example/'), 'unresolvable');
  assert.equal(await pinnedHttpsTransport({ lookup: async () => { throw new Error(); } }).vet?.('https://x.example/'), 'unresolvable');
  assert.equal(await pinnedHttpsTransport({ lookup: async () => [{ address: '10.0.0.5', family: 4 }] }).vet?.('https://x.example/'), 'unsafe-address');
  assert.equal(await pinnedHttpsTransport({ lookup: async () => [...publicAnswer, { address: '169.254.169.254', family: 4 }] })
    .vet?.('https://x.example/'), 'unsafe-address');
  assert.equal(await safe.vet?.('https://x.example/'), null);
});

test('post pins vetted address and returns status without following redirects', async () => {
  let optionsSeen: Record<string, unknown> | undefined;
  let lookupCalls = 0;
  const fakeRequest = ((url: URL, options: Record<string, unknown>, callback: (response: Readable & { statusCode: number }) => void) => {
    assert.equal(url.hostname, 'evil.example');
    optionsSeen = options;
    const lookup = options.lookup as (host: string, opts: { all?: boolean }, cb: (...args: unknown[]) => void) => void;
    lookup('evil.example', { all: true }, (...args) => assert.deepEqual(args[1], publicAnswer));
    lookup('evil.example', {}, (...args) => assert.deepEqual(args.slice(1), ['93.184.216.34', 4]));
    const req = new EventEmitter() as EventEmitter & { end: (body: string) => void };
    req.end = body => { assert.equal(body, 'hello'); const response = Readable.from([]) as Readable & { statusCode: number };
      response.statusCode = 302; callback(response); };
    return req;
  }) as typeof import('node:https').request;
  const transport = pinnedHttpsTransport({ lookup: async () => { lookupCalls++; return publicAnswer; }, request: fakeRequest });
  const response = await transport.post('https://evil.example/hook', 'hello', 'text/plain', new AbortController().signal);
  assert.equal(lookupCalls, 1); assert.equal(response.status, 302); assert.equal(optionsSeen?.method, 'POST');
  const headers = optionsSeen?.headers as Record<string, string>;
  assert.equal(headers['content-length'], '5'); assert.equal(optionsSeen?.servername, 'evil.example');
});

test('post re-resolves and refuses rebinding', async () => {
  let calls = 0;
  let requested = false;
  const transport = pinnedHttpsTransport({ lookup: async () => ++calls === 1 ? publicAnswer : [{ address: '10.0.0.1', family: 4 }],
    request: (() => { requested = true; throw new Error(); }) as typeof import('node:https').request });
  assert.equal(await transport.vet?.('https://x.example/'), null);
  await assert.rejects(transport.post('https://x.example/', '', 'text/plain', new AbortController().signal), /unsafe-destination/u);
  assert.equal(requested, false);
});

test('an oversized response body settles with its status instead of hanging until the timeout', async () => {
  const fakeRequest = ((_url: URL, _options: Record<string, unknown>, callback: (response: Readable & { statusCode: number }) => void) => {
    const req = new EventEmitter() as EventEmitter & { end: (body: string) => void };
    req.end = () => {
      // An endless body: without settling before destroy, this promise would never resolve.
      const response = new Readable({ read() { this.push(Buffer.alloc(1024, 0x61)); } }) as Readable & { statusCode: number };
      response.statusCode = 200;
      callback(response);
    };
    return req;
  }) as typeof import('node:https').request;
  const transport = pinnedHttpsTransport({ lookup: async () => publicAnswer, request: fakeRequest });
  let timer: NodeJS.Timeout | undefined;
  const settled = await Promise.race([
    transport.post('https://x.example/', 'b', 'text/plain', new AbortController().signal).then(r => r.status),
    new Promise(resolve => { timer = setTimeout(() => resolve('hung'), 2000); }),
  ]).finally(() => clearTimeout(timer));
  assert.equal(settled, 200);
});

test('the dispatcher refuses a vetted-unsafe destination before reserving anything', async t => {
  const root = mkdtempSync(join(tmpdir(), 'arima-pinned-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledger = join(root, 'ledger.sqlite');
  const store = new LedgerStore(ledger);
  const missionId = 'pinned-test';
  store.createMission({ id: missionId, baselineSha: 'a'.repeat(40), configSha256: 'b'.repeat(64), deadlineUtc: '2099-01-01T00:00:00Z' });
  const presentation = buildPresentation(readMorningVerdict(ledger, missionId), { generatedAtUtc: '2025-01-01T00:00:00Z' });
  const seqBefore = store.getMission(missionId)!.seq;
  let posts = 0;
  // A real pinned transport whose DNS answer is the cloud metadata address: the hostname itself looks public.
  const pinned = pinnedHttpsTransport({ lookup: async () => [{ address: '169.254.169.254', family: 4 }] });
  const transport: Transport = { vet: url => pinned.vet!(url), async post() { posts++; return { status: 204, receipt: null }; } };
  const outcomes = await dispatchMorningVerdict({ store, missionId, eventKey: 'morning', presentation,
    assets: { bannerUrl: null, avatarUrl: null }, transport, signal: new AbortController().signal,
    config: { enabled: true, dryRun: false, destinations: [{ id: 'hook', channel: 'webhook', url: 'https://hooks.example.com/x' }] } });
  assert.equal(outcomes[0]?.state, 'refused');
  assert.equal(outcomes[0]?.reason, 'unsafe-address');
  assert.equal(posts, 0);
  assert.deepEqual(store.listUnresolved(missionId), []);
  assert.equal(store.getMission(missionId)!.seq, seqBefore);
  // A vet that throws is a refusal too, never a send.
  const throwing: Transport = { async vet() { throw new Error('dns down'); }, async post() { posts++; return { status: 204, receipt: null }; } };
  const second = await dispatchMorningVerdict({ store, missionId, eventKey: 'morning-2', presentation,
    assets: { bannerUrl: null, avatarUrl: null }, transport: throwing, signal: new AbortController().signal,
    config: { enabled: true, dryRun: false, destinations: [{ id: 'hook', channel: 'webhook', url: 'https://hooks.example.com/x' }] } });
  assert.deepEqual([second[0]?.state, second[0]?.reason, posts], ['refused', 'vet-failed', 0]);
  store.close();
});
