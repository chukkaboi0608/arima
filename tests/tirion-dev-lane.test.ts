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
