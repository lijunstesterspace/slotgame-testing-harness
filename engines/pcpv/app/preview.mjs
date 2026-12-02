// Local PlayReview preview without the PlayReview CLI ("platform stand-in", see lib/host/host.mjs).
//   node app/preview.mjs --pkg <PlayCheck package folder> [--veyron <file|folder>] [--out <folder>] [--lang en,pt] [--currency USD] [--sources]
// Always writes <out>/package-check.html + profile.json (L0: package content, templates, Portugal alphabet, languages, images).
// With --veyron (transaction JSON exported from GTP, or raw RecordedGames XML; a folder is searched recursively) it renders
// every transaction like "playreview preview": <out>/<txn>/index-<lang>.html, context-<lang>.json, index-portugal.txt, console.log
// and lists render errors, missing translations / globals / images and the decoded Portugal string per transaction.
import fs from 'node:fs';
import path from 'node:path';
import { loadPackage } from './lib/host/package.mjs';
import { createHost, HOST_GLOBALS } from './lib/host/host.mjs';
import { alphabetFromPackage } from './lib/host/alphabet.mjs';
import { dumpSources } from './lib/host/sourcemap.mjs';
import { readVeyron } from './lib/local.mjs';
import { decodePortugal, useAlphabet, L2ID } from './lib/portugal.mjs';
import { createOutput, EXIT } from './lib/output.mjs';

const out = createOutput('preview'); // --ndjson: machine-readable output (lib/output.mjs)

const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, all) => (x.startsWith('--') ? [...a, [x.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]] : a), []));
if (!args.pkg) out.fail('usage: node app/preview.mjs --pkg <package folder> [--veyron <file|folder>] [--out <folder>] [--lang en,pt] [--currency USD] [--sources] [--ndjson]', { code: EXIT.INPUT });
const pkg = loadPackage(path.resolve(args.pkg));
const OUT = path.resolve(args.out ?? path.join(process.cwd(), `preview_${pkg.manifest?.game_name ?? 'package'}`));
fs.mkdirSync(OUT, { recursive: true });
const e = (x) => String(x ?? '').replace(/[<&>"]/g, (c) => ({ '<': '&lt;', '&': '&amp;', '>': '&gt;', '"': '&quot;' })[c]);

// ---------------------------------------------------------------- L0: package profile
if (pkg.type !== 'js') out.fail(`${pkg.dir}: ${pkg.type} package – this preview only runs JS PlayReview packages`, { code: EXIT.INPUT });
const alpha = alphabetFromPackage(pkg);
if (alpha.ids) useAlphabet(alpha.ids);
const langKeys = Object.fromEntries(pkg.languages.map((l) => [l, Object.keys(JSON.parse(fs.readFileSync(path.join(pkg.languagesDir, `${l}.json`), 'utf8').replace(/^﻿/, '')))]));
const enKeys = new Set(langKeys.en ?? []);
const langDiff = Object.entries(langKeys).filter(([l, k]) => l !== 'en' && (k.length !== enKeys.size || k.some((x) => !enKeys.has(x)))).map(([l]) => l);
if (langDiff.length) pkg.issues.push({ level: 'warn', text: `translation keys differ from en.json: ${langDiff.join(', ')}` });
const noGame = Object.entries(langKeys).filter(([, k]) => !k.includes('game')).map(([l]) => l);
if (noGame.length) pkg.issues.push({ level: 'warn', text: `no "game" key (the CLI "check" requires one) in: ${noGame.length === pkg.languages.length ? 'all ' + noGame.length + ' language files' : noGame.join(', ')}` });
const profile = {
  generatedBy: 'preview.mjs (v1.6)', packageDir: pkg.dir, ...pkg.info,
  templates: Object.fromEntries(Object.entries(pkg.templates).map(([a, f]) => [a, path.basename(f)])),
  specialFiles: Object.fromEntries(Object.entries(pkg.special).map(([k, f]) => [k, !!f])),
  portugalAlphabet: alpha.ids ? Object.fromEntries(alpha.ids.map((id, i) => [String.fromCharCode(97 + i), id])) : null,
  portugalAlphabetSource: alpha.source ?? alpha.reason,
  languages: pkg.languages, images: pkg.images, hostGlobals: HOST_GLOBALS, issues: pkg.issues,
};
fs.writeFileSync(path.join(OUT, 'profile.json'), JSON.stringify(profile, null, 2));
if (args.sources) out.log(`TS sources: ${dumpSources(pkg, path.join(OUT, 'sources'))} files -> ${path.join(OUT, 'sources')}`);

// ---------------------------------------------------------------- transactions
const files = [];
const walk = (p) => { if (fs.statSync(p).isDirectory()) fs.readdirSync(p).forEach((f) => walk(path.join(p, f))); else if (/\.(json|xml)$/i.test(p)) files.push(p); };
if (args.veyron) walk(path.resolve(args.veyron));
const langs = String(args.lang ?? 'en').split(',').map((x) => x.trim()).filter(Boolean);
const host = createHost(pkg, { currency: args.currency ?? 'USD', lang: langs[0] });
const rows = [];
for (const f of files) {
  let v; try { v = readVeyron(f); if (!String(v.xml ?? '').includes('<RecordedGames')) continue; } catch { continue; }
  const txn = v.meta.TransactionId ?? path.basename(f).replace(/\.\w+$/, '');
  const row = { txn, file: f, module: v.meta.ModuleId };
  try {
    const r = host.run(v.xml, { langs, player_currency_code: v.meta.CurrencyId ?? args.currency ?? 'USD' });
    for (const [lang, pages] of Object.entries(r.pagesByLang)) for (const p of pages) p.html = p.html.replace(/src="([^"]*\/)?([^"/]+)"/g, (m, d, n) => (pkg.images.includes(n) ? `src="${path.relative(path.join(OUT, String(txn)), path.join(pkg.imagesDir, n)).replace(/\\/g, '/')}"` : m));
    host.writePreview(OUT, txn, r);
    const d = r.portugal ? decodePortugal(r.portugal) : null;
    Object.assign(row, {
      actions: r.selected.map((x) => x.game_action + (r.pages.find((p) => p.event_id === x.event_id)?.fallback ? '(no template → spin)' : '')).join(' '),
      wager: v.meta.Wagered, payout: v.meta.PayOut,
      errors: r.pages.filter((p) => p.error).map((p) => `event ${p.event_id} ${p.file}: ${p.error.split('\n')[0]}`),
      issues: r.pages.flatMap((p) => p.issues.map((i) => `event ${p.event_id}: ${i}`)),
      missingKeys: r.missingKeys, missingGlobals: r.missingGlobals,
      portugal: r.portugal, portugalError: r.portugalError,
      portugalDecoded: d && d.events.map((x) => `${x.index}: ${x.letters.map((rw) => rw.map((l) => `${l}=${L2ID[l] ?? '?'}`).join(' ')).join(' | ')}${x.wins.length ? ' · wins ' + x.wins.map((w) => `${w.letters || '–'} @${w.indexes.join(',')} MG ${w.mg}`).join('; ') : ''}${x.jp ? ' · JP ' + x.jp : ''}${x.errors.length ? ' · ' + x.errors.join('; ') : ''}`),
      portugalLength: r.portugal?.length, logs: r.logs.length,
    });
  } catch (err) { row.errors = [err.message]; }
  rows.push(row);
  out.round({ txn, module: row.module ?? null, status: row.errors?.length || row.portugalError ? 'ERROR' : 'ok', errors: row.errors ?? [], portugalError: row.portugalError ?? null, portugalLength: row.portugalLength ?? null },
    `${txn}: ${row.errors?.length ? 'ERROR ' + row.errors[0] : 'ok'}${row.portugalError ? ' · Portugal ERROR ' + row.portugalError : ''}`);
}

// ---------------------------------------------------------------- report
const bad = (r) => r.errors?.length || r.portugalError || r.missingGlobals?.length;
let h = `<!doctype html><meta charset="utf-8"><title>${e(pkg.info.gameName)} – local PlayReview preview</title><style>body{font-family:sans-serif;margin:20px;max-width:1400px}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:4px 8px;vertical-align:top;text-align:left}.ok{color:#1a7f37}.warn{color:#b26a00}.ko{color:#c62828;font-weight:bold}code{word-break:break-all;font-size:12px}small{color:#555}</style>
<h1>${e(pkg.info.gameName)} – local PlayReview preview (no CLI)</h1>
<h2>Package</h2><table>
<tr><th>Folder</th><td>${e(pkg.dir)}</td></tr><tr><th>GTP id · CLI version</th><td>${e(pkg.info.gtpId)} · ${e(pkg.info.cliVersion)}</td></tr>
<tr><th>Modules</th><td>${pkg.info.moduleIds.join(', ')}</td></tr>
<tr><th>Templates</th><td>${Object.keys(pkg.templates).map((a) => `${a}.event.js`).join(', ')} · ${Object.entries(pkg.special).map(([k, f]) => `${f ? '✔' : '✘'} ${k}`).join(' · ')}</td></tr>
<tr><th>Portugal alphabet</th><td>${alpha.ids ? alpha.ids.map((id, i) => `${String.fromCharCode(97 + i)}=${id}`).join(' ') + `<br><small>${e(alpha.source)}</small>` : `<span class="ko">${e(alpha.reason)}</span>`}</td></tr>
<tr><th>Languages / images</th><td>${pkg.languages.length} languages · ${pkg.images.length} images</td></tr>
<tr><th>Package issues</th><td>${pkg.issues.length ? pkg.issues.map((i) => `<div class="${i.level === 'error' ? 'ko' : 'warn'}">${e(i.text)}</div>`).join('') : '<span class="ok">none</span>'}</td></tr></table>`;
if (rows.length) {
  h += `<h2>Transactions (${rows.length}) – <span class="${rows.some(bad) ? 'ko' : 'ok'}">${rows.filter(bad).length} with errors</span></h2><table><tr><th>Txn</th><th>Events</th><th>Render</th><th>Portugal (local plugin = platform result)</th></tr>`;
  for (const r of rows) {
    h += `<tr><td><a href="${e(String(r.txn))}/index-${langs[0]}.html">${e(r.txn)}</a><br><small>module ${e(r.module ?? '?')}<br>wager ${e(r.wager ?? '?')} · payout ${e(r.payout ?? '?')}</small></td><td>${e(r.actions ?? '')}</td><td>`
      + [...(r.errors ?? []).map((x) => `<div class="ko">${e(x)}</div>`), ...(r.missingGlobals ?? []).map((x) => `<div class="ko">missing platform global: ${e(x)}</div>`), ...(r.issues ?? []).map((x) => `<div class="warn">${e(x)}</div>`), ...(r.missingKeys?.length ? [`<div class="warn">missing translations: ${e(r.missingKeys.join(', '))}</div>`] : [])].join('') || '<span class="ok">ok</span>'
      + `<br><small><a href="${e(String(r.txn))}/context-${langs[0]}.json">context</a>${r.logs ? ` · <a href="${e(String(r.txn))}/console.log">console (${r.logs})</a>` : ''}</small></td>`
      + `<td>${r.portugalError ? `<span class="ko">${e(r.portugalError)}</span>` : `<code>${e(r.portugal)}</code><br><small>${r.portugalLength} chars${r.portugalLength >= 4000 ? ' <b class="ko">TRUNCATED at 4000</b>' : ''}</small><ul>${(r.portugalDecoded ?? []).map((x) => `<li><small>${e(x)}</small></li>`).join('')}</ul>`}</td></tr>`;
  }
  h += '</table>';
} else if (args.veyron) h += '<p class="warn">No Veyron transactions found (expected GTP transaction JSON with "EventData", or RecordedGames XML).</p>';
fs.writeFileSync(path.join(OUT, 'package-check.html'), h);
out.report('package-check', path.join(OUT, 'package-check.html'), `Report: ${path.join(OUT, 'package-check.html')}`);
out.result({ out: OUT, profile: path.join(OUT, 'profile.json'), report: path.join(OUT, 'package-check.html'), gameName: pkg.info.gameName ?? null, moduleIds: pkg.info.moduleIds ?? [],
  packageErrors: pkg.issues.filter((i) => i.level === 'error').length, packageWarnings: pkg.issues.filter((i) => i.level !== 'error').length, transactions: rows.length, transactionsWithErrors: rows.filter(bad).length });
