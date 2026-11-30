// Run the PlayCheck package (.templates) locally: Veyron XML -> events -> PlayCheck HTML + Portugal string.
// Since v1.6 this is a thin wrapper over host/host.mjs (the generic "platform stand-in" for any JS PlayReview package).
import fs from 'node:fs';
import { createHost } from './host/host.mjs';

export function createLocalRenderer(pkgDir, { lang = 'en', currency = 'USD', minorUnits = 100, imagePath, generic } = {}) {
  const host = createHost(pkgDir, { lang, currency, minorUnits, imagePath, generic });
  const render = (veyronXml) => host.run(veyronXml, { langs: [lang] });
  render.host = host;
  return render;
}

// Accepts raw RecordedGames XML or the exported transaction JSON ({"EventData": "<RecordedGames…", "Wagered":…, "PayOut":…})
export function readVeyron(file) {
  const raw = fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
  if (raw.trimStart().startsWith('<')) return { xml: raw, meta: {} };
  const j = JSON.parse(raw);
  const { EventData, ...meta } = j;
  return { xml: EventData, meta };
}
