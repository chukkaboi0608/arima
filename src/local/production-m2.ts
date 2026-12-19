import { assertM1WorkerMission } from '../adapters/omega.js';
import { runProductionSonar } from '../adapters/sonar-worker.js';
import { withBaselineCleanup } from '../baseline-cleanup.js';
import { effectiveMissionIdentity } from '../contracts/mission-identity.js';
import { preflightWithPins } from '../contracts/mission.js';
import { acquireBaselineBrokerLease, LedgerStore } from '../ledger/store.js';
import { digest } from '../m2/contracts.js';
import { coordinateM2UnderLease, type M2Plan, type M2Ports } from '../m2/coordinator.js';
import { verdict, type Verdict } from '../m2/judge.js';
import { publicSonarRevisionReader, scoutIssuesFromReceipt } from '../m2/sonar-scout.js';
import { hydrateSchedulerFromLedger } from '../m4/production-gate.js';
import { verifyPinnedCommit } from './git-baseline.js';
import { M2RoleAuthUnavailable, requireM2ModelAuth, type M2ModelInstallation } from './production-m2-models.js';
import { prepareLocalM2 } from './production-m2-local.js';
import { staticRulePath } from './m2-static-s8520.js';
import { withProductionTirion } from './production-tirion.js';

export interface M2ScoutInstallation {
  readonly ledgerPath: string;
  readonly missionId: string;
  readonly tirion: M2ModelInstallation;
  readonly local?: Readonly<{ workspace: string; scratch: string }>;
}

/** Trusted local brokers. Remote effects require separately approved ports. */
export interface M2ProductionContinuation {
  readonly plan: Omit<M2Plan, 'config' | 'pins'>;
  readonly ports: Pick<M2Ports, 'run' | 'seal' | 'github' | 'sonar'>;
}

type RevisionReader = ReturnType<typeof publicSonarRevisionReader>;
type ScoutAdmission = Readonly<{
  schemaVersion: 1; missionId: string; configSha256: string; baselineSha: string;
  componentPath?: string;
  before: Awaited<ReturnType<RevisionReader['snapshot']>>;
  after: Awaited<ReturnType<RevisionReader['snapshot']>>;
  mcp: { tool: string; receiptSha256: string; runId: string; sessionId: string };
  task: Awaited<ReturnType<RevisionReader['task']>> & { readonly source?: 'approved-hosted-base-scan' };
} & ReturnType<typeof scoutIssuesFromReceipt>>;

const operation = 'search_sonar_issues_in_projects';
const approvedLocalIssue = Object.freeze({ sonarIssueId: 'AaKKMEMoIVlIqOnXCi8b', rule: 'python:S8520', line: 233 });
const within = (path: string, root: string) => path === root || path.startsWith(`${root}/`);

/** Continue the pinned mission without reusing Scout's home for model roles. */
export async function runProductionM2(configPath: string, approvalPath: string, scout?: M2ScoutInstallation,
  signal?: AbortSignal, send?: typeof fetch, continuation?: M2ProductionContinuation): Promise<Verdict> {
  signal?.throwIfAborted();
  const { config, configSha256, checkout } = preflightWithPins(configPath, approvalPath, Date.now());
  verifyPinnedCommit(config.targetRoot, checkout, config.baselineSha);
  const identity = effectiveMissionIdentity(configSha256, config);
  if (identity.dataClassification === 'synthetic') return verdict('blocked', true, 'synthetic-config-not-dispatched');
  if (!scout) return verdict('blocked', false, 'scout-installation-unavailable');
  if (identity.inference.providerProfile === 'google' && identity.dataClassification === 'private') {
    return verdict('blocked', false, 'private-inference-route-unavailable');
  }

  const { ledgerPath, missionId, tirion } = scout;
  const local = scout.local;
  if (within(ledgerPath, config.targetRoot) || within(tirion.roleRoot, config.targetRoot) ||
      within(config.targetRoot, tirion.roleRoot) || within(ledgerPath, tirion.roleRoot) ||
      within(tirion.omega, config.targetRoot) || within(tirion.tirion, config.targetRoot)) {
    throw new Error('Scout installation overlaps protected mission paths.');
  }
  if (local && [config.targetRoot, ledgerPath, configPath, approvalPath, tirion.roleRoot, tirion.omega, tirion.tirion,
    ...(tirion.modelAuthRoot ? [tirion.modelAuthRoot] : [])].some(path => within(local.scratch, path) || within(path, local.scratch))) {
    throw new Error('M2 local scratch overlaps protected mission paths.');
  }
  const { baselineSha, deadlineUtc, sonarProjectKey: projectKey } = config;
  const componentPath = local ? staticRulePath : undefined;
  if (componentPath !== undefined && (config.allowedPaths.length !== 1 || config.allowedPaths[0] !== componentPath)) {
    return verdict('blocked', false, 'static-rule-scope-not-approved');
  }
  const pins = { id: missionId, configSha256: identity.configSha256, baselineSha, deadlineUtc };
  const release = acquireBaselineBrokerLease(ledgerPath);
  return withBaselineCleanup(async () => {
    const store = new LedgerStore(ledgerPath);
    return withBaselineCleanup(async () => {
      // This is a continuation only. Never create or repair an M1 baseline here.
      assertM1WorkerMission(store, pins);
      const save = (kind: string, data: unknown) => {
        const mission = store.getMission(missionId)!;
        store.appendEvent(missionId, mission.seq, `m2.${kind}`, JSON.stringify(data), mission);
      };
      async function continueAdmitted(evidence: ScoutAdmission): Promise<Verdict> {
        signal?.throwIfAborted();
        assertM1WorkerMission(store, pins);
        const hydrated = hydrateSchedulerFromLedger(store, missionId, config);
        if (hydrated.providerBudgetOverrun || hydrated.remainingRequests === 0) {
          return verdict('blocked', false, 'provider-attempt-budget-exceeded');
        }
        if (hydrated.isRoleBlocked('blue') || hydrated.isRoleBlocked('challenge')) {
          return verdict('blocked', false, 'role-blocked');
        }
        if (evidence.task.status !== 'correlated' || !evidence.task.taskId) return verdict('blocked', false, 'scout-task-unavailable');
        const findings = evidence.findings.filter(finding => config.allowedPaths.includes(finding.path) &&
          (!local || (finding.key === approvedLocalIssue.sonarIssueId && finding.rule === approvedLocalIssue.rule &&
            finding.line === approvedLocalIssue.line)));
        if (!findings.length) {
          return verdict('blocked', false, 'no-in-scope-issue');
        }
        try {
          requireM2ModelAuth(tirion, identity.inference.providerProfile, [config.targetRoot, ledgerPath,
            configPath, approvalPath, ...(continuation ? [continuation.plan.scratch] : []),
            ...(local ? [local.workspace, local.scratch] : [])]);
        } catch (error) {
          if (error instanceof M2RoleAuthUnavailable) return verdict('blocked', false, error.reason);
          throw error;
        }
        let next = continuation;
        if (!next && local) {
          try { next = prepareLocalM2({ ...local, config, checkout, store, missionId }); }
          catch { return verdict('blocked', false, 'local-verification-setup-invalid'); }
        }
        if (!next) return verdict('blocked', false, 'downstream-production-unavailable');
        const { after, mcp, task } = evidence;
        const scoutWire = JSON.stringify({ schemaVersion: 1, origin: 'live', project: projectKey, revision: after.revision,
          tool: mcp.tool, analysisId: after.analysisId, taskId: task.taskId, receiptSha256: mcp.receiptSha256,
          issues: findings.map(({ id: _id, ...issue }) => issue) });
        return coordinateM2UnderLease(store, { ...next.plan, config, pins }, {
          ...next.ports, origin: 'live', tirion, scout: async () => scoutWire,
        }, signal);
      }
      // An admitted receipt is immutable. Do not respend the Scout inference
      // attempt if only downstream provisioning changed since admission.
      for (let cursor = 0, pageCount = 0; ; pageCount++) {
        if (pageCount === 10) throw new Error('M2 Scout history limit reached.');
        const page = store.listEvents(missionId, cursor);
        const admitted = page.find(event => event.kind === 'm2.scout-admitted' && event.payload &&
          JSON.parse(event.payload).componentPath === componentPath);
        if (admitted) {
          const { evidenceSha256, verdict: _previous, ...evidence } = JSON.parse(admitted.payload!) as ScoutAdmission & {
            evidenceSha256: string; verdict: Verdict;
          };
          if (digest(evidence) !== evidenceSha256 || evidence.schemaVersion !== 1 || evidence.missionId !== missionId ||
              evidence.configSha256 !== pins.configSha256 || evidence.baselineSha !== baselineSha ||
              evidence.after.project !== projectKey || evidence.after.revision !== baselineSha) {
            throw new Error('M2 Scout evidence does not match mission pins.');
          }
          const result = await continueAdmitted(evidence);
          save('scout-continuation', { evidenceSha256, verdict: result });
          return result;
        }
        if (page.length < 100) break;
        cursor = page[page.length - 1].seq;
      }
      const scoutScheduler = hydrateSchedulerFromLedger(store, missionId, config);
      if (scoutScheduler.providerBudgetOverrun || scoutScheduler.remainingRequests === 0) {
        return verdict('blocked', false, 'provider-attempt-budget-exceeded');
      }
      if (scoutScheduler.isRoleBlocked('scout')) {
        return verdict('blocked', false, 'role-blocked');
      }
      const authorized = { operation, mode: 'ask', projectKey, organization: config.sonarOrganization, deadlineUtc, componentPath } as const;
      const reader = publicSonarRevisionReader(projectKey, deadlineUtc, send);
      type Snapshot = Awaited<ReturnType<typeof reader.snapshot>>;
      const window: { before?: Snapshot; after?: Snapshot } = {};
      let mcp: { tool: string; receiptSha256: string; runId: string; sessionId: string } | undefined;
      let reason = 'scout-before-read-unavailable';
      let evidence: ScoutAdmission;
      try {
        const { receipt } = await withProductionTirion(tirion, identity, authorized, async (launch, schemaPath) => {
          const before = window.before = await reader.snapshot(signal);
          reason = 'scout-stale-baseline';
          if (before.revision !== baselineSha) throw new Error('Scout baseline revision is stale.');
          save('scout-before', before); // Durable before supervised dispatch.
          reason = 'scout-mcp-unavailable';
          return runProductionSonar(store, configPath, approvalPath, { role: 'sonar', operation, mode: 'ask',
            missionId, attemptId: componentPath === undefined ? 'm2-scout-v1' : 'm2-file-scout-v2', schemaPath, componentPath }, async invocation => {
            const capture = await launch(invocation);
            if (invocation.stage === 'investigation') {
              // Bracket the tool-bearing turn, not the optional tool-free schema resume.
              // Let M1 validate the capture and settle usage even if this read fails.
              try { window.after = await reader.snapshot(signal); } catch { /* no revision evidence */ }
            }
            return capture;
          }, signal);
        });
        mcp = { tool: receipt.toolName, receiptSha256: receipt.receiptSha256.toLowerCase(),
          runId: receipt.runId, sessionId: receipt.sessionId };
        const { before, after } = window;
        reason = 'scout-after-read-unavailable';
        if (!after) throw new Error('Missing Scout after-read.');
        reason = 'scout-branch-changed';
        if (!before || before.branch !== after.branch) throw new Error('Scout default branch changed.');
        reason = 'scout-analysis-changed';
        if (after.revision !== baselineSha || before.analysisId !== after.analysisId) {
          throw new Error('Scout analysis changed.');
        }
        reason = 'scout-task-read-invalid';
        const direct = await reader.task(after.analysisId, signal);
        const approvedBase = config.verifiedBaseScan;
        // Only a protected operator approval can bind an authenticated
        // workflow receipt. The public before/after reads still have to
        // identify that same project, branch, analysis and exact revision.
        const task = direct.status === 'not-readable' && approvedBase?.branch === after.branch &&
          approvedBase.analysisId === after.analysisId
          ? { status: 'correlated', taskId: approvedBase.taskId, responseSha256: digest(approvedBase),
              source: 'approved-hosted-base-scan' as const }
          : direct;
        reason = 'scout-issue-content-invalid';
        const issues = scoutIssuesFromReceipt(receipt, projectKey, componentPath);
        reason = 'scout-mission-changed';
        signal?.throwIfAborted();
        assertM1WorkerMission(store, pins);
        evidence = { schemaVersion: 1, missionId, configSha256: pins.configSha256,
          baselineSha, ...(componentPath === undefined ? {} : { componentPath }), before, after, mcp, task, ...issues };
        reason = 'scout-evidence-not-persisted';
        save('scout-admitted', { ...evidence, evidenceSha256: digest(evidence),
          verdict: verdict('blocked', false, 'downstream-production-unavailable') });
      } catch {
        const result = verdict('blocked', false, signal?.aborted ? 'scout-aborted' : reason);
        save('scout-blocked', { project: projectKey, baselineSha, ...window, mcp, verdict: result });
        return result;
      }
      const result = await continueAdmitted(evidence);
      save('scout-continuation', { evidenceSha256: digest(evidence), verdict: result });
      return result;
    }, () => store.close(), 'Production M2 and ledger close failed.');
  }, release, 'Production M2 and broker lease release failed.');
}
