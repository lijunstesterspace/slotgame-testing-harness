// Download the newest PlayCheck build package of a game from gametechnology.io and unzip it.
//   node app/fetch_package.mjs --url <Regulatory assets page URL> --out <packages folder> [--release <id>] [--force]
// The page is opened in the tool's own browser profile (data\profile-gametechnology). The first time, the tester signs in
// (GamesGlobalOkta) in that window; later runs reuse the login. The build list is the one the page itself loads
// (api/v1/artifacts/games/<gameId>?type=playCheckBuild); "top" = newest build that is not archived and has a release id
// (same order as the "PlayCheck build artifacts" table). The zip comes from the same endpoint as the download button
// in "Edit build" (api/v1/playcheck/api/package/release/<releaseId>), requested inside the page with the page's own login.
// Output: <out>\GTP-PlayCheck-Package_<releaseId>.zip and <out>\GTP-PlayCheck-Package_<releaseId>\ (+ gametechnology.json)
// Last stdout line: PACKAGE {"dir": <folder with playreview.manifest.json>, "releaseId", "label", ...}
// --ndjson: the same as a "result" event (lib/output.mjs); errors exit 1, bad arguments / URL exit 2.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createOutput, EXIT } from './lib/output.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = createOutput('fetch_package');
const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, all) => (x.startsWith('--') ? [...a, [x.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]] : a), []));
const fail = (msg, code = EXIT.ERROR) => out.fail(msg, { code, line: `ERROR ${msg}` });
if (!args.url || !args.out) fail('usage: node app/fetch_package.mjs --url <Regulatory assets URL> --out <folder> [--release <id>] [--force] [--ndjson]', EXIT.INPUT);

let pageUrl; try { pageUrl = new URL(args.url); } catch { fail(`Not a URL: ${args.url}`, EXIT.INPUT); }
if (!/(^|\.)gametechnology\.io$/i.test(pageUrl.hostname)) fail('The URL must be a gametechnology.io page (…/games/<id>-<name>/projects/<id>/dev/regulatoryAssets)', EXIT.INPUT);
const gameId = pageUrl.pathname.match(/\/games\/(\d+)/)?.[1];
if (!gameId) fail('Cannot read the game id from the URL (expected …/games/4905-hyperhowlpowercombo/…)', EXIT.INPUT);
const OUT = path.resolve(args.out); fs.mkdirSync(OUT, { recursive: true });
const PROFILE = process.env.GT_PROFILE ?? path.join(ROOT, 'data', 'profile-gametechnology');
const LOGIN_WAIT_MS = 5 * 60 * 1000;
const API = 'https://www.gametechnology.io/api/v1';

const { chromium } = await import('playwright');
const ctx = await chromium.launchPersistentContext(PROFILE, { headless: false, viewport: { width: 1400, height: 900 } });
const page = ctx.pages()[0] ?? (await ctx.newPage());
try {
  // the page loads the build list itself; keep that answer
  let builds = null;
  page.on('response', async (r) => { if (r.ok() && /\/api\/v1\/artifacts\/games\/\d+\?type=playCheckBuild/.test(r.url())) { try { builds = await r.json(); } catch {} } });
  out.log(`Opening ${pageUrl.href}`);
  await page.goto(pageUrl.href, { waitUntil: 'domcontentloaded', timeout: 120000 });

  const t0 = Date.now(); let told = false;
  while (!builds) {
    if (Date.now() - t0 > LOGIN_WAIT_MS) fail('Not signed in to gametechnology.io after 5 minutes – run again and sign in (GamesGlobalOkta) in the browser window');
    if (!told && !/^www\.gametechnology\.io$|^gametechnology\.io$/i.test(new URL(page.url()).hostname)) {
      out.log('Sign in to gametechnology.io in the browser window that opened (click GamesGlobalOkta). Only needed the first time – the tool keeps the login.');
      told = true;
    }
    await page.waitForTimeout(1000);
  }
  if (told) out.log('Signed in.');

  const list = builds.filter((b) => !b.archived).map((b) => ({
    artifactId: b.id, label: b.label, created: b.dateCreated, pinned: b.isPinned,
    releaseId: b.attributeData?.find((a) => a.name === 'playCheckReleaseId')?.value,
    portugal: b.attributeData?.find((a) => a.name === 'hasPortugalReportingTool')?.value === 'true',
    createdBy: b.attributeData?.find((a) => a.name === 'playCheckBuildSubmissionType')?.user?.name,
    buildOk: b.buildPipelineStatusId === 1,
    modules: (b.payoutVariants ?? []).map((v) => `${v.payoutShortName ?? '?'}=${v.moduleId}`),
  })).filter((b) => b.releaseId).sort((a, b) => (a.created < b.created ? 1 : -1));
  if (!list.length) fail(`No PlayCheck build with a release id on this page (game ${gameId})`);
  out.log(`PlayCheck builds: ${list.slice(0, 5).map((b) => `${b.label} (${b.releaseId})`).join(', ')}${list.length > 5 ? ', …' : ''}`);
  const pick = args.release ? list.find((b) => String(b.releaseId) === String(args.release)) : list[0];
  if (!pick) fail(`Release ${args.release} not found in the build list`);
  if (!pick.buildOk) out.log(`WARNING: the build pipeline of ${pick.label} did not finish with Success`, 'warn');
  out.log(`Selected: ${pick.label} · release ${pick.releaseId} · created ${pick.created}${pick.createdBy ? ' by ' + pick.createdBy : ''} · Portugal tool ${pick.portugal ? 'yes' : 'no'} · ${pick.modules.join(' ')}`);

  const name = `GTP-PlayCheck-Package_${pick.releaseId}`;
  const zip = path.join(OUT, `${name}.zip`), dir = path.join(OUT, name);
  const findRoot = (d) => { // folder that holds playreview.manifest.json (the zip may wrap it in one folder)
    if (!fs.existsSync(d)) return null;
    if (fs.existsSync(path.join(d, 'playreview.manifest.json'))) return d;
    for (const f of fs.readdirSync(d)) { const p = path.join(d, f); if (fs.statSync(p).isDirectory() && fs.existsSync(path.join(p, 'playreview.manifest.json'))) return p; }
    return null;
  };
  let root = findRoot(dir);
  if (root && !args.force) out.log(`Already downloaded: ${root} (use --force to download again)`);
  else {
    out.log(`Downloading ${name}.zip …`);
    const got = await page.evaluate(async ({ url }) => {
      const key = Object.keys(localStorage).find((k) => k.startsWith('CognitoIdentityServiceProvider.') && k.endsWith('.accessToken'));
      const r = await fetch(url, { headers: key ? { Authorization: `Bearer ${localStorage.getItem(key)}` } : {} });
      if (!r.ok) return { status: r.status };
      const buf = new Uint8Array(await r.arrayBuffer()); let s = '';
      for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
      return { status: r.status, type: r.headers.get('content-type'), b64: btoa(s) };
    }, { url: `${API}/playcheck/api/package/release/${pick.releaseId}` });
    if (got.status === 401 || got.status === 403) fail(`gametechnology.io refused the download (HTTP ${got.status}) – sign in again in the browser window, or check that your account can open this game`);
    if (got.status !== 200 || !got.b64) fail(`Download failed (HTTP ${got.status})`);
    const bytes = Buffer.from(got.b64, 'base64');
    if (bytes.readUInt32LE(0) !== 0x04034b50) fail(`The download is not a zip file (${got.type}, ${bytes.length} bytes)`);
    fs.writeFileSync(zip, bytes);
    out.log(`Saved ${zip} (${(bytes.length / 1048576).toFixed(1)} MB)`);
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    // Windows 10+ ships bsdtar (reads zip); PowerShell Expand-Archive as fallback
    const run = (cmd, a) => new Promise((res) => execFile(cmd, a, { windowsHide: true }, (e, so, se) => res(e ? (se || e.message) : '')));
    let err = await run('tar', ['-xf', zip, '-C', dir]);
    if (err) err = await run('powershell.exe', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zip.replace(/'/g, "''")}' -DestinationPath '${dir.replace(/'/g, "''")}' -Force`]);
    if (err) fail(`Unzip failed: ${String(err).trim().slice(0, 300)}`);
    root = findRoot(dir);
    if (!root) fail(`Unzipped to ${dir}, but there is no playreview.manifest.json in it`);
    out.log(`Unzipped to ${root}`);
  }
  const meta = { dir: root, zip: fs.existsSync(zip) ? zip : null, gameId: +gameId, page: pageUrl.href, ...pick, downloaded: new Date().toISOString() };
  fs.writeFileSync(path.join(dir, 'gametechnology.json'), JSON.stringify(meta, null, 2));
  out.result(meta, `PACKAGE ${JSON.stringify(meta)}`);
} finally { await ctx.close(); }
