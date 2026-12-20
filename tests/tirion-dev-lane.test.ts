import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Regression tests for the Tirion development lane wrapper (scripts/tirion-dev.mjs). They drive the real
// wrapper against a fake `tirion` binary and a temporary dev home: no provider request is ever made.
const WRAPPER = resolve(fileURLToPath(import.meta.url), '..', '..', '..', 'scripts', 'tirion-dev.mjs');
const RETRY_KEYS = ['request_max_retries', 'stream_reconnect_max_retries_without_progress', 'stream_connect_failure_retry_window_ms',
  'capacity_retry_window_ms'];

interface Lane {
  readonly root: string;
  readonly home: string;
  readonly worktree: string;
  readonly task: string;
  readonly argvLog: string;
  readonly receipt: string;
  run(args: readonly string[]): { status: number | null; stdout: string; stderr: string };
  ledger(): Record<string, unknown>[];
  seed(records: readonly Record<string, unknown>[]): void;
}

const today = () => new Date().toISOString().slice(0, 10);

function receiptJson(overrides: Record<string, unknown> = {}, attempts = 3): string {
  return JSON.stringify({
    schema_version: 1, provider: 'openai_codex', configured_model: 'gpt-6-luna', effective_model: 'gpt-6-luna',
    approval_bypass: false, sandbox_degraded: false, permissions: { mode: 'fail-on-ask', auto_approved: 0 },
    effective_restrictions: { max_model_requests: 4, no_subagents: true, no_memory_auto_save: true },
    session_id: 'sess_0123456789abcdef', outcome: { status: 'completed' }, exit_classification: 'success',
    usage: { session: { provider_request_attempts: attempts, provider_requests: [] } }, ...overrides,
  });
}

function lane(t: { after(fn: () => void): void }, settings?: string): Lane {
  const root = mkdtempSync(join(tmpdir(), 'arima-dev-lane-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  mkdirSync(join(home, 'config'), { recursive: true });
  writeFileSync(join(home, 'config', 'user-settings.toml'), settings ??
    `[provider_profiles.chatgpt]\nservice = "openai_codex"\n${RETRY_KEYS.map(k => `${k} = 0`).join('\n')}\n`);
  const worktree = join(root, 'wt');
  mkdirSync(worktree);
  const git = (...args: string[]) => spawnSync('git', ['-C', worktree, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args]);
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'init');
  const task = join(root, 'task.md');
  writeFileSync(task, 'Edit nothing.\n');
  const argvLog = join(root, 'argv.log');
  const receipt = join(root, 'receipt.json');
  writeFileSync(receipt, receiptJson());
  // The wrapper runs tirion with a fixed minimal environment, so the fake reads its paths from this script.
  const fake = join(root, 'tirion');
  writeFileSync(fake, `#!/bin/sh
case "$*" in
*"mcp list"*) echo '{"data":[]}'; exit 0;;
*"config validate"*) echo '{"data":{"ok":true}}'; exit 0;;
*"auth status"*) echo '{"data":{"statuses":[{"provider":"chatgpt","status":"ok","effective_source":"oauth"}]}}'; exit 0;;
esac
printf '%s\\n' "$@" > '${argvLog}'
cat > /dev/null
cat '${receipt}'
`);
  chmodSync(fake, 0o755);
  const ledgerPath = join(home, 'dev-ledger.jsonl');
  return {
    root, home, worktree, task, argvLog, receipt,
    run: args => {
      const r = spawnSync(process.execPath, [WRAPPER, '--provider', 'chatgpt', '--label', 'lane-test', '--task', task,
        '--worktree', worktree, ...args], {
        encoding: 'utf8',
        env: { ...process.env, ARIMA_TIRION_DEV_HOME: home, ARIMA_TIRION_BIN: fake, ARIMA_RUNTIME_LEDGER_ROOT: join(root, 'none') },
      });
      return { status: r.status, stdout: r.stdout, stderr: r.stderr };
    },
    ledger: () => existsSync(ledgerPath)
      ? readFileSync(ledgerPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>) : [],
    seed: records => writeFileSync(ledgerPath, records.map(r => JSON.stringify(r)).join('\n') + '\n'),
  };
}

const used = (id: string, requests: number) => [
  { event: 'reserved', id, day: today(), provider: 'chatgpt', reserved: requests },
  { event: 'settled', id, day: today(), provider: 'chatgpt', reportedRequests: requests },
];

test('per-task caps: 8 standard, 16 for a complex task', t => {
  const l = lane(t);
  assert.match(l.run(['--max-requests', '9', '--dry-run']).stderr, /max-requests must be 1\.\.8 \(use --complex for up to 16\)/);
  assert.equal(l.run(['--max-requests', '8', '--dry-run']).status, 0);
  assert.equal(l.run(['--max-requests', '16', '--complex', '--dry-run']).status, 0);
  assert.match(l.run(['--max-requests', '17', '--complex', '--dry-run']).stderr, /max-requests must be 1\.\.16/);
});

test('the 750-request daily ceiling counts every earlier record of the day', t => {
  const l = lane(t);
  // 237 requests were charged on 2026-12-19 before the raises to 500 and then 750; they keep counting.
  l.seed([...used('earlier-237', 237), ...used('yesterday', 400).map(r => ({ ...r, day: '2000-01-01' }))]);
  const dry = JSON.parse(l.run(['--max-requests', '16', '--complex', '--dry-run']).stdout) as Record<string, unknown>;
  assert.deepEqual([dry.devUsed, dry.cap], [237, 750]);
  l.seed([...used('earlier-237', 237), ...used('more', 508)]);
  assert.match(l.run(['--max-requests', '6', '--dry-run']).stderr, /daily cap/);
  assert.equal(l.run(['--max-requests', '5', '--dry-run']).status, 0);
  // An uncertain run keeps its whole reservation.
  l.seed([...used('earlier-237', 237), { event: 'reserved', id: 'lost', day: today(), provider: 'chatgpt', reserved: 511 }]);
  assert.match(l.run(['--max-requests', '3', '--dry-run']).stderr, /daily cap/);
  // Per-task caps are unchanged by the raise.
  assert.match(l.run(['--max-requests', '9', '--dry-run']).stderr, /max-requests must be 1\.\.8/);
});

test('a provider usage limit stops the lane for the rest of the UTC day', t => {
  const l = lane(t);
  writeFileSync(l.receipt, receiptJson({ error: 'You have hit your ChatGPT usage limit', exit_classification: 'failure' }, 1));
  l.run(['--max-requests', '4']);
  assert.ok(l.ledger().some(r => r.event === 'provider-limit' && r.day === today()));
  assert.match(l.run(['--max-requests', '4', '--dry-run']).stderr, /usage limit today/);
});

test('preflight refuses a profile that allows retries', t => {
  const l = lane(t, `[provider_profiles.chatgpt]\nservice = "openai_codex"\n${RETRY_KEYS.map(k => `${k} = ${k === 'request_max_retries' ? 2 : 0}`)
    .join('\n')}\n`);
  assert.match(l.run(['--max-requests', '4', '--dry-run']).stderr, /must set request_max_retries = 0/);
});

test('a run denies the shell, pins the model and settles from the receipt', t => {
  const l = lane(t);
  const r = l.run(['--max-requests', '4']);
  assert.equal(r.status, 0, r.stderr);
  const argv = readFileSync(l.argvLog, 'utf8').trim().split('\n');
  const after = (flag: string) => argv[argv.indexOf(flag) + 1];
  assert.equal(after('--deny-tool'), 'shell');
  assert.equal(after('--build-base-model'), 'gpt-6-luna');
  assert.equal(after('--max-model-requests'), '4');
  assert.equal(after('--shell-sandbox'), 'required');
  assert.ok(argv.includes('--no-subagents'));
  const settled = l.ledger().find(e => e.event === 'settled');
  assert.deepEqual([settled?.reportedRequests, settled?.problems], [3, []]);
});

test('receipt model identity: a missing effective model is unverified, a different one is a problem', t => {
  const l = lane(t);
  const { effective_model: _omitted, ...withoutEffective } = JSON.parse(receiptJson()) as Record<string, unknown>;
  writeFileSync(l.receipt, JSON.stringify(withoutEffective));
  assert.equal(l.run(['--max-requests', '4']).status, 3);
  writeFileSync(l.receipt, receiptJson({ effective_model: 'gpt-5.6-luna' }));
  assert.equal(l.run(['--max-requests', '4']).status, 3);
  const problems = l.ledger().filter(e => e.event === 'settled').map(e => e.problems);
  assert.deepEqual(problems, [['model-unverified'], ['model']]);
});

test('only one development session at a time', t => {
  const l = lane(t);
  writeFileSync(join(l.home, 'dev-lane.lock'), 'held');
  assert.match(l.run(['--max-requests', '4', '--dry-run']).stderr, /another run holds/);
});

test('accounting separates settled, uncertain and outstanding runs and reports anomalies', t => {
  const l = lane(t);
  const accounting = () => {
    const r = spawnSync(process.execPath, [WRAPPER, '--accounting', '--provider', 'chatgpt'], {
      encoding: 'utf8', env: { ...process.env, ARIMA_TIRION_DEV_HOME: l.home, ARIMA_RUNTIME_LEDGER_ROOT: join(l.root, 'none') },
    });
    return { status: r.status, report: JSON.parse(r.stdout) as Record<string, unknown> };
  };
  l.seed([
    { event: 'reserved', id: 'ok', day: today(), provider: 'chatgpt', reserved: 12 },
    { event: 'settled', id: 'ok', day: today(), provider: 'chatgpt', reportedRequests: 5, sessionId: 'sess_a', outcome: 'completed', problems: [] },
    { event: 'reserved', id: 'lost-receipt', day: today(), provider: 'chatgpt', reserved: 8 },
    { event: 'settled', id: 'lost-receipt', day: today(), provider: 'chatgpt', reportedRequests: null, uncertain: 'no receipt' },
    { event: 'reserved', id: 'crashed', day: today(), provider: 'chatgpt', reserved: 6 },
    { event: 'reserved', id: 'old', day: '2000-01-01', provider: 'chatgpt', reserved: 16 },
  ]);
  const clean = accounting();
  assert.equal(clean.status, 0);
  assert.deepEqual([clean.report.settled, clean.report.uncertain, clean.report.outstanding],
    [{ runs: 1, requests: 5 }, { runs: 1, chargedReservations: 8 }, { runs: 1, chargedReservations: 6 }]);
  assert.deepEqual([clean.report.charged, clean.report.cap, clean.report.remaining], [19, 750, 731]);
  assert.deepEqual(clean.report.anomalies, []);
  // The cap check charges exactly what the accounting reports.
  assert.equal((JSON.parse(l.run(['--max-requests', '4', '--dry-run']).stdout) as Record<string, unknown>).devUsed, 19);
  l.seed([{ event: 'settled', id: 'orphan', day: today(), provider: 'chatgpt', reportedRequests: 2 }]);
  const odd = accounting();
  assert.equal(odd.status, 3);
  assert.deepEqual(odd.report.anomalies, [{ id: 'orphan', problem: 'settlement-without-reservation' }]);
});

// Durable runtime accounting (overnight readiness fix 1). Settlements are matched to their reservation by id; the
// reservation alone decides the UTC day and provider a run is charged to. Nothing is ever refunded on doubt.
type Accounting = { runs: { id: string; state: string; charged: number }[]; anomalies: { id: string; problem: string }[];
  corrections: { id: string; superseded: number }[]; charged: number; settled: { runs: number; requests: number } };
type Settlement = Record<string, unknown> | null;
const lib = async () => await import(WRAPPER) as {
  devAccounting(records: readonly Record<string, unknown>[], day: string, provider: string): Accounting;
  runtimeSettlement(records: readonly Record<string, unknown>[], runId: string,
    o: { attempts: readonly { reservedRequests: number; reportedRequests: number | null }[]; outcome: string | null;
      sessionId: string | null; utc: string }): Settlement;
};
const D = '2026-12-20', NEXT = '2026-12-21';
const reservation = (id: string, reserved = 6, day = D) =>
  ({ event: 'reserved', id, day, provider: 'chatgpt', reserved, label: 'runtime-x', kind: 'runtime-behavioural-repair' });
const charge = (a: Accounting, id: string) => a.runs.find(r => r.id === id)?.charged;

test('a runtime settlement copies the reservation identity, so the run is charged on its reservation day', async () => {
  const { devAccounting, runtimeSettlement } = await lib();
  const records: Record<string, unknown>[] = [reservation('rt-1')];
  // Reserved at 23:59 on D, settled after the UTC day rolled over to D+1.
  const s = runtimeSettlement(records, 'rt-1', { attempts: [{ reservedRequests: 1, reportedRequests: 1 }], outcome: 'remote-gate-not-run',
    sessionId: 'sess_a', utc: `${NEXT}T00:01:00.000Z` });
  assert.ok(s);
  assert.deepEqual([s.event, s.id, s.day, s.provider, s.reportedRequests], ['settled', 'rt-1', D, 'chatgpt', 1]);
  records.push(s);
  const a = devAccounting(records, D, 'chatgpt');
  assert.deepEqual([charge(a, 'rt-1'), a.charged, a.anomalies], [1, 1, []]);
  assert.equal(devAccounting(records, NEXT, 'chatgpt').charged, 0, 'the next day is not charged for it');
  // Idempotent: a resumed driver never settles a run twice.
  assert.equal(runtimeSettlement(records, 'rt-1', { attempts: [{ reservedRequests: 1, reportedRequests: 1 }], outcome: null, sessionId: null,
    utc: `${NEXT}T00:02:00.000Z` }), null);
  assert.throws(() => runtimeSettlement([], 'rt-none', { attempts: [], outcome: null, sessionId: null, utc: `${D}T01:00:00.000Z` }), /reservation/u);
  assert.throws(() => runtimeSettlement([reservation('rt-2'), reservation('rt-2')], 'rt-2',
    { attempts: [], outcome: null, sessionId: null, utc: `${D}T01:00:00.000Z` }), /reservation/u);
});

test('an interrupted or unresolved inference attempt keeps the whole reservation charged', async () => {
  const { devAccounting, runtimeSettlement } = await lib();
  const records: Record<string, unknown>[] = [reservation('rt-k')];
  // Killed before settlement: outstanding, charged in full; the resumed driver does not reserve again.
  assert.deepEqual([charge(devAccounting(records, D, 'chatgpt'), 'rt-k')], [6]);
  const s = runtimeSettlement(records, 'rt-k', { attempts: [{ reservedRequests: 1, reportedRequests: 1 }, { reservedRequests: 1, reportedRequests: null }],
    outcome: null, sessionId: null, utc: `${D}T02:00:00.000Z` });
  assert.ok(s);
  assert.equal(s.reportedRequests, null);
  records.push(s);
  const a = devAccounting(records, D, 'chatgpt');
  assert.deepEqual([a.runs[0]?.state, charge(a, 'rt-k'), a.anomalies], ['uncertain', 6, []]);
  // Reported attempts above the reservation are charged in full and flagged.
  const over = runtimeSettlement([reservation('rt-o', 2)], 'rt-o', { attempts: [{ reservedRequests: 2, reportedRequests: 3 }], outcome: null,
    sessionId: null, utc: `${D}T02:00:00.000Z` });
  assert.deepEqual([over?.reportedRequests, over?.problems], [3, ['overrun']]);
  assert.equal(charge(devAccounting([reservation('rt-o', 2), over!], D, 'chatgpt'), 'rt-o'), 3);
});

test('settlements that cannot be bound to their reservation never refund and are reported', async () => {
  const { devAccounting } = await lib();
  const settled = (id: string, o: Record<string, unknown> = {}) => ({ event: 'settled', id, day: D, provider: 'chatgpt', reportedRequests: 1, problems: [], ...o });
  const cases: [string, Record<string, unknown>[], number, string][] = [
    ['settlement without day or provider', [reservation('a'), { event: 'settled', id: 'a', reportedRequests: 0 }], 6, 'settlement-missing-identity'],
    ['settlement on another day', [reservation('b'), settled('b', { day: NEXT, reportedRequests: 0 })], 6, 'settlement-identity-mismatch'],
    ['mismatched settlement reporting more than reserved is charged in full', [reservation('m'), settled('m', { day: NEXT, reportedRequests: 9 })], 9, 'settlement-identity-mismatch'],
    ['settlement for another provider', [reservation('c'), settled('c', { provider: 'google', reportedRequests: 0 })], 6, 'settlement-identity-mismatch'],
    ['duplicate settlement', [reservation('d'), settled('d'), settled('d')], 1, 'duplicate-settlement'],
    ['conflicting settlements: a later lower one cannot refund', [reservation('e'), settled('e', { reportedRequests: 4 }), settled('e', { reportedRequests: 0 })], 6, 'conflicting-settlement'],
    ['conflicting settlements above the reservation charge the highest', [reservation('h'), settled('h', { reportedRequests: 8 }), settled('h', { reportedRequests: 1 })], 8, 'conflicting-settlement'],
    ['uncertain then valid: no refund', [reservation('f'), settled('f', { reportedRequests: null, uncertain: 'no receipt' }), settled('f', { reportedRequests: 0 })], 6, 'conflicting-settlement'],
    ['duplicate reservation counts both', [reservation('g', 6), reservation('g', 4), settled('g', { reportedRequests: 0 })], 10, 'duplicate-reservation'],
  ];
  for (const [name, records, charged, problem] of cases) {
    const a = devAccounting(records, D, 'chatgpt');
    assert.equal(a.charged, charged, name);
    assert.ok(a.anomalies.some(x => x.problem === problem), `${name}: ${JSON.stringify(a.anomalies)}`);
  }
  // An orphan settlement is reported even when it carries no day.
  assert.deepEqual(devAccounting([{ event: 'settled', id: 'z', reportedRequests: 1 }], D, 'chatgpt').anomalies,
    [{ id: 'z', problem: 'settlement-without-reservation' }]);
});

test('historical malformed runtime settlements stay preserved and are superseded only by an explicit equal correction', async () => {
  const { devAccounting } = await lib();
  // The exact shapes of the 2026-12-20 SD-001 runtime records: the driver settlement omitted day and provider, and an
  // operator-reviewed correction was appended later. Nothing is rewritten.
  const r1 = 'runtime-sd001-repair-sd001-live-repair-r1', r2 = 'runtime-sd001-repair-sd001-live-repair-r2';
  const history = [
    reservation(r1), { event: 'settled', id: r1, reportedRequests: 0, sessionId: null, outcome: 'abandoned-before-dispatch', problems: [] },
    reservation(r2), { event: 'settled', id: r2, reportedRequests: 1, sessionId: 'sess_c2785d37a1c43025', outcome: 'remote-gate-not-run', problems: [] },
  ];
  const correction = (id: string, n: number) => ({ event: 'settled', id, day: D, provider: 'chatgpt', reportedRequests: n, problems: [],
    correction: 'replaces an earlier settlement line for this id that omitted day/provider and was therefore unmatched' });
  const before = devAccounting(history, D, 'chatgpt');
  assert.deepEqual([charge(before, r1), charge(before, r2)], [6, 6], 'uncorrected malformed settlements refund nothing');
  assert.equal(before.anomalies.length, 2);
  const after = devAccounting([...history, correction(r1, 0), correction(r2, 1)], D, 'chatgpt');
  assert.deepEqual([charge(after, r1), charge(after, r2), after.anomalies], [0, 1, []]);
  assert.deepEqual(after.corrections, [{ id: r1, superseded: 1 }, { id: r2, superseded: 1 }]);
  // A correction that disagrees with the record it supersedes is a conflict, not a refund.
  const wrong = devAccounting([...history, correction(r1, 0), correction(r2, 0)], D, 'chatgpt');
  assert.equal(charge(wrong, r2), 6);
  assert.ok(wrong.anomalies.some(x => x.id === r2 && x.problem === 'conflicting-settlement'));
});
