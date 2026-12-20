#!/usr/bin/env node
// Operator driver: ONE live, tool-free Tirion contract-discovery session on a registered investigation profile, through the
// production discovery stage, then local validation of the proposals on the profile's baseline image. It writes a private
// review package. It never approves a contract, never calls a violation a defect, never retries, never publishes.
//
//   node scripts/investigation-discovery.mjs <profile-id> <new private out dir> --image <sha256:...> --containers-used <n>
//
// Budgets (operator authorization B, 2026-12-20): at most 16 provider requests for the session, counted inside the
// development lane's daily cap (750), reserved durably in its ledger before dispatch. Every batch here has a ceiling of 1
// request and there are 2 batches. Local validation spends the remaining share of 64 contract-check containers.
import { createHash } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync, writeSync, appendFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const [profileId, outArg] = argv;
const flag = name => { const i = argv.indexOf(name); return i > 1 ? argv[i + 1] : undefined; };
const imageId = flag('--image');
const containersUsed = Number(flag('--containers-used'));
if (!profileId || !outArg?.startsWith('/') || !/^sha256:[0-9a-f]{64}$/.test(imageId ?? '') ||
    !Number.isInteger(containersUsed) || containersUsed < 0 || containersUsed > 64) {
  console.error('usage: investigation-discovery.mjs <profile-id> <absolute new out dir> --image <sha256:id> --containers-used <n>');
  process.exit(2);
}
const out = resolve(outArg);
if (existsSync(out)) { console.error('refusing: the output directory exists (evidence is never overwritten)'); process.exit(2); }
mkdirSync(out, { recursive: true, mode: 0o700 });

const d = p => import(join(root, 'dist/src', p));
const { INVESTIGATION_PROFILES } = await d('targets/investigation-profiles.js');
const { captureProfileSnapshot } = await d('local/snapshot-baseline.js');
const { runDiscoveryBatch } = await d('investigation/discovery-stage.js');
const { productionDiscoveryInvoker, preflightDiscoveryTirion } = await d('local/production-discovery-tirion.js');
const { createProfileContractRunner } = await d('investigation/contract-runner.js');
const { validateContract, contractDigest, instantiate } = await d('investigation/contracts.js');
const { LedgerStore } = await d('ledger/store.js');
const { devAccounting } = await import(join(root, 'scripts/tirion-dev.mjs'));

const profile = INVESTIGATION_PROFILES.find(item => item.id === profileId);
if (!profile) { console.error('unknown profile'); process.exit(2); }
const sha256 = text => createHash('sha256').update(text).digest('hex');
const now = () => new Date().toISOString();
const writePrivate = (name, text) => writeFileSync(join(out, name), text, { mode: 0o600, flag: 'wx' });
const log = [];
const note = (event, data = {}) => { const entry = { utc: now(), event, ...data }; log.push(entry); console.log(JSON.stringify(entry)); };

// ---- Evidence: the verified profile snapshot only.
const snapshot = captureProfileSnapshot(root, profile);
const paths = snapshot.files.map(file => file.path);
const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const BATCHES = [
  { id: 'usage-docs', paths: ['README.rst', ...paths.filter(p => /^docs\/usage\/[^/]+\.rst$/.test(p)).sort(byName)] },
  { id: 'reference-docs', paths: ['docs/api.rst', ...paths.filter(p => /^docs\/advanced\/[^/]+\.rst$/.test(p)).sort(byName)] },
];
const MODULES = ['semver'];
const MAX_PROPOSALS = 8, REQUESTS_PER_BATCH = 1, SESSION_REQUESTS = BATCHES.length * REQUESTS_PER_BATCH;
if (SESSION_REQUESTS > 16) throw new Error('session request ceiling exceeds the authorization');
note('evidence', { treeDigest: snapshot.treeDigest, batches: BATCHES.map(b => ({ id: b.id, files: b.paths.length })) });

// ---- Integration check that makes no model request.
const DEV_HOME = '/home/bharathchukka/.local/share/arima/tirion/dev-role';
const scratch = join(out, 'scratch');
mkdirSync(scratch, { mode: 0o700 });
const inst = { tirion: '/home/bharathchukka/.local/bin/tirion', home: DEV_HOME, configSet: 'arima_dev_chatgpt', providerProfile: 'chatgpt',
  receiptProvider: 'openai_codex', model: 'gpt-6-luna', scratch, timeoutSeconds: 600 };
note('preflight', preflightDiscoveryTirion(inst, 'oauth'));

// ---- Daily cap and the development lane's lock: reserve the whole session durably before any dispatch.
const LEDGER = join(DEV_HOME, 'dev-ledger.jsonl'), LOCK = join(DEV_HOME, 'dev-lane.lock');
const records = existsSync(LEDGER) ? readFileSync(LEDGER, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
const day = now().slice(0, 10);
const accounting = devAccounting(records, day, 'chatgpt');
if (accounting.providerLimitReported) throw new Error('provider limit reported today; stopping');
if (accounting.charged + SESSION_REQUESTS > 750) throw new Error(`daily cap: charged ${accounting.charged}`);
const appendDurable = record => { const fd = openSync(LEDGER, 'a', 0o600); try { writeSync(fd, `${JSON.stringify(record)}\n`); fsyncSync(fd); } finally { closeSync(fd); } };
let lock;
try { lock = openSync(LOCK, 'wx', 0o600); } catch { throw new Error('the development lane lock is held; refusing'); }
const runId = `${now().replace(/[:.]/g, '')}-runtime-g1-discovery`;
writeSync(lock, runId); fsyncSync(lock);
appendDurable({ event: 'reserved', id: runId, day, provider: 'chatgpt', model: inst.model, reserved: SESSION_REQUESTS, complex: false,
  label: 'runtime-g1-discovery', kind: 'runtime-contract-discovery', authorization: 'operator-2026-12-20-B', utc: now() });
note('cap-reserved', { runId, chargedBefore: accounting.charged, reserved: SESSION_REQUESTS, cap: 750 });

// ---- Mission ledger (private) and the live session through the production stage.
const ledgerDir = join(out, 'ledger');
mkdirSync(ledgerDir, { mode: 0o700 });
const store = new LedgerStore(join(ledgerDir, 'mission.sqlite'));
const missionId = 'g1-semver-discovery';
const config = { profile: profile.id, commitSha: profile.commitSha, treeSha256: profile.treeSha256, batches: BATCHES, modules: MODULES,
  maxProposals: MAX_PROPOSALS, requestsPerBatch: REQUESTS_PER_BATCH, provider: inst.providerProfile, model: inst.model };
writePrivate('discovery-config.json', `${JSON.stringify(config, null, 2)}\n`);
store.createMission({ id: missionId, configSha256: sha256(JSON.stringify(config)), baselineSha: profile.commitSha,
  deadlineUtc: new Date(Date.now() + 2 * 3600_000).toISOString().replace(/\.\d{3}Z$/, 'Z') });
const limits = { requestsPerMinute: SESSION_REQUESTS, tokensPerMinute: 2_000_000, requestsPerDay: 16 };
const signal = new AbortController().signal;
const outcomes = [];
let stopped = null;
for (const batch of BATCHES) {
  const invoke = productionDiscoveryInvoker(inst, raw => writePrivate(`raw-receipt-${batch.id}.json`, raw));
  try {
    const outcome = await runDiscoveryBatch({ store, missionId, profile, snapshot, batch, modules: MODULES, maxProposals: MAX_PROPOSALS,
      maxRequests: REQUESTS_PER_BATCH, limits, invoke, signal });
    outcomes.push(outcome);
    note('batch', { batch: batch.id, state: outcome.state, reason: outcome.reason ?? null,
      accepted: outcome.accepted?.length ?? 0, rejected: outcome.rejected ?? [] });
    if (outcome.state !== 'completed') { stopped = `${batch.id}: ${outcome.state}${outcome.reason ? ` (${outcome.reason})` : ''}`; break; }
  } catch (error) {
    stopped = `${batch.id}: threw (${error instanceof Error ? error.message : String(error)})`;
    note('batch-error', { batch: batch.id, stopped });
    break;
  }
}
const attempts = store.listInferenceAttempts(missionId);
const reported = attempts.every(a => a.status === 'succeeded' || a.status === 'failed') && attempts.every(a => a.reportedRequests !== null)
  ? attempts.reduce((sum, a) => sum + a.reportedRequests, 0) : null;
appendDurable(reported === null
  ? { event: 'settled', id: runId, day, provider: 'chatgpt', reportedRequests: null, uncertain: 'runtime-discovery-attempt-unresolved', utc: now() }
  : { event: 'settled', id: runId, day, provider: 'chatgpt', reportedRequests: reported, problems: [], sessionId: null,
      outcome: stopped ? 'stopped' : 'completed', utc: now() });
closeSync(lock); rmSync(LOCK);
note('cap-settled', { reportedRequests: reported, attempts: attempts.map(a => ({ id: a.id, status: a.status, reported: a.reportedRequests,
  input: a.reportedInputTokens, output: a.reportedOutputTokens })) });

// ---- Local validation of each accepted proposal on the profile's baseline image (independent of the model).
const accepted = outcomes.flatMap(o => (o.state === 'completed' ? o.accepted.map(p => ({ batch: o.batchId, proposal: p })) : []));
const budget = { maxContainers: 64, used: containersUsed };
const dockerStart = now();
const runner = accepted.length ? await createProfileContractRunner({ profile, imageId, budget,
  onExecution: event => appendFileSync(join(out, 'containers.jsonl'), `${JSON.stringify({ utc: now(), ...event })}\n`, { mode: 0o600 }) }) : null;
const sourceRoot = join(root, profile.sourceRelative);
const normalize = text => text.replace(/\s+/gu, ' ').trim();
const reviewed = [];
for (const { batch, proposal } of accepted) {
  // Independent citation check: re-read the staged file from disk (not the model, not the stage's snapshot bytes).
  const citations = proposal.citations.map(c => {
    let lines = [];
    try { lines = readFileSync(join(sourceRoot, c.path), 'utf8').split('\n'); } catch { /* reported as unverified */ }
    const window = lines.slice(Math.max(0, c.line - 3), Math.min(lines.length, c.line + 2));
    return { ...c, verified: normalize(c.quote).length >= 8 && normalize(window.join(' ')).includes(normalize(c.quote)),
      citedLine: lines[c.line - 1] ?? null };
  });
  const need = proposal.examples.length * 2;
  if (!runner || budget.maxContainers - budget.used < need) {
    reviewed.push({ batch, proposal, digest: contractDigest(proposal), citations, validation: null,
      note: `not validated: needs ${need} containers, ${budget.maxContainers - budget.used} remain` });
    continue;
  }
  const observed = [];
  const recording = async (plan, runIndex) => { const result = await runner(plan, runIndex); observed.push({ plan, runIndex, result }); return result; };
  const validation = await validateContract(proposal, recording);
  const examples = proposal.examples.map((example, index) => {
    let plan = null; try { plan = instantiate(proposal, example); } catch { /* invalid instantiation is reported by validation */ }
    const first = plan ? observed.find(o => o.runIndex === 0 && JSON.stringify(o.plan) === JSON.stringify(plan)) : undefined;
    return { index, inputs: example.inputs, cited: example.cited, outcome: validation.outcomes[index] ?? null, steps: first?.result.steps ?? [] };
  });
  reviewed.push({ batch, proposal, digest: contractDigest(proposal), citations, validation, examples });
}
const dockerEnd = now();
note('validation', { contracts: reviewed.length, containersUsedTotal: budget.used, dockerStart, dockerEnd });
store.close();

// ---- Review package (private). Leads only; nothing here is approved or confirmed.
const rejected = outcomes.flatMap(o => (o.rejected ?? []).map(r => ({ batch: o.batchId, ...r })));
const summary = { profile: profile.id, repository: profile.repository, commitSha: profile.commitSha, gitTree: profile.gitTree,
  treeSha256: profile.treeSha256, imageId, session: { batches: outcomes.map(o => ({ batch: o.batchId, state: o.state, reason: o.reason ?? null })),
    stopped, requestsReported: reported, requestsReserved: SESSION_REQUESTS }, containers: { usedBefore: containersUsed, usedAfter: budget.used, cap: 64 },
  accepted: reviewed.length, rejected, authoritative: false, approvals: 'none (operator review required)' };
writePrivate('review-package.json', `${JSON.stringify({ summary, contracts: reviewed, log }, null, 2)}\n`);
const md = [];
md.push(`# Contract-discovery review package: ${profile.repository} @ ${profile.commitSha.slice(0, 12)}`, '');
md.push('Status: NOT AUTHORITATIVE. Proposed contracts only. Nothing here is an operator approval, and no outcome below is a confirmed defect.', '');
md.push(`- Git tree ${profile.gitTree}; ARIMA tree ${profile.treeSha256}; baseline image ${imageId}`);
md.push(`- Session: ${outcomes.map(o => `${o.batchId}=${o.state}${o.reason ? `(${o.reason})` : ''}`).join(', ')}${stopped ? `; stopped at ${stopped}` : ''}`);
md.push(`- Provider requests: ${reported ?? 'uncertain'} reported of ${SESSION_REQUESTS} reserved (authorization ceiling 16)`);
md.push(`- Contract-check containers: ${budget.used - containersUsed} this run; ${budget.used} of 64 in total`);
md.push(`- Rejected proposals: ${rejected.length ? rejected.map(r => `${r.batch}#${r.index} ${r.reason}`).join('; ') : 'none'}`, '');
for (const item of reviewed) {
  const p = item.proposal;
  md.push(`## ${p.id}`, '', p.statement, '', `Digest: \`${item.digest}\` (batch ${item.batch})`, '');
  md.push('### Citations (independently re-read from the staged pinned tree)', '');
  for (const c of item.citations) md.push(`- ${c.path}:${c.line}, ${c.verified ? 'verified' : 'NOT VERIFIED'}`, `  - quote: ${JSON.stringify(c.quote)}`, `  - line: ${JSON.stringify(c.citedLine)}`);
  md.push('', '### Executable semantics', '', '```json', JSON.stringify({ modules: p.modules, steps: p.steps, assertions: p.assertions }, null, 2), '```', '');
  if (!item.validation) { md.push(`Validation: ${item.note}`, ''); continue; }
  md.push(`### Validation: ${item.validation.classification}${item.validation.reasons.length ? ` (${item.validation.reasons.join(', ')})` : ''}`, '');
  for (const e of item.examples) {
    md.push(`- Example ${e.index} ${JSON.stringify(e.inputs)}${e.cited ? ' [cited]' : ''}: ${e.outcome?.status} (${e.outcome?.detail})`);
    md.push(`  - observed: ${JSON.stringify(e.steps.map(s => (s.kind === 'value' ? s.value : `${s.type}: ${s.message}`)))}`);
  }
  md.push('');
}
md.push('## Limitations', '',
  '- Evidence is the public documentation only (README and docs/usage, then docs/api and docs/advanced); source files were not shown to the model.',
  '- The upstream doctests in these documents already pass in the recorded baseline, so examples copied from them are expected to hold; the value of a contract is its generalization under exploration.',
  '- "potential-baseline-defect" means a cited example disagreed with the pinned code: a lead requiring human review, not a confirmed defect.',
  '- The optional native backend and packaging/CLI installation are out of scope.',
  '- One deterministic Docker image; two runs per example check determinism only.', '');
md.push('## Next steps (operator decisions)', '',
  '1. Review each contract: statement, citations and executable semantics.',
  '2. Approve, edit or reject each contract in an operator-authored reviewed-contract file bound to this exact target and digest. ARIMA never writes that file.',
  '3. Only approved contracts may drive contract exploration; violations found there remain leads until independently adjudicated.', '');
writePrivate('review-package.md', md.join('\n'));
note('done', { out, stopped });
