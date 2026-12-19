import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hex, invalid, matches, sha } from '../m2/contracts.js';
import { freezeFiles, manifest } from '../m2/candidate.js';
import type { CapturedSnapshot } from './snapshot-baseline.js';

/** Local evidence only. Build the candidate with Git plumbing, without reading
 * any checkout config, hooks, attributes, index or credentials. */
export function sealM2Candidate(scratch: string, baselineSha: string, baseline: CapturedSnapshot,
  parent: Buffer, snapshot: CapturedSnapshot, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!matches(baselineSha, sha) || !matches(baseline.treeDigest, sha) || !matches(snapshot.treeDigest, hex)) invalid();
  const files = freezeFiles(snapshot.files);
  if (manifest(files) !== snapshot.treeDigest) invalid();
  const dir = mkdtempSync(join(scratch, 'm2-sealed-'));
  const env = {
    HOME: dir, XDG_CONFIG_HOME: dir, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0',
    GIT_ALLOC_LIMIT: String(128 * 1024 * 1024),
  };
  function git(args: string[], input?: Buffer | string) {
    signal.throwIfAborted();
    const result = spawnSync('/usr/bin/git', ['--no-replace-objects', ...args], {
      cwd: dir, env, input, encoding: 'utf8', maxBuffer: 1024 * 1024, timeout: 4000, shell: false,
    });
    if (result.error || result.status !== 0 || result.stderr !== '') invalid();
    return result.stdout.trimEnd();
  }
  function tree(source: CapturedSnapshot['files']) {
    git(['--git-dir', dir, 'read-tree', '--empty']);
    const entries = source.map(file => {
      const oid = git(['--git-dir', dir, 'hash-object', '-w', '--stdin'], file.readBytes());
      if (!matches(oid, sha)) invalid();
      return `100${file.mode.toString(8)} ${oid}\t${file.path}\0`;
    });
    git(['--git-dir', dir, 'update-index', '-z', '--index-info'], entries.join(''));
    return git(['--git-dir', dir, 'write-tree']);
  }
  git(['init', '--quiet', '--bare', '--template=', '--object-format=sha1', dir]);
  if (git(['--git-dir', dir, 'hash-object', '-t', 'commit', '-w', '--stdin'], parent) !== baselineSha ||
      tree(freezeFiles(baseline.files)) !== baseline.treeDigest) invalid();
  // The review artifact begins at the verified baseline commit. Older target
  // history is outside this local evidence bundle.
  writeFileSync(join(dir, 'shallow'), `${baselineSha}\n`, { flag: 'wx', mode: 0o600 });
  const candidateTree = tree(files);
  if (!matches(candidateTree, sha) || candidateTree === baseline.treeDigest) invalid();
  const timestamp = Math.floor(Date.now() / 1000);
  const identity = `ARIMA local candidate <arima@localhost> ${timestamp} +0000`;
  const payload = `tree ${candidateTree}\nparent ${baselineSha}\nauthor ${identity}\ncommitter ${identity}\n\nARIMA candidate for review\n`;
  const headSha = git(['--git-dir', dir, 'hash-object', '-t', 'commit', '-w', '--stdin'], payload);
  if (!matches(headSha, sha) || headSha === baselineSha ||
      git(['--git-dir', dir, 'cat-file', 'commit', headSha]) !== payload.trimEnd()) invalid();
  git(['--git-dir', dir, 'update-ref', 'refs/heads/candidate', headSha]);
  return Object.freeze({ headSha, directory: dir });
}
