// "Platform stand-in" for JS PlayReview packages (no PlayReview CLI needed).
// The package bundles all game logic, @playreview/core and its XML parser; the platform only provides these globals:
//   event, transaction, html, translate, _l, interpolate, formatCurrency, repeat, asset, environment.image_path
// This module provides them and runs the package the way the CLI "preview" does:
//   Veyron XML -> extract_veyron_events_data -> select_event -> preprocess_game_state -> <action>.event.js render()
//   (per language) + process_portugal_report(transaction, selected events).
// Everything that is not one of the globals above is the package's own code, so the Portugal string is exactly what
// the platform produces; PlayCheck text / money formatting depends on the globals and is calibrated against online pages.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { loadPackage, templateFor, readLanguage } from './package.mjs';

const require = createRequire(import.meta.url);

// platform (generic) translation keys seen in the packages; a host config can add / override
export const GENERIC_STRINGS = {
  generic_reel_positions: 'Reel positions', generic_spin: 'Spin', jackpot: 'Jackpot', event_financial_summary: 'Financial summary',
  event_wager: 'Total Wagered', event_payout: 'Total Payout', event_summary: 'Event {0} of {1}', generic_level: 'Level',
};
export const HOST_GLOBALS = ['event', 'transaction', 'html', 'translate', '_l', 'interpolate', 'formatCurrency', 'repeat', 'asset', 'environment'];

const interpolate = (s, a = []) => String(s).replace(/\{(\d+)\}/g, (_, i) => a[i] ?? '');
const html = (s, ...v) => s.reduce((a, x, i) => a + x + (i < v.length ? (Array.isArray(v[i]) ? v[i].join('') : v[i] ?? '') : ''), '');

export function createHost(pkgOrDir, opts = {}) {
  const pkg = typeof pkgOrDir === 'string' ? loadPackage(pkgOrDir) : pkgOrDir;
  if (pkg.type !== 'js') throw new Error(`${pkg.dir}: not a JS PlayReview package (type ${pkg.type})`);
  const { currency = 'USD', minorUnits = 100, currencyLocale = 'en-US', imagePath, generic = {} } = opts;
  const sources = new Map();
  const src = (file) => { if (!sources.has(file)) sources.set(file, fs.readFileSync(file, 'utf8')); return sources.get(file); };

  // per-language globals; "missing" collects translation keys the templates asked for but the files do not have
  const langCache = new Map();
  function langGlobals(lang) {
    if (langCache.has(lang)) return langCache.get(lang);
    const gameLang = readLanguage(pkg, lang);
    const missing = new Set();
    const _l = new Proxy({ ...GENERIC_STRINGS, ...generic, ...gameLang }, { get: (t, k) => (k in t ? t[k] : (typeof k === 'string' && missing.add(k), String(k))) });
    const translate = (key, args) => { if (!(key in gameLang)) missing.add(`game:${key}`); return interpolate(gameLang[key] ?? key, args); };
    const g = {
      missing,
      shims: {
        _l, translate, interpolate, html,
        repeat: (arr, fn) => arr.map(fn).join(''),
        asset: (name, p) => `${p}/${name}`,
        // platform shows $0.50, not USD 0.50
        formatCurrency: (v, code) => { const n = Number(v) / minorUnits; try { return new Intl.NumberFormat(currencyLocale, { style: 'currency', currency: code ?? currency }).format(n); } catch { return `${code ?? currency} ${n.toFixed(2)}`; } },
        environment: { image_path: imagePath ?? (pkg.imagesDir ?? path.join(pkg.dir, 'images')).replace(/\\/g, '/') },
      },
    };
    langCache.set(lang, g);
    return g;
  }

  // a fresh context per call: templates read `event` at module load time (e.g. game99), so they are reloaded per event
  function load(file, extra = {}, logs = []) {
    const module = { exports: {} };
    const con = Object.fromEntries(['log', 'info', 'warn', 'error', 'debug'].map((lvl) => [lvl, (...a) => logs.push({ file: path.basename(file), level: lvl, text: a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ') })]));
    vm.runInContext(src(file), vm.createContext({ module, exports: module.exports, require, console: con, ...extra }), { filename: path.basename(file) });
    return module.exports;
  }

  function scanPage(htmlText) {
    const issues = [];
    const body = htmlText.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '');
    const text = body.replace(/<[^>]*>/g, ' ');
    for (const bad of ['undefined', 'NaN', '[object Object]', 'REMOVEME']) if (text.includes(bad)) issues.push(`output contains "${bad}"`);
    const imgs = [...body.matchAll(/<img[^>]*\bsrc="([^"]*)"/gi)].map((m) => m[1].split('/').pop());
    const missingImgs = [...new Set(imgs.filter((i) => i && !pkg.images.includes(i)))];
    if (missingImgs.length) issues.push(`image not in package: ${missingImgs.join(', ')}`);
    return issues;
  }

  /** Runs one transaction. langs: languages to render (first one is the "main" language used for pages). */
  function run(veyronXml, { langs = [opts.lang ?? 'en'], player_currency_code = currency } = {}) {
    const logs = [];
    const ex = load(pkg.special.veyron_events_extractor, {}, logs);
    const events = ex.extract_veyron_events_data(veyronXml).veyronEventData;
    const pre = pkg.special.event_preprocessor ? load(pkg.special.event_preprocessor, {}, logs) : { select_event: () => true, preprocess_game_state: (a, s) => s };
    const selected = events.filter((e) => pre.select_event(e.game_action, e.game_state, e, events));
    const transaction = { last_event_id: selected.length, events: selected };
    const missingGlobals = new Set();
    const byLang = {};
    for (const lang of langs) {
      const L = langGlobals(lang);
      byLang[lang] = selected.map((ev) => {
        const state = pre.preprocess_game_state(ev.game_action, ev.game_state, ev, transaction, lang, L.shims._l, selected);
        const t = templateFor(pkg, ev.game_action);
        const file = path.basename(t.file);
        const event = { ...ev, game_state: state, player_currency_code };
        try {
          const out = load(t.file, { ...L.shims, event, transaction }, logs).render();
          return { file, action: ev.game_action, fallback: t.fallback, event_id: ev.event_id, html: out, issues: scanPage(out), context: { event, transaction: { last_event_id: transaction.last_event_id } } };
        } catch (e) {
          const g = /^(\w+) is not defined/.exec(e.message); if (g) missingGlobals.add(g[1]);
          return { file, action: ev.game_action, fallback: t.fallback, event_id: ev.event_id, error: e.stack, issues: [], html: `<pre style="color:red">${file} failed: ${e.message}</pre>`, context: { event } };
        }
      });
    }
    let portugal, portugalError;
    if (pkg.special.portugal_processor) {
      try { portugal = load(pkg.special.portugal_processor, {}, logs).process_portugal_report(transaction, selected); }
      catch (e) { portugalError = e.message; const g = /^(\w+) is not defined/.exec(e.message); if (g) missingGlobals.add(g[1]); }
    } else portugalError = 'package has no portugal_processor.js';
    const main = langs[0];
    return {
      events, selected, pages: byLang[main], pagesByLang: byLang, portugal, portugalError, logs,
      missingKeys: [...langGlobals(main).missing], missingGlobals: [...missingGlobals],
    };
  }

  /** Writes the result the way the CLI "preview" lays it out: <out>/<txn>/index-<lang>.html, context-<lang>.json, index-portugal.txt */
  function writePreview(outDir, txnId, r, { css = '' } = {}) {
    const d = path.join(outDir, String(txnId));
    fs.mkdirSync(d, { recursive: true });
    for (const [lang, pages] of Object.entries(r.pagesByLang)) {
      fs.writeFileSync(path.join(d, `index-${lang}.html`), `<!doctype html><meta charset="utf-8"><title>${txnId} ${lang}</title><style>img.symbol-image{width:56px;height:56px;object-fit:contain}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:3px;text-align:center}${css}</style>`
        + pages.map((p) => `<section data-event="${p.event_id}" data-template="${p.file}">${p.html}</section>`).join('<hr>'));
      fs.writeFileSync(path.join(d, `context-${lang}.json`), JSON.stringify(pages.map((p) => p.context), null, 1));
    }
    fs.writeFileSync(path.join(d, 'index-portugal.txt'), r.portugal ?? `ERROR: ${r.portugalError}`);
    if (r.logs.length) fs.writeFileSync(path.join(d, 'console.log'), r.logs.map((l) => `[${l.file}] ${l.level}: ${l.text}`).join('\n'));
    return d;
  }

  return { pkg, run, writePreview };
}
