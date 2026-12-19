#!/usr/bin/env node
// Development-time Tirion lane. Not part of the ARIMA runtime.
//
//   node scripts/tirion-dev.mjs --provider google|chatgpt --label <slug> --task <task.md>
//        --worktree <dir> --max-requests <1..20> [--timeout <s>] [--dry-run]
//
// One fresh, headless Tirion build session per call, in a dedicated git worktree that is not the
// main checkout. The wrapper never resumes or replays a session.
//
// Accounting (dev ledger, JSONL, fsync'd before and after the run):
// - A run's request ceiling is reserved durably before Tirion starts; Tirion enforces the same
//   ceiling with --max-model-requests.
// - A run settles at the provider attempts its receipt reports (retries included). A run without a
//   valid receipt (crash, timeout, kill, unparsable output) stays counted at its full reservation.
//   Reported attempts above the reservation count in full and are flagged as an overrun.
// - Daily caps are per UTC day and provider. Google is shared with ARIMA runtime missions, so
//   runtime inference attempts of missions that started today count against the Google cap too.
// - One run at a time, held by an exclusive lock file. A lock left by a killed run blocks further
//   runs until an operator inspects and removes it.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync, writeSync,
} from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEV_HOME = process.env.ARIMA_TIRION_DEV_HOME ?? '/home/bharathchukka/.local/share/arima/tirion/dev-role';
const TIRION = process.env.ARIMA_TIRION_BIN ?? '/home/bharathchukka/.local/bin/tirion';
const RUNTIME_LEDGERS = process.env.ARIMA_RUNTIME_LEDGER_ROOT ?? '/home/bharathchukka/.local/share/arima/live-acceptance';
const MAIN_CHECKOUT = resolve(fileURLToPath(import.meta.url), '..', '..');
const LEDGER = join(DEV_HOME, 'dev-ledger.jsonl');
const LOCK = join(DEV_HOME, 'dev-lane.lock');
const EVIDENCE = join(DEV_HOME, 'evidence');
// Operator decisions: Google up to 60 requests per UTC day, zero paid (2026-12-19). ChatGPT use is
// not authorized yet, so its cap stays 0 until the operator sets one.
const PROVIDERS = {
  google: { profile: 'google', model: 'gemini-3.5-flash-lite', configSet: 'arima_dev', dailyCap: 60, sharedWithRuntime: true },
  chatgpt: { profile: 'chatgpt', model: 'gpt-6.2-sol', configSet: 'arima_dev_chatgpt', dailyCap: 0, sharedWithRuntime: false },
};

class LaneError extends Error {}
const fail = message => { throw new LaneError(message); };

function parseArgs(argv) {
  const known = ['--provider', '--label', '--task', '--worktree', '--max-requests', '--timeout'];
  const out = new Map();
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dry-run') { out.set('--dry-run', true); continue; }
    if (!known.includes(argv[i]) || argv[i + 1] === undefined || out.has(argv[i])) fail(`invalid argument ${argv[i]}`);
    out.set(argv[i], argv[++i]);
  }
  for (const k of known.slice(0, 5)) if (!out.has(k)) fail(`missing ${k}`);
  return out;
}

function appendDurable(record) {
  const fd = openSync(LEDGER, 'a', 0o600);
  try { writeSync(fd, `${JSON.stringify(record)}\n`); fsyncSync(fd); } finally { closeSync(fd); }
}

function devLedger() {
  if (!existsSync(LEDGER)) return [];
  return readFileSync(LEDGER, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
}

export function devUsage(records, day, provider) {
  const runs = new Map();
  for (const e of records) {
    if (e.day !== day || e.provider !== provider) continue;
    if (e.event === 'reserved') runs.set(e.id, e.reserved);
    // Only a valid receipt replaces the reservation; an uncertain run keeps its full reservation.
    if (e.event === 'settled' && runs.has(e.id) && Number.isInteger(e.reportedRequests) && e.reportedRequests >= 0) {
      runs.set(e.id, e.reportedRequests);
    }
  }
  return [...runs.values()].reduce((a, b) => a + b, 0);
}

function runtimeUsage(day) {
  if (!existsSync(RUNTIME_LEDGERS)) return 0;
  let total = 0;
  for (const name of readdirSync(RUNTIME_LEDGERS)) {
    const path = join(RUNTIME_LEDGERS, name, 'ledger', 'mission.sqlite');
    if (!existsSync(path)) continue;
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const row = db.prepare(`SELECT coalesce(sum(max(a.reservedRequests, coalesce(a.reportedRequests, 0))), 0) AS n
        FROM inference_attempts a JOIN events e ON e.missionId = a.missionId AND e.seq = 1
        WHERE substr(e.timestampUtc, 1, 10) = ?`).get(day);
      total += Number(row.n);
    } finally { db.close(); }
  }
  return total;
}

function checkWorktree(path) {
  const top = spawnSync('git', ['-C', path, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  if (top.status !== 0 || realpathSync(top.stdout.trim()) !== realpathSync(path)) fail('worktree must be the top of a git worktree');
  if (realpathSync(path) === realpathSync(MAIN_CHECKOUT)) fail('refusing the main checkout; use a dedicated worktree');
  if (spawnSync('git', ['-C', path, 'status', '--porcelain'], { encoding: 'utf8' }).stdout.trim()) {
    fail('worktree has uncommitted changes; start each run from a clean commit');
  }
  return spawnSync('git', ['-C', path, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
}

// A receipt counts only if it carries an attempt count; restriction mismatches are recorded and fail the run.
export function readReceipt(text, provider, max) {
  let r;
  try { r = JSON.parse(text); } catch { return { valid: false, why: 'unparsable' }; }
  const usage = r?.usage?.session ?? r?.usage?.turn;
  const attempts = usage?.provider_request_attempts;
  if (!Number.isInteger(attempts) || attempts < 0) return { valid: false, why: 'no-attempt-count' };
  const restrictions = r.effective_restrictions ?? {};
  const problems = [];
  if (r.schema_version !== 1) problems.push('schema');
  if (r.provider !== provider.profile || r.effective_model !== provider.model) problems.push('model');
  if (r.sandbox_degraded !== false) problems.push('sandbox-degraded');
  if (r.approval_bypass !== false) problems.push('approval-bypass');
  if (restrictions.max_model_requests !== max || restrictions.no_subagents !== true) problems.push('restrictions');
  if (attempts > max) problems.push('overrun');
  return { valid: true, attempts, problems, sessionId: r.session_id ?? null, outcome: r.outcome?.status ?? null,
    exitClassification: r.exit_classification ?? null, inputTokens: usage.input_tokens ?? null, outputTokens: usage.output_tokens ?? null };
}

function run(a) {
  const providerName = a.get('--provider');
  const provider = Object.hasOwn(PROVIDERS, providerName) ? PROVIDERS[providerName] : fail('unknown provider');
  const label = a.get('--label');
  if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(label)) fail('invalid label');
  const max = Number(a.get('--max-requests'));
  if (!Number.isInteger(max) || max < 1 || max > 20) fail('max-requests must be 1..20');
  const timeout = Number(a.get('--timeout') ?? 1800);
  if (!Number.isInteger(timeout) || timeout < 60 || timeout > 3600) fail('timeout must be 60..3600 seconds');
  const worktree = resolve(a.get('--worktree'));
  const head = checkWorktree(worktree);
  const task = readFileSync(resolve(a.get('--task')), 'utf8');
  mkdirSync(EVIDENCE, { recursive: true, mode: 0o700 });

  let lock;
  try { lock = openSync(LOCK, 'wx', 0o600); } catch { fail(`another run holds ${LOCK}; inspect it before removing`); }
  let release = true;
  try {
    const started = new Date();
    const day = started.toISOString().slice(0, 10);
    const dev = devUsage(devLedger(), day, providerName);
    const runtime = provider.sharedWithRuntime ? runtimeUsage(day) : 0;
    const summary = { provider: providerName, day, devUsed: dev, runtimeUsed: runtime, cap: provider.dailyCap, requested: max };
    if (dev + runtime + max > provider.dailyCap) fail(`daily cap: ${JSON.stringify(summary)}`);
    if (a.has('--dry-run')) { console.log(JSON.stringify({ dryRun: true, ...summary, head })); return 0; }

    const id = `${started.toISOString().replace(/[:.]/g, '')}-${label}`;
    const dir = join(EVIDENCE, id);
    mkdirSync(dir, { mode: 0o700 }); // throws if the id exists: a run never writes into older evidence
    const taskPath = join(dir, 'task.md');
    writeFileSync(taskPath, task, { mode: 0o600 });
    writeSync(lock, id);
    fsyncSync(lock);
    appendDurable({ event: 'reserved', id, day, provider: providerName, model: provider.model, reserved: max, label, worktree,
      head, taskSha256: createHash('sha256').update(task).digest('hex'), utc: started.toISOString() });
    release = false; // from here a crash leaves the lock for an operator to reconcile

    const taskFd = openSync(taskPath, 'r');
    const child = spawnSync(TIRION, ['--config-set', provider.configSet, '--in-process', '--mode', 'build', '--access', 'workspace',
      '--shell-sandbox', 'required', '--prompt-permission-mode', 'fail-on-ask', '--no-subagents', '--no-memory-auto-save',
      '--max-model-requests', String(max), '--build-provider-profile', provider.profile, '--build-base-model', provider.model,
      '--session-storage-dir', join(dir, 'sessions'), '--timeout', String(timeout), '--format', 'result-json', '--prompt', '-'], {
      cwd: worktree, stdio: [taskFd, 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: (timeout + 60) * 1000,
      env: { HOME: DEV_HOME, TIRION_HOME: DEV_HOME, TMPDIR: process.env.TMPDIR ?? '/tmp', PATH: '/usr/local/bin:/usr/bin:/bin' },
    });
    closeSync(taskFd);
    writeFileSync(join(dir, 'result.json'), child.stdout ?? '', { mode: 0o600 });
    writeFileSync(join(dir, 'stderr.txt'), child.stderr ?? '', { mode: 0o600 });
    const receipt = readReceipt(child.stdout ?? '', provider, max);
    const settled = receipt.valid
      ? { event: 'settled', id, day, provider: providerName, reportedRequests: receipt.attempts, problems: receipt.problems,
          sessionId: receipt.sessionId, outcome: receipt.outcome, exitClassification: receipt.exitClassification,
          inputTokens: receipt.inputTokens, outputTokens: receipt.outputTokens }
      : { event: 'settled', id, day, provider: providerName, reportedRequests: null, uncertain: receipt.why };
    appendDurable({ ...settled, exit: child.status, signal: child.signal, utc: new Date().toISOString() });
    release = true;
    const diff = spawnSync('git', ['-C', worktree, 'diff', '--stat'], { encoding: 'utf8' }).stdout;
    writeFileSync(join(dir, 'diffstat.txt'), diff, { mode: 0o600 });
    console.log(JSON.stringify({ ...settled, evidence: dir, devUsedToday: devUsage(devLedger(), day, providerName),
      runtimeUsed: runtime, cap: provider.dailyCap, diffstat: diff.trim() }));
    return !receipt.valid || receipt.problems.length ? 3 : 0;
  } finally {
    closeSync(lock);
    if (release) rmSync(LOCK);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = run(parseArgs(process.argv.slice(2)));
  } catch (error) {
    console.error(`tirion-dev: ${error instanceof LaneError ? error.message : 'unexpected failure'}`);
    process.exitCode = 2;
  }
}
