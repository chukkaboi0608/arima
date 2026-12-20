import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { basename } from 'node:path';
import { execFileSync } from 'node:child_process';
import { manifestDigest, type ArchiveEntry } from './archive.js';
import { sha256Hex } from './canonical.js';
import type { StagedInput } from './profile.js';

const cmp=(a:string,b:string):number=>a<b?-1:a>b?1:0;
export interface StagedTree { readonly entries: readonly ArchiveEntry[]; readonly digest: string }
function finish(entries: ArchiveEntry[]): StagedTree { entries.sort((a,b)=>cmp(a.path,b.path)); return { entries, digest: manifestDigest(entries) }; }
export function stageSourceTree(repoPath: string, commit: string, includePaths: readonly string[]): StagedTree {
  const run=(args: string[], maxBuffer=64*1024*1024):Buffer=>execFileSync('/usr/bin/git',['--no-replace-objects','-C',repoPath,...args],{env:{},maxBuffer});
  if (run(['cat-file','-t',commit]).toString().trim()!=='commit') throw new Error('invalid source commit');
  const raw=run(['ls-tree','-r','-z','--full-tree',commit,'--',...includePaths]);
  const entries: ArchiveEntry[]=[]; let total=0;
  for (const line of raw.toString('utf8').split('\0')) { if (!line) continue; const tab=line.indexOf('\t'); const fields=line.slice(0,tab).split(' '); const path=line.slice(tab+1); const mode=fields[0], type=fields[1], oid=fields[2];
    if (mode==='120000'||mode==='160000'||type!=='blob'||(mode!=='100644'&&mode!=='100755')||!oid||!path) throw new Error('unsupported source entry');
    const bytes=run(['cat-file','blob',oid]); total+=bytes.length; if(entries.length>=5000||total>64*1024*1024) throw new Error('source tree exceeds limits');
    entries.push({path,mode:mode==='100755'?0o755:0o644,bytes}); }
  return finish(entries);
}
export function stageRuntime(input: StagedInput): StagedTree {
  const st=lstatSync(input.hostPath); if(!st.isFile()||st.isSymbolicLink()) throw new Error(`invalid runtime: ${input.name}`);
  const bytes=readFileSync(input.hostPath); if(sha256Hex(bytes)!==input.sha256) throw new Error(`runtime digest mismatch: ${input.name}`);
  return finish([{path:basename(input.installPath),mode:0o755,bytes}]);
}
export function stageDependency(input: StagedInput): StagedTree {
  const entries: ArchiveEntry[]=[]; let total=0;
  const walk=(dir:string, prefix:string):void=>{ const stat=lstatSync(dir); if(stat.isSymbolicLink()) throw new Error(`invalid dependency: ${input.name}`); if(stat.isDirectory()) { for(const name of readdirSync(dir).sort(cmp)) walk(`${dir}/${name}`,prefix?`${prefix}/${name}`:name); return; }
    if(!stat.isFile()) throw new Error(`invalid dependency: ${input.name}`); const bytes=readFileSync(dir); total+=bytes.length; if(entries.length>=10000||total>128*1024*1024) throw new Error('dependency exceeds limits'); entries.push({path:prefix,mode:stat.mode&0o111?0o755:0o644,bytes}); };
  walk(input.hostPath,''); const result=finish(entries); if(result.digest!==input.sha256) throw new Error(`dependency digest mismatch: ${input.name}`); return result;
}
