import { execFileSync } from 'node:child_process';
import { freezeFiles, manifest } from '../m2/candidate.js';
import type { RemoteGateEvidence } from '../m3/repair-remote-gate.js';
export interface GatherOptions { repository:string; pullRequest:number; workflowRunId:number; sonarProjectKey:string; candidateRepo:string; excludedPaths:readonly string[]; findingId:string; attempt:number; fetchJson?:(url:string)=>Promise<unknown> }
const sha=/^[a-f0-9]{40}$/u;
async function defaultFetch(url:string):Promise<unknown>{const r=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(15000),headers:{Accept:'application/json'}});if(r.status!==200)throw new Error('Remote evidence request failed.');const text=await r.text();if(Buffer.byteLength(text)>1024*1024)throw new Error('Remote evidence too large.');return JSON.parse(text);}
const obj=(v:unknown):Record<string,unknown>=>{if(!v||typeof v!=='object'||Array.isArray(v))throw new Error('Invalid remote response.');return v as Record<string,unknown>};
const str=(v:unknown)=>{if(typeof v!=='string')throw new Error('Invalid remote response.');return v;};
const bool=(v:unknown)=>{if(typeof v!=='boolean')throw new Error('Invalid remote response.');return v;};
const positive=(v:unknown)=>{if(!Number.isSafeInteger(v)||(v as number)<1)throw new Error('Invalid remote response.');return v as number;};
const nullableString=(v:unknown)=>{if(v!==null&&typeof v!=='string')throw new Error('Invalid remote response.');return v as string|null;};
// Fixed binary path (never resolved through PATH), with replace objects disabled, as git-baseline.ts and m2-seal.ts do.
function git(repo:string,...args:string[]):Buffer{return execFileSync('/usr/bin/git',['--no-replace-objects','-C',repo,...args],{maxBuffer:64*1024*1024,env:{}});}
function treeFiles(repo:string,commit:string, excluded:readonly string[]){if(!sha.test(commit))throw new Error('Invalid commit.');const rows=git(repo,'ls-tree','-r','-z',commit).toString('utf8').split('\0').filter(Boolean);const all=new Map<string,{mode:string;oid:string}>();for(const row of rows){const m=/^(\d+) (\w+) ([a-f0-9]{40})\t([\s\S]+)$/u.exec(row);if(!m||m[2]!=='blob'||!['100644','100755'].includes(m[1]!))throw new Error('Invalid tree entry.');all.set(m[4]!,{mode:m[1]!,oid:m[3]!});}for(const p of excluded)if(!all.has(p))throw new Error('Excluded path missing.');return {all,files:rows.map(row=>{const m=/^(\d+) blob ([a-f0-9]{40})\t([\s\S]+)$/u.exec(row)!;return {mode:m[1]!,oid:m[2]!,path:m[3]!};}).filter(x=>!excluded.includes(x.path)).sort((a,b)=>Buffer.compare(Buffer.from(a.path),Buffer.from(b.path))).map(x=>{const bytes=git(repo,'cat-file','blob',x.oid);return {path:x.path,mode:x.mode==='100755'?0o755 as const:0o644 as const,size:bytes.length,readBytes:()=>bytes};})};}
export async function gatherRemoteGateEvidence(o:GatherOptions):Promise<RemoteGateEvidence>{
 const get=o.fetchJson??defaultFetch, root=`https://api.github.com/repos/${o.repository}`, pr=obj(await get(`${root}/pulls/${o.pullRequest}`));
 const head=obj(pr.head),base=obj(pr.base),headRepo=obj(head.repo);if(positive(pr.number)!==o.pullRequest)throw new Error('Pull request identity mismatch.');const filesRaw=await get(`${root}/pulls/${o.pullRequest}/files?per_page=100`);if(!Array.isArray(filesRaw)||filesRaw.length>=100)throw new Error('Invalid pull request files.');
 const run=obj(await get(`${root}/actions/runs/${o.workflowRunId}`));const params=new URLSearchParams({project:o.sonarProjectKey,pullRequest:String(o.pullRequest),ps:'1'});const analyses=obj(await get(`https://sonarqube.us/api/project_analyses/search?${params}`));if(!Array.isArray(analyses.analyses)||!analyses.analyses.length)throw new Error('Missing Sonar analysis.');const analysis=obj(analyses.analyses[0]);const gate=obj(await get(`https://sonarqube.us/api/qualitygates/project_status?${new URLSearchParams({analysisId:String(analysis.key)})}`));const status=obj(gate.projectStatus);
 // Sonar ignores an unknown pullRequest filter (it then returns main analyses), so the pull request binding is observed
 // from Sonar's own pull request list: key, branch and base, and the commit when Sonar reports one.
 const listed=obj(await get(`https://sonarqube.us/api/project_pull_requests/list?${new URLSearchParams({project:o.sonarProjectKey})}`));
 if(!Array.isArray(listed.pullRequests))throw new Error('Invalid Sonar pull request list.');
 const matches=listed.pullRequests.map(x=>obj(x)).filter(x=>x.key===String(o.pullRequest));
 if(matches.length!==1)throw new Error('Sonar pull request not found.');
 const sonarPr=matches[0]!;
 if(str(sonarPr.branch)!==str(head.ref)||str(sonarPr.base)!==str(base.ref))throw new Error('Sonar pull request identity mismatch.');
 if(sonarPr.commit!==undefined&&str(obj(sonarPr.commit).sha)!==str(head.sha))throw new Error('Sonar pull request commit mismatch.');
 const baseSha=str(base.sha),candidateSha=str(head.sha);const excluded=[...o.excludedPaths];if(excluded.some((p,i)=>typeof p!=='string'||!p||(i>0&&excluded[i-1]!>=p)))throw new Error('Invalid excluded paths.');const b=treeFiles(o.candidateRepo,baseSha,excluded),c=treeFiles(o.candidateRepo,candidateSha,excluded);for(const p of o.excludedPaths){const x=b.all.get(p)!,y=c.all.get(p)!;if(x.mode!==y.mode||x.oid!==y.oid)throw new Error('Excluded path changed.');}
 if(typeof pr.merged_at!=='string'&&pr.merged_at!==null)throw new Error('Invalid pull request response.');
 const conditions=Array.isArray(status.conditions)?status.conditions.map((x:unknown)=>{const v=obj(x);return [str(v.metricKey),str(v.status),v.actualValue==null?null:str(v.actualValue)] as const;}):[];
 const changedPaths=filesRaw.map((x:unknown)=>str(obj(x).filename));
 return {findingId:o.findingId,attempt:o.attempt,repository:o.repository,baseSha:str(base.sha),baseTree:manifest(freezeFiles(b.files)),candidateSha:str(head.sha),candidateTree:manifest(freezeFiles(c.files)),excludedPaths:excluded,pullRequest:{number:positive(pr.number),state:str(pr.state),draft:bool(pr.draft),merged:pr.merged_at!==null,headRef:str(head.ref),headSha:str(head.sha),headRepository:str(headRepo.full_name),baseRef:str(base.ref),baseSha:str(base.sha),changedPaths},workflowRun:{id:positive(run.id),event:str(run.event),headBranch:str(run.head_branch),headSha:str(run.head_sha),status:str(run.status),conclusion:nullableString(run.conclusion)},sonar:{projectKey:o.sonarProjectKey,pullRequest:str(sonarPr.key),analysisId:str(analysis.key),revision:str(analysis.revision),gateStatus:str(status.status),conditions}};
}
