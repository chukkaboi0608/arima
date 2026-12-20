import { createHash } from 'node:crypto';
import { TextDecoder } from 'node:util';
import type { LedgerStore, InferenceBudgetLimits, InferenceUsage } from '../ledger/store.js';
import { eventsOfKinds, intentDescriptorSha256 } from '../ledger/store.js';
import { reserveTokenUpperBound } from '../adapters/inference.js';
import { buildDiscoveryPrompt, buildRelationalDiscoveryPrompt, processDiscoveryReply, type DiscoveryPromptVersion, type DiscoveryRequest, type EvidenceFile } from './contract-discovery.js';
import { contractDigest, parseContractProposal, type ContractProposal } from './contracts.js';
import type { CapturedSnapshot } from '../local/snapshot-baseline.js';
import { profileTreeLabel, type InvestigationTargetProfile } from '../targets/investigation-profiles.js';

export interface DiscoveryReceipt {
  readonly outcome: 'completed' | 'provider-failure' | 'invalid-receipt'; readonly text: string;
  readonly sessionId: string | null; readonly usage: InferenceUsage | null; readonly toolCalls: number | null;
  readonly failureKind: 'overload' | 'auth' | 'quota' | 'other' | null; readonly problems: readonly string[];
  readonly evidenceSha256: string;
}
export type DiscoveryInvoker = (prompt: string, maxRequests: number, signal: AbortSignal) => Promise<DiscoveryReceipt>;
export interface DiscoveryBatch { readonly id: string; readonly paths: readonly string[] }
export type DiscoveryStopReason = 'attempted-tool-use' | 'provider-overload' | 'provider-auth' | 'provider-quota' |
  'provider-failure' | 'receipt-invalid' | 'restriction-violation' | 'secret-exposure' | 'invalid-output';
export type DiscoveryBatchOutcome =
  | { readonly state: 'completed'; readonly batchId: string; readonly accepted: readonly ContractProposal[];
      readonly rejected: readonly { readonly index: number; readonly reason: string }[]; readonly replayed: boolean }
  | { readonly state: 'stopped'; readonly batchId: string; readonly reason: DiscoveryStopReason; readonly replayed: boolean }
  | { readonly state: 'uncertain'; readonly batchId: string; readonly replayed: boolean };
export interface DiscoveryStageOptions {
  readonly store: LedgerStore; readonly missionId: string; readonly profile: InvestigationTargetProfile;
  readonly snapshot: CapturedSnapshot; readonly batch: DiscoveryBatch; readonly modules: readonly string[];
  readonly maxProposals: number; readonly maxRequests: number; readonly limits: InferenceBudgetLimits;
  readonly invoke: DiscoveryInvoker; readonly signal: AbortSignal; readonly nowMs?: () => number;
  readonly promptVersion?: DiscoveryPromptVersion;
}
const hash = (value: string): string => createHash('sha256').update(value).digest('hex');
export function discoveryOperationId(batchId: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/u.test(batchId)) throw new Error('Invalid discovery batch.');
  return `discovery-${batchId}`;
}
export function containsSecretLike(text: string): boolean {
  return [/-----BEGIN [A-Z ]*PRIVATE KEY-----/u, /\bsk-[A-Za-z0-9_-]{20,}/u, /\bgh[pousr]_[A-Za-z0-9]{30,}/u,
    /\bAKIA[0-9A-Z]{16}\b/u, /\bAIza[0-9A-Za-z_-]{35}\b/u, /\bxox[abposr]-[A-Za-z0-9-]{10,}/u,
    /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./u].some(pattern => pattern.test(text));
}
export function collectProfileEvidence(snapshot: CapturedSnapshot, profile: InvestigationTargetProfile,
  paths: readonly string[]): readonly EvidenceFile[] {
  if (snapshot.treeDigest !== profileTreeLabel(profile) || paths.length > 24 || new Set(paths).size !== paths.length) {
    throw new Error('Invalid discovery evidence.');
  }
  const result: EvidenceFile[] = [];
  try {
    for (const path of paths) {
      const file = snapshot.files.find(candidate => candidate.path === path);
      if (!file) throw new Error();
      const bytes = file.readBytes();
      if (bytes.length > 64 * 1024) throw new Error();
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      if (text.includes('\0')) throw new Error();
      result.push({ path, text });
    }
  } catch { throw new Error('Invalid discovery evidence.'); }
  return result;
}
function jsonPayload(event: { payload: string | null }): Record<string, unknown> {
  if (!event.payload) throw new Error('Invalid discovery event.');
  const parsed: unknown = JSON.parse(event.payload);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid discovery event.');
  return parsed as Record<string, unknown>;
}
function stopReason(receipt: DiscoveryReceipt, maxRequests: number): DiscoveryStopReason | null {
  if (receipt.outcome === 'invalid-receipt') return 'receipt-invalid';
  if (receipt.toolCalls !== 0) return 'attempted-tool-use';
  if (receipt.problems.length > 0 || (receipt.usage?.providerAttempts ?? 0) > maxRequests) return 'restriction-violation';
  if (receipt.outcome === 'provider-failure') return receipt.failureKind === 'overload' ? 'provider-overload' :
    receipt.failureKind === 'auth' ? 'provider-auth' : receipt.failureKind === 'quota' ? 'provider-quota' : 'provider-failure';
  if (containsSecretLike(receipt.text)) return 'secret-exposure';
  return null;
}
export async function runDiscoveryBatch(options: DiscoveryStageOptions): Promise<DiscoveryBatchOutcome> {
  if (!Number.isInteger(options.maxProposals) || options.maxProposals < 1 || options.maxProposals > 12 ||
      !Number.isInteger(options.maxRequests) || options.maxRequests < 1 || options.maxRequests > 16 ||
      !/^[a-z0-9][a-z0-9-]{0,31}$/u.test(options.batch.id)) throw new Error('Invalid discovery batch.');
  const { store, missionId, batch } = options;
  const opId = discoveryOperationId(batch.id);
  const settled = [...eventsOfKinds(store, missionId, ['discovery.batch-settled'])]
    .filter(event => jsonPayload(event).batchId === batch.id).at(-1);
  if (settled) {
    const data = jsonPayload(settled);
    if (data.outcome === 'uncertain') return { state: 'uncertain', batchId: batch.id, replayed: true };
    if (data.outcome === 'stopped') return { state: 'stopped', batchId: batch.id,
      reason: data.reason as DiscoveryStopReason, replayed: true };
    const accepted: ContractProposal[] = [];
    for (const event of eventsOfKinds(store, missionId, ['discovery.proposal'])) {
      const proposalEvent = jsonPayload(event);
      if (proposalEvent.batchId !== batch.id) continue;
      const proposal = parseContractProposal(JSON.stringify(proposalEvent.proposal));
      if (proposalEvent.contractSha256 !== contractDigest(proposal)) throw new Error('Invalid discovery proposal digest.');
      accepted.push(proposal);
    }
    return { state: 'completed', batchId: batch.id, accepted, rejected: (data.rejected as { index: number; reason: string }[]), replayed: true };
  }
  if (store.getIntentDescriptor(missionId, opId) !== undefined || store.listUnresolved(missionId).some(item => item.id === opId)) {
    const attempt = store.listInferenceAttempts(missionId).find(item => item.id === opId);
    if (attempt?.status === 'reserved') store.settleInferenceAttempt(missionId, opId, 'unknown');
    const mission = store.getMission(missionId)!;
    store.appendEvent(missionId, mission.seq, 'discovery.batch-settled', JSON.stringify({ batchId: batch.id, outcome: 'uncertain' }),
      { state: mission.state, checkpoint: mission.checkpoint });
    return { state: 'uncertain', batchId: batch.id, replayed: true };
  }
  const files = collectProfileEvidence(options.snapshot, options.profile, batch.paths);
  const request: DiscoveryRequest = { repository: options.profile.repository, commitSha: options.profile.commitSha,
    modules: options.modules, files, maxProposals: options.maxProposals };
  const promptVersion = options.promptVersion ?? 'schema-v1';
  const prompt = promptVersion === 'relational-v1' ? buildRelationalDiscoveryPrompt(request) : buildDiscoveryPrompt(request);
  const promptSha256 = hash(prompt);
  store.reserveInferenceAttempt(missionId, opId, reserveTokenUpperBound(prompt, 16384), options.limits,
    options.nowMs?.() ?? Date.now(), options.maxRequests);
  const descriptor = { batchId: batch.id, profile: options.profile.id, commitSha: options.profile.commitSha,
    promptSha256, maxRequests: options.maxRequests, paths: [...batch.paths],
    ...(promptVersion === 'schema-v1' ? {} : { promptVersion }) };
  const kind = 'discovery.tirion';
  const requestSha256 = intentDescriptorSha256(missionId, { id: opId, kind }, descriptor);
  let mission = store.getMission(missionId)!;
  store.recordIntent(missionId, mission.seq, { id: opId, kind, requestSha256 }, descriptor);
  let receipt: DiscoveryReceipt;
  try { receipt = await options.invoke(prompt, options.maxRequests, options.signal); }
  catch (error) { store.settleInferenceAttempt(missionId, opId, 'unknown'); throw error; }
  store.settleInferenceAttempt(missionId, opId, receipt.outcome === 'completed' ? 'succeeded' :
    receipt.usage ? 'failed' : 'unknown', receipt.usage ?? undefined);
  mission = store.getMission(missionId)!;
  store.recordResult(missionId, mission.seq, opId, receipt.sessionId ?? `none-${receipt.outcome}`);
  let reason = stopReason(receipt, options.maxRequests);
  let processed = { accepted: [] as readonly ContractProposal[], rejected: [] as readonly { index: number; reason: string }[] };
  if (!reason) {
    processed = processDiscoveryReply(request, receipt.text, { promptVersion });
    if (processed.rejected.some(item => item.index === -1)) reason = 'invalid-output';
  }
  const rejected = [...processed.rejected];
  const accepted: ContractProposal[] = [];
  if (!reason) {
    for (const proposal of processed.accepted) {
      const payload = JSON.stringify({ batchId: batch.id, contractId: proposal.id, contractSha256: contractDigest(proposal), proposal });
      if (Buffer.byteLength(payload) > 60000) rejected.push({ index: -2, reason: 'oversized' });
      else {
        mission = store.getMission(missionId)!;
        store.appendEvent(missionId, mission.seq, 'discovery.proposal', payload, { state: mission.state, checkpoint: mission.checkpoint });
        accepted.push(proposal);
      }
    }
  }
  mission = store.getMission(missionId)!;
  const payload = reason ? { batchId: batch.id, outcome: 'stopped', reason, promptSha256, receiptSha256: receipt.evidenceSha256,
    sessionId: receipt.sessionId, usage: receipt.usage, accepted: 0, rejected } : { batchId: batch.id, outcome: 'completed',
    promptSha256, receiptSha256: receipt.evidenceSha256, sessionId: receipt.sessionId, usage: receipt.usage,
    accepted: accepted.length, rejected };
  store.appendEvent(missionId, mission.seq, 'discovery.batch-settled', JSON.stringify(payload),
    { state: mission.state, checkpoint: mission.checkpoint });
  return reason ? { state: 'stopped', batchId: batch.id, reason, replayed: false } :
    { state: 'completed', batchId: batch.id, accepted,
      rejected, replayed: false };
}
