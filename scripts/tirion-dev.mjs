#!/usr/bin/env node
// Development-time Tirion lane. Not part of the ARIMA runtime.
//
//   node scripts/tirion-dev.mjs --provider google|chatgpt --label <slug> --task <task.md>
//        --worktree <dir> --max-requests <1..8> [--complex] [--timeout <s>] [--dry-run]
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
// Operator decisions (2026-12-19): ChatGPT OAuth on the current Go account with gpt-6-luna is the
// development provider: at most 500 requests per UTC day (raised from 60 to 120, then to 240, on
// 2026-12-19, and to 500 by the operator on 2026-12-19 through the hackathon submission, then to 750 by the operator on
// 2026-12-19 (shared by every development workstream); earlier records
// count toward it), 8 per task, 16 for a task marked --complex, zero retries, one session
// at a time, no provider/model/account switching, stop at provider limits.
// Gemini is reserved for ARIMA runtime missions: its development cap is 0.
export const TASK_CAP = 8;
export const COMPLEX_TASK_CAP = 16;
const PROVIDERS = {
  // receiptProvider: what Tirion's result JSON reports as `provider` (the service, not the profile name).
  google: { profile: 'google', receiptProvider: 'google', model: 'gemini-3.5-flash-lite', configSet: 'arima_dev', dailyCap: 0,
    sharedWithRuntime: true, authSource: 'stored (User)' },
  chatgpt: { profile: 'chatgpt', receiptProvider: 'openai_codex', model: 'gpt-6-luna', configSet: 'arima_dev_chatgpt', dailyCap: 750,
    sharedWithRuntime: false, authSource: 'oauth' },
};
const DEV_ENV = { HOME: DEV_HOME, TIRION_HOME: DEV_HOME, TMPDIR: process.env.TMPDIR ?? '/tmp', PATH: '/usr/local/bin:/usr/bin:/bin' };

// Refuse to dispatch unless the isolated home has no MCP servers, strictly valid settings with zero
// retries, and the expected authentication source for the provider. Runs no model request.
function preflight(provider) {
  const inspect = args => {
    const r = spawnSync(TIRION, args, { env: DEV_ENV, encoding: 'utf8', timeout: 60_000 });
    try { return JSON.parse(r.stdout).data; } catch { return fail(`preflight could not read: tirion ${args.join(' ')}`); }
  };
  const mcp = inspect(['mcp', 'list', '--json']);
  if (!Array.isArray(mcp) || mcp.length !== 0) fail('dev-role home must have no MCP servers');
  const valid = inspect(['--config-set', provider.configSet, 'config', 'validate', '--strict', '--json']);
  if (valid?.ok !== true) fail('dev-role settings fail strict validation');
  const settings = readFileSync(join(DEV_HOME, 'config', 'user-settings.toml'), 'utf8');
  if (/^\s*\[mcp|sonar/imu.test(settings)) fail('dev-role settings must not configure MCP or Sonar');
  const section = settings.split(/^\[/mu).find(part => part.startsWith(`provider_profiles.${provider.profile}]`)) ?? '';
  for (const key of ['request_max_retries', 'stream_reconnect_max_retries_without_progress', 'stream_connect_failure_retry_window_ms',
    'capacity_retry_window_ms']) {
    if (!new RegExp(`^${key} = 0$`, 'mu').test(section)) fail(`dev-role ${provider.profile} profile must set ${key} = 0`);
  }
  const auth = inspect(['auth', 'status', '--json'])?.statuses?.find(x => x.provider === provider.profile);
  if (auth?.status !== 'ok' || auth.effective_source !== provider.authSource) fail(`dev-role ${provider.profile} authentication is not ready`);
  return { mcpServers: 0, strict: true, retries: 0, auth: auth.effective_source };
}

class LaneError extends Error {}
const fail = message => { throw new LaneError(message); };

function parseArgs(argv) {
  const known = ['--provider', '--label', '--task', '--worktree', '--max-requests', '--timeout'];
  const out = new Map();
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dry-run' || argv[i] === '--complex') { out.set(argv[i], true); continue; }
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

/** Accounting binds settlements to reservations by id across the full ledger. Reservation identity fixes the
 * charged day/provider; malformed, mismatched, duplicate or conflicting records never refund reserved usage. */
export function devAccounting(records, day, provider) {
  const groups = new Map(), anomalies = [], corrections = [];
  const anomaly = (id, problem) => { if (!anomalies.some(a => a.id === id && a.problem === problem)) anomalies.push({ id, problem }); };
  for (const e of records) {
    if (!['reserved', 'settled'].includes(e.event)) continue;
    if (!groups.has(e.id)) groups.set(e.id, { reservations: [], settlements: [] });
    groups.get(e.id)[e.event === 'reserved' ? 'reservations' : 'settlements'].push(e);
  }
  const list = [];
  for (const [id, g] of groups) {
    const { reservations, settlements } = g;
    if (!reservations.length) {
      if (settlements.some(e => (e.day === undefined || e.day === day) && (e.provider === undefined || e.provider === provider))) anomaly(id, 'settlement-without-reservation');
      continue;
    }
    const r = reservations[0];
    if (r.day !== day || r.provider !== provider) continue;
    const reserved = reservations.reduce((n, e) => n + (Number.isFinite(e.reserved) ? e.reserved : 0), 0);
    if (reservations.length > 1) anomaly(id, 'duplicate-reservation');
    const legacy = settlements.filter(e => e.day === undefined || e.provider === undefined);
    const good = settlements.filter(e => e.day !== undefined && e.provider !== undefined);
    const superseded = new Set();
    for (let i = 0; i < legacy.length; i++) for (const c of good) {
      if (typeof c.correction !== 'string' || !c.correction.length) continue;
      const a = legacy[i].reportedRequests, b = c.reportedRequests;
      if ((a === null && b === null) || (Number.isInteger(a) && a === b)) { superseded.add(i); break; }
      anomaly(id, 'conflicting-settlement');
    }
    if (superseded.size) corrections.push({ id, superseded: superseded.size });
    if (legacy.some((_, i) => !superseded.has(i))) anomaly(id, 'settlement-missing-identity');
    for (const e of good) if (e.day !== r.day || e.provider !== r.provider) anomaly(id, 'settlement-identity-mismatch');
    const effective = [...good.filter(e => e.day === r.day && e.provider === r.provider), ...legacy.filter((_, i) => !superseded.has(i))];
    const vals = effective.map(e => e.reportedRequests), ints = vals.filter(v => Number.isInteger(v) && v >= 0);
    const uncertain = vals.some(v => !Number.isInteger(v) || v < 0);
    let state = 'outstanding', charged = reserved, selected = null;
    if (effective.length === 1) { selected = effective[0]; state = uncertain ? 'uncertain' : 'settled'; charged = uncertain ? reserved : ints[0]; }
    else if (effective.length > 1) {
      const same = vals.every(v => v === vals[0]); anomaly(id, same ? 'duplicate-settlement' : 'conflicting-settlement');
      state = uncertain ? 'uncertain' : 'settled'; charged = same ? (ints.length ? ints[0] : reserved) : Math.max(reserved, ...ints);
    }
    if (legacy.some((_, i) => !superseded.has(i)) || good.some(e => e.day !== r.day || e.provider !== r.provider)) {
      charged = Math.max(charged, reserved, ...settlements.filter(e => Number.isInteger(e.reportedRequests) && e.reportedRequests >= 0).map(e => e.reportedRequests));
    }
    // Two reservations under one id: the settlement cannot say which run it covers, so neither is refunded.
    if (reservations.length > 1) charged = Math.max(charged, reserved);
    if (settlements.length && anomalies.some(a => a.id === id)) {
      state = effective.some(e => !Number.isInteger(e.reportedRequests) || e.reportedRequests < 0) ? 'uncertain' : 'settled';
    }
    list.push({ id, label: r.label ?? null, model: r.model ?? null, reserved, state, charged,
      reportedRequests: selected?.reportedRequests ?? null, sessionId: selected?.sessionId ?? null, outcome: selected?.outcome ?? null, problems: selected?.problems ?? [] });
  }
  anomalies.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : a.problem < b.problem ? -1 : a.problem > b.problem ? 1 : 0);
  corrections.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const sum = (s, f) => list.filter(x => x.state === s).reduce((a, x) => a + x[f], 0), count = s => list.filter(x => x.state === s).length;
  return { day, provider, runs: list, anomalies, corrections, settled: { runs: count('settled'), requests: sum('settled', 'charged') },
    uncertain: { runs: count('uncertain'), chargedReservations: sum('uncertain', 'charged') },
    outstanding: { runs: count('outstanding'), chargedReservations: sum('outstanding', 'charged') }, charged: list.reduce((a, x) => a + x.charged, 0),
    providerLimitReported: records.some(e => e.event === 'provider-limit' && e.day === day && e.provider === provider) };
}

export function runtimeSettlement(records, runId, { attempts, outcome, sessionId, utc }) {
  const reservations = records.filter(e => e.event === 'reserved' && e.id === runId);
  if (reservations.length !== 1) throw new Error('exactly one reservation required');
  if (records.some(e => e.event === 'settled' && e.id === runId && e.day !== undefined && e.provider !== undefined)) return null;
  const reservation = reservations[0], unresolved = attempts.some(a => !Number.isInteger(a.reportedRequests) || a.reportedRequests < 0);
  const reportedRequests = unresolved ? null : attempts.reduce((n, a) => n + a.reportedRequests, 0);
  return { event: 'settled', id: runId, day: reservation.day, provider: reservation.provider, reportedRequests,
    problems: unresolved ? [] : reportedRequests > reservation.reserved ? ['overrun'] : [],
    ...(unresolved ? { uncertain: 'unresolved-inference-attempt' } : {}), sessionId, outcome, utc };
}

export function devUsage(records, day, provider) {
  return devAccounting(records, day, provider).charged;
}

/** `--accounting --provider P [--day YYYY-MM-DD]`: read-only; makes no provider request and takes no lock. */
function accounting(argv) {
  const out = new Map();
  for (let i = 0; i < argv.length; i++) {
    if (!['--provider', '--day'].includes(argv[i]) || argv[i + 1] === undefined || out.has(argv[i])) fail(`invalid argument ${argv[i]}`);
    out.set(argv[i], argv[++i]);
  }
  const providerName = out.get('--provider');
  const provider = Object.hasOwn(PROVIDERS, providerName ?? '') ? PROVIDERS[providerName] : fail('unknown provider');
  const day = out.get('--day') ?? new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) fail('invalid day');
  const report = devAccounting(devLedger(), day, providerName);
  const runtime = provider.sharedWithRuntime ? runtimeUsage(day) : 0;
  const lockHeldBy = existsSync(LOCK) ? readFileSync(LOCK, 'utf8').trim() || 'unknown' : null;
  console.log(JSON.stringify({ ...report, runtimeCharged: runtime, cap: provider.dailyCap,
    remaining: report.providerLimitReported ? 0 : Math.max(0, provider.dailyCap - report.charged - runtime),
    lockHeldBy }, null, 2));
  return report.anomalies.length || lockHeldBy !== null ? 3 : 0;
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
  // A receipt without an effective model (Tirion omits it on incomplete runs) leaves the model
  // unverified; that is recorded as such, never as a verified match.
  if (r.provider !== provider.receiptProvider || r.configured_model !== provider.model ||
      (r.effective_model !== undefined && r.effective_model !== null && r.effective_model !== provider.model)) {
    problems.push('model');
  } else if (r.effective_model !== provider.model) {
    problems.push('model-unverified');
  }
  if (r.permissions?.mode !== 'fail-on-ask' || r.permissions?.auto_approved !== 0) problems.push('permissions');
  if (r.sandbox_degraded !== false) problems.push('sandbox-degraded');
  if (r.approval_bypass !== false) problems.push('approval-bypass');
  if (restrictions.max_model_requests !== max || restrictions.no_subagents !== true) problems.push('restrictions');
  if (attempts > max) problems.push('overrun');
  // A provider usage or rate limit stops the lane for the day; it is never retried or worked around.
  const failureText = `${r.error ?? ''} ${(usage.provider_requests ?? []).map(x => `${x.failure_kind ?? ''} ${x.failure_http_status ?? ''}`).join(' ')}`;
  const providerLimit = /usage[ _-]?limit|rate[ _-]?limit|quota|\b429\b/iu.test(failureText);
  return { valid: true, attempts, problems, providerLimit, sessionId: r.session_id ?? null, outcome: r.outcome?.status ?? null,
    exitClassification: r.exit_classification ?? null, inputTokens: usage.input_tokens ?? null, outputTokens: usage.output_tokens ?? null };
}

function run(a) {
  const providerName = a.get('--provider');
  const provider = Object.hasOwn(PROVIDERS, providerName) ? PROVIDERS[providerName] : fail('unknown provider');
  const label = a.get('--label');
  if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(label)) fail('invalid label');
  const max = Number(a.get('--max-requests'));
  const cap = a.has('--complex') ? COMPLEX_TASK_CAP : TASK_CAP;
  if (!Number.isInteger(max) || max < 1 || max > cap) fail(`max-requests must be 1..${cap}${a.has('--complex') ? '' : ` (use --complex for up to ${COMPLEX_TASK_CAP})`}`);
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
    const records = devLedger();
    if (records.some(e => e.event === 'provider-limit' && e.day === day && e.provider === providerName)) {
      fail(`${providerName} reported a usage limit today (${day} UTC); the lane stays stopped until the next UTC day`);
    }
    const dev = devUsage(records, day, providerName);
    const runtime = provider.sharedWithRuntime ? runtimeUsage(day) : 0;
    const summary = { provider: providerName, day, devUsed: dev, runtimeUsed: runtime, cap: provider.dailyCap, requested: max };
    if (dev + runtime + max > provider.dailyCap) fail(`daily cap: ${JSON.stringify(summary)}`);
    const checks = preflight(provider);
    if (a.has('--dry-run')) { console.log(JSON.stringify({ dryRun: true, ...summary, head, checks })); return 0; }

    const id = `${started.toISOString().replace(/[:.]/g, '')}-${label}`;
    const dir = join(EVIDENCE, id);
    mkdirSync(dir, { mode: 0o700 }); // throws if the id exists: a run never writes into older evidence
    const taskPath = join(dir, 'task.md');
    writeFileSync(taskPath, task, { mode: 0o600 });
    writeSync(lock, id);
    fsyncSync(lock);
    appendDurable({ event: 'reserved', id, day, provider: providerName, model: provider.model, reserved: max,
      complex: a.has('--complex'), label, worktree,
      head, checks, taskSha256: createHash('sha256').update(task).digest('hex'), utc: started.toISOString() });
    release = false; // from here a crash leaves the lock for an operator to reconcile

    const taskFd = openSync(taskPath, 'r');
    const child = spawnSync(TIRION, ['--config-set', provider.configSet, '--in-process', '--mode', 'build', '--access', 'workspace',
      '--shell-sandbox', 'required', '--prompt-permission-mode', 'fail-on-ask', '--no-subagents', '--no-memory-auto-save',
      // No shell for development sessions: Tirion edits files only. Claude Code runs every build, test and git
      // step outside the session. (A sandboxed shell could still write the worktree's git metadata.)
      '--deny-tool', 'shell',
      '--max-model-requests', String(max), '--build-provider-profile', provider.profile, '--build-base-model', provider.model,
      '--session-storage-dir', join(dir, 'sessions'), '--timeout', String(timeout), '--format', 'result-json', '--prompt', '-'], {
      cwd: worktree, stdio: [taskFd, 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: (timeout + 60) * 1000,
      env: DEV_ENV,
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
    if (receipt.valid && receipt.providerLimit) appendDurable({ event: 'provider-limit', id, day, provider: providerName, utc: new Date().toISOString() });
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
    const argv = process.argv.slice(2);
    process.exitCode = argv[0] === '--accounting' ? accounting(argv.slice(1)) : run(parseArgs(argv));
  } catch (error) {
    console.error(`tirion-dev: ${error instanceof LaneError ? error.message : 'unexpected failure'}`);
    process.exitCode = 2;
  }
}
