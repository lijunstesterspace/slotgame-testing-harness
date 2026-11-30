// Shared core: case loading, one-transaction verification, report writing.
import fs from 'node:fs';
import path from 'node:path';
import { createLocalRenderer, readVeyron } from './local.mjs';
import { alphabetFromPackage } from './host/alphabet.mjs';
import { useAlphabet, useSymbolImages } from './portugal.mjs';
import { rowsToRounds } from './cheats.mjs';
import { view, evaluateExpected, expectationFromComment, checkCheatHit, checkPortugal, checkPlayCheck, extractPlayCheckFeatures, EXPECTATION_NAMES } from './expect.mjs';

export function createCore({ cfg, HERE, OUT }) {
  const rel = (p) => (path.isAbsolute(p) ? p : path.resolve(HERE, p));
  fs.mkdirSync(OUT, { recursive: true });
  const pkg = rel(cfg.playcheckPackage);
  const render = createLocalRenderer(pkg, { currency: cfg.currency, imagePath: path.relative(OUT, path.join(pkg, 'images')).replace(/\\/g, '/') });
  // the active game: Portugal alphabet from config, else from the package's own portugal_processor sources
  const host = render.host;
  const alpha = cfg.portugalAlphabet ? { ids: cfg.portugalAlphabet, source: 'config.portugalAlphabet' } : alphabetFromPackage(host.pkg);
  if (alpha.ids) useAlphabet(alpha.ids); else console.warn(`Portugal alphabet: ${alpha.reason} – using the game100 table`);
  useSymbolImages(host.pkg.images);
  const gameName = host.pkg.info.gameName ?? 'game';
  function parseCsv(text) {
    const rows = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim() && !l.startsWith('#'))
      .map((l) => [...l.matchAll(/("([^"]*(?:""[^"]*)*)"|[^,]*)(,|$)/g)].slice(0, -1).map((m) => (m[2] !== undefined ? m[2].replace(/""/g, '"') : m[1]).trim()));
    const [head, ...data] = rows;
    return data.map((r) => Object.fromEntries(head.map((h, i) => [h.trim().toLowerCase(), r[i] ?? ''])));
  }

  function loadCases(file) {
    const rows = parseCsv(fs.readFileSync(file, 'utf8'));
    const order = [], byId = new Map();
    for (const r of rows) { if (!r.case_id) continue; if (!byId.has(r.case_id)) { byId.set(r.case_id, []); order.push(r.case_id); } byId.get(r.case_id).push(r); }
    return order.map((id) => {
      const rounds = rowsToRounds(id, byId.get(id));
      rounds.forEach((rd, i) => { for (const e of rd.expected.split(/[;,]/).map((x) => x.trim()).filter(Boolean)) if (!EXPECTATION_NAMES.includes(e.split('=')[0].toUpperCase())) throw new Error(`${id} round ${i + 1}: unknown expected "${e}". Known: ${EXPECTATION_NAMES.join(', ')}`); });
      return { id, rounds };
    });
  }

  function findKey(o, re, d = 0) {
    if (!o || typeof o !== 'object' || d > 8) return undefined;
    for (const [k, v] of Object.entries(o)) {
      if (re.test(k) && (typeof v === 'string' || typeof v === 'number')) return v;
      const r = findKey(v, re, d + 1);
      if (r !== undefined) return r;
    }
  }
  function findSlot(o, d = 0) {
    if (typeof o === 'string' && o.includes('stages') && /^\s*[{[]/.test(o)) { try { o = JSON.parse(o); } catch { return undefined; } }
    if (!o || typeof o !== 'object' || d > 8) return undefined;
    if (o.slot?.stages) return o.slot;
    for (const v of Object.values(o)) { const r = findSlot(v, d + 1); if (r) return r; }
  }
  const arr = (x) => (x === undefined ? [] : Array.isArray(x) ? x : [x]);

  // ------------------------------------------------------------- verification of one transaction (offline-capable)
  function verifyTransaction({ veyronFile, round, expected, onlinePortugal, clientResponses }) {
    const { xml, meta } = readVeyron(veyronFile);
    const local = render(xml);
    const v = view(local.selected, meta);
    const checks = [];
    local.pages.filter((p) => p.error).forEach((p) => checks.push({ name: `PLAYCHECK local render ${p.file}`, ok: false, detail: p.error }));
    local.pages.filter((p) => p.issues?.length).forEach((p) => checks.push({ name: `PLAYCHECK local output event ${p.event_id}`, ok: false, warn: true, detail: p.issues.join('; ') }));
    if (local.missingGlobals?.length) checks.push({ name: 'PLAYCHECK host globals', ok: false, detail: `the package uses platform globals the tool does not provide: ${local.missingGlobals.join(', ')}` });
    checks.push(...checkCheatHit(v, round));
    checks.push(...checkPortugal(v, local, onlinePortugal));
    if (clientResponses) {
      const client = clientResponses.map((r) => findSlot(r)).filter(Boolean).map((s) => {
        const st = arr(s.stages).find((x) => x.name === s.stage) ?? arr(s.stages)[0];
        return arr(arr(st.spins)[0]?.symbols).map(Number);
      });
      checks.push({ name: 'GAME responses == Veyron events', ok: client.length === v.evs.length, detail: `${client.length} vs ${v.evs.length}`, warn: true });
      client.forEach((c, i) => v.evs[i] && checks.push({ name: `GAME response ${i} symbols == Veyron`, ok: c.join() === v.evs[i].symbols.join(), detail: `${c.join(',')} vs ${v.evs[i].symbols.join(',')}`, warn: i > 0 }));
    }
    const exp = expected || expectationFromComment(round?.comment);
    if (exp) checks.push(...evaluateExpected(v, exp));
    const localHtml = `<!doctype html><meta charset="utf-8"><style>img.symbol-image{width:56px;height:56px;object-fit:contain}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:3px;text-align:center}</style>`
      + `<h3>Portugal (local plugin)</h3><pre>${local.portugal ?? local.portugalError}</pre>` + local.pages.map((p) => `<h2>Event ${p.event_id} – ${p.file}</h2>${p.html}`).join('<hr>');
    return { v, local, checks, expectedUsed: exp, localHtml, meta };
  }

  // ------------------------------------------------------------- report
  function writeReport(results) {
    const cls = (c) => (c.ok ? 'ok' : c.warn ? 'warn' : 'ko');
    const status = (r) => (r.error ? 'ERROR' : r.checks.some((c) => !c.ok && !c.warn) ? 'FAIL' : r.checks.some((c) => !c.ok) ? 'PASS (warnings)' : 'PASS');
    let h = `<!doctype html><meta charset="utf-8"><title>${gameName} PlayCheck/Portugal autotest</title><style>body{font-family:sans-serif;margin:20px}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:4px 8px}
    .ok{color:#1a7f37}.warn{color:#b26a00}.ko{color:#c62828;font-weight:bold}pre{white-space:pre-wrap;word-break:break-all;background:#f5f5f5;padding:6px;margin:2px 0}img.shot{max-width:45%;border:1px solid #ccc;margin:4px}ul.sum{list-style:none;padding:0;font-size:16px}ul.sum li{margin:3px 0}.why{font-size:12px;font-weight:normal;color:#555;margin-left:22px}.facts{color:#333}img.thumb{width:360px;border:1px solid #ccc}details{margin:8px 0 4px;color:#555}summary{cursor:pointer}</style>
    <h1>${gameName} – PlayCheck / Portugal autotest (GTP${cfg.gtp})</h1><table><tr><th>Case</th><th>Round</th><th>Comment</th><th>Expected</th><th>Txn</th><th>Result</th><th>Manual review</th></tr>`;
    results.forEach((r, i) => { const s = status(r); h += `<tr><td><a href="#c${i}">${r.id}</a></td><td>${r.round}</td><td>${r.comment ?? ''}</td><td>${r.expectedUsed ?? ''}</td><td>${r.txn ?? ''}</td><td class="${s.startsWith('PASS') ? (s === 'PASS' ? 'ok' : 'warn') : 'ko'}">${s}</td><td>${r.compareFile ? `<a href="${r.compareFile}">compare</a>` : ''}</td></tr>`; });
    h += '</table>' + (fs.existsSync(path.join(OUT, 'review.csv')) || true ? '<p><a href="review.csv">review.csv</a> – manual review sheet (one row per transaction)</p>' : '');
    // per round: plain-language result for testers; the raw check list stays available under "Technical details"
    const GROUPS = [['Cheat seed used as planned', /^CHEAT/], ['Game result as expected', /^EXPECT/], ['Portugal outcome correct', /^PORTUGAL/], ['PlayCheck online = local', /^PLAYCHECK/], ['Correct game build / round order', /^(MODULE|MAPPING)/], ['Game screen = server data', /^GAME/], ['Online PlayCheck / Portugal available on this GTP', /^ONLINE/]];
    const e = (x) => String(x ?? '').replace(/[<&]/g, (c) => (c === '<' ? '&lt;' : '&amp;'));
    results.forEach((r, i) => {
      const s = status(r), f = r.facts ?? {};
      h += `<hr id="c${i}"><h2>${r.id} – round ${r.round} – txn ${r.txn ?? '?'} – <span class="${s === 'PASS' ? 'ok' : s.startsWith('PASS') ? 'warn' : 'ko'}">${s}</span></h2>`;
      h += `<p class="facts">${r.comment ? `Test case: <i>${e(r.comment)}</i> · ` : ''}Expected: <b>${e(r.expectedUsed || '–')}</b>${f.seed ? ` · Seed ${f.seed}` : ''}${f.win !== undefined ? ` · Bet $${f.wager.toFixed(2)} · Win $${f.win.toFixed(2)}` : ''}${f.freeSpins ? ` · ${f.freeSpins} free spins` : ''}${r.note ? `<br><b class="warn">${e(r.note)}</b>` : ''}</p>`;
      if (r.error) h += `<p class="ko">✘ Could not verify: ${e(r.error)}</p>`;
      h += '<ul class="sum">' + GROUPS.map(([label, re]) => {
        const cs = (r.checks ?? []).filter((c) => re.test(c.name)); if (!cs.length) return '';
        const ko = cs.filter((c) => !c.ok && !c.warn);
        return `<li class="${ko.length ? 'ko' : 'ok'}">${ko.length ? '✘' : '✔'} ${label}${ko.length ? `<div class="why">${ko.map((c) => e(`${c.name}: ${String(c.detail ?? '').split('\n')[0]}`)).join('<br>')}</div>` : ''}</li>`;
      }).join('') + '</ul>';
      h += '<p class="links">' + [r.compareFile && `<a href="${r.compareFile}"><b>Side-by-side comparison</b></a>`, r.localFile && `<a href="${r.localFile}">Local PlayCheck render</a>`, r.video && `<a href="${r.video}" target="_blank">Game video at this round</a>`].filter(Boolean).join(' | ') + '</p>';
      const g = r.gameShots ?? [];
      if (g.length) h += `<p><a href="${g[0]}" target="_blank"><img class="thumb" src="${g[0]}" title="game screen when the reels stopped"></a>${g.length > 1 ? `<br><small>+ ${g.length - 1} more event screenshots in the side-by-side comparison</small>` : ''}</p>`;
      h += (r.shots ?? []).map((x) => `<br><img class="shot" src="${x}">`).join('');
      h += `<details><summary>Technical details (${(r.checks ?? []).length} checks)</summary><ul>` + (r.checks ?? []).map((c) => `<li class="${cls(c)}">${c.ok ? '✔' : c.warn ? '⚠' : '✘'} ${c.name}${c.detail ? `<pre>${e(c.detail)}</pre>` : ''}</li>`).join('') + '</ul></details>';
    });
    fs.writeFileSync(path.join(OUT, 'index.html'), h);
    const esc = (s) => String(s ?? '').replace(/[<&"]/g, (c) => ({ '<': '&lt;', '&': '&amp;', '"': '&quot;' })[c]);
    fs.writeFileSync(path.join(OUT, 'junit.xml'), `<?xml version="1.0"?><testsuite name="${esc(gameName)}-playcheck" tests="${results.length}">` + results.map((r) => {
      const bad = (r.checks ?? []).filter((c) => !c.ok && !c.warn);
      return `<testcase classname="${esc(r.cheat)}" name="${esc(r.id)}">${r.error ? `<error message="${esc(r.error)}"/>` : bad.length ? `<failure message="${esc(bad.map((c) => c.name).join('; '))}">${esc(bad.map((c) => `${c.name}: ${c.detail}`).join('\n'))}</failure>` : ''}</testcase>`;
    }).join('') + '</testsuite>');
  }

  return { rel, render, host, alpha, gameName, parseCsv, loadCases, findKey, findSlot, arr, verifyTransaction, writeReport };
}
