// Trust boundary: parses untrusted model proposals and checks citations against pinned source text.
import { sha256Hex } from './canonical.js';
import type { ExecutionProfile } from './profile.js';
export const EXPERIMENT_BATCH_SCHEMA = 'arima.experiment-batch/1' as const;
export interface Citation { readonly path: string; readonly startLine: number; readonly endLine: number; readonly quote: string }
export interface ExperimentProposal { readonly id: string; readonly hypothesis: string; readonly rationale: string; readonly expected: { readonly behaviour: string; readonly evidence: readonly Citation[] }; readonly preconditions: readonly string[]; readonly inputDomain: string; readonly artifact: { readonly language: string; readonly content: string; readonly sha256: string }; readonly observation: 'tap-13'; readonly resources: { readonly timeoutMs: number } }
export interface SourceView { readFile(path: string): string | null }
const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const exact = (x: Record<string, unknown>, ks: readonly string[]): boolean => Object.keys(x).length === ks.length && ks.every(k => Object.hasOwn(x, k));
const text = (x: unknown, lo: number, hi: number): x is string => typeof x === 'string' && x.length >= lo && x.length <= hi;
const frozen = <T>(x: T): T => { if (x && typeof x === 'object') { Object.freeze(x); for (const v of Object.values(x as object)) frozen(v); } return x; };
const validPath = (s: string): boolean => s.length > 0 && s.split('/').every(a => /^[A-Za-z0-9_.@-]+$/.test(a) && a !== '.' && a !== '..');
function citation(x: unknown): x is Citation { return isObj(x) && exact(x, ['path','startLine','endLine','quote']) && typeof x.path === 'string' && validPath(x.path) && Number.isInteger(x.startLine) && Number.isInteger(x.endLine) && (x.startLine as number) >= 1 && (x.endLine as number) >= (x.startLine as number) && (x.endLine as number) - (x.startLine as number) < 40 && text(x.quote, 1, 500); }
function validProposal(x: unknown): x is ExperimentProposal {
  if (!isObj(x) || !exact(x, ['id','hypothesis','rationale','expected','preconditions','inputDomain','artifact','observation','resources'])) return false;
  if (typeof x.id !== 'string' || !/^exp-[a-z0-9-]{1,48}$/.test(x.id) || !text(x.hypothesis,1,2000) || !text(x.rationale,1,2000) || !text(x.inputDomain,1,2000)) return false;
  if (!isObj(x.expected) || !exact(x.expected,['behaviour','evidence']) || !text(x.expected.behaviour,1,2000) || !Array.isArray(x.expected.evidence) || x.expected.evidence.length < 1 || x.expected.evidence.length > 8 || !x.expected.evidence.every(citation)) return false;
  if (!Array.isArray(x.preconditions) || x.preconditions.length > 8 || !x.preconditions.every(v => text(v,1,500))) return false;
  if (!isObj(x.artifact) || !exact(x.artifact,['language','content','sha256']) || typeof x.artifact.language !== 'string' || !/^[a-z][a-z0-9+-]{0,31}$/.test(x.artifact.language) || !text(x.artifact.content,1,65536) || typeof x.artifact.sha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(x.artifact.sha256)) return false;
  return x.observation === 'tap-13' && isObj(x.resources) && exact(x.resources,['timeoutMs']) && Number.isInteger(x.resources.timeoutMs) && (x.resources.timeoutMs as number) >= 1000 && (x.resources.timeoutMs as number) <= 120000;
}
export function parseExperimentBatch(input: string, maxProposals: number): { readonly proposals: readonly ExperimentProposal[]; readonly rejected: readonly { index: number; reason: string }[] } {
  // The whole reply as JSON, or exactly one ```json fenced block within it.
  const fences = [...input.matchAll(/```json[ \t]*\r?\n([\s\S]*?)\r?\n```/g)];
  const body = fences.length === 1 ? fences[0]?.[1] ?? '' : input;
  let parsed: unknown;
  try { parsed = JSON.parse(body) as unknown; } catch { return { proposals: [], rejected: [{ index: -1, reason: 'invalid-json' }] }; }
  if (!isObj(parsed) || !exact(parsed,['schema','experiments']) || parsed.schema !== EXPERIMENT_BATCH_SCHEMA || !Array.isArray(parsed.experiments) || !Number.isInteger(maxProposals) || maxProposals < 1 || parsed.experiments.length < 1 || parsed.experiments.length > maxProposals) return { proposals: [], rejected: [{ index: -1, reason: 'invalid-batch' }] };
  const proposals: ExperimentProposal[] = [], rejected: { index: number; reason: string }[] = [], seen = new Set<string>();
  parsed.experiments.forEach((item, index) => { if (!validProposal(item)) { rejected.push({ index, reason: 'invalid-experiment' }); return; } if (seen.has(item.id)) { rejected.push({ index, reason: 'duplicate-id' }); return; } seen.add(item.id); proposals.push(frozen(item)); });
  return { proposals: Object.freeze(proposals), rejected: Object.freeze(rejected) };
}
export function checkCitation(c: Citation, roots: readonly string[], source: SourceView): string | null {
  if (!roots.some(r => c.path === r || c.path.startsWith(`${r}/`))) return `citation-outside-roots:${c.path}`;
  const content = source.readFile(c.path); if (content === null) return `citation-missing-file:${c.path}`;
  const lines = content.split(/\r?\n/); if (c.startLine < 1 || c.endLine < c.startLine || c.endLine > lines.length) return `citation-lines-invalid:${c.path}`;
  const norm = (s: string): string => s.replace(/\s+/g,' ').trim();
  if (!norm(lines.slice(c.startLine - 1, c.endLine).join('\n')).includes(norm(c.quote))) return `citation-quote-mismatch:${c.path}`;
  return null;
}
export function importedSpecifiers(content: string): readonly string[] {
  const result = new Set<string>();
  const pattern = /\b(?:import\s*(?:[^'";]*?\s+from\s*)?|export\s+[^'";]*?\s+from\s*|require\s*\(|import\s*\()(['"])([^'"\r\n]+)\1/g;
  for (const m of content.matchAll(pattern)) if (m[2]) result.add(m[2]);
  return [...result].sort((a,b) => a < b ? -1 : a > b ? 1 : 0);
}
export function checkProposal(p: ExperimentProposal, profile: ExecutionProfile, source: SourceView): readonly string[] {
  const problems: string[] = [];
  if (p.artifact.language !== profile.experiment.language) problems.push('language-mismatch');
  if (sha256Hex(new TextEncoder().encode(p.artifact.content)) !== p.artifact.sha256.toLowerCase()) problems.push('artifact-digest-mismatch');
  if (new TextEncoder().encode(p.artifact.content).length > profile.experiment.maxArtifactBytes) problems.push('artifact-too-large');
  if (p.resources.timeoutMs > profile.experiment.timeoutMs) problems.push('timeout-exceeds-profile');
  for (const spec of importedSpecifiers(p.artifact.content)) for (const f of profile.evidence.forbiddenImports) { const s = spec.startsWith('node:') ? spec.slice(5) : spec; if (s === f || s.startsWith(`${f}/`)) problems.push(`forbidden-import:${spec}`); }
  for (const c of p.expected.evidence) { const error = checkCitation(c, profile.evidence.citationRoots, source); if (error) problems.push(error); }
  return problems.sort((a,b) => a < b ? -1 : a > b ? 1 : 0);
}
