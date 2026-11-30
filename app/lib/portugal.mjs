// Portugal string decoder. Letters = order of the symbol table in the package's portugal_processor (== Output Guide table).
// Default = game100; since v1.6 the tool calls useAlphabet() with the table read from the package (host/alphabet.mjs)
// or from config.portugalAlphabet. The objects are updated in place so every importer sees the active game.
export const IDS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 19, 20, 21, 22, 23, 24, 25, 30, 32, 33, 35, 36, 99];
export const L2ID = {};
export const ID2L = {};
export function useAlphabet(ids) {
  IDS.splice(0, IDS.length, ...ids.map(Number));
  for (const o of [L2ID, ID2L]) for (const k of Object.keys(o)) delete o[k];
  IDS.forEach((id, i) => { L2ID[String.fromCharCode(97 + i)] = id; ID2L[id] = String.fromCharCode(97 + i); });
}
useAlphabet(IDS.slice());

// symbol image file name for the comparison pages (game100/game99: sym_1.png, game104: sym1.png)
let imageNames = [];
export function useSymbolImages(names) { imageNames = names ?? []; }
export function symbolImage(id) { return [`sym_${id}.png`, `sym${id}.png`].find((n) => imageNames.includes(n)) ?? `sym_${id}.png`; }

// One event = one or more displays. game104 Link&Win writes every Area as its own block inside the same event:
//   N:<rows>#MV#..#MT#..#MG#..#<rows>#MV#..#MT#..#MG#..#   (the 2nd block has no "N:" prefix)
// Displays are concatenated in order (like the Veyron Areas); win positions are offset by the cells before their display.
export function decodePortugal(data) {
  const parts = String(data).split(/(?:^|#)(\d+):/).slice(1);
  const events = [];
  for (let i = 0; i < parts.length; i += 2) {
    const tok = parts[i + 1].replace(/#$/, '').split('#');
    const ev = { index: +parts[i], letters: [], width: 0, symbols: [], wins: [], mv: null, jp: 0, displays: 0, errors: [] };
    let k = 0, offset = 0, width = 0;
    while (k < tok.length) {
      const t = tok[k];
      if (t.includes(';')) { // start of a display: its symbol rows
        const rows = [];
        while (k < tok.length && tok[k].includes(';')) rows.push(tok[k++].split(';'));
        offset = ev.symbols.length; width = rows[0]?.length ?? 0;
        if (!ev.width) ev.width = width; else if (width !== ev.width) ev.errors.push(`display ${ev.displays + 1} width ${width} differs from display 1 width ${ev.width}`);
        ev.letters.push(...rows); ev.symbols.push(...rows.flat().map((l) => L2ID[l] ?? `?${l}`)); ev.displays++;
        continue;
      }
      if (t === 'R') {
        if (tok[k + 1] === 'MV') { ev.wins.push({ letters: '', indexes: [], display: ev.displays }); k += 1; continue; }
        const pos = tok[k + 2], indexes = [];
        if (tok[k + 1] === undefined || pos === undefined || !/^\d*$/.test(pos)) { ev.errors.push(`bad win segment "${tok.slice(k, k + 3).join('#')}" (expected R#<letters>#<positions>)`); ev.wins.push({ letters: tok[k + 1] ?? '', indexes, display: ev.displays }); k += 3; continue; }
        for (let j = 0; j + 1 < pos.length; j += 2) indexes.push(offset + +pos[j + 1] * width + +pos[j]);
        ev.wins.push({ letters: tok[k + 1], indexes, display: ev.displays });
        k += 3;
      } else if (['MV', 'MT', 'MG', 'JP'].includes(t) && !/^-?\d+(\.\d+)?$/.test(tok[k + 1] ?? '')) { ev.errors.push(`${t} without a number (got "${tok[k + 1] ?? ''}")`); k += 2; }
      else if (t === 'MV') { const mv = +tok[k + 1]; if (ev.mv === null) ev.mv = mv; else if (mv !== ev.mv) ev.errors.push(`display ${ev.displays} MV ${mv} differs from display 1 MV ${ev.mv}`); k += 2; }
      else if (t === 'MT') { if (ev.mt === undefined) ev.mt = +tok[k + 1]; k += 2; }
      else if (t === 'MG') { const w = ev.wins[ev.wins.length - 1]; if (w && w.mg === undefined && w.display === ev.displays) w.mg = +tok[k + 1]; k += 2; }
      else if (t === 'JP') { ev.jp += +tok[k + 1]; k += 2; }
      else { ev.errors.push(`unexpected token "${t}"`); k++; }
    }
    ev.symbols.forEach((s, n) => typeof s === 'string' && ev.errors.push(`unknown letter at ${n}: ${s}`));
    events.push(ev);
  }
  return { events, length: String(data).length, truncated: String(data).length >= 4000 };
}
