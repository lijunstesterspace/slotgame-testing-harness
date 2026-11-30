// Step 2 (automated) – open config.gameUrl in a NEW session and play N base-game spins, saving every server response.
//   node autotest/play.mjs <N>
// Prints transaction numbers and the PlayCheck sessionId candidates for export_session.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, dataDirs } from './lib/config.mjs';
import { createCore } from './lib/core.mjs';
import { createOutput } from './lib/output.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const out = createOutput('play'); // --ndjson: machine-readable output (lib/output.mjs)
const cfg = loadConfig(HERE);
const N = +(process.argv[2] ?? 1);
const DD = dataDirs(HERE);
const OUT = path.join(DD.data, 'reports', `play_${new Date().toISOString().replace(/[:.]/g, '-')}`);
fs.mkdirSync(OUT, { recursive: true });
const { findKey, findSlot } = createCore({ cfg, HERE, OUT });
const { chromium } = await import('playwright');
const ctx = await chromium.launchPersistentContext(DD.profile, { headless: false, viewport: cfg.viewport, recordVideo: { dir: OUT, size: cfg.viewport } });
const game = ctx.pages()[0] ?? (await ctx.newPage());
const videoStart = Date.now(); // the video of this page starts about now – rounds store their offset (videoAt, seconds)
let captured = [], all = [], lastAt = 0;
let lastNext = 'BaseGame', sessionId, curLabel = 'resume', eventShots = [];
const pkt = (text) => { try { const j = JSON.parse(text); return j?.packet?.payload; } catch { return undefined; } };
const attr = (x, tag, a) => x.match(new RegExp(`<${tag}\\b[^>]*\\b${a}="([^"]*)"`))?.[1];
const onPayload = (text, src) => {
  if (!text) return;
  all.push({ t: Date.now(), src, text: text.slice(0, 200000) });
  if (/accounts\/login/.test(src)) try { sessionId = JSON.parse(text).account.accountSession.core.sessionId; } catch {}
  const x = pkt(text);
  if (x && x.includes('<Slot') && !x.includes('verb="Refresh"')) {
    captured.push(x); lastAt = Date.now(); lastNext = attr(x, 'Slot', 'nextStage') ?? lastNext;
    // one game screenshot per server event, taken when the reels have stopped (cfg.eventShotDelayMs, default 3000)
    const f = `${curLabel}_ev${captured.length - 1}.png`, list = eventShots;
    setTimeout(() => game.screenshot({ path: path.join(OUT, f) }).then(() => list.push(f)).catch(() => {}), cfg.eventShotDelayMs ?? 3000);
  }
};
game.on('response', async (r) => { if (/json|text|plain|octet/.test(r.headers()['content-type'] ?? '')) try { onPayload(await r.text(), r.url()); } catch {} });
game.on('websocket', (ws) => ws.on('framereceived', (f) => onPayload(typeof f.payload === 'string' ? f.payload : f.payload?.toString(), 'ws')));
await game.goto(cfg.gameUrl);
out.log('loading game 30s…');
await game.waitForTimeout(30000);
await game.screenshot({ path: path.join(OUT, 'loaded.png') });
// dismiss the splash ("PRESS ANYWHERE TO CONTINUE")
await game.mouse.click(640, 720);
await game.waitForTimeout(8000);
await game.screenshot({ path: path.join(OUT, 'ready.png') });
const rounds = [];
const settle = async (t0, label) => {
  while (true) {
    await game.waitForTimeout(3000);
    const idle = Date.now() - lastAt;
    if (idle >= cfg.settleMs && lastNext === 'BaseGame') break; // a round that goes on into free spins is not finished yet
    if (Date.now() - t0 > cfg.roundTimeoutMs) throw new Error(`${label}: round timeout`);
    if (idle >= 3000 && cfg.spin.continueClick) await game.mouse.click(cfg.spin.continueClick.x, cfg.spin.continueClick.y);
  }
};
let roundStart = Date.now();
const summary = (label) => {
  const last = captured[captured.length - 1] ?? '';
  const r = { label, videoAt: Math.max(0, (roundStart - videoStart) / 1000 - 1), txn: attr(captured[0] ?? '', 'Player', 'transNumber'), sessionId, packets: captured.length,
    seeds: captured.map((x) => [...x.matchAll(/<PreGen batch="(\d+)" index="(\d+)"/g)].map((m) => m[1] + '/' + m[2]).join(' ')).filter(Boolean),
    win: attr(captured[0] ?? '', 'Financial', 'totalWin'), eventShots: [...eventShots].sort((a, b) => +a.match(/_ev(\d+)/)[1] - +b.match(/_ev(\d+)/)[1]), nextStage: attr(last, 'Slot', 'nextStage') };
  rounds.push(r); fs.writeFileSync(path.join(OUT, `${label}_packets.json`), JSON.stringify(captured, null, 1));
  out.round(r, JSON.stringify(r));
};
try {
  // resume phase: a pending free-spin round from an earlier session plays out by itself / with clicks
  captured = [];
  const restored = all.some((p) => { const x = pkt(p.text); return x && /verb="Refresh"/.test(x) && /<Game state="[1-9]/.test(x); });
  if (restored) {
    roundStart = Date.now();
    out.log('pending round restored – dismissing "Your game has been restored" and finishing it');
    await game.mouse.click(640, 444); // OK button
    for (let k = 0; k < 5 && !captured.length; k++) { await game.waitForTimeout(3000); await game.mouse.click(cfg.spin.continueClick.x, cfg.spin.continueClick.y); }
    if (!captured.length) { await game.keyboard.press(cfg.spin.key); await game.waitForTimeout(5000); }
  }
  if (captured.length) { await settle(Date.now(), 'resume'); summary('resume'); await game.screenshot({ path: path.join(OUT, 'resume.png') }); }
  for (let i = 0; i < N; i++) {
    captured = []; curLabel = `spin${i + 1}`; eventShots = [];
    const t0 = Date.now(); roundStart = t0;
    // dismiss any "PRESS ANYWHERE TO CONTINUE" / total-win screen left from the previous round, then spin (retry while nothing is sent)
    await game.mouse.click(640, 720); await game.waitForTimeout(3000);
    if (captured.length) throw new Error(`spin ${i + 1}: the continue click itself sent a game request – stopping to keep the cheat order`);
    for (let k = 0; k < 3 && !captured.length; k++) {
      if (cfg.spin.click) await game.mouse.click(cfg.spin.click.x, cfg.spin.click.y); else await game.keyboard.press(cfg.spin.key);
      for (let w = 0; w < 40 && !captured.length; w++) await game.waitForTimeout(250);
      if (!captured.length) { await game.screenshot({ path: path.join(OUT, `spin${i + 1}_noresp${k + 1}.png`) }); await game.mouse.click(640, 720); await game.waitForTimeout(2000); }
    }
    if (!captured.length) throw new Error(`spin ${i + 1}: no game response after 3 tries – check config.spin`);
    await settle(t0, `spin${i + 1}`);
    summary(`spin${i + 1}`);
    await game.screenshot({ path: path.join(OUT, `spin${i + 1}.png`) });
  }
} catch (e) { out.error(e.message, { line: `ERROR ${e.message}` }); } // rounds played so far stay valid: result below
finally {
  fs.writeFileSync(path.join(OUT, 'all_payloads.json'), JSON.stringify(all, null, 1));
  fs.writeFileSync(path.join(OUT, 'rounds.json'), JSON.stringify(rounds, null, 1));
  out.log(`sessionId ${sessionId} OUT ${OUT}`);
  const video = game.video();
  await ctx.close();
  if (video) { const vf = path.basename(await video.path()); fs.renameSync(path.join(OUT, vf), path.join(OUT, 'session.webm')); rounds.forEach((r) => { r.video = 'session.webm'; }); fs.writeFileSync(path.join(OUT, 'rounds.json'), JSON.stringify(rounds, null, 1)); out.report('video', path.join(OUT, 'session.webm'), `video ${path.join(OUT, 'session.webm')}`); }
  const spins = rounds.filter((r) => r.label !== 'resume');
  out.result({ sessionId: sessionId ?? null, out: OUT, requested: N, played: spins.length, resumed: rounds.length > spins.length, firstTxn: spins[0]?.txn ? +spins[0].txn : null, rounds: path.join(OUT, 'rounds.json') });
}
