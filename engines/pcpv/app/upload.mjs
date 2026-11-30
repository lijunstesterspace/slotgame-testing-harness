// Step 1 – upload ALL rounds of a cases csv as ONE testdata for config.user (no per-case upload/clear).
//   node autotest/upload.mjs cases_v96.csv [--only <case_id>[,<case_id>…]] [--clear]
// Then play the printed number of base-game spins in ONE fresh login session (Autoplay + Turbo is fine).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, dataDirs } from './lib/config.mjs';
import { roundsToTestData, readVeyronToken, cheatApi } from './lib/cheats.mjs';
import { createCore } from './lib/core.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const cfg = loadConfig(HERE);
const OUT = path.join(dataDirs(HERE).data, 'uploads');
fs.mkdirSync(OUT, { recursive: true });
const { rel, loadCases } = createCore({ cfg, HERE, OUT });
const args = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const api = cheatApi({ gtp: cfg.gtp, user: cfg.user, apiKey: readVeyronToken(rel(cfg.testDataPluginFile ?? cfg.slotCoreDir)) });

if (args.includes('--clear')) { console.log('clear:', await api.clear()); process.exit(0); }
let cases = loadCases(rel(args[0] ?? 'cases.csv'));
if (opt('--only')) { const only = opt('--only').split(','); cases = cases.filter((c) => only.includes(c.id)); }
const rounds = cases.flatMap((c) => c.rounds);
const xml = roundsToTestData(rounds, { moduleId: cfg.moduleId, user: cfg.user });
const file = path.join(OUT, `${new Date().toISOString().replace(/[:.]/g, '-')}_${cfg.user}.testdata`);
fs.writeFileSync(file, xml);
await api.clear();
await api.upload(xml);
const fsRounds = rounds.filter((r) => r.freeSpins.length).length;
console.log(`Uploaded ${cases.length} cases / ${rounds.length} base-game spins (${fsRounds} with free spins) for ${cfg.user}, module ${cfg.moduleId}`);
console.log(`Saved copy: ${file}`);
console.log(`NOW: open a NEW login session of the game and play exactly ${rounds.length} base-game spins (play every free-spin round to the end).`);
