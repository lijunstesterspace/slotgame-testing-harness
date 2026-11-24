// Run the PlayCheck package (.templates) locally: Veyron XML -> events -> PlayCheck HTML + Portugal string.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export function createLocalRenderer(pkgDir, { lang = 'en', currency = 'USD', minorUnits = 100, imagePath } = {}) {
  const TPL = path.join(pkgDir, '.templates');
  const gameLang = JSON.parse(fs.readFileSync(path.join(pkgDir, '.languages', `${lang}.json`), 'utf8').replace(/^﻿/, ''));
  const generic = { generic_reel_positions: 'Reel positions', generic_spin: 'Spin', jackpot: 'Jackpot', event_financial_summary: 'Financial summary',
    event_wager: 'Total Wagered', event_payout: 'Total Payout', event_summary: 'Event {0} of {1}', generic_level: 'Level' };
  const missing = new Set();
  const _l = new Proxy({ ...generic, ...gameLang }, { get: (t, k) => (k in t ? t[k] : (typeof k === 'string' && missing.add(k), String(k))) });
  const interpolate = (s, a = []) => String(s).replace(/\{(\d+)\}/g, (_, i) => a[i] ?? '');
  const translate = (key, args) => { if (!(key in gameLang)) missing.add(`game:${key}`); return interpolate(gameLang[key] ?? key, args); };
  const html = (s, ...v) => s.reduce((a, x, i) => a + x + (i < v.length ? (Array.isArray(v[i]) ? v[i].join('') : v[i] ?? '') : ''), '');
  const shims = {
    _l, translate, interpolate, html,
    repeat: (arr, fn) => arr.map(fn).join(''),
    asset: (name, p) => `${p}/${name}`,
    formatCurrency: (v, code) => { const n = Number(v) / minorUnits; try { return new Intl.NumberFormat('en-US', { style: 'currency', currency: code ?? currency }).format(n); } catch { return `${code ?? currency} ${n.toFixed(2)}`; } }, // platform shows $0.50, not USD 0.50
    environment: { image_path: imagePath ?? path.join(pkgDir, 'images').replace(/\\/g, '/') },
  };
  const sources = Object.fromEntries(['veyron_events_extractor.js', 'event_preprocessor.js', 'spin.event.js', 'freespin.event.js', 'portugal_processor.js']
    .map((f) => [f, fs.readFileSync(path.join(TPL, f), 'utf8')]));
  const load = (file, extra = {}) => {
    const module = { exports: {} };
    vm.runInContext(sources[file], vm.createContext({ module, exports: module.exports, require, console, ...shims, ...extra }), { filename: file });
    return module.exports;
  };

  return function render(veyronXml) {
    const events = load('veyron_events_extractor.js').extract_veyron_events_data(veyronXml).veyronEventData;
    const pre = load('event_preprocessor.js');
    const selected = events.filter((e) => pre.select_event(e.game_action, e.game_state, e, events));
    const transaction = { last_event_id: selected.length, events: selected };
    const pages = selected.map((ev) => {
      const state = pre.preprocess_game_state(ev.game_action, ev.game_state, ev, transaction, lang, _l, selected);
      const file = ev.game_action === 'freespin' ? 'freespin.event.js' : 'spin.event.js';
      try { return { file, event_id: ev.event_id, html: load(file, { event: { ...ev, game_state: state, player_currency_code: currency }, transaction }).render() }; }
      catch (e) { return { file, event_id: ev.event_id, error: e.stack, html: `<pre style="color:red">${file} failed: ${e.message}</pre>` }; }
    });
    let portugal, portugalError;
    try { portugal = load('portugal_processor.js').process_portugal_report(transaction, selected); }
    catch (e) { portugalError = e.message; }
    return { events, selected, pages, portugal, portugalError, missingKeys: [...missing] };
  };
}

// Accepts raw RecordedGames XML or the exported transaction JSON ({"EventData": "<RecordedGames…", "Wagered":…, "PayOut":…})
export function readVeyron(file) {
  const raw = fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
  if (raw.trimStart().startsWith('<')) return { xml: raw, meta: {} };
  const j = JSON.parse(raw);
  const { EventData, ...meta } = j;
  return { xml: EventData, meta };
}
