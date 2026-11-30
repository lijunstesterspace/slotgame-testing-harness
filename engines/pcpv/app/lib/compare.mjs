// Per-transaction manual-review page: txn<N>_compare.html (linked from index.html).
// Puts every source of truth side by side so a tester can confirm an automated verdict by eye:
//   links (online PlayCheck, online Portugal JSON, Veyron JSON, local render, game screenshot / video at the round)
//   failed checks first · Veyron vs Portugal grid per event (symbol images, win cells outlined)
//   online vs local PlayCheck grids (differences in red) · Portugal string online vs local (first difference marked)
//   screenshots: game, online PlayCheck (every page), local render
import fs from 'node:fs';
import path from 'node:path';
import { decodePortugal, ID2L, symbolImage } from './portugal.mjs';

const esc = (s) => String(s ?? '').replace(/[<&>"]/g, (c) => ({ '<': '&lt;', '&': '&amp;', '>': '&gt;', '"': '&quot;' })[c]);
const arr = (x) => (x === undefined ? [] : Array.isArray(x) ? x : [x]);

export function writeComparePage({ OUT, file, r, v, local, onlinePortugal, onlineF, localF, imgRel, links = [], shots = [], gameEvents = [] }) {
  const img = (id, cls = '') => +id === 99 ? `<td class="${cls} empty" title="SYM99 (x) – empty position"></td>` : `<td class="${cls}"><img src="${imgRel}/${symbolImage(id)}" title="SYM${id} (${ID2L[id] ?? '?'})" onerror="this.replaceWith('${id}')"><div>${id}·${ID2L[id] ?? '?'}</div></td>`;
  const grid = (symbols, width, winSet = new Set(), diff = new Set()) => {
    let h = '<table class="g">';
    for (let i = 0; i < symbols.length; i += width) h += '<tr>' + symbols.slice(i, i + width).map((s, j) => img(s, [winSet.has(i + j) ? 'win' : '', diff.has(i + j) ? 'diff' : ''].join(' '))).join('') + '</tr>';
    return h + '</table>';
  };
  const bad = (r.checks ?? []).filter((c) => !c.ok && !c.warn), warn = (r.checks ?? []).filter((c) => !c.ok && c.warn);
  const status = r.error ? 'ERROR' : bad.length ? 'FAIL' : 'PASS';
  let h = `<!doctype html><meta charset="utf-8"><title>txn ${r.txn} – ${esc(r.id)} – ${status}</title><style>
body{font-family:sans-serif;margin:20px;max-width:1500px}h2{margin-top:28px;border-bottom:1px solid #ddd}.ok{color:#1a7f37}.ko{color:#c62828;font-weight:bold}.warn{color:#b26a00}
nav a{margin-right:14px}table.g{border-collapse:collapse;margin:4px}table.g td{border:1px solid #ccc;padding:2px;text-align:center;font-size:11px;width:58px}table.g img{width:52px;height:52px;object-fit:contain}table.g td{height:68px}td.empty{background:#fafafa}
td.win{outline:3px solid #2e7d32;outline-offset:-3px;background:#e8f5e9}td.diff{outline:3px solid #c62828;outline-offset:-3px;background:#ffebee}
.pair{display:flex;gap:24px;align-items:flex-start;flex-wrap:wrap}.pair>div{border:1px solid #eee;padding:6px}pre{white-space:pre-wrap;word-break:break-all;background:#f5f5f5;padding:6px}
mark{background:#ffcdd2}img.shot{max-width:100%;border:1px solid #ccc}.shots{display:grid;grid-template-columns:repeat(auto-fill,minmax(420px,1fr));gap:12px}
ul.sum{list-style:none;padding:0;font-size:16px}ul.sum li{margin:4px 0}.why{font-size:12px;font-weight:normal;color:#555;margin-left:22px}.muted{color:#888}.crop{display:block;width:360px;height:280px;overflow:hidden;border:1px solid #ccc}.crop img{width:640px;margin-left:-225px;margin-top:-50px}code.seg{display:block;max-width:340px;word-break:break-all;font-size:11px;background:#f5f5f5;margin-top:4px;padding:3px}.lg{padding:0 4px}.lg.win{outline:2px solid #2e7d32;background:#e8f5e9}.lg.diff{outline:2px solid #c62828;background:#ffebee}
table.pc td{width:80px;height:auto;padding:4px;font-size:12px;vertical-align:middle}table.pc img{width:56px;height:56px}table.pc td.hd{background:#eee;font-weight:bold;color:#333}table.pc td.hd.diff{background:#ffebee}table.pc td.hdw{outline:3px solid #f9a825;outline-offset:-3px;background:#fff8e1}</style>
<p><a href="index.html">← all transactions</a></p>
<h1>txn ${r.txn} · ${esc(r.id)} · round ${r.round} · <span class="${status === 'PASS' ? 'ok' : 'ko'}">${status}</span></h1>
<p>${r.comment ? `test case comment: <i>${esc(r.comment)}</i> · ` : ''}expected: <b>${esc(r.expectedUsed ?? '')}</b> · wager ${v.wager / 100} · payout ${v.payout / 100} · ${v.evs.length} event(s)</p>
<nav>${links.filter((l) => l.href).map((l) => `<a href="${esc(l.href)}" target="_blank">${esc(l.text)}</a>`).join('')}</nav>`;
  const groups = [['Cheat seed used as planned', /^CHEAT/], ['Game result as expected', /^EXPECT/], ['Portugal outcome correct', /^PORTUGAL/], ['PlayCheck online = local', /^PLAYCHECK/], ['Online PlayCheck / Portugal available on this GTP', /^ONLINE/], ['Other', /^(?!CHEAT|EXPECT|PORTUGAL|PLAYCHECK|ONLINE)/]];
  h += '<h2>Result</h2><ul class="sum">' + groups.map(([label, re]) => {
    const cs = (r.checks ?? []).filter((c) => re.test(c.name)); if (!cs.length) return '';
    const ko = cs.filter((c) => !c.ok && !c.warn);
    return `<li class="${ko.length ? 'ko' : 'ok'}">${ko.length ? '✘' : '✔'} ${label}${ko.length ? `<div class="why">${ko.map((c) => esc(c.name + ': ' + String(c.detail ?? '').split('\n')[0])).join('<br>')}</div>` : ''}</li>`;
  }).join('') + '</ul>';
  if (r.error) h += `<pre class="ko">${esc(r.error)}</pre>`;

  // Veyron vs Portugal, per event
  const pd = onlinePortugal || local.portugal ? decodePortugal(onlinePortugal ?? local.portugal) : { events: [] };
  const raw = [...String(onlinePortugal ?? local.portugal ?? '').matchAll(/(?:^|#)(\d+:.*?)(?=#\d+:|$)/g)].map((m) => m[1]);
  h += `<h2>Portugal outcome per event</h2><p>Each row: the game screen when the reels stopped · the server result (Veyron) · the Portugal outcome (${onlinePortugal ? 'online' : 'local'}). `
    + `<span class="lg win">green</span> = winning position · <span class="lg diff">red</span> = Portugal differs from the server. Click a game screen to open it full size.</p>`;
  v.evs.forEach((e, i) => {
    const pe = pd.events[i];
    const width = pe?.width || 5;
    const vWin = new Set(e.pays.filter((p) => Number(p.win) > 0).flatMap((p) => arr(p.indexes).map(Number)));
    const pWin = new Set((pe?.wins ?? []).flatMap((w) => w.indexes));
    const diff = new Set((pe?.symbols ?? []).map((s, n) => (s !== e.symbols[n] ? n : -1)).filter((n) => n >= 0));
    const pays = e.pays.filter((p) => Number(p.win) > 0).map((p) => `${p.reason ?? 'type ' + p.type} ${Number(p.win) / 100}`).join(', ');
    const pwins = (pe?.wins ?? []).map((w) => `${w.letters} MG ${w.mg}`).join(', ');
    const shot = gameEvents[i];
    h += `<h3>Event ${i} · ${e.action === 'freespin' ? 'free spin ' + i : esc(e.action)}${diff.size ? ' · <span class="ko">differs</span>' : ''}</h3><div class="pair">`
      + `<div><b>Game screen</b>${shot ? `<a href="${esc(shot)}" target="_blank" class="crop"><img src="${esc(shot)}"></a>` : '<p class="muted">no screenshot for this event</p>'}</div>`
      + `<div><b>Server (Veyron)</b>${grid(e.symbols, width, vWin)}<small>${esc(pays || 'no win')}</small></div>`
      + `<div><b>Portugal</b>${pe ? grid(pe.symbols, width, pWin, diff) : '<p class="ko">missing</p>'}<small>MV ${pe?.mv ?? '?'} · ${esc(pwins || 'no win')}${pe?.jp ? ' · JP ' + pe.jp : ''}</small><code class="seg">${esc(raw[i] ?? '')}</code></div></div>`;
  });

  // PlayCheck online vs local
  if (onlineF && localF) {
    h += `<h2>PlayCheck reel tables: online vs local render</h2><p>Paired in page order. Red = cell differs. <span class="lg" style="outline:2px solid #f9a825;background:#fff8e1">Yellow</span> = header label text differs only (warning, not part of the verdict).</p>`;
    const n = Math.max(onlineF.grids.length, localF.grids.length, onlineF.layouts?.length ?? 0, localF.layouts?.length ?? 0);
    const cells = (g, other) => `<table class="g"><tr>${(g ?? []).map((c, k) => { const d = (other ?? [])[k] !== c ? 'diff' : ''; const m = /^sym_?(\d+)/.exec(c); return m ? img(+m[1], d).replace(symbolImage(+m[1]), `${c}.png`) : `<td class="${d}">${esc(c)}</td>`; }).join('')}</tr></table>`;
    // laid out like the PlayCheck page itself: header rows (G-R-A-N-D, REEL 1..5) on top, one column per reel, amount under the symbol
    const layout = (L, other) => {
      const firstSym = L.findIndex((row) => row.some((c) => c.sym));
      return '<table class="g pc">' + L.map((row, ri) => '<tr>' + row.map((c, ci) => {
        const o = other?.[ri]?.[ci];
        const hd = !c.sym && (firstSym < 0 || ri < firstSym);
        // header labels are compared like the verdict does: a label-only difference (e.g. "Reel 1" vs "REEL 1") is a warning (yellow), not red
        const same = o && o.sym === c.sym && o.text === c.text, labelOnly = hd && o && !o.sym && o.text.toLowerCase() === c.text.toLowerCase();
        const cls = [same ? '' : labelOnly ? 'hdw' : 'diff', hd ? 'hd' : ''].join(' ');
        const m = /^sym_?(\d+)/.exec(c.sym), label = m ? `${m[1]}·${ID2L[+m[1]] ?? '?'}` : c.sym;
        const pic = c.sym ? `<img src="${imgRel}/${esc(c.sym)}.png" title="${esc(c.sym)}${m ? ` (${ID2L[+m[1]] ?? '?'})` : ''}" onerror="this.replaceWith('${esc(c.sym)}')">` : '';
        return `<td class="${cls}"${c.span > 1 ? ` colspan="${c.span}"` : ''}>${pic}${c.text ? `<div>${esc(c.text)}</div>` : c.sym ? `<div class="muted">${esc(label)}</div>` : ''}</td>`;
      }).join('') + '</tr>').join('') + '</table>';
    };
    const show = (F, O, k) => (F.layouts ? (F.layouts[k] ? layout(F.layouts[k], O.layouts?.[k]) : '<p class="ko">missing</p>') : cells(F.grids[k], O.grids[k]));
    for (let k = 0; k < n; k++) h += `<h3>Table ${k + 1}</h3><div class="pair"><div><b>online</b>${show(onlineF, localF, k)}</div><div><b>local</b>${show(localF, onlineF, k)}</div></div>`;
  }

  // Portugal string
  const a = onlinePortugal ?? '', b = local.portugal ?? '';
  let p = 0; while (p < a.length && a[p] === b[p]) p++;
  const mark = (s) => (p < s.length ? esc(s.slice(0, p)) + '<mark>' + esc(s.slice(p)) + '</mark>' : esc(s));
  h += `<h2>Portugal string</h2><p>${a === b ? '<span class="ok">online == local</span>' : `<span class="ko">first difference at character ${p}</span>`} · ${b.length} chars</p><b>online</b><pre>${onlinePortugal === undefined ? '(not fetched – run with --online)' : mark(a)}</pre><b>local plugin</b><pre>${mark(b)}</pre>`;

  if (shots.length) h += `<h2>Screenshots</h2><div class="shots">${shots.map((s) => `<figure><figcaption>${esc(s.caption)}</figcaption><a href="${esc(s.src)}" target="_blank"><img class="shot" src="${esc(s.src)}"></a></figure>`).join('')}</div>`;
  fs.writeFileSync(path.join(OUT, file), h);
  return file;
}
