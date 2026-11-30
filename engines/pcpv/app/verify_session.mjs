// Step 3 – verify a whole exported session OFFLINE against the cases csv.
//   node autotest/verify_session.mjs fixtures/<sessionId> --cases cases_v96.csv [--from <txn>] [--online <sessionId>]
// Mapping: the n-th transaction (ascending, from --from) = the n-th BaseGame row of the csv (that is the order the
// uploaded testdata is consumed in). CHEAT_HIT proves the mapping; on a miss the report says which case the seed belongs to.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, dataDirs } from './lib/config.mjs';
import { createCore } from './lib/core.mjs';
import { readVeyron } from './lib/local.mjs';
import { checkPlayCheck, extractPlayCheckFeatures } from './lib/expect.mjs';
import { writeComparePage } from './lib/compare.mjs';
import { createOutput, EXIT } from './lib/output.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const out = createOutput('verify_session'); // --ndjson: machine-readable output (lib/output.mjs)
const cfg = loadConfig(HERE);
const args = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const DD = dataDirs(HERE);
const OUT = path.join(DD.data, 'reports', `session_${new Date().toISOString().replace(/[:.]/g, '-')}`);
const { rel, loadCases, verifyTransaction, writeReport } = createCore({ cfg, HERE, OUT });

const dir = path.resolve(process.cwd(), args[0]);
const files = [];
(function walk(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/^transaction-\d+\.json$/.test(e.name)) files.push(p); } })(dir);
const txns = files.map((f) => ({ f, txn: +f.match(/transaction-(\d+)\.json$/)[1] })).filter((t) => t.txn >= +(opt('--from') ?? 0)).sort((a, b) => a.txn - b.txn);

// ---- module pre-check: every exported transaction must come from the game in config.gameUrl
const modCount = {};
for (const t of txns) { try { t.module = +readVeyron(t.f).meta.ModuleId || undefined; } catch {} modCount[t.module ?? '?'] = (modCount[t.module ?? '?'] ?? 0) + 1; }
const wrong = txns.filter((t) => t.module && t.module !== +cfg.moduleId);
if (wrong.length) {
  out.log(`\nMODULE MISMATCH: gameUrl/config = module ${cfg.moduleId} (${cfg.gameId}), but the exported transactions are: ${Object.entries(modCount).map(([m, n]) => `${m} x${n}`).join(', ')}`);
  out.log('  -> these transactions were played on a different game build (e.g. the V94 link instead of V96), or the fixtures folder is from an old session.');
  out.log('  -> fix: open config.gameUrl (that exact link), play the uploaded rounds again in a NEW session, export that session.');
  if (wrong.length === txns.length && !args.includes('--force')) out.fail('All transactions are from another module – stopping (use --force to verify anyway).', { code: EXIT.INPUT, line: '  All transactions are from another module – stopping (use --force to verify anyway).' });
}

let rounds = opt('--cases') ? loadCases(rel(opt('--cases'))).flatMap((c) => c.rounds.map((r, i) => ({ caseId: c.id, n: i + 1, round: r }))) : [];
const bySeed = new Map(rounds.map((r) => [`${r.round.preGen.batch}/${r.round.preGen.index}`, r]));
// Alignment: the server keeps its position in the uploaded testdata (it does not restart on re-upload, and wraps at the end),
// so the first transaction may have used any round. Find the start k where the seeds of the first transactions match
// rounds k, k+1, … (wrapping) and rotate the csv rounds to that start. --no-align keeps the plain order.
const seedOf = (t) => { try { const sc = JSON.stringify(readVeyron(t.f).xml).match(/SeedContext[^>]*?Batch=\\?"(\d+)\\?"[^>]*?Index=\\?"(\d+)/); return sc ? `${sc[1]}/${sc[2]}` : undefined; } catch { return undefined; } };
if (rounds.length && !args.includes('--no-align')) {
  const seedOf0 = (t) => { try { const sc = JSON.stringify(readVeyron(t.f).xml).match(/SeedContext[^>]*?Batch=\\?"(\d+)\\?"[^>]*?Index=\\?"(\d+)/); return sc ? `${sc[1]}/${sc[2]}` : undefined; } catch { return undefined; } };
  const probe = txns.slice(0, Math.min(6, txns.length)).map(seedOf);
  const key = (r) => `${r.round.preGen.batch}/${r.round.preGen.index}`;
  let start = -1;
  for (let k = 0; k < rounds.length && start < 0; k++) if (probe.every((s, j) => !s || s === key(rounds[(k + j) % rounds.length]))) start = k;
  if (start > 0) {
    out.log(`ALIGN: the first transaction used round ${start + 1} of the csv (${rounds[start].caseId} round ${rounds[start].n}) – the server continued from an earlier upload; mapping from there`);
    rounds = [...rounds.slice(start), ...rounds.slice(0, start)];
  } else if (start < 0) out.log('ALIGN: could not match the first transactions to the csv – keeping csv order (CHEAT_HIT will show the mismatch)');
}
// Sequential mapping by seed: the next csv round is expected; a seed a few rounds ahead means rounds were skipped (missing);
// a seed that is not ahead at all is an extra spin (e.g. the server restarted the testdata) and is checked against the round
// that owns that seed, but does not count as coverage.
const keyOf = (r) => `${r.round.preGen.batch}/${r.round.preGen.index}`;
const mapping = []; const missing = []; let pos = 0;
if (rounds.length && !args.includes('--no-align')) {
  for (const t of txns) {
    const s = seedOf(t);
    if (pos < rounds.length && s === keyOf(rounds[pos])) { mapping.push({ m: rounds[pos] }); pos++; continue; }
    let j = -1; for (let k = pos + 1; k < Math.min(rounds.length, pos + 11); k++) if (keyOf(rounds[k]) === s) { j = k; break; }
    if (j >= 0) { missing.push(...rounds.slice(pos, j)); mapping.push({ m: rounds[j] }); pos = j + 1; continue; }
    const owner = rounds.find((r) => keyOf(r) === s);
    mapping.push({ m: owner, extra: true });
  }
  missing.push(...rounds.slice(pos));
  const ex = mapping.filter((x) => x.extra).length;
  if (ex || missing.length) out.log(`MAPPING: ${mapping.length - ex} rounds covered · ${ex} extra spin(s) · ${missing.length} round(s) not played`);
} else txns.forEach((t, i) => mapping.push({ m: rounds[i] }));
if (rounds.length && rounds.length !== txns.length) out.log(`NOTE: ${txns.length} transactions vs ${rounds.length} csv rounds – mapping the first ${Math.min(txns.length, rounds.length)}`);

let online;
// The online browser is shared by every transaction. If it closes (crash on a huge screenshot, window closed by hand, …)
// every later transaction used to fail with "Target page, context or browser has been closed" – openOnline() relaunches it.
async function openOnline() {
  const { chromium } = await import('playwright');
  const ctx = await chromium.launchPersistentContext(DD.profile, { headless: false, bypassCSP: true });
  const o = { ctx, page: ctx.pages()[0] ?? (await ctx.newPage()), sid: opt('--online'), closed: false };
  ctx.on('close', () => { o.closed = true; });
  // PlayCheck login: the same deeplink the PlayCheck CLI docs use (username/password taken from config.gameUrl)
  { const gu = new URL(cfg.gameUrl); await o.page.goto(`${cfg.playcheckHost}/PlayCheckV3/Default.asp?serverid=${gu.searchParams.get('productId') ?? 5007}&username=${encodeURIComponent(gu.searchParams.get('username'))}&password=${encodeURIComponent(gu.searchParams.get('password'))}&ul=en`); await o.page.waitForLoadState('networkidle').catch(() => {}); }
  return o;
}
async function ensureOnline() {
  if (online && !online.closed && !online.page.isClosed()) return;
  if (online) { out.log('  online browser was closed – relaunching', 'warn'); await online.ctx.close().catch(() => {}); }
  online = await openOnline();
}
const isClosedError = (e) => /has been closed|Target crashed|browser has disconnected/i.test(e?.message ?? '');
// Screenshots are evidence only: a failed screenshot is a warning, never an ERROR for the transaction.
// Very tall pages (game104 Link&Win local render: 28 events x 2 displays) are cut into parts – one huge full-page
// capture can take the browser down.
const SHOT_MAX_H = cfg.screenshotMaxHeight ?? 8000;
async function takeShot(page, base, caption, r, shots) {
  try {
    const h = await page.evaluate(() => Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0));
    if (h <= SHOT_MAX_H) { await page.screenshot({ path: path.join(OUT, `${base}.png`), fullPage: true, timeout: 60000 }); shots.push({ src: `${base}.png`, caption }); return; }
    const w = await page.evaluate(() => document.documentElement.scrollWidth);
    const n = Math.ceil(h / SHOT_MAX_H);
    for (let k = 0; k < n; k++) {
      const f = k === 0 ? `${base}.png` : `${base}_part${k + 1}.png`;
      await page.screenshot({ path: path.join(OUT, f), fullPage: true, timeout: 60000, clip: { x: 0, y: k * SHOT_MAX_H, width: w, height: Math.min(SHOT_MAX_H, h - k * SHOT_MAX_H) } });
      shots.push({ src: f, caption: `${caption} · part ${k + 1}/${n}` });
    }
  } catch (e) {
    r.checks?.push({ name: `SCREENSHOT ${base}`, ok: false, warn: true, detail: `not saved: ${e.message.split('\n')[0]}` });
    if (isClosedError(e)) throw e;
  }
}
if (opt('--online')) online = await openOnline();

// game screenshots / video recorded by play.mjs, indexed by transaction number
const playShots = new Map();
for (const d of fs.existsSync(path.join(DD.data, 'reports')) ? fs.readdirSync(path.join(DD.data, 'reports')).filter((x) => x.startsWith('play_')).sort() : []) {
  try { for (const g of JSON.parse(fs.readFileSync(path.join(DD.data, 'reports', d, 'rounds.json'), 'utf8'))) if (g.txn) {
    const list = playShots.get(+g.txn) ?? []; const png = path.join(DD.data, 'reports', d, `${g.label}.png`);
    if (fs.existsSync(png)) list.push({ src: path.relative(OUT, png).replace(/\\/g, '/'), caption: `game · ${d} · ${g.label}` });
    if (g.eventShots?.length) list.events = [...(list.events ?? []), ...g.eventShots.map((f) => path.relative(OUT, path.join(DD.data, 'reports', d, f)).replace(/\\/g, '/'))]; // a round resumed in a later run continues its event numbering
    if (g.video) list.video = `${path.relative(OUT, path.join(DD.data, 'reports', d, g.video)).replace(/\\/g, '/')}#t=${Math.max(0, Math.floor(g.videoAt ?? 0))}`;
    playShots.set(+g.txn, list); } } catch {}
}
const imgRel = path.relative(OUT, path.join(rel(cfg.playcheckPackage), 'images')).replace(/\\/g, '/');
const review = [];
const results = [];
for (let i = 0, retried = false; i < txns.length; i++) {
  const t = txns[i];
  const { m, extra } = mapping[i] ?? {};
  const r = { id: m ? m.caseId : `txn ${t.txn}`, round: m?.n ?? '', txn: t.txn, comment: m?.round.comment, shots: [], note: extra ? 'Extra spin – this seed was already played earlier in the run (the server restarted the testdata); not counted as coverage.' : '' };
  try {
    let onlinePortugal;
    if (online) {
      await ensureOnline();
      const res = await online.ctx.request.get(`${cfg.playcheckHost}/PlaycheckV3/GameReport/GetReportAsync?sessionId=${online.sid}&transNumber=${t.txn}&moduleId=${cfg.moduleId}&clientId=${cfg.clientId}`);
      try { onlinePortugal = JSON.parse(await res.text()).Data; } catch { onlinePortugal = undefined; r.onlineMissing = `GetReportAsync HTTP ${res.status()} (no JSON)`; }
    }
    const res = verifyTransaction({ veyronFile: t.f, round: m?.round, expected: m?.round.expected, onlinePortugal });
    r.checks = res.checks; r.expectedUsed = res.expectedUsed;
    { const sc = res.v.bgd.SeedContext ?? {}; r.facts = { seed: sc.Batch !== undefined ? `${sc.Batch}/${sc.Index}` : '', win: res.v.payout / 100, wager: res.v.wager / 100, events: res.v.evs.length, freeSpins: res.v.freeSpins.length }; }
    const hit = r.checks.find((c) => c.name === 'CHEAT_HIT base PreGen');
    if (hit && !hit.ok) {
      const seed = res.v.bgd.SeedContext ?? {};
      const owner = bySeed.get(`${seed.Batch}/${seed.Index}`);
      r.checks.push({ name: 'MAPPING', ok: false, detail: owner ? `this transaction's seed belongs to ${owner.caseId} round ${owner.n} – order shifted (extra/missing spin?)` : 'seed not in csv – spin without cheat?' });
    }
    if (res.meta.ModuleId && +res.meta.ModuleId !== +cfg.moduleId) r.checks.push({ name: 'MODULE', ok: false, detail: `transaction module ${res.meta.ModuleId}, but gameUrl/config is ${cfg.moduleId} (${cfg.gameId}) – this round was played on another game build; replay it with config.gameUrl` });
    r.localFile = `txn${t.txn}_local.html`;
    fs.writeFileSync(path.join(OUT, r.localFile), res.localHtml);
    let onlineF, localF;
    const shots = [...(playShots.get(t.txn) ?? [])];
    const portugalUrl = online && `${cfg.playcheckHost}/PlaycheckV3/GameReport/GetReportAsync?sessionId=${online.sid}&transNumber=${t.txn}&moduleId=${cfg.moduleId}&clientId=${cfg.clientId}`;
    if (online) {
      r.playcheckUrl = `${cfg.playcheckHost}/PlaycheckV3/Home/GameDetail?sessionId=${online.sid}&transactionId=${t.txn}`;
      await online.page.goto(r.playcheckUrl); await online.page.waitForLoadState('networkidle');
      onlineF = await online.page.evaluate(extractPlayCheckFeatures);
      if (/this game is not supported/i.test(await online.page.locator('body').innerText().catch(() => ''))) r.onlineMissing = (r.onlineMissing ? r.onlineMissing + '; ' : '') + 'PlayCheck: "Sorry, this game is not supported"';
      // screenshot every event page of the online PlayCheck (free spins are paged: 1 2 3 … Next)
      for (let pg = 1; pg <= Math.max(1, res.v.evs.length); pg++) {
        if (pg > 1) { // PlayCheck pager: <div id="pagebutton_N" onclick="paging.switchPage(N-1)">, <div id="nextButton">
          const btn = online.page.locator(`#pagebutton_${pg}`);
          if (await btn.count()) await btn.click({ force: true }).catch(() => {});
          else if (await online.page.locator('#nextButton').isVisible().catch(() => false)) await online.page.locator('#nextButton').click();
          else break;
          await online.page.waitForTimeout(600);
        }
        await takeShot(online.page, `txn${t.txn}_online_p${pg}`, `online PlayCheck · event page ${pg}`, r, shots);
      }
      await online.page.goto(new URL('file:///' + path.join(OUT, r.localFile).replace(/\\/g, '/')).href); await online.page.waitForLoadState('load');
      await online.page.waitForTimeout(300);
      localF = await online.page.evaluate(extractPlayCheckFeatures);
      await takeShot(online.page, `txn${t.txn}_local`, 'local PlayCheck render (all events)', r, shots);
      if (r.onlineMissing) r.checks.push({ name: 'ONLINE PlayCheck / Portugal plugin available', ok: false, detail: `${r.onlineMissing} – the PlayCheck package for module ${cfg.moduleId} is not installed on GTP${cfg.gtp}. Local render and Portugal checks against Veyron still ran.` });
      else r.checks.push(...checkPlayCheck(localF, onlineF));
    }
    { const ps = playShots.get(t.txn) ?? {}; r.gameShots = ps.events ?? []; r.video = ps.video; }
    r.compareFile = writeComparePage({ OUT, file: `txn${t.txn}_compare.html`, r, v: res.v, local: res.local, onlinePortugal, onlineF, localF, imgRel, shots, gameEvents: (playShots.get(t.txn) ?? {}).events ?? [],
      links: [ // online PlayCheck / GetReportAsync need a PlayCheck login and Veyron JSON is raw data – not linked for testers
        { text: 'local PlayCheck render', href: r.localFile }, { text: 'game video at this round', href: shots.video ?? (playShots.get(t.txn) ?? {}).video }] });
  } catch (e) {
    // browser closed in the middle of this transaction: relaunch and run this transaction once more
    if (online && isClosedError(e) && !retried) { out.log(`${t.txn}: ${e.message.split('\n')[0]} – relaunching the browser and retrying`, 'warn'); online.closed = true; retried = true; i--; continue; }
    if (online && isClosedError(e)) online.closed = true;
    r.error = e.message.split('\n')[0];
  }
  retried = false;
  results.push(r);
  review.push(r);
  const bad = (r.checks ?? []).filter((c) => !c.ok && !c.warn);
  out.round({ txn: t.txn, caseId: m ? m.caseId : null, round: m?.n ?? null, status: r.error ? 'ERROR' : bad.length ? 'FAIL' : 'PASS', failed: bad.map((c) => c.name), warnings: (r.checks ?? []).filter((c) => !c.ok && c.warn).map((c) => c.name), error: r.error ?? null, extra: !!extra, facts: r.facts ?? null, compare: r.compareFile ? path.join(OUT, r.compareFile) : null },
    `${t.txn} ${r.id} r${r.round}: ${r.error ? 'ERROR ' + r.error : bad.length ? 'FAIL ' + bad.map((c) => c.name).join('; ') : 'PASS'}`);
}
for (const mm of missing) { results.push({ id: mm.caseId, round: mm.n, comment: mm.round.comment, expectedUsed: mm.round.expected, error: 'Not played – no transaction used this round’s seed.' }); out.round({ txn: null, caseId: mm.caseId, round: mm.n, status: 'NOT_PLAYED', failed: [], warnings: [], error: 'Not played', extra: false, facts: null, compare: null }, `- ${mm.caseId} r${mm.n}: NOT PLAYED`); }
writeReport(results);
// review sheet for the tester: one row per transaction, verdict filled by hand
const st = (r) => (r.error ? 'ERROR' : (r.checks ?? []).some((c) => !c.ok && !c.warn) ? 'FAIL' : 'PASS');
const q = (x) => `"${String(x ?? '').replace(/"/g, '""')}"`;
fs.writeFileSync(path.join(OUT, 'review.csv'), '\uFEFFtxn,case,round,comment,expected,auto_result,must_review,compare_page,reviewer_verdict (OK/NOK),reviewer,note\n'
  + review.map((r) => [r.txn, r.id, r.round, r.comment, r.expectedUsed, st(r), st(r) !== 'PASS' || /FS_|JACKPOT|UPGRADE|COLLECT/.test(r.expectedUsed ?? '') ? 'yes' : 'sample', r.compareFile, '', '', ''].map(q).join(',')).join('\n') + '\n');
out.report('review-csv', path.join(OUT, 'review.csv'), `Review sheet: ${path.join(OUT, 'review.csv')}`);
if (online) await online.ctx.close().catch(() => {});
{ // totals over every report row (the tool shows these): not-played rounds count as FAIL
  const bad = (r) => r.error || (r.checks ?? []).some((c) => !c.ok && !c.warn);
  const totals = { pass: results.filter((r) => !bad(r)).length, fail: results.filter(bad).length, notPlayed: missing.length, extra: mapping.filter((x) => x.extra).length };
  out.result({ ...totals, transactions: txns.length, out: OUT, report: path.join(OUT, 'index.html'), review: path.join(OUT, 'review.csv') }, 'RESULT ' + JSON.stringify(totals));
}
out.report('session', path.join(OUT, 'index.html'), `Report: ${path.join(OUT, 'index.html')}`);
