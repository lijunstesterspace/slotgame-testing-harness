// The deployed templates are esbuild bundles with an inline source map that still carries the TypeScript sources.
import fs from 'node:fs';
import path from 'node:path';

export function sourcesOf(jsFile) {
  const t = fs.readFileSync(jsFile, 'utf8');
  const m = t.match(/sourceMappingURL=data:application\/json;base64,([A-Za-z0-9+/=]+)\s*$/);
  if (!m) return [];
  const sm = JSON.parse(Buffer.from(m[1], 'base64').toString('utf8'));
  return sm.sources.map((s, i) => ({ path: s.replace(/^(\.\.\/)+/, ''), content: sm.sourcesContent?.[i] ?? '' }));
}

// writes <outDir>/<template name>/<source path> for every template; returns the number of files written
export function dumpSources(pkg, outDir) {
  let n = 0;
  for (const f of fs.readdirSync(pkg.templatesDir).filter((x) => x.endsWith('.js'))) {
    for (const s of sourcesOf(path.join(pkg.templatesDir, f))) {
      const p = path.join(outDir, f.replace(/\.js$/, ''), s.path);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, s.content);
      n++;
    }
  }
  return n;
}
