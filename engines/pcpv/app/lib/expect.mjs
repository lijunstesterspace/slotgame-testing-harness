// Expected-result library (what testers write in the "expected" column) + checks that always run.
import { decodePortugal, ID2L } from './portugal.mjs';

const PAY_LINE = 1, PAY_COLLECT = 12, PAY_JACKPOT = 13;
const JACKPOT_X = { MINI: 15, MEGA: 100, GRAND: 10000 }; // logic_config: Value / BetMultiplier(10)
const LEVELS = [[5, 250], [4, 150], [3, 75], [2, 50], [1, 25]]; // spin.event.js getLevelName: spinCount > MinSpins
const arr = (x) => (x === undefined || x === null || x === '' ? [] : Array.isArray(x) ? x : [x]);

// Normalised view of one Veyron transaction
export function view(selected, meta = {}) {
  const evs = selected.map((e) => {
    const a = e.game_state.X.Anvil;
    const groups = arr(a.Stages.Group);
    const g = groups[a.Stages.active] ?? groups[0];
    // game104 Feature (Link&Win): no Spin – the grid is FeatureBonusStateData.Area[] (5x3 each)
    const areas = arr(g.Bonus?.FeatureBonusStateData?.Area);
    if (!arr(g.Spin).length && areas.length) return featureEvent(e, a, g, groups, areas);
    // game100: the active group's Spin (base or free spin). game104: a base event with merged wheel spins has
    // active = Wheel (no Spin) – the grid is the base game's Spin, and the wheel pays a win without positions
    const spinGroup = arr(g.Spin).length ? g : groups[0];
    const spin = arr(spinGroup.Spin)[0] ?? {};
    const pays = arr(spin.Pay);
    if (spinGroup !== g || a.WheelSpins) {
      const wheelWin = Number(a.Financial?.win ?? 0) - arr(spinGroup.Spin).flatMap((s) => arr(s.Pay)).reduce((t, p) => t + Number(p.win ?? 0), 0);
      if (wheelWin > 0) pays.push({ win: wheelWin, indexes: [], reason: `wheel ${g.Bonus?.WheelBonusStateData?.segment ?? ''}`.trim() });
    }
    return { action: e.game_action, anvil: a, group: g, groups, spin, symbols: arr(spin.symbols).map(Number), pays, wager: e.wager, payout: e.payout };
  });
  const base = evs[0];
  const bgd = base?.groups[0]?.Logic?.BaseGameData ?? {};
  const wager = meta.Wagered ?? base?.anvil.Financial.totalWager;
  const payout = meta.PayOut ?? evs.reduce((s, e) => s + (Number(e.payout) || 0), 0);
  const level = (LEVELS.find(([, min]) => Number(bgd.spinCount) > min) ?? [0])[0];
  return { evs, base, bgd, wager: Number(wager), payout: Number(payout), level, freeSpins: evs.filter((e) => e.action === 'freespin') };
}

// game104 Feature event: every Area is one 5x3 display (displays concatenated in order). Win positions as in the
// package's portugal_processor: the collapsed cells, or – on the final collect (no Area has collapsed cells) – every
// non-empty (non-99) cell; the event win belongs to the first display that has win positions.
function featureEvent(e, a, g, groups, areas) {
  const AREA = 15, EMPTY = 99;
  const isCollect = areas.every((x) => !arr(x.collapsed).length);
  const win = Number(a.Financial?.win ?? 0);
  const idx = areas.map((x) => (isCollect ? arr(x.symbols).map(Number).flatMap((s, i) => (s === EMPTY ? [] : [i])) : arr(x.collapsed).map(Number)));
  const winArea = win > 0 ? idx.findIndex((x) => x.length > 0) : -1;
  const pays = winArea >= 0 ? [{ win, indexes: idx[winArea].map((i) => i + winArea * AREA), reason: isCollect ? 'feature collect' : 'feature collapse' }] : [];
  return { action: e.game_action, anvil: a, group: g, groups, spin: {}, feature: true, displays: areas.length, symbols: areas.flatMap((x) => arr(x.symbols).map(Number)), pays, wager: e.wager, payout: e.payout };
}

const RULES = {
  NO_WIN: (v) => [v.payout === 0, `payout=${v.payout}`],
  WIN: (v) => [v.payout > 0, `payout=${v.payout}`],
  'WIN_X': (v, n) => [Math.abs(v.payout / v.wager - n) < 0.005, `payout/wager=${(v.payout / v.wager).toFixed(3)} expected ${n}`],
  'WIN_X_GE': (v, n) => [v.payout / v.wager >= n, `payout/wager=${(v.payout / v.wager).toFixed(3)}`],
  'WIN_X_LT': (v, n) => [v.payout / v.wager < n, `payout/wager=${(v.payout / v.wager).toFixed(3)}`],
  'WIN_X_GT': (v, n) => [v.payout / v.wager > n, `payout/wager=${(v.payout / v.wager).toFixed(3)}`],
  LINE_WIN: (v) => [v.evs.some((e) => e.pays.some((p) => p.type === PAY_LINE)), 'Pay type 1'],
  COLLECT_WIN: (v) => [v.base.pays.some((p) => p.type === PAY_COLLECT), 'base Pay type 12'],
  UPGRADE_BRONZE: (v) => [v.base.symbols.includes(23), `base symbols ${v.base.symbols}`],
  UPGRADE_SILVER: (v) => [v.base.symbols.includes(24), `base symbols ${v.base.symbols}`],
  UPGRADE_GOLD: (v) => [v.base.symbols.includes(25), `base symbols ${v.base.symbols}`],
  FS_TRIGGER: (v) => [v.base.anvil.Stages.next === 1, `Stages.next=${v.base.anvil.Stages.next}`],
  FS_NO_TRIGGER: (v) => [v.base.anvil.Stages.next !== 1, `Stages.next=${v.base.anvil.Stages.next}`],
  FS_TRIGGER_BRONZE: (v) => [v.base.anvil.Stages.next === 1 && v.bgd.freeSpinMode === 'Bronze', `next=${v.base.anvil.Stages.next} mode=${v.bgd.freeSpinMode}`],
  FS_TRIGGER_SILVER: (v) => [v.base.anvil.Stages.next === 1 && v.bgd.freeSpinMode === 'Silver', `next=${v.base.anvil.Stages.next} mode=${v.bgd.freeSpinMode}`],
  FS_TRIGGER_GOLD: (v) => [v.base.anvil.Stages.next === 1 && v.bgd.freeSpinMode === 'Gold', `next=${v.base.anvil.Stages.next} mode=${v.bgd.freeSpinMode}`],
  FS_PLAYED: (v, n) => [v.freeSpins.length === n, `freespin events=${v.freeSpins.length}`],
  JACKPOT_MINI: (v) => jp(v, 'MINI'), JACKPOT_MEGA: (v) => jp(v, 'MEGA'), JACKPOT_GRAND: (v) => jp(v, 'GRAND'),
  LEVEL: (v, n) => [v.level === n, `spinCount=${v.bgd.spinCount} -> level ${v.level}`],
  SPIN_COUNT: (v, n) => [Number(v.bgd.spinCount) === n, `spinCount=${v.bgd.spinCount}`],
  HAS_SYMBOL: (v, n) => [v.evs.some((e) => e.symbols.includes(n)), `symbol ${n}`],
};
function jp(v, tier) {
  const want = (JACKPOT_X[tier] * v.wager);
  const wins = v.evs.flatMap((e) => e.pays.filter((p) => p.type === PAY_JACKPOT).map((p) => Number(p.win)));
  // the game may pay several jackpots in ONE pay (e.g. Mini+Mega+Grand = 15x+100x+10000x in one jackpot win):
  // a pay counts for this tier when it is a sum of jackpot values that includes this tier
  const vals = Object.values(JACKPOT_X).map((x) => x * v.wager);
  const has = (w) => [...Array(1 << vals.length).keys()].some((m) => (m & (1 << Object.keys(JACKPOT_X).indexOf(tier))) && Math.abs(vals.reduce((s, x, i) => s + (m & (1 << i) ? x : 0), 0) - w) < 1);
  return [wins.some(has), `jackpot pays ${wins.join(',') || 'none'}, ${tier} = ${want}`];
}
export const EXPECTATION_NAMES = Object.keys(RULES);

// "Micro win:0.6" / "No win" in the cheat comment -> default expectation when the tester leaves it empty
export function expectationFromComment(comment = '') {
  if (/no\s*win/i.test(comment)) return 'NO_WIN';
  const m = comment.match(/win\s*:\s*([\d.]+)/i);
  return m ? `WIN_X=${m[1]}` : '';
}

export function evaluateExpected(v, expected) {
  return String(expected).split(/[;,]/).map((s) => s.trim()).filter(Boolean).map((item) => {
    const [name, arg] = item.split('=');
    const rule = RULES[name.toUpperCase()];
    if (!rule) return { name: `EXPECT ${item}`, ok: false, detail: `unknown expectation; known: ${EXPECTATION_NAMES.join(', ')}` };
    const [ok, detail] = rule(v, arg === undefined ? undefined : Number(arg));
    return { name: `EXPECT ${item}`, ok, detail };
  });
}

export function checkCheatHit(v, round) {
  const out = [];
  if (!round) return out;
  const seed = v.bgd.SeedContext ?? {};
  if (round.preGen) out.push({ name: 'CHEAT_HIT base PreGen', ok: +seed.Batch === +round.preGen.batch && +seed.Index === +round.preGen.index, detail: `Veyron Batch/Index ${seed.Batch}/${seed.Index}, cheat ${round.preGen.batch}/${round.preGen.index}` });
  round.freeSpins.forEach((fs, i) => {
    const fsSeed = v.freeSpins[0]?.groups[1]?.Logic?.FreeSpinsGameData?.SeedContext ?? {};
    if (fs.preGen && i === 0) out.push({ name: 'CHEAT_HIT freespin PreGen', ok: +fsSeed.Batch === +fs.preGen.batch && +fsSeed.Index === +fs.preGen.index, detail: `Veyron ${fsSeed.Batch}/${fsSeed.Index}, cheat ${fs.preGen.batch}/${fs.preGen.index}` });
  });
  if (round.token?.spinCount) out.push({ name: 'CHEAT Token spinCount', ok: Math.abs(+v.bgd.spinCount - +round.token.spinCount) <= 1, detail: `Veyron spinCount ${v.bgd.spinCount}, token ${round.token.spinCount}`, warn: true });
  return out;
}

// Portugal (online and local) vs Veyron data
export function checkPortugal(v, local, online) {
  const out = [];
  if (local.portugalError) out.push({ name: 'PORTUGAL local plugin ran', ok: false, detail: local.portugalError });
  if (online !== undefined) out.push({ name: 'PORTUGAL online == local plugin', ok: online === local.portugal, detail: online === local.portugal ? '' : `online: ${online}\nlocal:  ${local.portugal}` });
  const s = online ?? local.portugal;
  if (!s) return out;
  const d = decodePortugal(s);
  out.push({ name: 'PORTUGAL events == Veyron events', ok: d.events.length === v.evs.length, detail: `${d.events.length} vs ${v.evs.length}` });
  out.push({ name: 'PORTUGAL < 4000 chars', ok: !d.truncated, detail: `${d.length}` });
  d.events.forEach((pe, i) => {
    const e = v.evs[i];
    pe.errors.forEach((er) => out.push({ name: `PORTUGAL ev${i} format`, ok: false, detail: er }));
    if (!e) return;
    // no server grid = the tool could not read this event shape (a game adapter is missing) – not a Portugal defect
    if (!e.symbols.length) { out.push({ name: `PORTUGAL ev${i} grid == Veyron symbols`, ok: false, detail: `server grid not extracted for this event (active group "${e.group?.name ?? '?'}") – tool cannot read this event type` }); }
    else out.push({ name: `PORTUGAL ev${i} grid == Veyron symbols`, ok: pe.symbols.join() === e.symbols.join(), detail: `${pe.letters.map((r) => r.join('')).join('/')} vs ${e.symbols.map((x) => ID2L[x] ?? x).join('')}`, warn: !e.feature && e.symbols.includes(30) });
    out.push({ name: `PORTUGAL ev${i} MV == wager`, ok: pe.mv === v.wager, detail: `${pe.mv} vs ${v.wager}` });
    const pw = pe.wins.map((w) => [...w.indexes].sort((a, b) => a - b).join('-')).sort().join(' ');
    const vw = e.pays.filter((p) => Number(p.win) > 0).map((p) => arr(p.indexes).map(Number).sort((a, b) => a - b).join('-')).sort().join(' ');
    out.push({ name: `PORTUGAL ev${i} win positions == Veyron Pay`, ok: pw === vw, detail: `P[${pw}] V[${vw}]` });
  });
  const mg = d.events.reduce((s, e) => s + e.wins.reduce((a, w) => a + (w.mg ?? 0), 0), 0);
  out.push({ name: 'PORTUGAL sum(MG) == payout', ok: Math.abs(mg - v.payout) < 1, detail: `${mg} vs ${v.payout}`, warn: true });
  return out;
}

// PlayCheck online page vs locally rendered page (features extracted the same way from both)
export function checkPlayCheck(localF, onlineF) {
  const out = [];
  // nothing extracted on either side is "cannot compare", never a pass (v1.5 passed empty == empty)
  if (!localF.grids.length && !onlineF.grids.length) out.push({ name: 'PLAYCHECK reel grids extracted', ok: false, detail: 'no reel table found on the online page nor in the local render – cannot compare' });
  out.push({ name: 'PLAYCHECK reel grids online == local', ok: JSON.stringify(localF.grids) === JSON.stringify(onlineF.grids), detail: `local ${JSON.stringify(localF.grids)}\nonline ${JSON.stringify(onlineF.grids)}` });
  if (localF.headers || onlineF.headers) {
    const lh = JSON.stringify(localF.headers ?? []), oh = JSON.stringify(onlineF.headers ?? []);
    out.push({ name: 'PLAYCHECK table headers online == local', ok: lh === oh, warn: true, detail: lh === oh ? '' : `${lh.toLowerCase() === oh.toLowerCase() ? 'only upper/lower case differs (label text from the language/host)' : 'header labels differ'}\nlocal ${lh}\nonline ${oh}` });
  }
  const missing = localF.amounts.filter((a) => !onlineF.amounts.includes(a));
  out.push({ name: 'PLAYCHECK amounts (local ⊆ online)', ok: missing.length === 0, detail: missing.length ? `missing online: ${missing.join(', ')}` : `${localF.amounts.length} amounts` });
  out.push({ name: 'PLAYCHECK images online == local', ok: onlineF.images.join() === localF.images.join(), detail: `local ${localF.images.length}, online ${onlineF.images.length}`, warn: true });
  return out;
}

// runs in the browser (page.evaluate) or on a DOM
export function extractPlayCheckFeatures() {
  const symRe = /\/(sym_?[\d_]+)\.png/;
  // cell text from textContent, not innerText: innerText applies CSS – the package's own style uppercases <thead>
  // (".symbol-table thead tr { text-transform: uppercase }"), the online page does not, so the same "Reel 1" read as
  // "REEL 1" locally and "Reel 1" online and the grids differed although the HTML text is identical
  const txt = (c) => String(c.textContent ?? '').trim().replace(/\s+/g, ' ');
  const cell = (td) => ('/' + (td.querySelector('img')?.getAttribute('src') ?? '')).match(symRe)?.[1] ?? (txt(td) || '-');
  // game100: reel tables have a "REEL 1" header row; other games: any table with symbol images (all rows)
  let tables = [...document.querySelectorAll('table')].filter((t) => /REEL\s*1/i.test(t.innerText));
  const headed = tables.length > 0;
  if (!headed) tables = [...document.querySelectorAll('table')].filter((t) => [...t.querySelectorAll('img')].some((i) => symRe.test('/' + (i.getAttribute('src') ?? ''))));
  // header rows (game100 "REEL 1…", game104 "G R A N D" + "REEL 1…") are labels, not reel cells: every leading row
  // without a symbol image whose cells all carry text (no amount). They are compared separately (warning only),
  // because the label text comes from the language/host and says nothing about the outcome.
  const isHeaderRow = (tr) => !tr.querySelector('img') && tr.cells.length > 0 && [...tr.cells].every((c) => txt(c) && !/\d\.\d{2}/.test(txt(c)));
  const split = (t) => { const rows = [...t.querySelectorAll('tr')]; let k = 0; while (k < rows.length && isHeaderRow(rows[k])) k++; if (!k && headed) k = 1; return [rows.slice(0, k), rows.slice(k)]; };
  const grids = tables.map((t) => split(t)[1].flatMap((tr) => [...tr.querySelectorAll('td')].map(cell)));
  const headers = tables.map((t) => split(t)[0].flatMap((tr) => [...tr.cells].map(txt)));
  // layouts: the same tables row by row (header rows included), for the compare page only – grids above stay the verdict input
  const cellInfo = (td) => ({ sym: ('/' + (td.querySelector('img')?.getAttribute('src') ?? '')).match(symRe)?.[1] ?? '', text: txt(td), span: td.colSpan || 1 });
  const layouts = tables.map((t) => [...t.rows].map((tr) => [...tr.cells].map(cellInfo)).filter((row) => row.length));
  // textContent, not innerText: online PlayCheck pages the events (1 2 3 … 16) and innerText only sees the visible one
  const body = document.body.cloneNode(true); body.querySelectorAll('script,style,noscript').forEach((e) => e.remove());
  const amounts = [...body.textContent.matchAll(/(\d[\d,]*\.\d{2})/g)].map((m) => m[1].replace(/,/g, ''));
  const images = [...document.querySelectorAll('img')].map((i) => (i.getAttribute('src') ?? '').split('/').pop()).filter((s) => /^(sym|spins_|jackpot_|coin)/.test(s));
  return { grids, headers, layouts, amounts, images };
}
