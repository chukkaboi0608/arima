import type { RemoteGateEvidence } from '../src/m3/repair-remote-gate.js';

/** A fully consistent exact-candidate gate evidence object (verifier v1 chain); override fields to break one binding. */
export function gateEvidence(p: { findingId: string; baseSha: string; candidateSha: string; baseTree: string; candidateTree: string;
  number?: number; excludedPaths?: string[] }, o: Record<string, unknown> = {}): RemoteGateEvidence {
  const n = p.number ?? 7;
  const conditions: [string, string, string | null][] = [['new_reliability_rating', 'OK', '1'], ['new_security_rating', 'OK', '1']];
  return {
    findingId: p.findingId, attempt: 1, repository: 'owner/bench', baseSha: p.baseSha, baseTree: p.baseTree, candidateSha: p.candidateSha,
    candidateTree: p.candidateTree, excludedPaths: p.excludedPaths ?? ['.github/workflows/scan.yml', 'DISCLOSURE.md'],
    pullRequest: { number: n, state: 'open', draft: true, merged: false, headRef: 'cand', headSha: p.candidateSha, headRepository: 'owner/bench',
      baseRef: 'main', baseSha: p.baseSha, changedPaths: ['transitions/core.py'] },
    workflowRun: { id: 99, event: 'workflow_dispatch', headBranch: 'cand', headSha: p.candidateSha, status: 'completed', conclusion: 'success',
      path: '.github/workflows/scan.yml', attempt: 1, createdAt: '2026-12-20T16:00:00Z', updatedAt: '2026-12-20T16:02:00Z', workflowBlob: 'a'.repeat(40) },
    sonar: { projectKey: 'owner_bench', pullRequest: String(n), branch: 'cand', base: 'main', revision: p.candidateSha,
      analysisDate: '2026-12-20T16:00:40+0000', analysisId: 'an-1', gateStatus: 'OK', conditions,
      verifier: { v: 1, project: 'owner_bench', pullRequest: String(n), sha: p.candidateSha, runId: 99, runAttempt: 1, ceTaskId: 'task-1',
        analysisId: 'an-1', taskSubmittedAt: '2026-12-20T16:00:41+0000', taskExecutedAt: '2026-12-20T16:00:50+0000', gate: 'OK', conditions,
        prAnalysisDate: '2026-12-20T16:00:40+0000', prBranch: 'cand', prBase: 'main', prCommit: p.candidateSha } },
    ...o,
  } as RemoteGateEvidence;
}

/** Override nested fields: sonar fields, verifier fields and workflow run fields. */
export const withSonar = (e: RemoteGateEvidence, s: Record<string, unknown>, v: Record<string, unknown> = {}): RemoteGateEvidence =>
  ({ ...e, sonar: { ...e.sonar, ...s, verifier: { ...e.sonar.verifier, ...v } } } as RemoteGateEvidence);
export const withRun = (e: RemoteGateEvidence, w: Record<string, unknown>): RemoteGateEvidence =>
  ({ ...e, workflowRun: { ...e.workflowRun, ...w } } as RemoteGateEvidence);
