import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { sep } from 'node:path';
import { executionProfileDigest, parseExecutionProfile, type ExecutionProfile } from './profile.js';

export interface ProfileApproval { readonly profileSha256: string; readonly approvedBy: string; readonly basis: string; readonly approvedUtc: string; readonly scope: { readonly maxContainers: number; readonly maxRequests: number; readonly maxExperiments: number }; readonly fileSha256: string }
export const MAX_APPROVED_G2_CONTAINERS = 2048;
const cmp = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
function content(raw: string): Omit<ProfileApproval, 'fileSha256'> {
  const x: unknown = JSON.parse(raw);
  if (!record(x) || Object.keys(x).sort(cmp).join('|') !== ['approvedBy','approvedUtc','basis','kind','profileSha256','schemaVersion','scope'].sort(cmp).join('|') || x.schemaVersion !== 1 || x.kind !== 'arima-execution-profile-approval' || typeof x.profileSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(x.profileSha256) || typeof x.approvedBy !== 'string' || x.approvedBy.length < 1 || x.approvedBy.length > 200 || typeof x.basis !== 'string' || x.basis.length < 1 || x.basis.length > 2000 || typeof x.approvedUtc !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(x.approvedUtc) || !record(x.scope) || Object.keys(x.scope).sort(cmp).join('|') !== ['maxContainers','maxExperiments','maxRequests'].sort(cmp).join('|')) throw new Error('content');
  const d = new Date(x.approvedUtc); if (!Number.isFinite(d.getTime()) || d.toISOString().replace('.000Z','Z') !== x.approvedUtc) throw new Error('content');
  const scope = x.scope;
  if (![['maxContainers',MAX_APPROVED_G2_CONTAINERS],['maxRequests',32],['maxExperiments',16]].every(([k, max]) => Number.isInteger(scope[String(k)]) && Number(scope[String(k)]) >= 1 && Number(scope[String(k)]) <= Number(max))) throw new Error('content');
  return { profileSha256: x.profileSha256, approvedBy: x.approvedBy, basis: x.basis, approvedUtc: x.approvedUtc, scope: { maxContainers: Number(scope.maxContainers), maxRequests: Number(scope.maxRequests), maxExperiments: Number(scope.maxExperiments) } };
}
export function loadApprovedProfile(profilePath: string, approvalPath: string, operatorRoot: string): { readonly profile: ExecutionProfile; readonly approval: ProfileApproval; readonly profileFileSha256: string } {
  try {
    const root = realpathSync(operatorRoot), uid = process.getuid?.();
    const load = (path: string): Buffer => { const s = lstatSync(path), real = realpathSync(path); if (!s.isFile() || s.isSymbolicLink() || !real.startsWith(`${root}${sep}`) || s.uid !== uid || (s.mode & 0o022) !== 0 || s.size > 256 * 1024) throw new Error(); return readFileSync(path); };
    const pbytes = load(profilePath), abytes = load(approvalPath);
    let profile: ExecutionProfile;
    try { profile = parseExecutionProfile(JSON.parse(pbytes.toString('utf8')) as unknown); } catch { throw new Error('content'); }
    let approval: Omit<ProfileApproval, 'fileSha256'>;
    try { approval = content(abytes.toString('utf8')); } catch { throw new Error('content'); }
    const digest = executionProfileDigest(profile);
    if (approval.profileSha256 !== digest) throw new Error('binding');
    return { profile, approval: Object.freeze({ ...approval, fileSha256: createHash('sha256').update(abytes).digest('hex') }), profileFileSha256: createHash('sha256').update(pbytes).digest('hex') };
  } catch (e) { const message = e instanceof Error && ['content','binding'].includes(e.message) ? e.message : 'storage'; throw new Error(`Profile approval ${message} error.`); }
}
void sep;

export function approvedProfileDigest(profile: ExecutionProfile): string { return executionProfileDigest(profile); }
export function approvalDigest(value: Uint8Array): string { return createHash('sha256').update(value).digest('hex'); }
