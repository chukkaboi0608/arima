import { canonicalJson, sha256Hex } from './canonical.js';

export interface ArchiveEntry { readonly path: string; readonly mode: number; readonly bytes: Uint8Array }
const block = 512;
function cmp(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0; }
function archivePath(path: string): { name: Buffer; prefix?: Buffer } {
  const bytes = Buffer.from(path);
  if (bytes.length <= 100) return { name: bytes };
  for (let i = Math.min(155, bytes.length - 1); i > 0; i--) if (bytes[i] === 47 && bytes.length - i - 1 <= 100) {
    return { prefix: bytes.subarray(0, i), name: bytes.subarray(i + 1) };
  }
  throw new Error('ustar path too long');
}
function octal(buf: Buffer, offset: number, width: number, n: number): void { buf.write(n.toString(8).padStart(width - 1, '0'), offset, width - 1, 'ascii'); }
export function buildTarArchive(root: string, entries: readonly ArchiveEntry[]): Buffer {
  if (!root.startsWith('/') || root === '/') throw new Error('invalid archive root');
  const rootPath = root.slice(1).replace(/\/$/, '');
  const paths = new Set<string>();
  const files = [...entries].sort((a, b) => cmp(a.path, b.path));
  const all: { path: string; mode: number; bytes?: Uint8Array }[] = [];
  for (const file of files) {
    if (!file.path || file.path.startsWith('/') || file.path.split('/').some(p => !p || p === '.' || p === '..') || paths.has(file.path)) throw new Error('invalid archive path');
    paths.add(file.path);
    const parts = file.path.split('/');
    for (let i = 1; i < parts.length; i++) { const p = `${rootPath}/${parts.slice(0, i).join('/')}`; if (!paths.has(p)) { paths.add(p); all.push({ path: p, mode: 0o755 }); } }
    all.push({ path: `${rootPath}/${file.path}`, mode: file.mode & 0o111 ? 0o755 : 0o644, bytes: file.bytes });
  }
  // Explicit root directory.
  all.push({ path: rootPath, mode: 0o755 });
  all.sort((a, b) => cmp(a.path, b.path));
  const chunks: Buffer[] = [];
  for (const item of all) {
    const full = item.bytes ? item.path : `${item.path}/`;
    const fields = archivePath(full); const h = Buffer.alloc(block);
    fields.name.copy(h); octal(h,100,8,item.mode); octal(h,108,8,0); octal(h,116,8,0);
    const bytes = item.bytes ? Buffer.from(item.bytes) : Buffer.alloc(0);
    octal(h,124,12,bytes.length); octal(h,136,12,0); h.fill(32,148,156); h[156] = item.bytes ? 48 : 53;
    h.write('ustar\0'+'00',257,8,'ascii'); fields.prefix?.copy(h,345);
    let sum=0; for (const x of h) sum+=x; octal(h,148,7,sum); h[154]=0;
    chunks.push(h); if (bytes.length) { chunks.push(bytes); const padding=(block-bytes.length%block)%block; if (padding) chunks.push(Buffer.alloc(padding)); }
  }
  chunks.push(Buffer.alloc(block*2)); return Buffer.concat(chunks);
}
export function manifestDigest(entries: readonly ArchiveEntry[]): string {
  const sorted = [...entries].sort((a,b)=>cmp(a.path,b.path));
  return sha256Hex(canonicalJson(sorted.map(e=>[e.path, e.mode & 0o111 ? 'x' : '-', sha256Hex(e.bytes)])));
}
