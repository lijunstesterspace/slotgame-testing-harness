// Portugal symbol alphabet (letter <-> symbol id), read from the package's own portugal_processor sources.
// Two shapes are known:
//   anvil-style (game100, game104): a symbols table [{ Id: n, ... }] and mappingId = 'a' + position in that table
//   jftw-style  (game99):           const symkeys: number[] = [-1, 0, 1, ...]; letter = String.fromCharCode(97 + i)
// Returns { ids, source } or { ids: null, reason }. A profile/config value always wins over this.
import { sourcesOf } from './sourcemap.mjs';

export function alphabetFromPackage(pkg) {
  const f = pkg.special?.portugal_processor;
  if (!f) return { ids: null, reason: 'no portugal_processor.js' };
  const srcs = sourcesOf(f).filter((s) => !s.path.includes('node_modules'));
  if (!srcs.length) return { ids: null, reason: 'portugal_processor.js has no source map' };
  const all = srcs.map((s) => s.content).join('\n');
  const startsAtA = /fromCharCode\(\s*(97|"a"\.charCodeAt\(0\)|'a'\.charCodeAt\(0\)|start)\s*\+/.test(all) || /"a"\.charCodeAt\(0\)/.test(all);
  // jftw-style literal array next to fromCharCode(97 + i)
  for (const s of srcs) {
    const m = s.content.match(/(?:const|let)\s+(\w+)\s*(?::\s*number\[\])?\s*=\s*\[([-\d,\s]+)\]\s*;[\s\S]{0,400}?fromCharCode\(\s*97\s*\+/);
    if (m) return { ids: m[2].split(',').map((x) => +x.trim()), source: `${s.path}: ${m[1]}` };
  }
  // anvil-style symbols table
  for (const s of srcs) {
    if (!/Id\s*:\s*\d+/.test(s.content) || !/Name\s*:/.test(s.content)) continue;
    const ids = [...s.content.matchAll(/\bId\s*:\s*(-?\d+)/g)].map((x) => +x[1]);
    if (ids.length && startsAtA) return { ids, source: `${s.path}: symbols table (${ids.length})` };
  }
  return { ids: null, reason: 'symbol table not found in portugal_processor sources' };
}
