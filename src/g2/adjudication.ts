// Trust boundary: applies deterministic policy to executor observations and untrusted Judge verdicts.
import { type Citation } from './experiment.js';
import { type Observation } from './observation.js';
export interface RunOutcome { readonly exitCode: number | null; readonly timedOut: boolean; readonly truncated: boolean; readonly observation: Observation | null }
export type ExperimentStatus = 'held' | 'suspected' | 'nondeterministic' | 'infrastructure' | 'invalid';
export function classifyRuns(runs: readonly RunOutcome[], expectedRuns: number): { readonly status: ExperimentStatus; readonly reason: string; readonly failing: readonly string[] } {
  const out = (status: ExperimentStatus, reason: string, failing: readonly string[] = []): { status: ExperimentStatus; reason: string; failing: readonly string[] } => ({ status, reason, failing });
  if (runs.length !== expectedRuns) return out('infrastructure','missing-runs');
  if (runs.some(r => r.timedOut)) return out('infrastructure','timeout');
  if (runs.some(r => r.truncated)) return out('infrastructure','output-truncated');
  if (runs.some(r => r.observation === null || !r.observation.complete)) return out('infrastructure','incomplete-observation');
  const observations = runs.map(r => r.observation as Observation);
  if (new Set(observations.map(o => o.digest)).size > 1) return out('nondeterministic','observations-differ');
  const first = observations[0]; if (!first || first.results.length === 0) return out('invalid','no-tests');
  const failing = [...new Set(first.results.filter(r => !r.ok && r.directive === null).map(r => r.name))].sort((a,b) => a < b ? -1 : a > b ? 1 : 0);
  if (failing.length === 0) return runs.every(r => r.exitCode === 0) ? out('held','all-held') : out('infrastructure','exit-observation-mismatch');
  return runs.every(r => typeof r.exitCode === 'number' && r.exitCode !== 0) ? out('suspected','assertion-failed',failing) : out('infrastructure','exit-observation-mismatch');
}
export interface JudgeVerdict { readonly decision: 'confirmed' | 'rejected' | 'ambiguous'; readonly expectedBehaviour: string; readonly evidence: readonly Citation[]; readonly reasoning: string }
const obj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const validCitation = (x: unknown): x is Citation => obj(x) && Object.keys(x).length === 4 && ['path','startLine','endLine','quote'].every(k => Object.hasOwn(x,k)) && typeof x.path === 'string' && x.path.length > 0 && Number.isInteger(x.startLine) && Number.isInteger(x.endLine) && (x.startLine as number) >= 1 && (x.endLine as number) >= (x.startLine as number) && (x.endLine as number) - (x.startLine as number) < 40 && typeof x.quote === 'string' && x.quote.length >= 1 && x.quote.length <= 500;
export function parseJudgeVerdict(text: string): JudgeVerdict | null {
  // The whole reply as JSON, or exactly one ```json fenced block within it.
  const fences = [...text.matchAll(/```json[ \t]*\r?\n([\s\S]*?)\r?\n```/g)];
  let x: unknown;
  try { x = JSON.parse(fences.length === 1 ? fences[0]?.[1] ?? '' : text) as unknown; } catch { return null; }
  if (!obj(x) || Object.keys(x).length !== 4 || !['decision','expectedBehaviour','evidence','reasoning'].every(k => Object.hasOwn(x,k)) || !['confirmed','rejected','ambiguous'].includes(String(x.decision)) || typeof x.expectedBehaviour !== 'string' || x.expectedBehaviour.length < 1 || x.expectedBehaviour.length > 2000 || typeof x.reasoning !== 'string' || x.reasoning.length < 1 || x.reasoning.length > 2000 || !Array.isArray(x.evidence) || x.evidence.length > 8 || !x.evidence.every(validCitation)) return null;
  return Object.freeze(x as unknown as JudgeVerdict);
}
export type FindingClass = 'held' | 'suspected-unconfirmed' | 'confirmed-defect' | 'rejected-unsupported' | 'nondeterministic' | 'infrastructure' | 'invalid';
export function finalClassification(status: ExperimentStatus, verdict: JudgeVerdict | null, judgeCitationProblems: readonly string[]): { classification: FindingClass; reason: string } {
  if (status !== 'suspected') return { classification: status, reason: 'status' };
  if (verdict === null) return { classification: 'suspected-unconfirmed', reason: 'no-judge-verdict' };
  if (verdict.decision === 'rejected') return { classification: 'rejected-unsupported', reason: 'judge-rejected' };
  if (verdict.decision === 'ambiguous') return { classification: 'suspected-unconfirmed', reason: 'judge-ambiguous' };
  if (verdict.evidence.length < 1 || judgeCitationProblems.length > 0) return { classification: 'suspected-unconfirmed', reason: 'judge-evidence-unverified' };
  return { classification: 'confirmed-defect', reason: 'judge-confirmed' };
}
