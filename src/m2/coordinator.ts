import { closeSync, constants, fstatSync, ftruncateSync, openSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { ProviderAttemptBudgetExceeded } from '../adapters/inference.js';
import { assertM1WorkerMission } from '../adapters/omega.js';
import { runtimeInferenceConfig, type MissionConfig } from '../contracts/mission.js';
import { acquireBaselineBrokerLease, intentDescriptorSha256, LedgerStore, type MissionPins } from '../ledger/store.js';
import type { CapturedSnapshot } from '../local/snapshot-baseline.js';
import { buildCandidate, freezeFiles, integrityFailure, manifest } from './candidate.js';
import { digest, exact, hash, hex, identifier, invalid, investigation, isOrigin, matches, scout, sha, type Finding } from './contracts.js';
import { candidateRuleVerdict, checkedChallenge, checkedRun, judge, verdict, type ChallengeInput, type LocalChecks, type RunKind, type Verdict } from './judge.js';
import { fdPath, withDirectory } from '../local/files.js';
import { M2RoleAuthUnavailable, productionM2Models, type M2ModelInstallation } from '../local/production-m2-models.js';
import { runM2Model, type ModelReply } from './model-budget.js';
import { m2StageJournal, type M2Role } from './stage-journal.js';
import { M1_WORKER_STATES } from '../m4/scheduler.js';
import { draftNumber, exactGate, type DraftRequest, type GitHubBroker, type SonarBroker } from './remote.js';

export interface RunInput {
  readonly kind: RunKind;
  readonly revision: string;
  readonly snapshot: CapturedSnapshot;
  readonly trustedTest: string;
  readonly testHash: string;
}
interface BlueInput {
  readonly worktree: string;
  readonly finding: Finding;
  readonly baselineSha: string;
  readonly testHash: string;
  readonly oracleId: string;
}

/** Only trusted infrastructure can provide Scout, sealing and runner evidence.
 * Live model ports are bound here, never provided as arbitrary role callbacks.
 * All ports must stop/clean up on abort, including child processes. */
export type M2Ports = {
  readonly github?: GitHubBroker;
  readonly sonar?: SonarBroker;
  /** Live Scout delegates to the existing supervised, budgeted M1 Sonar adapter. */
  scout(signal: AbortSignal): Promise<string>;
  /** Broker seals exactly the frozen bytes (not the worker directory) as a child of baselineSha. */
  seal(input: Readonly<{ baselineSha: string; snapshot: CapturedSnapshot }>, signal: AbortSignal): Promise<unknown>;
  /** Must not execute target code on the host. */
  run(input: Readonly<RunInput>, signal: AbortSignal): Promise<unknown>;
} & ({ readonly origin: 'live'; readonly tirion: M2ModelInstallation } | {
  readonly origin: 'simulated';
  investigate(input: Readonly<{ finding: Finding; baselineSha: string; oracleId: string; artifactIds: readonly string[] }>,
    signal: AbortSignal): Promise<ModelReply<string>>;
  blue(input: Readonly<BlueInput>, signal: AbortSignal): Promise<{ author: 'simulated' }>;
  challenge(input: Readonly<ChallengeInput>, signal: AbortSignal): Promise<ModelReply<unknown>>;
});
export interface M2Plan {
  readonly config: MissionConfig;
  readonly pins: Readonly<MissionPins>;
  readonly base: string;
  readonly baseline: CapturedSnapshot;
  readonly scratch: string;
  readonly oracleId: string;
  readonly ruleTest: string;
  readonly regressionTest: string;
  readonly requiredRule?: string;
  /** Trusted digest of unchanged gate, rule profile and comparable scanner settings. */
  readonly policy?: string;
  readonly freshAfter?: number;
}

function history(store: LedgerStore, missionId: string) {
  const events = [];
  for (let cursor = 0, i = 0; i < 10; i++) {
    const page = store.listEvents(missionId, cursor);
    events.push(...page);
    if (page.length < 100) return events;
    cursor = page[page.length - 1].seq;
  }
  invalid();
}

export async function runM2(ledger: string, input: M2Plan, ports: M2Ports): Promise<Verdict> {
  const release = acquireBaselineBrokerLease(ledger);
  try {
    const store = new LedgerStore(ledger);
    try { return await coordinateM2UnderLease(store, input, ports); }
    finally { store.close(); }
  } finally { release(); }
}

/** Internal entry point; caller must hold the baseline broker lease. */
export async function coordinateM2UnderLease(store: LedgerStore, input: M2Plan, ports: M2Ports, outer?: AbortSignal): Promise<Verdict> {
  const { config, pins, oracleId, ruleTest, regressionTest, policy, freshAfter } = input;
  const simulated = ports.origin === 'simulated' || config.dataClassification === 'synthetic';
  const mission = store.getMission(pins.id);
  if (!mission || mission.configSha256 !== pins.configSha256 || mission.deadlineUtc !== pins.deadlineUtc ||
      mission.baselineSha !== pins.baselineSha || mission.baselineSha !== config.baselineSha || config.deadlineUtc !== pins.deadlineUtc ||
      !isOrigin(ports.origin) || config.publish !== false || (simulated && (ports.origin !== 'simulated' || config.dataClassification !== 'synthetic')) ||
      (simulated ? mission.state !== 'CREATED' : !M1_WORKER_STATES.has(mission.state))) invalid();
  const events = history(store, pins.id);
  const sequence = () => store.getMission(pins.id)!.seq;
  const save = (kind: string, evidence: unknown) => store.appendEvent(pins.id, sequence(), `m2.${kind}`, JSON.stringify(evidence), mission!);
  const saved = (kind: string) => events.find(event => event.kind === `m2.${kind}`)?.payload;
  const finish = (result: Verdict) => { save('verdict', result); return result; };
  if ((ports.github && ports.github.origin !== ports.origin) || (ports.sonar && ports.sonar.origin !== ports.origin)) {
    return finish(verdict('blocked', simulated, 'remote-broker-provenance'));
  }
  if (!matches(oracleId, identifier) || !matches(input.base, identifier) ||
      typeof ruleTest !== 'string' || !ruleTest.length || Buffer.byteLength(ruleTest) > 16 * 1024 ||
      typeof regressionTest !== 'string' || !regressionTest.length || Buffer.byteLength(regressionTest) > 16 * 1024 ||
      (policy !== undefined && !matches(policy, hex)) ||
      (freshAfter !== undefined && (!Number.isSafeInteger(freshAfter) || freshAfter <= 0 || freshAfter > Date.now())) ||
      (ports.github && ports.sonar && (policy === undefined || freshAfter === undefined))) invalid();
  const deadline = Math.min(Date.parse(pins.deadlineUtc) - Date.now(), 180_000);
  if (!(deadline > 0)) return finish(verdict('blocked', simulated, 'mission-deadline'));
  const timeout = AbortSignal.timeout(deadline);
  const signal = outer ? AbortSignal.any([timeout, outer]) : timeout;
  const baseline = Object.freeze({ treeDigest: input.baseline.treeDigest, files: freezeFiles(input.baseline.files) });
  const ruleHash = hash(ruleTest), regressionHash = hash(regressionTest);
  const planHash = digest([pins.configSha256, pins.baselineSha, config.repository, config.sonarProjectKey, config.allowedPaths,
    config.publicContractPaths, input.base, baseline.treeDigest, manifest(baseline.files), oracleId, ruleHash, regressionHash,
    policy, freshAfter, ports.origin, ...(input.requiredRule === undefined ? [] : [input.requiredRule])]);
  const priorPlan = saved('plan');
  if (priorPlan && JSON.parse(priorPlan) !== planHash) invalid();
  if (!priorPlan) {
    if (!simulated) assertM1WorkerMission(store, pins);
    save('plan', planHash);
  }
  let headSha: string | null = null;
  try {
    signal.throwIfAborted();
    if (!simulated && runtimeInferenceConfig(config).providerProfile === 'google' && config.dataClassification !== 'public') {
      return finish(verdict('blocked', false, 'private-inference-route-unavailable'));
    }
    const priorScout = saved('scout');
    // Archive only the normalized, validated fields. Store no raw tool/model text.
    const discovery = priorScout ? decodeScout(priorScout, config.sonarProjectKey, pins.baselineSha) :
      scout(await ports.scout(signal), { project: config.sonarProjectKey, baselineSha: pins.baselineSha });
    signal.throwIfAborted();
    if (discovery.provenance.origin !== ports.origin) return finish(verdict('blocked', true, 'discovery-provenance'));
    if (!priorScout) save('scout', discovery);
    const finding = discovery.findings.find(f => config.allowedPaths.includes(f.path) &&
      (input.requiredRule === undefined || f.rule === input.requiredRule));
    if (!finding) return finish(verdict('blocked', simulated, 'no-in-scope-issue'));
    const cached = saved('local');
    const cachedRule = saved('candidate-rule');
    if (!cached && cachedRule) {
      // A rule-decided candidate is final: rebuild the same verdict from persisted evidence, never re-run.
      const prior = JSON.parse(cachedRule) as { headSha: string; candidateRule: LocalChecks['candidateRule'] };
      const base = JSON.parse(saved('baseline-checks') ?? invalid()) as { baselineRule: LocalChecks['baselineRule'] };
      const ruled = candidateRuleVerdict(base.baselineRule, prior.candidateRule, prior.headSha, ports.origin) ?? invalid();
      headSha = prior.headSha;
      return finish(ruled);
    }
    let local: LocalChecks;
    if (cached) local = JSON.parse(cached) as LocalChecks; // Commander-owned SQLite, originally validated before append.
    else {
      const session = { store, missionId: pins.id, sequence, save, saved, signal };
      const prepared = await prepareCandidate(input, ports, session, baseline, finding, discovery.provenance.receiptSha256, ruleHash, regressionHash);
      if ('decision' in prepared) return finish(prepared);
      local = prepared;
      save('local', local);
    }
    headSha = local.headSha;
    const localVerdict = judge(local);
    if (localVerdict.reason !== 'exact-gate-unavailable') return finish(localVerdict);
    if (!ports.github || !ports.sonar || policy === undefined || freshAfter === undefined) {
      return finish(verdict('blocked', simulated, 'remote-brokers-unavailable', headSha));
    }
    const marker = digest(['m2-draft-v1', pins.id, finding.id, headSha]);
    const request: DraftRequest = Object.freeze({ repository: config.repository, base: input.base, branch: `arima/m2-${marker}`,
      baselineSha: pins.baselineSha, headSha, marker, label: 'UNVERIFIED' });
    const pr = await draftNumber(store, pins.id, sequence, ports.github, request, signal);
    if (!pr) return finish(verdict('blocked', simulated, 'draft-unavailable', headSha));
    const gate = await exactGate(ports.sonar, { project: config.sonarProjectKey, pr, headSha, baselineSha: pins.baselineSha,
      finding, freshAfter, policy }, signal);
    if (!gate) return finish(judge(local));
    save('gate', gate);
    if (await draftNumber(store, pins.id, sequence, ports.github, request, signal) !== pr) {
      return finish(verdict('blocked', simulated, 'draft-head-changed', headSha));
    }
    return finish(judge(local, gate));
  } catch (error) {
    if (error instanceof ProviderAttemptBudgetExceeded) {
      return finish(verdict('blocked', simulated, 'provider-attempt-budget-exceeded', headSha));
    }
    if (error instanceof M2RoleAuthUnavailable) return finish(verdict('blocked', simulated, error.reason, headSha));
    return finish(verdict(integrityFailure(error) ? 'rejected' : 'blocked', simulated,
      integrityFailure(error) ? 'protected-manifest' : 'invalid-or-unavailable-evidence', headSha));
  }
}

async function prepareCandidate(plan: M2Plan, ports: M2Ports, ctx: {
  store: LedgerStore; missionId: string; sequence: () => number; save: (kind: string, data: unknown) => number;
  saved: (kind: string) => string | null | undefined; signal: AbortSignal;
}, baseline: CapturedSnapshot, finding: Finding, receipt: string, ruleHash: string, regressionHash: string): Promise<Verdict | LocalChecks> {
  const { store, missionId, sequence, save, saved, signal } = ctx;
  const { oracleId, pins: { baselineSha }, config } = plan;
  const simulated = ports.origin === 'simulated';
  if (!simulated) assertM1WorkerMission(store, plan.pins);
  const live = ports.origin === 'live' ? productionM2Models(ports.tirion, config, plan.scratch) : undefined;
  const journal = (role: M2Role) => m2StageJournal(store, plan.pins, config, role, signal);
  const binding = Object.freeze({ findingId: finding.id, baselineSha, oracleId, artifactIds: Object.freeze([receipt]) });
  const prior = saved('investigation');
  if (prior) investigation(prior, binding);
  else {
    const modelInput = Object.freeze({ finding, baselineSha, oracleId, artifactIds: binding.artifactIds });
    const result = ports.origin === 'live' ? await live!.investigate(modelInput, journal('investigation'), signal) :
      investigation(await runM2Model(store, missionId, config, 'simulated', 'investigation', signal, () =>
        ports.investigate(modelInput, signal)), binding);
    save('investigation', result);
  }
  save('correlated', { findingId: finding.id, baselineSha, oracleId, ruleHash, regressionHash });
  const run = async (kind: RunKind, revision: string, snapshot: CapturedSnapshot) => {
    signal.throwIfAborted();
    const testHash = kind === 'rule' ? ruleHash : regressionHash;
    const trustedTest = kind === 'rule' ? plan.ruleTest : plan.regressionTest;
    if (hash(trustedTest) !== testHash) invalid();
    const evidence = checkedRun(await ports.run(Object.freeze({ kind, revision, snapshot, trustedTest, testHash }), signal), { revision, testHash });
    if (evidence.origin !== ports.origin) invalid();
    return evidence;
  };
  const baselineRule = [await run('rule', baselineSha, baseline), await run('rule', baselineSha, baseline)] as const;
  const baselineRegression = await run('regression', baselineSha, baseline);
  save('baseline-checks', { baselineRule, baselineRegression });
  if (!baselineRule.every(r => r.status === 'assertion-failure' && r.tests === 1 && r.skips === 0 &&
      r.environment === baselineRegression.environment && r.suite === baselineRule[0].suite) ||
      baselineRegression.status !== 'pass' || baselineRegression.tests <= baselineRegression.skips) {
    return verdict('blocked', simulated, 'baseline-not-reproduced');
  }
  const id = digest(['m2-blue-v1', missionId, finding.id]);
  const kind = 'm2.blue';
  const descriptor = { baselineSha, findingId: finding.id, ruleHash, regressionHash, origin: ports.origin };
  if (store.getIntentDescriptor(missionId, id)) return verdict('blocked', simulated, 'blue-reconciliation-required');
  signal.throwIfAborted();
  store.recordIntent(missionId, sequence(), { id, kind, requestSha256: intentDescriptorSha256(missionId, { id, kind }, descriptor) }, descriptor);
  const candidate = await buildCandidate(plan.scratch, baseline, config.allowedPaths, config.publicContractPaths, async (worktree, originals) => {
    signal.throwIfAborted();
    const request = { finding, baselineSha, testHash: ruleHash, oracleId };
    if (ports.origin === 'simulated') {
      if ((await ports.blue(Object.freeze({ ...request, worktree }), signal)).author !== 'simulated') invalid();
      return;
    }
    // No model process gets the worktree. Apply exactly one Tirion-authored
    // replacement to an existing file selected from the frozen source grants.
    const original = originals.find(file => file.path === finding.path);
    if (!original || original.size > 24 * 1024) invalid();
    const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(original.readBytes());
    const replacement = await live!.blue({ ...request, source }, journal('blue'), signal);
    signal.throwIfAborted();
    const path = join(worktree, original.path);
    withDirectory(dirname(path), dir => {
      const fd = openSync(`${fdPath(dir)}/${basename(path)}`, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || stat.size !== original.size) invalid();
        writeFileSync(fd, replacement);
        ftruncateSync(fd, Buffer.byteLength(replacement));
      }
      finally { closeSync(fd); }
    });
  });
  save('candidate-integrity', { protectedDigest: candidate.protectedDigest, integrity: candidate.integrity,
    scope: candidate.scope, changedPaths: candidate.changedPaths, tree: candidate.tree });
  if (!candidate.integrity || !candidate.scope) {
    store.recordResult(missionId, sequence(), id, 'rejected-integrity');
    return verdict('rejected', simulated, candidate.integrity ? 'scope' : 'protected-manifest');
  }
  const snapshot = Object.freeze({ files: candidate.files, treeDigest: candidate.tree });
  signal.throwIfAborted();
  const seal = exact(await ports.seal(Object.freeze({ baselineSha, snapshot }), signal), 'origin', 'baselineSha', 'headSha', 'tree');
  if (seal.origin !== ports.origin || seal.baselineSha !== baselineSha || !matches(seal.headSha, sha) ||
      seal.headSha === baselineSha || seal.tree !== candidate.tree) invalid();
  const headSha = seal.headSha;
  store.recordResult(missionId, sequence(), id, headSha);
  const candidateRule = [await run('rule', headSha, snapshot), await run('rule', headSha, snapshot)] as const;
  // A candidate the deterministic rule oracle already rejects or cannot prove (for example one that
  // does not parse) is decided here; it needs no regression image and no challenge request.
  const ruleVerdict = candidateRuleVerdict(baselineRule, candidateRule, headSha, ports.origin);
  if (ruleVerdict) {
    save('candidate-rule', { headSha, candidateRule });
    return ruleVerdict;
  }
  const candidateRegression = await run('regression', headSha, snapshot);
  const local = { headSha, origin: ports.origin, integrity: candidate.integrity, scope: candidate.scope,
    baselineRule, candidateRule, baselineRegression, candidateRegression,
    challenge: { origin: ports.origin, status: 'not-run', reason: 'local-verification-incomplete' } as const };
  // A challenge cannot repair absent local evidence. Persist the checks and avoid
  // spending a provider attempt when the deterministic checks already block or reject.
  if (judge(local).reason !== 'challenge-unavailable') return local;
  const observation = 'contract-holds';
  const challengeInput = Object.freeze({ contract: Object.freeze({ oracleId, invariant: 'authorized-static-rule' as const }), observation });
  const challenge = ports.origin === 'live' ? await live!.challenge(challengeInput, journal('challenge'), signal) :
    checkedChallenge(await runM2Model(store, missionId, config, 'simulated', 'challenge', signal, () =>
      ports.challenge(challengeInput, signal)), oracleId);
  if (challenge.origin !== ports.origin) invalid();
  return { ...local, challenge };
}

function decodeScout(json: string, project: string, baselineSha: string) {
  const stored = JSON.parse(json) as ReturnType<typeof scout>;
  const issues = stored.findings.map(({ id: _stableId, ...issue }) => issue);
  return scout(JSON.stringify({ schemaVersion: 1, ...stored.provenance, issues }), { project, baselineSha });
}
