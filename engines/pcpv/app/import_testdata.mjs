// Convert a folder of .testdata files into cases.csv rows (one row per <Spin>; Key/loginName/moduleID dropped).
//   node autotest/import_testdata.mjs "<folder with .testdata>" > autotest/cases_v96.csv
// "expected" is pre-filled only where the testdata itself says it (comment / Random / file name) – review it.
//   --out <file>  write the csv to <file> instead of stdout
//   --ndjson      machine-readable output (lib/output.mjs): one "result" with the case ids and counts
//                 (plus the csv text itself when there is no --out); a bad .testdata file exits 2 with its name
import fs from 'node:fs';
import path from 'node:path';
import { testDataToRows } from './lib/cheats.mjs';
import { createOutput, EXIT } from './lib/output.mjs';

const out = createOutput('import_testdata');
const dir = process.argv[2];
const outFile = process.argv.includes('--out') ? path.resolve(process.argv[process.argv.indexOf('--out') + 1] ?? '') : null;
if (!dir || dir.startsWith('--') || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) out.fail(`usage: import_testdata.mjs <folder with .testdata> [--out <file>] [--ndjson] (folder not found: ${dir ?? '-'})`, { code: EXIT.INPUT });
const q = (s) => (/[",\n]/.test(String(s)) ? `"${String(s).replace(/"/g, '""')}"` : String(s));
const lines = ['case_id,stage,comment,batch,index,token,random,expected,note'];
const caseIds = []; let baseRounds = 0;

function guess(file, row, isLastBaseRoundWithFs) {
  const e = [];
  const c = row.comment;
  if (/no\s*win/i.test(c)) e.push('NO_WIN');
  const m = c.match(/win\s*:\s*([\d.]+)/i); if (m) e.push(`WIN_X=${m[1]}`);
  if (/less than stake/i.test(c)) e.push('WIN_X_LT=1');
  if (/equal stake/i.test(c)) e.push('WIN_X=1');
  if (/above stake/i.test(c)) e.push('WIN_X_GT=1');
  if (/^symbol \d+ size \d/i.test(c) || /betline/i.test(c)) e.push('LINE_WIN');
  if (/collect/i.test(file) && /collect sym/i.test(c)) e.push('COLLECT_WIN');
  for (const t of ['bronze', 'silver', 'gold']) if (row.random.includes(`${t}Upgrade=1`)) e.push(`UPGRADE_${t.toUpperCase()}`);
  const fs = row.random.match(/fsDraw=(\w+)/)?.[1];
  if (fs) e.push(fs === 'none' ? 'FS_NO_TRIGGER' : `FS_TRIGGER_${fs.toUpperCase()}`);
  if (isLastBaseRoundWithFs) {
    const tiers = file.match(/(Mini|Mega|Grand)(?=.*Jackpot)/gi) ?? [];
    tiers.forEach((t) => e.push(`JACKPOT_${t.toUpperCase()}`));
  }
  return [...new Set(e)].join(';');
}

for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.testdata')).sort()) {
  const id = f.replace(/\.testdata$/, '');
  let rows;
  try { rows = testDataToRows(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (e) { out.fail(`${f}: ${e.message}`, { code: EXIT.INPUT }); }
  caseIds.push(id); baseRounds += rows.filter((r) => r.stage === 'BaseGame').length;
  rows.forEach((r, i) => {
    const hasFs = r.stage === 'BaseGame' && rows[i + 1]?.stage === 'FreeSpin';
    const exp = r.stage === 'BaseGame' ? guess(id, r, hasFs) : '';
    lines.push([id, r.stage, r.comment, r.batch, r.index, r.token, r.random, exp, exp ? 'auto-filled, review' : ''].map(q).join(','));
  });
}
const csv = '\uFEFF' + lines.join('\r\n') + '\r\n'; // BOM + CRLF so Excel opens it cleanly
if (outFile) fs.writeFileSync(outFile, csv);
else if (!out.ndjson) process.stdout.write(csv);
out.result({ cases: caseIds, rows: lines.length - 1, baseRounds, file: outFile, csv: outFile ? null : csv.slice(1) });
