// Single source of truth = config.gameUrl.
// gtp / moduleId / clientId / user / gameId / playcheckHost are derived from the URL; if config.json disagrees it is
// corrected (and written back) so the cheat upload, PlayCheck host and MODULE check all use the game that is really opened.
// Also checks that the local PlayCheck package (playreview.manifest.json) supports that moduleId/clientId.
import fs from 'node:fs';
import path from 'node:path';

export function parseGameUrl(gameUrl) {
  const u = new URL(gameUrl);
  const q = (k) => [...u.searchParams.entries()].find(([n]) => n.toLowerCase() === k.toLowerCase())?.[1];
  const gtp = u.hostname.match(/gtp(\d+)/i)?.[1];
  const out = {
    gtp: gtp ? +gtp : undefined,
    moduleId: q('moduleId') ? +q('moduleId') : undefined,
    clientId: q('clientId') ? +q('clientId') : undefined,
    user: q('username'),
    gameId: q('gameId') ?? u.pathname.split('/').pop(),
  };
  if (out.gtp) out.playcheckHost = `https://playcheck-app1-gtp${out.gtp}.installprogram.eu`;
  return out;
}

// Paths can be redirected by the Verification Tool (one folder per run):
//   AUTOTEST_CONFIG  = config.json to use · AUTOTEST_DATA = where reports/, fixtures/, uploads/ go · AUTOTEST_PROFILE = browser profile
export function dataDirs(HERE) {
  return { data: process.env.AUTOTEST_DATA ?? HERE, profile: process.env.AUTOTEST_PROFILE ?? path.join(HERE, '.pw-profile') };
}

export function loadConfig(HERE, { write = true, log = console.log } = {}) {
  const file = process.env.AUTOTEST_CONFIG ?? path.join(HERE, 'config.json');
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  if (!cfg.gameUrl) throw new Error('config.json: gameUrl is required');
  const fromUrl = parseGameUrl(cfg.gameUrl);
  const changes = [];
  for (const k of ['gtp', 'moduleId', 'clientId', 'user', 'gameId', 'playcheckHost']) {
    if (fromUrl[k] === undefined) { if (k !== 'gameId') log(`WARNING: gameUrl has no ${k} – keeping config value ${cfg[k]}`); continue; }
    if (cfg[k] !== fromUrl[k]) { changes.push(`${k}: ${cfg[k] ?? '(none)'} -> ${fromUrl[k]}`); cfg[k] = fromUrl[k]; }
  }
  if (changes.length) {
    log(`config.json updated from gameUrl:\n  ${changes.join('\n  ')}`);
    if (write) fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n');
  }
  // the version suffix in gameId (…V96) should match what the tester thinks it is
  const ver = cfg.gameId?.match(/V(\d+)$/i)?.[1];
  log(`Game: ${cfg.gameId ?? '?'}  module ${cfg.moduleId}  client ${cfg.clientId}  user ${cfg.user}  GTP${cfg.gtp}${ver ? `  (RTP/version V${ver})` : ''}`);

  // local PlayCheck package must support this module/client
  const pkg = path.resolve(HERE, cfg.playcheckPackage ?? '');
  const mf = path.join(pkg, 'playreview.manifest.json');
  if (fs.existsSync(mf)) {
    const games = JSON.parse(fs.readFileSync(mf, 'utf8').replace(/^﻿/, '')).veyron?.games ?? [];
    const g = games.find((x) => +x.module_id === +cfg.moduleId);
    if (!g) throw new Error(`PlayCheck package ${pkg} does not support module ${cfg.moduleId} (supports ${games.map((x) => x.module_id).join(', ')}) – use the package for this game`);
    if (g.client_ids && !g.client_ids.map(Number).includes(+cfg.clientId)) throw new Error(`PlayCheck package: module ${cfg.moduleId} does not list client ${cfg.clientId} (has ${g.client_ids.join(', ')})`);
    cfg.packageModules = games.map((x) => +x.module_id);
  } else log(`WARNING: ${mf} not found – cannot check the package supports module ${cfg.moduleId}`);
  return cfg;
}
