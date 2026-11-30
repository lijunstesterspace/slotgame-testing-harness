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
    const spin = arr(g.Spin)[0] ?? {};
    return { action: e.game_action, anvil: a, group: g, groups, spin, symbols: arr(spin.symbols).map(Number), pays: arr(spin.Pay), wager: e.wager, payout: e.payout };
  });
  const base = evs[0];
  const bgd = base?.groups[0]?.Logic?.BaseGameData ?? {};
  const wager = meta.Wagered ?? base?.anvil.Financial.totalWager;
  const payout = meta.PayOut ?? evs.reduce((s, e) => s + (Number(e.payout) || 0), 0);
  const level = (LEVELS.find(([, min]) => Number(bgd.spinCount) > min) ?? [0])[0];
  return { evs, base, bgd, wager: Number(wager), payout: Number(payout), level, freeSpins: evs.filter((e) => e.action === 'freespin') };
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
    out.push({ name: `PORTUGAL ev${i} grid == Veyron symbols`, ok: pe.symbols.join() === e.symbols.join(), detail: `${pe.letters.map((r) => r.join('')).join('/')} vs ${e.symbols.map((x) => ID2L[x] ?? x).join('')}`, warn: e.symbols.includes(30) });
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
  const missing = localF.amounts.filter((a) => !onlineF.amounts.includes(a));
  out.push({ name: 'PLAYCHECK amounts (local ⊆ online)', ok: missing.length === 0, detail: missing.length ? `missing online: ${missing.join(', ')}` : `${localF.amounts.length} amounts` });
  out.push({ name: 'PLAYCHECK images online == local', ok: onlineF.images.join() === localF.images.join(), detail: `local ${localF.images.length}, online ${onlineF.images.length}`, warn: true });
  return out;
}

// runs in the browser (page.evaluate) or on a DOM
export function extractPlayCheckFeatures() {
  const symRe = /\/(sym_?[\d_]+)\.png/;
  const cell = (td) => ('/' + (td.querySelector('img')?.getAttribute('src') ?? '')).match(symRe)?.[1] ?? (td.innerText.trim() || '-');
  // game100: reel tables have a "REEL 1" header row; other games: any table with symbol images (all rows)
  let tables = [...document.querySelectorAll('table')].filter((t) => /REEL\s*1/i.test(t.innerText));
  const headed = tables.length > 0;
  if (!headed) tables = [...document.querySelectorAll('table')].filter((t) => [...t.querySelectorAll('img')].some((i) => symRe.test('/' + (i.getAttribute('src') ?? ''))));
  const grids = tables.map((t) => [...t.querySelectorAll('tr')].slice(headed ? 1 : 0).flatMap((tr) => [...tr.querySelectorAll('td')].map(cell)));
  // textContent, not innerText: online PlayCheck pages the events (1 2 3 … 16) and innerText only sees the visible one
  const body = document.body.cloneNode(true); body.querySelectorAll('script,style,noscript').forEach((e) => e.remove());
  const amounts = [...body.textContent.matchAll(/(\d[\d,]*\.\d{2})/g)].map((m) => m[1].replace(/,/g, ''));
  const images = [...document.querySelectorAll('img')].map((i) => (i.getAttribute('src') ?? '').split('/').pop()).filter((s) => /^(sym|spins_|jackpot_|coin)/.test(s));
  return { grids, amounts, images };
}
