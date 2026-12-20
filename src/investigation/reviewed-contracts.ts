import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { sep } from 'node:path';
import { contractDigest, parseContractProposal, type ContractProposal } from './contracts.js';
import type { InvestigationTargetProfile } from '../targets/investigation-profiles.js';

export interface ReviewedContracts {
  readonly fileSha256: string;
  readonly reviewer: string;
  readonly reviewedUtc: string;
  readonly approved: readonly ContractProposal[];
  readonly rejected: number;
}

const byCodeUnit = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
function invalid(): never { throw new Error('Invalid reviewed contracts.'); }
function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function exact(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!isRecord(value) || Object.keys(value).sort(byCodeUnit).join('|') !== [...fields].sort(byCodeUnit).join('|')) invalid();
  return value;
}
function utc(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().replace('.000Z', 'Z') === value;
}

export function parseReviewedContracts(raw: string, profile: InvestigationTargetProfile): Omit<ReviewedContracts, 'fileSha256'> {
  try {
    if (Buffer.byteLength(raw, 'utf8') > 256 * 1024) invalid();
    const root = exact(JSON.parse(raw), ['schemaVersion', 'kind', 'target', 'reviewer', 'reviewedUtc', 'contracts']);
    if (root.schemaVersion !== 1 || root.kind !== 'arima-reviewed-contracts' || typeof root.reviewer !== 'string' ||
        root.reviewer.length < 1 || root.reviewer.length > 120 || !utc(root.reviewedUtc) || !Array.isArray(root.contracts) ||
        root.contracts.length < 1 || root.contracts.length > 32) invalid();
    const target = exact(root.target, ['profile', 'repository', 'commitSha', 'gitTree', 'treeSha256', 'adapter']);
    const adapter = exact(target.adapter, ['id', 'version']);
    if (target.profile !== profile.id || target.repository !== profile.repository || target.commitSha !== profile.commitSha ||
        target.gitTree !== profile.gitTree || target.treeSha256 !== profile.treeSha256 || adapter.id !== profile.adapter.id ||
        adapter.version !== profile.adapter.version) invalid();
    const ids = new Set<string>();
    const approved: ContractProposal[] = [];
    let rejected = 0;
    for (const rawEntry of root.contracts) {
      const entry = exact(rawEntry, ['decision', 'contractSha256', 'proposal', 'note']);
      if ((entry.decision !== 'approved' && entry.decision !== 'rejected') || typeof entry.contractSha256 !== 'string' ||
          !/^[0-9a-f]{64}$/u.test(entry.contractSha256) || typeof entry.note !== 'string' || entry.note.length > 500) invalid();
      const encoded = JSON.stringify(entry.proposal);
      if (encoded === undefined) invalid();
      const proposal = parseContractProposal(encoded);
      if (contractDigest(proposal) !== entry.contractSha256 || ids.has(proposal.id)) invalid();
      ids.add(proposal.id);
      if (entry.decision === 'approved') approved.push(proposal); else rejected++;
    }
    if (approved.length === 0) invalid();
    return Object.freeze({ reviewer: root.reviewer, reviewedUtc: root.reviewedUtc, approved: Object.freeze(approved), rejected });
  } catch { return invalid(); }
}

export function loadReviewedContracts(path: string, operatorRoot: string, profile: InvestigationTargetProfile): ReviewedContracts {
  let bytes: Buffer;
  try {
    const stat = lstatSync(path);
    const root = realpathSync(operatorRoot);
    const resolved = realpathSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || !resolved.startsWith(`${root}${sep}`) || stat.uid !== process.getuid?.() ||
        (stat.mode & 0o022) !== 0 || stat.size > 256 * 1024) throw new Error('untrusted');
    bytes = readFileSync(path);
  } catch { throw new Error('Untrusted reviewed-contracts storage.'); }
  // Content problems are reported as such, not disguised as storage problems.
  const parsed = parseReviewedContracts(bytes.toString('utf8'), profile);
  return Object.freeze({ ...parsed, fileSha256: createHash('sha256').update(bytes).digest('hex') });
}
