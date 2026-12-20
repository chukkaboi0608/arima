import { createHash } from 'node:crypto';
import { eventsOfKinds, type LedgerStore } from '../ledger/store.js';
import { LOCAL_PASS_REASON, REPAIR_VERDICT_EVENT } from './behavioral-repair.js';
import { canonicalJson } from './property-oracle.js';

export const REPAIR_REMOTE_GATE_EVENT = 'm3.repair-remote-gate';
export type RemoteGateProblem = 'invalid-evidence' | 'no-local-pass' | 'identity-mismatch' | 'gate-inconclusive' | 'conflicting-record';
export class RemoteGateError extends Error {
  constructor(readonly problem: RemoteGateProblem) { super(`Remote gate refused: ${problem}.`); this.name = 'RemoteGateError'; }
}
export interface RemoteGateEvidence {
  readonly findingId: string; readonly attempt: number; readonly repository: string;
  readonly baseSha: string; readonly baseTree: string; readonly candidateSha: string; readonly candidateTree: string;
  readonly excludedPaths: readonly string[];
  readonly pullRequest: { readonly number: number; readonly state: string; readonly draft: boolean; readonly merged: boolean;
    readonly headRef: string; readonly headSha: string; readonly headRepository: string; readonly baseRef: string;
    readonly baseSha: string; readonly changedPaths: readonly string[] };
  readonly workflowRun: { readonly id: number; readonly event: string; readonly headBranch: string; readonly headSha: string;
    readonly status: string; readonly conclusion: string | null; readonly path: string; readonly attempt: number; readonly createdAt: string; readonly updatedAt: string; readonly workflowBlob: string };
  readonly sonar: { readonly projectKey: string; readonly pullRequest: string; readonly branch: string; readonly base: string; readonly revision: string;
    readonly analysisDate: string; readonly analysisId: string; readonly gateStatus: string; readonly conditions: readonly (readonly [string, string, string | null])[];
    readonly verifier: { readonly v: 1; readonly project: string; readonly pullRequest: string; readonly sha: string; readonly runId: number; readonly runAttempt: number; readonly ceTaskId: string; readonly analysisId: string; readonly taskSubmittedAt: string; readonly taskExecutedAt: string; readonly gate: string; readonly conditions: readonly (readonly [string, string, string | null])[]; readonly prAnalysisDate: string; readonly prBranch: string; readonly prBase: string; readonly prCommit: string } };
}
const sha = /^[a-f0-9]{40}$/u, tree = /^[a-f0-9]{64}$/u;
const repo = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/u;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const keys = (v: object, wanted: readonly string[]) => Object.keys(v).length === wanted.length && wanted.every(k => Object.hasOwn(v, k));
const stringArray = (v: unknown) => Array.isArray(v) && v.every(x => typeof x === 'string');
function valid(e: unknown): e is RemoteGateEvidence {
  if (!object(e) || !keys(e, ['findingId','attempt','repository','baseSha','baseTree','candidateSha','candidateTree','excludedPaths','pullRequest','workflowRun','sonar'])) return false;
  const p=e.pullRequest, w=e.workflowRun, s=e.sonar;
  if (!object(p)||!object(w)||!object(s)) return false;
  return typeof e.findingId==='string' && e.findingId.length>0 && Number.isSafeInteger(e.attempt) && (e.attempt as number)>0 &&
    typeof e.repository==='string' && repo.test(e.repository) && typeof e.baseSha==='string'&&sha.test(e.baseSha) && typeof e.candidateSha==='string'&&sha.test(e.candidateSha) &&
    typeof e.baseTree==='string'&&tree.test(e.baseTree)&&typeof e.candidateTree==='string'&&tree.test(e.candidateTree)&&stringArray(e.excludedPaths) &&
    keys(p,['number','state','draft','merged','headRef','headSha','headRepository','baseRef','baseSha','changedPaths']) && Number.isSafeInteger(p.number)&&(p.number as number)>0 &&
    ['state','headRef','headRepository','baseRef'].every(k=>typeof p[k]==='string') && typeof p.headSha==='string'&&sha.test(p.headSha)&&typeof p.baseSha==='string'&&sha.test(p.baseSha) && typeof p.draft==='boolean'&&typeof p.merged==='boolean'&&stringArray(p.changedPaths) &&
    keys(w,['id','event','headBranch','headSha','status','conclusion','path','attempt','createdAt','updatedAt','workflowBlob'])&&Number.isSafeInteger(w.id)&&(w.id as number)>0&&['event','headBranch','status','path','createdAt','updatedAt'].every(k=>typeof w[k]==='string')&&Number.isSafeInteger(w.attempt)&&(w.attempt as number)>0&&typeof w.workflowBlob==='string'&&sha.test(w.workflowBlob)&&typeof w.headSha==='string'&&sha.test(w.headSha)&&(w.conclusion===null||typeof w.conclusion==='string') &&
    keys(s,['projectKey','pullRequest','branch','base','revision','analysisDate','analysisId','gateStatus','conditions','verifier'])&&['projectKey','pullRequest','branch','base','analysisId','gateStatus','analysisDate'].every(k=>typeof s[k]==='string')&&typeof s.revision==='string'&&sha.test(s.revision)&&Array.isArray(s.conditions)&&s.conditions.every(c=>Array.isArray(c)&&c.length===3&&typeof c[0]==='string'&&typeof c[1]==='string'&&(c[2]===null||typeof c[2]==='string'))&&s.conditions.every((c,i,a)=>!i||a[i-1]![0]<c[0])&&validVerifier(s.verifier)&&[w.createdAt,w.updatedAt,s.analysisDate,(s.verifier as Record<string, unknown>).taskSubmittedAt,(s.verifier as Record<string, unknown>).taskExecutedAt,(s.verifier as Record<string, unknown>).prAnalysisDate].every(x=>typeof x==='string'&&!Number.isNaN(Date.parse((x as string).replace(/([+-]\d{2})(\d{2})$/u,'$1:$2')))) &&
    [...e.excludedPaths].every((x,i,a)=>x.length>0&&(!i||a[i-1]!<x)) && [...p.changedPaths].every(x=>typeof x==='string');
}
const sortedUnique = (x: readonly string[]) => [...new Set(x)].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
export function recordRepairRemoteGate(store: LedgerStore, missionId: string, evidence: RemoteGateEvidence): {decision:'verified'|'rejected';reason:string;seq:number;duplicate:boolean} {
  if (!valid(evidence)) throw new RemoteGateError('invalid-evidence');
  const evidenceSha256=createHash('sha256').update(canonicalJson(evidence)).digest('hex');
  const events=[...eventsOfKinds(store,missionId,[REPAIR_VERDICT_EVENT,REPAIR_REMOTE_GATE_EVENT])];
  const verdicts=events.filter(x=>x.kind===REPAIR_VERDICT_EVENT).map(x=>({seq:x.seq,p:JSON.parse(x.payload??'null') as Record<string,unknown>})).filter(x=>x.p.findingId===evidence.findingId);
  const verdict=verdicts.at(-1);
  if (!verdict||verdict.p.attempt!==evidence.attempt||verdict.p.decision!=='blocked'||verdict.p.reason!==LOCAL_PASS_REASON) throw new RemoteGateError('no-local-pass');
  const prior=events.filter(x=>x.kind===REPAIR_REMOTE_GATE_EVENT).map(x=>({seq:x.seq,p:JSON.parse(x.payload??'null') as Record<string,unknown>})).filter(x=>x.p.findingId===evidence.findingId&&x.p.attempt===evidence.attempt).at(-1);
  if (prior) {
    if(prior.p.evidenceSha256!==evidenceSha256) throw new RemoteGateError('conflicting-record');
    return {decision:prior.p.decision as 'verified'|'rejected',reason:prior.p.reason as string,seq:prior.seq,duplicate:true};
  }
  const mission=store.getMission(missionId);
  const seeded=[...eventsOfKinds(store,missionId,['benchmark.seeded'])];
  if (!mission||seeded.length!==1||!identityHolds(evidence,verdict.p,JSON.parse(seeded[0]!.payload??'null')?.seededTree)) throw new RemoteGateError('identity-mismatch');
  const outcome=gateOutcome(evidence);
  if(!outcome) throw new RemoteGateError('gate-inconclusive');
  const {decision,reason}=outcome;
  const payload={findingId:evidence.findingId,attempt:evidence.attempt,decision,reason,candidateSha:evidence.candidateSha,candidateTree:evidence.candidateTree,pullRequest:evidence.pullRequest.number,repository:evidence.repository,sonarAnalysisId:evidence.sonar.analysisId,evidence,evidenceSha256};
  const seq=store.appendEvent(missionId,mission.seq,REPAIR_REMOTE_GATE_EVENT,JSON.stringify(payload),{state:mission.state,checkpoint:null});
  return {decision,reason,seq,duplicate:false};
}

/** Every binding between the evidence, the local-pass verdict it gates and the mission's seeded base tree. */
function identityHolds(evidence: RemoteGateEvidence, verdict: Record<string, unknown>, seededTree: unknown): boolean {
  const pr = evidence.pullRequest;
  return stringArray(verdict.changedPaths) && verdict.candidateTree === evidence.candidateTree &&
    canonicalJson(sortedUnique(verdict.changedPaths as string[])) === canonicalJson(sortedUnique(pr.changedPaths)) &&
    typeof seededTree === 'string' && seededTree === evidence.baseTree && evidence.baseSha === pr.baseSha &&
    [evidence.candidateSha, evidence.workflowRun.headSha].every(x => x === pr.headSha) &&
    pr.headRepository === evidence.repository && pr.state === 'open' && pr.draft && !pr.merged && pr.headRef === evidence.workflowRun.headBranch &&
    evidence.workflowRun.event === 'workflow_dispatch' && evidence.workflowRun.status === 'completed' &&
    evidence.sonar.pullRequest === String(pr.number) && evidence.candidateTree !== evidence.baseTree &&
    !evidence.excludedPaths.some(path => pr.changedPaths.includes(path)) && (() => { const s=evidence.sonar,v=s.verifier,w=evidence.workflowRun; const ms=(x:string)=>Date.parse(x.replace(/([+-]\d{2})(\d{2})$/u,'$1:$2')); return v.project===s.projectKey&&v.pullRequest===s.pullRequest&&v.sha===evidence.candidateSha&&v.prCommit===evidence.candidateSha&&s.revision===evidence.candidateSha&&v.runId===w.id&&v.runAttempt===w.attempt&&v.analysisId===s.analysisId&&v.gate===s.gateStatus&&canonicalJson(v.conditions)===canonicalJson(s.conditions)&&v.prAnalysisDate===s.analysisDate&&s.branch===v.prBranch&&s.branch===pr.headRef&&s.base===v.prBase&&s.base===pr.baseRef&&evidence.excludedPaths.includes(w.path)&&ms(w.createdAt)<=ms(v.taskSubmittedAt)&&ms(v.taskSubmittedAt)<=ms(v.taskExecutedAt)&&ms(v.taskExecutedAt)<=ms(w.updatedAt)&&ms(w.createdAt)<=ms(s.analysisDate)&&ms(s.analysisDate)<=ms(w.updatedAt); })();
}

function gateOutcome(evidence: RemoteGateEvidence): { decision: 'verified' | 'rejected'; reason: string } | null {
  if (evidence.sonar.gateStatus === 'OK' && evidence.workflowRun.conclusion === 'success') return { decision: 'verified', reason: 'exact-candidate-gate-passed' };
  if (evidence.sonar.gateStatus === 'ERROR' && evidence.workflowRun.conclusion === 'failure') return { decision: 'rejected', reason: 'exact-candidate-gate-failed' };
  return null;
}

/** Report-side re-verification of a recorded gate (reports never trust the event alone): the payload is exactly what
 * recordRepairRemoteGate writes for its evidence, the evidence hash matches, and every identity binding holds against
 * the gated local-pass verdict and the seeded tree. */
export function remoteGateRecordConsistent(payload: unknown, verdict: unknown, seededTree: unknown): boolean {
  if (!object(payload) || !object(verdict) || !keys(payload, ['findingId', 'attempt', 'decision', 'reason', 'candidateSha',
    'candidateTree', 'pullRequest', 'repository', 'sonarAnalysisId', 'evidence', 'evidenceSha256'])) return false;
  const evidence = payload.evidence;
  if (!valid(evidence) || payload.evidenceSha256 !== createHash('sha256').update(canonicalJson(evidence)).digest('hex')) return false;
  const outcome = gateOutcome(evidence);
  return outcome !== null && payload.decision === outcome.decision && payload.reason === outcome.reason &&
    payload.findingId === evidence.findingId && payload.attempt === evidence.attempt && payload.candidateSha === evidence.candidateSha &&
    payload.candidateTree === evidence.candidateTree && payload.pullRequest === evidence.pullRequest.number &&
    payload.repository === evidence.repository && payload.sonarAnalysisId === evidence.sonar.analysisId &&
    verdict.findingId === evidence.findingId && verdict.attempt === evidence.attempt && verdict.decision === 'blocked' &&
    verdict.reason === LOCAL_PASS_REASON && identityHolds(evidence, verdict, seededTree);
}

const stamp = (x: unknown) => typeof x === 'string' && !Number.isNaN(Date.parse(x.replace(/([+-]\d{2})(\d{2})$/u, '$1:$2')));
const conditionList = (x: unknown) => Array.isArray(x) && x.every(c => Array.isArray(c) && c.length === 3 && typeof c[0] === 'string' &&
  typeof c[1] === 'string' && (c[2] === null || typeof c[2] === 'string')) &&
  (x as [string][]).every((c, i, a) => i === 0 || a[i - 1]![0] < c[0]);
/** verifier v1: the annotation the trusted workflow job publishes after its authenticated CE task lookup. */
function validVerifier(v: unknown): boolean {
  if (!object(v) || !keys(v, ['v', 'project', 'pullRequest', 'sha', 'runId', 'runAttempt', 'ceTaskId', 'analysisId', 'taskSubmittedAt',
    'taskExecutedAt', 'gate', 'conditions', 'prAnalysisDate', 'prBranch', 'prBase', 'prCommit'])) return false;
  const id = /^[A-Za-z0-9_-]{1,128}$/u;
  return v.v === 1 && ['project', 'gate', 'prBranch', 'prBase'].every(k => typeof v[k] === 'string' && (v[k] as string).length > 0) &&
    typeof v.pullRequest === 'string' && /^[1-9][0-9]{0,5}$/u.test(v.pullRequest) &&
    typeof v.sha === 'string' && sha.test(v.sha) && typeof v.prCommit === 'string' && sha.test(v.prCommit) &&
    Number.isSafeInteger(v.runId) && (v.runId as number) > 0 && Number.isSafeInteger(v.runAttempt) && (v.runAttempt as number) > 0 &&
    typeof v.ceTaskId === 'string' && id.test(v.ceTaskId) && typeof v.analysisId === 'string' && id.test(v.analysisId) &&
    stamp(v.taskSubmittedAt) && stamp(v.taskExecutedAt) && stamp(v.prAnalysisDate) && conditionList(v.conditions);
}
