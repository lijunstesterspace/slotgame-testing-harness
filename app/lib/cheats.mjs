// Cheats are written in cases.csv with the same fields as a .testdata file (one row = one <Spin>).
// The <Key moduleID loginName/> line is generated from config.json (moduleId, user) – testers never write it.
//
// Upload uses the same Axiom endpoint as the slot-core Cheattool:
//   POST   https://axiomcore-app1-gtp<N>.installprogram.eu/Upload/TestDataContent   {content, filename:"<user>_cheats.testdata"}
//   DELETE https://axiomcore-app1-gtp<N>.installprogram.eu/Manage/Content/File?filePath=c:\MGS_Testdata\<user>_cheats.testdata
//   header x-api-key = atob(veyronToken)  (read at runtime from @jftw/slot-core TestDataPlugin.js, not stored here)
import fs from 'node:fs';
import path from 'node:path';

const STAGES = ['BaseGame', 'FreeSpin'];
// "spinCount=26 bronze=48" or "spinCount=26;bronze=48" -> {spinCount:'26', bronze:'48'}
export const parseAttrs = (s = '') => Object.fromEntries(String(s).split(/[\s;]+/).filter(Boolean).map((kv) => {
  const [k, ...v] = kv.split('=');
  if (!k || !v.length) throw new Error(`bad attribute "${kv}" (expected key=value)`);
  return [k.trim(), v.join('=').trim()];
}));
const xmlAttr = (o) => Object.entries(o).map(([k, v]) => ` ${k}="${String(v).replace(/"/g, '&quot;')}"`).join('');

// rows of ONE case (same case_id, file order) -> rounds; validates the rows
export function rowsToRounds(caseId, rows) {
  const rounds = [];
  rows.forEach((r, i) => {
    const where = `${caseId} row ${i + 1}`;
    const stage = STAGES.find((s) => s.toLowerCase() === String(r.stage).trim().toLowerCase());
    if (!stage) throw new Error(`${where}: stage must be BaseGame or FreeSpin, got "${r.stage}"`);
    if (!/^\d+$/.test(r.batch) || !/^\d+$/.test(r.index)) throw new Error(`${where}: batch/index must be numbers`);
    const spin = { stage, comment: r.comment ?? '', preGen: { batch: r.batch, index: r.index }, token: parseAttrs(r.token), random: parseAttrs(r.random), expected: r.expected ?? '', note: r.note ?? '' };
    if (stage === 'FreeSpin') {
      if (!rounds.length) throw new Error(`${where}: a FreeSpin row must follow a BaseGame row`);
      if (spin.expected) throw new Error(`${where}: put "expected" on the BaseGame row of the round`);
      rounds[rounds.length - 1].freeSpins.push(spin);
    } else rounds.push({ ...spin, freeSpins: [] });
  });
  return rounds;
}

export function roundsToTestData(rounds, { moduleId, user }) {
  const spin = (s) => `    <Spin stage="${s.stage}"${s.comment ? xmlAttr({ comment: s.comment }) : ''}>\n      <PreGen${xmlAttr(s.preGen)} />\n`
    + (Object.keys(s.token).length ? `      <Token${xmlAttr(s.token)} />\n` : '')
    + (Object.keys(s.random).length ? `      <Random${xmlAttr(s.random)} />\n` : '') + '    </Spin>\n';
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Test>\n  <Key moduleID="${moduleId}" loginName="${user}" />\n  <Slot>\n`
    + rounds.flatMap((r) => [r, ...r.freeSpins]).map(spin).join('') + '  </Slot>\n</Test>\n';
}

// existing .testdata XML -> csv rows (used by import_testdata.mjs)
export function testDataToRows(xml) {
  return [...xml.matchAll(/<Spin\b([^>]*)>([\s\S]*?)<\/Spin>/g)].map(([, attrs, body]) => {
    const a = (n) => attrs.match(new RegExp(`${n}="([^"]*)"`))?.[1] ?? '';
    const tag = (t) => { const m = body.match(new RegExp(`<${t}\\b([^>]*?)/?>`)); return m ? [...m[1].matchAll(/(\w+)="([^"]*)"/g)].map(([, k, v]) => `${k}=${v}`).join(' ') : ''; };
    const pre = body.match(/<PreGen\b[^>]*batch="(\d+)"[^>]*index="(\d+)"/);
    return { stage: a('stage'), comment: a('comment').trim(), batch: pre?.[1] ?? '', index: pre?.[2] ?? '', token: tag('Token'), random: tag('Random') };
  });
}

// accepts the TestDataPlugin.js file itself (copied out of slot-core) or a slot-core folder
export function readVeyronToken(fileOrSlotCoreDir) {
  const f = fs.existsSync(fileOrSlotCoreDir) && fs.statSync(fileOrSlotCoreDir).isFile() ? fileOrSlotCoreDir : path.join(fileOrSlotCoreDir, 'dist', 'js', 'slotCore', 'plugins', 'TestDataPlugin.js');
  const m = fs.readFileSync(f, 'utf8').match(/veyronToken:\s*'([^']+)'/);
  if (!m) throw new Error(`veyronToken not found in ${f}`);
  return Buffer.from(m[1], 'base64').toString('utf8');
}

export function cheatApi({ gtp, user, apiKey, fetchImpl = fetch }) {
  const base = `https://axiomcore-app1-gtp${gtp}.installprogram.eu/`;
  const filename = `${user}_cheats.testdata`;
  const headers = { 'Content-Type': 'application/json', accept: '*/*', 'x-api-key': apiKey };
  return {
    async upload(content) {
      const r = await fetchImpl(base + 'Upload/TestDataContent', { method: 'POST', headers, body: JSON.stringify({ content, filename }) });
      if (!r.ok) throw new Error(`cheat upload ${r.status} ${await r.text()}`);
    },
    async clear() {
      const r = await fetchImpl(base + `Manage/Content/File?filePath=c:\\MGS_Testdata\\${filename}`, { method: 'DELETE', headers });
      return r.status;
    },
  };
}
