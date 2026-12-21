// Trust boundary: parses untrusted model proposals and checks citations against pinned source text.
import { sha256Hex } from './canonical.js';
import type { ExecutionProfile } from './profile.js';
export const EXPERIMENT_BATCH_SCHEMA = 'arima.experiment-batch/1' as const;
export interface Citation { readonly path: string; readonly startLine: number; readonly endLine: number; readonly quote: string }
export interface ExperimentProposal { readonly id: string; readonly hypothesis: string; readonly rationale: string; readonly expected: { readonly behaviour: string; readonly evidence: readonly Citation[] }; readonly preconditions: readonly string[]; readonly inputDomain: string; readonly artifact: { readonly language: string; readonly content: string; readonly sha256: string; readonly claimedSha256: string | null }; readonly observation: 'tap-13'; readonly resources: { readonly timeoutMs: number } }
export interface SourceView { readFile(path: string): string | null }
const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const text = (x: unknown, lo: number, hi: number): x is string => typeof x === 'string' && x.length >= lo && x.length <= hi;
const frozen = <T>(x: T): T => { if (x && typeof x === 'object') { Object.freeze(x); for (const v of Object.values(x as object)) frozen(v); } return x; };
const validPath = (s: string): boolean => s.length > 0 && s.split('/').every(a => /^[A-Za-z0-9_.@-]+$/.test(a) && a !== '.' && a !== '..');
function keys(x: unknown, wanted: readonly string[], path: string, p: string[]): x is Record<string, unknown> {
  if (!isObj(x)) return false;
  if (Object.keys(x).length !== wanted.length || wanted.some(k => !Object.hasOwn(x, k))) p.push(path ? `${path}.keys` : 'keys');
  return true;
}
export function proposalProblems(x: unknown): string[] {
  const p: string[] = [];
  if (!keys(x, ['id','hypothesis','rationale','expected','preconditions','inputDomain','artifact','observation','resources'], '', p)) return ['keys'];
  if (typeof x.id !== 'string' || !/^exp-[a-z0-9-]{1,48}$/.test(x.id)) p.push('id:pattern');
  if (!text(x.hypothesis,1,2000)) p.push('hypothesis:length'); if (!text(x.rationale,1,2000)) p.push('rationale:length'); if (!text(x.inputDomain,1,2000)) p.push('inputDomain:length');
  if (!keys(x.expected,['behaviour','evidence'],'expected',p)) p.push('expected.keys'); else {
    if (!text(x.expected.behaviour,1,2000)) p.push('expected.behaviour:length');
    if (!Array.isArray(x.expected.evidence) || x.expected.evidence.length < 1 || x.expected.evidence.length > 8) p.push('expected.evidence:count');
    else x.expected.evidence.forEach((c,i) => { const path=`expected.evidence[${i}]`; if (!keys(c,['path','startLine','endLine','quote'],path,p)) { p.push(`${path}.keys`); return; }
      if (!text(c.quote,1,500)) p.push(`${path}.quote:length`);
      if (!Number.isInteger(c.startLine)||!Number.isInteger(c.endLine)||(c.startLine as number)<1||(c.endLine as number)<(c.startLine as number)||(c.endLine as number)-(c.startLine as number)>=40) p.push(`${path}.lines`);
      if (typeof c.path!=='string'||!validPath(c.path)) p.push(`${path}.path`);
    });
  }
  if (!Array.isArray(x.preconditions)) p.push('preconditions:count'); else { if(x.preconditions.length>8)p.push('preconditions:count'); x.preconditions.forEach((v,i)=>{if(!text(v,1,500))p.push(`preconditions[${i}]:length`);}); }
  if (!isObj(x.artifact)) p.push('artifact.keys'); else {
    const artifactKeys = Object.keys(x.artifact);
    if (!((artifactKeys.length === 2 && ['language','content'].every(k => Object.hasOwn(x.artifact as object, k))) || (artifactKeys.length === 3 && ['language','content','sha256'].every(k => Object.hasOwn(x.artifact as object, k))))) p.push('artifact.keys');
    if(typeof x.artifact.language!=='string'||!/^[a-z][a-z0-9+-]{0,31}$/.test(x.artifact.language))p.push('artifact.language:pattern');
    if(!text(x.artifact.content,1,65536))p.push('artifact.content:length');
    if (Object.hasOwn(x.artifact, 'sha256') && (typeof x.artifact.sha256!=='string'||!/^[0-9a-f]{64}$/.test(x.artifact.sha256)))p.push('artifact.sha256:pattern');
  }
  if(x.observation!=='tap-13')p.push('observation');
  if(!keys(x.resources,['timeoutMs'],'resources',p))p.push('resources.keys'); else if(!Number.isInteger(x.resources.timeoutMs)||(x.resources.timeoutMs as number)<1000||(x.resources.timeoutMs as number)>120000)p.push('resources.timeoutMs:range');
  return [...new Set(p)];
}
export function parseExperimentBatch(input: string, maxProposals: number): { readonly proposals: readonly ExperimentProposal[]; readonly indices: readonly number[]; readonly rejected: readonly { index: number; id: string | null; reason: string; problems: readonly string[]; proposal?: unknown }[] } {
  const fences=[...input.matchAll(/```json[ \t]*\r?\n([\s\S]*?)\r?\n```/g)], body=fences.length===1?fences[0]?.[1]??'':input;
  let parsed: unknown; try { parsed=JSON.parse(body) as unknown; } catch { return {proposals:[],indices:[],rejected:[{index:-1,id:null,reason:'invalid-batch:keys',problems:['keys']}]}; }
  if (!isObj(parsed) || Object.keys(parsed).length!==2 || !Object.hasOwn(parsed,'schema') || !Object.hasOwn(parsed,'experiments')) return {proposals:[],indices:[],rejected:[{index:-1,id:null,reason:'invalid-batch:keys',problems:['keys']}]};
  if(parsed.schema!==EXPERIMENT_BATCH_SCHEMA)return {proposals:[],indices:[],rejected:[{index:-1,id:null,reason:'invalid-batch:schema',problems:['schema']}]};
  if(!Array.isArray(parsed.experiments))return {proposals:[],indices:[],rejected:[{index:-1,id:null,reason:'invalid-batch:experiments:count',problems:['experiments:count']}]};
  if(!Number.isInteger(maxProposals)||maxProposals<1||parsed.experiments.length<1)return {proposals:[],indices:[],rejected:[{index:-1,id:null,reason:'invalid-batch:experiments:count',problems:['experiments:count']}]};
  if(parsed.experiments.length>maxProposals)return {proposals:[],indices:[],rejected:[{index:-1,id:null,reason:'invalid-batch:max',problems:['max']}]};
  const proposals:ExperimentProposal[]=[], indices:number[]=[], rejected:{index:number;id:string|null;reason:string;problems:readonly string[];proposal?:unknown}[]=[], seen=new Set<string>();
  parsed.experiments.forEach((item,index)=>{const problems=proposalProblems(item); const id=isObj(item)&&typeof item.id==='string'?item.id:null; if(problems.length){rejected.push({index,id,reason:`invalid-experiment:${problems[0]}`,problems:problems.slice(0,16),proposal:item});return;} const raw=item as Omit<ExperimentProposal, 'artifact'> & { artifact: { language: string; content: string; sha256?: string } }; if(seen.has(raw.id)){rejected.push({index,id,reason:'invalid-experiment:id:duplicate',problems:['id:duplicate']});return;} seen.add(raw.id); const claimedSha256 = raw.artifact.sha256 ?? null; const proposal: ExperimentProposal = { ...raw, artifact: { language: raw.artifact.language, content: raw.artifact.content, sha256: sha256Hex(new TextEncoder().encode(raw.artifact.content)), claimedSha256 } }; proposals.push(frozen(proposal)); indices.push(index);});
  return {proposals:Object.freeze(proposals),indices:Object.freeze(indices),rejected:Object.freeze(rejected)};
}
export function checkCitation(c: Citation, roots: readonly string[], source: SourceView): string | null {
  if (!roots.some(r => c.path === r || c.path.startsWith(`${r}/`))) return `citation-outside-roots:${c.path}`;
  const content = source.readFile(c.path); if (content === null) return `citation-missing-file:${c.path}`;
  const lines = content.split(/\r?\n/); if (c.startLine < 1 || c.endLine < c.startLine || c.endLine > lines.length) return `citation-lines-invalid:${c.path}`;
  const norm = (s: string): string => s.replace(/\s+/g,' ').trim();
  if (!norm(lines.slice(c.startLine - 1, c.endLine).join('\n')).includes(norm(c.quote))) return `citation-quote-mismatch:${c.path}`;
  return null;
}
export function importedSpecifiers(content: string, language = 'typescript'): readonly string[] {
  const result = new Set<string>();
  if (language === 'python') {
    // Statements joined by ';' are screened one by one. A lexical screen, not a sandbox: the container is the boundary.
    const uncommented = content.split(/\r?\n/).flatMap(line => line.replace(/#.*$/, '').split(';'));
    const add = (name: string): void => { if (name) result.add(name); };
    for (const line of uncommented) {
      const from = /^\s*from\s+([\w.]+)\s+import\b/.exec(line);
      if (from?.[1] && !from[1].startsWith('.')) add(from[1]);
      const imports = /^\s*import\s+(.+)$/.exec(line);
      if (imports?.[1]) for (const item of imports[1].split(',')) {
        const name = /^\s*([A-Za-z_]\w*(?:\.\w+)*)/.exec(item)?.[1];
        if (name) add(name);
      }
      for (const match of line.matchAll(/\b(?:__import__|importlib\.import_module)\s*\(\s*(['"])([^'"\r\n]+)\1/g)) if (match[2]) add(match[2]);
    }
  } else {
    const pattern = /\b(?:import\s*(?:[^'";]*?\s+from\s*)?|export\s+[^'";]*?\s+from\s*|require\s*\(|import\s*\()(['"])([^'"\r\n]+)\1/g;
    for (const m of content.matchAll(pattern)) if (m[2]) result.add(m[2]);
  }
  return [...result].sort((a,b)=>a<b?-1:a>b?1:0);
}
export function checkProposal(p: ExperimentProposal, profile: ExecutionProfile, source: SourceView): readonly string[] {
  const problems: string[]=[]; if(p.artifact.language!==profile.experiment.language)problems.push('language-mismatch');
  if(profile.experiment.language==='python'&&!p.artifact.content.includes('TAP version 13'))problems.push('artifact:tap-report-missing');
  if(p.artifact.claimedSha256 !== null && p.artifact.claimedSha256 !== p.artifact.sha256)problems.push('artifact-digest-mismatch');
  if(new TextEncoder().encode(p.artifact.content).length>profile.experiment.maxArtifactBytes)problems.push('artifact-too-large'); if(p.resources.timeoutMs>profile.experiment.timeoutMs)problems.push('timeout-exceeds-profile');
  for(const spec of importedSpecifiers(p.artifact.content,p.artifact.language))for(const f of profile.evidence.forbiddenImports){const s=spec.startsWith('node:')?spec.slice(5):spec;const matches=s===f||s.startsWith(`${f}/`)||(p.artifact.language==='python'&&s.startsWith(`${f}.`));if(matches)problems.push(`forbidden-import:${spec}`);}
  for(const c of p.expected.evidence){const error=checkCitation(c,profile.evidence.citationRoots,source);if(error)problems.push(error);} return problems.sort((a,b)=>a<b?-1:a>b?1:0);
}
