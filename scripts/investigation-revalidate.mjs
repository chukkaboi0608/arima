#!/usr/bin/env node
// Operator driver: re-validate UNCHANGED, previously discovered contract proposals with the current validator and runner.
// No inference request is made. The source discovery evidence is opened read-only and is never modified. Output goes to a
// new private directory. Nothing is approved; no reviewed-contracts file is written.
//
//   node scripts/investigation-revalidate.mjs <profile-id> <abs source discovery dir> <abs new out dir>
//        --image <sha256:id> --containers-used <n> --max-containers <n> --docker-ms-used <n> --authorization <id>
//
// Limits: at most --max-containers new contract-check containers, never beyond the ORIGINAL cap of 64; the remaining
// cumulative Docker-time budget (30 min minus --docker-ms-used) and at most 30 minutes of wall clock for the phase.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const [profileId, sourceArg, outArg] = argv;
const flag = name => { const i = argv.indexOf(name); return i > 2 ? argv[i + 1] : undefined; };
const imageId = flag('--image');
const containersUsed = Number(flag('--containers-used'));
const maxNew = Number(flag('--max-containers'));
const dockerMsUsed = Number(flag('--docker-ms-used'));
const authorization = flag('--authorization') ?? '';
if (!profileId || !sourceArg?.startsWith('/') || !outArg?.startsWith('/') || !/^sha256:[0-9a-f]{64}$/.test(imageId ?? '') ||
    !Number.isInteger(containersUsed) || containersUsed < 0 || !Number.isInteger(maxNew) || maxNew < 1 || containersUsed + maxNew > 64 ||
    !Number.isInteger(dockerMsUsed) || dockerMsUsed < 0 || dockerMsUsed >= 30 * 60_000 || !/^[a-z0-9][a-z0-9-]{2,63}$/.test(authorization)) {
  console.error('usage: investigation-revalidate.mjs <profile> <abs source dir> <abs new out dir> --image <id> --containers-used <n> ' +
    '--max-containers <n> --docker-ms-used <n> --authorization <id>   (containers-used + max-containers <= 64)');
  process.exit(2);
}
const source = resolve(sourceArg), out = resolve(outArg);
if (existsSync(out)) { console.error('refusing: the output directory exists (evidence is never overwritten)'); process.exit(2); }
mkdirSync(out, { recursive: true, mode: 0o700 });

const d = p => import(join(root, 'dist/src', p));
const { INVESTIGATION_PROFILES } = await d('targets/investigation-profiles.js');
const { createProfileContractRunner } = await d('investigation/contract-runner.js');
const { validateContract, contractDigest, instantiate, parseContractProposal, contractContradictions, CONTRACT_VALIDATOR_VERSION } =
  await d('investigation/contracts.js');
const { contractAllowsVariants } = await d('investigation/contract-exploration.js');
const profile = INVESTIGATION_PROFILES.find(item => item.id === profileId);
if (!profile) { console.error('unknown profile'); process.exit(2); }

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const now = () => new Date().toISOString();
const writePrivate = (name, text) => writeFileSync(join(out, name), text, { mode: 0o600, flag: 'wx' });
const log = [];
const note = (event, data = {}) => { const entry = { utc: now(), event, ...data }; log.push(entry); console.log(JSON.stringify(entry)); };

// ---- Source evidence, read-only, with digests before and after.
const sourceLedger = join(source, 'ledger', 'mission.sqlite');
const sourcePackage = join(source, 'review-package.json');
const digestsBefore = { ledger: sha256(readFileSync(sourceLedger)), reviewPackage: sha256(readFileSync(sourcePackage)) };
const db = new DatabaseSync(sourceLedger, { readOnly: true });
const rows = db.prepare("SELECT payload FROM events WHERE kind = 'discovery.proposal' ORDER BY seq").all();
db.close();
const priorPackage = JSON.parse(readFileSync(sourcePackage, 'utf8'));
const priorById = new Map(priorPackage.contracts.map(item => [item.proposal.id, item]));
const proposals = rows.map(row => {
  const payload = JSON.parse(row.payload);
  const proposal = parseContractProposal(JSON.stringify(payload.proposal)); // the schema validator, unchanged
  const digest = contractDigest(proposal);
  const prior = priorById.get(proposal.id);
  if (digest !== payload.contractSha256 || !prior || prior.digest !== digest) throw new Error(`digest mismatch for ${proposal.id}`);
  return { batch: payload.batchId, proposal, digest, priorValidation: prior.validation };
});
note('source', { source, proposals: proposals.length, digestsBefore });

// ---- Runner with hard container cap and Docker time limits.
const budget = { maxContainers: containersUsed + maxNew, used: containersUsed };
const phaseLimitMs = Math.min(30 * 60_000 - dockerMsUsed, 30 * 60_000);
const phase = new AbortController();
const phaseTimer = setTimeout(() => phase.abort(), phaseLimitMs);
let dispatchedAt = 0, containerMs = 0;
const runnerVersions = new Set();
const runner = await createProfileContractRunner({ profile, imageId, budget, signal: phase.signal,
  onDispatch: () => { dispatchedAt = Date.now(); },
  onExecution: event => {
    const ms = Date.now() - dispatchedAt;
    containerMs += ms;
    runnerVersions.add(event.runnerVersion);
    appendFileSync(join(out, 'containers.jsonl'), `${JSON.stringify({ utc: now(), ms, ...event })}\n`, { mode: 0o600 });
  } });

const sourceRoot = join(root, profile.sourceRelative);
const normalize = text => text.replace(/\s+/gu, ' ').trim();
const results = [];
const dockerStart = now();
for (const { batch, proposal, digest, priorValidation } of proposals) {
  const citations = proposal.citations.map(c => {
    let lines = [];
    try { lines = readFileSync(join(sourceRoot, c.path), 'utf8').split('\n'); } catch { /* reported as unverified */ }
    const window = lines.slice(Math.max(0, c.line - 3), Math.min(lines.length, c.line + 2));
    return { ...c, verified: normalize(c.quote).length >= 8 && normalize(window.join(' ')).includes(normalize(c.quote)),
      citedLine: lines[c.line - 1] ?? null };
  });
  const need = proposal.examples.length * 2;
  const base = { batch, id: proposal.id, digest, relational: contractAllowsVariants(proposal), contradictions: contractContradictions(proposal),
    citations, priorValidation, proposal };
  if (phase.signal.aborted || budget.maxContainers - budget.used < need) {
    results.push({ ...base, validation: null, note: phase.signal.aborted ? 'not validated: the Docker time limit was reached'
      : `not validated: needs ${need} containers, ${budget.maxContainers - budget.used} remain within this authorization` });
    continue;
  }
  const observed = [];
  const recording = async (plan, runIndex) => { const result = await runner(plan, runIndex); observed.push({ plan, runIndex, result }); return result; };
  const validation = await validateContract(proposal, recording);
  const examples = proposal.examples.map((example, index) => {
    let plan = null; try { plan = instantiate(proposal, example); } catch { /* reported by validation */ }
    const runs = plan ? observed.filter(o => JSON.stringify(o.plan) === JSON.stringify(plan)) : [];
    return { index, inputs: example.inputs, cited: example.cited, outcome: validation.outcomes[index] ?? null,
      runs: runs.map(o => ({ runIndex: o.runIndex, status: o.result.status, steps: o.result.steps })) };
  });
  results.push({ ...base, validation, examples, interrupted: phase.signal.aborted });
  note('validated', { id: proposal.id, classification: validation.classification, reasons: validation.reasons, containersUsed: budget.used });
}
clearTimeout(phaseTimer);
const dockerEnd = now();
const digestsAfter = { ledger: sha256(readFileSync(sourceLedger)), reviewPackage: sha256(readFileSync(sourcePackage)) };
if (digestsAfter.ledger !== digestsBefore.ledger || digestsAfter.reviewPackage !== digestsBefore.reviewPackage) {
  throw new Error('source evidence changed during revalidation');
}

const summary = { profile: profile.id, repository: profile.repository, commitSha: profile.commitSha, gitTree: profile.gitTree,
  treeSha256: profile.treeSha256, imageId, authorization, source, sourceDigests: digestsBefore, sourceUnchanged: true,
  arimaCommit: process.env.ARIMA_COMMIT ?? null, validatorVersion: CONTRACT_VALIDATOR_VERSION, runnerVersions: [...runnerVersions].sort(),
  inferenceRequests: 0, containers: { usedBefore: containersUsed, usedAfter: budget.used, thisRun: budget.used - containersUsed,
    authorizedThisRun: maxNew, cap: 64 },
  dockerTime: { usedBeforeMs: dockerMsUsed, thisRunMs: containerMs, cumulativeMs: dockerMsUsed + containerMs, cumulativeCapMs: 30 * 60_000,
    phaseLimitMs, aborted: phase.signal.aborted, start: dockerStart, end: dockerEnd },
  authoritative: false, approvals: 'none (operator review required; no reviewed-contracts file is written)' };
writePrivate('revalidation.json', `${JSON.stringify({ summary, contracts: results, log }, null, 2)}\n`);

const md = [];
md.push(`# Contract revalidation: ${profile.repository} @ ${profile.commitSha.slice(0, 12)}`, '');
md.push('NOT AUTHORITATIVE. Unchanged proposals re-validated with the corrected validator and runner. No approval; no confirmed defect.', '');
md.push(`- Validator ${CONTRACT_VALIDATOR_VERSION}; runner ${[...runnerVersions].join(', ') || 'not invoked'}; ARIMA commit ${summary.arimaCommit ?? 'unrecorded'}`);
md.push(`- Source evidence (read-only, unchanged): ${source}`);
md.push(`  - ledger sha256 ${digestsBefore.ledger}; review-package.json sha256 ${digestsBefore.reviewPackage}`);
md.push(`- Inference requests: 0. Containers: ${budget.used - containersUsed} this run (authorized ${maxNew}); ${budget.used} of 64 in total`);
md.push(`- Docker time: ${containerMs} ms this run; ${dockerMsUsed + containerMs} ms of the 30-minute cumulative budget${phase.signal.aborted ? ' (limit reached)' : ''}`, '');
md.push('| contract | digest | previous (validator v1) | now | relational |', '|---|---|---|---|---|');
for (const r of results) {
  const now2 = r.validation ? `${r.validation.classification}${r.validation.reasons.length ? ` (${r.validation.reasons.join(', ')})` : ''}` : r.note;
  const prev = r.priorValidation ? `${r.priorValidation.classification} (${r.priorValidation.reasons.join(', ')})` : 'none';
  md.push(`| ${r.id} | \`${r.digest.slice(0, 16)}…\` | ${prev} | ${now2} | ${r.relational ? 'yes' : 'no (examples-only)'} |`);
}
md.push('');
for (const r of results) {
  md.push(`## ${r.id}`, '', r.proposal.statement, '', `Digest: \`${r.digest}\` (batch ${r.batch}); consistency conflicts: ${r.contradictions.length ? r.contradictions.join(', ') : 'none'}`, '');
  md.push('Citations (re-read from the staged pinned tree):');
  for (const c of r.citations) md.push(`- ${c.path}:${c.line}, ${c.verified ? 'verified' : 'NOT VERIFIED'}: ${JSON.stringify(c.citedLine)}`);
  md.push('', '```json', JSON.stringify(r.proposal, null, 2), '```', '');
  if (!r.validation) { md.push(`Validation: ${r.note}`, ''); continue; }
  md.push(`Validation: **${r.validation.classification}**${r.validation.reasons.length ? ` (${r.validation.reasons.join(', ')})` : ''}`, '');
  for (const e of r.examples) {
    md.push(`- Example ${e.index} ${JSON.stringify(e.inputs)}${e.cited ? ' [cited]' : ''}: ${e.outcome?.status} (${e.outcome?.detail})`);
    for (const run of e.runs) md.push(`  - run ${run.runIndex} ${run.status}: ${JSON.stringify(run.steps)}`);
  }
  md.push('');
}
md.push('## Limitations', '',
  '- These contracts are examples-only: passing them restates documented doctests and does not demonstrate adaptive investigation or G1 acceptance.',
  '- "unsupported" means the current invocation language cannot express an operation (for example a property read); it is not a judgement of the target.',
  '- One deterministic image; two runs per example check determinism only.', '');
writePrivate('review-package.md', md.join('\n'));
note('done', { out, containersUsedTotal: budget.used, containerMs });
