// Step 2 – download the Veyron data of every transaction in a PlayCheck login session (the download button per row).
//   node autotest/export_session.mjs <sessionId> [--from <txn>] [--to <txn>] [--out fixtures]
// Uses the same browser profile as run.mjs, so the PlayCheck login is remembered.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig, dataDirs } from './lib/config.mjs';
import { createOutput, EXIT } from './lib/output.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const out = createOutput('export_session'); // --ndjson: machine-readable output (lib/output.mjs)
const cfg = loadConfig(HERE);
const args = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const sid = args[0];
if (!sid) out.fail('usage: export_session.mjs <sessionId> [--from txn] [--to txn] [--out fixtures] [--ndjson]', { code: EXIT.INPUT });
const from = +(opt('--from') ?? 0), to = +(opt('--to') ?? Infinity);
const outDir = path.resolve(dataDirs(HERE).data, opt('--out') ?? 'fixtures', String(sid));
const rawDir = path.join(outDir, 'raw');
fs.mkdirSync(rawDir, { recursive: true });

const { chromium } = await import('playwright');
const ctx = await chromium.launchPersistentContext(dataDirs(HERE).profile, { headless: false, acceptDownloads: true, bypassCSP: true });
const page = ctx.pages()[0] ?? (await ctx.newPage());
// PlayCheck login: the same deeplink the PlayCheck CLI docs use (username/password taken from config.gameUrl)
{ const gu = new URL(cfg.gameUrl); await page.goto(`${cfg.playcheckHost}/PlayCheckV3/Default.asp?serverid=${gu.searchParams.get('productId') ?? 5007}&username=${encodeURIComponent(gu.searchParams.get('username'))}&password=${encodeURIComponent(gu.searchParams.get('password'))}&ul=en`); await page.waitForLoadState('networkidle').catch(() => {}); }
const listUrl = `${cfg.playcheckHost}/PlaycheckV3/Home/ListGames/${sid}`;
await page.goto(listUrl);
out.log('If PlayCheck asks for a login, log in in the browser window (waiting up to 5 min)…');
await page.waitForFunction(() => /TRANSACTION/i.test(document.body.innerText) && document.querySelectorAll('table tbody tr').length > 0, null, { timeout: 300000 });
if (!page.url().includes('ListGames')) await page.goto(listUrl);

// show all rows if the table has a DataTables length selector
const lengthSel = await page.$('select[name$="_length"]');
if (lengthSel) {
  const values = await lengthSel.$$eval('option', (o) => o.map((x) => x.value));
  await lengthSel.selectOption(values.includes('-1') ? '-1' : values[values.length - 1]);
  await page.waitForTimeout(800);
}
// show every row on one page when DataTables is available (the 100-row maximum hides the rest otherwise)
await page.evaluate(() => { try { window.jQuery('#dataTable').DataTable().page.len(-1).draw(); } catch {} });
await page.waitForTimeout(800);

function extract(file) {
  const head = fs.readFileSync(file).subarray(0, 2).toString('latin1');
  if (head === 'PK') { execFileSync('tar', ['-xf', file, '-C', outDir]); return 'zip'; }
  return 'other';
}

const list = [];
const status = {}; // txn -> exists | ok | no-button | unknown-layout
for (let pageNo = 1; ; pageNo++) {
  const rows = await page.$$('table tbody tr');
  for (const row of rows) {
    const cells = await row.$$eval('td', (tds) => tds.map((td) => td.innerText.trim()));
    const ti = cells.findIndex((c) => /^\d+$/.test(c));
    if (ti < 0) continue;
    const txn = +cells[ti];
    if (txn < from || txn > to) continue;
    const info = { txn, time: cells[ti + 1], description: cells[ti + 2], wagered: cells[ti + 3], payout: cells[ti + 4] };
    list.push(info);
    const target = path.join(outDir, 'transactions', `veyron-${txn}`, `transaction-${txn}.json`);
    if (fs.existsSync(target)) { status[txn] = 'exists'; out.log(`${txn}: already there`); continue; }
    const btn = await row.$('td:first-child a, td:first-child button, a, button'); // first icon in the row = download
    if (!btn) { status[txn] = 'no-button'; out.log(`${txn}: no download button`, 'warn'); continue; }
    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 60000 }), btn.click()]);
    const raw = path.join(rawDir, `${txn}_${dl.suggestedFilename()}`);
    await dl.saveAs(raw);
    const kind = extract(raw);
    if (!fs.existsSync(target)) {
      // not the expected zip layout: if it is JSON with EventData, store it in the standard place
      const txt = fs.readFileSync(raw, 'utf8');
      if (kind !== 'zip' && txt.includes('RecordedGames')) { fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, txt); }
    }
    status[txn] = fs.existsSync(target) ? 'ok' : 'unknown-layout';
    out.log(`${txn}: ${fs.existsSync(target) ? 'ok' : 'downloaded, but layout unknown – see ' + raw}`, status[txn] === 'ok' ? 'info' : 'warn');
  }
  // PlayCheck uses DataTables "numbers" paging (1 2 3 … 13, no Next button): go to the page after the current one
  const next = (await page.$('.paginate_button.next:not(.disabled), a[rel="next"]')) ?? (await page.$('.paginate_button.current ~ a.paginate_button'));
  if (!next) break;
  await next.click();
  await page.waitForTimeout(800);
}
fs.writeFileSync(path.join(outDir, 'list.csv'), 'txn,time,wagered,payout\n' + list.map((r) => [r.txn, r.time, r.wagered, r.payout].map((x) => `"${x ?? ''}"`).join(',')).join('\n'));
const missingTxns = list.filter((r) => !fs.existsSync(path.join(outDir, 'transactions', `veyron-${r.txn}`, `transaction-${r.txn}.json`))).map((r) => r.txn);
out.result({ sessionId: String(sid), dir: outDir, from, to: Number.isFinite(to) ? to : null, transactions: list.length, missing: missingTxns, status }, `\n${list.length} transactions -> ${outDir}`);
await ctx.close();
