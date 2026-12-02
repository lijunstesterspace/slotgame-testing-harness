// PlayReview package loader: what is in a PlayCheck package folder, without running anything.
// Works for the deployed package layout (.templates/.languages/images + playreview.manifest.json) and
// for a PlayReview project layout (templates/languages/images). A .NET PlayCheck plugin is recognised and reported.
import fs from 'node:fs';
import path from 'node:path';

const SPECIAL = ['veyron_events_extractor.js', 'event_preprocessor.js', 'portugal_processor.js'];
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8').replace(/^﻿/, ''));
const firstDir = (root, names) => names.map((n) => path.join(root, n)).find((d) => fs.existsSync(d) && fs.statSync(d).isDirectory());

export function loadPackage(dir) {
  if (!dir || !fs.existsSync(dir)) throw new Error(`PlayCheck package folder not found: ${dir}`);
  const pkg = { dir, issues: [] };
  const mf = path.join(dir, 'playreview.manifest.json');
  if (fs.existsSync(mf)) pkg.manifest = readJson(mf);
  pkg.templatesDir = firstDir(dir, ['.templates', 'templates']);
  pkg.languagesDir = firstDir(dir, ['.languages', 'languages']);
  pkg.imagesDir = firstDir(dir, ['images']);
  const dotnet = fs.readdirSync(dir).some((f) => /\.csproj$/i.test(f)) || (fs.existsSync(path.join(dir, 'config.json')) && /pluginPath/i.test(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')));
  pkg.type = pkg.templatesDir && pkg.manifest ? 'js' : dotnet ? 'dotnet' : 'unknown';
  if (pkg.type !== 'js') return pkg;

  const files = fs.readdirSync(pkg.templatesDir).filter((f) => f.endsWith('.js'));
  pkg.special = Object.fromEntries(SPECIAL.map((f) => [f.replace('.js', ''), files.includes(f) ? path.join(pkg.templatesDir, f) : undefined]));
  // one template per game action: "<action>.event.js" (the CLI writes "purchase/buy" as "purchase_buy")
  pkg.templates = Object.fromEntries(files.filter((f) => f.endsWith('.event.js')).map((f) => [f.slice(0, -'.event.js'.length), path.join(pkg.templatesDir, f)]));
  pkg.languages = pkg.languagesDir ? fs.readdirSync(pkg.languagesDir).filter((f) => f.endsWith('.json') && f !== 'game-names.json').map((f) => f.slice(0, -5)) : [];
  pkg.images = pkg.imagesDir ? fs.readdirSync(pkg.imagesDir).filter((f) => /\.(png|jpe?g|gif|svg|webp)$/i.test(f)) : [];
  const m = pkg.manifest;
  pkg.info = { gameName: m.game_name, gtpId: m.gtp_id, cliVersion: m.cli_version, engine: m.engine, moduleIds: (m.veyron?.games ?? []).map((g) => +g.module_id), portugal: !!m.support_types?.portugal?.enabled };

  for (const [k, f] of Object.entries(pkg.special)) if (!f && k !== 'event_preprocessor') pkg.issues.push({ level: k === 'veyron_events_extractor' ? 'error' : 'warn', text: `${k}.js missing` });
  if (!Object.keys(pkg.templates).length) pkg.issues.push({ level: 'error', text: 'no <action>.event.js template' });
  if (!pkg.languages.includes('en')) pkg.issues.push({ level: 'warn', text: 'no en.json translation file' });
  const upper = pkg.images.filter((f) => f !== f.toLowerCase());
  if (upper.length) pkg.issues.push({ level: 'warn', text: `image names not lowercase: ${upper.join(', ')}` });
  return pkg;
}

// action -> template file; returns { file, fallback } (fallback = no own template, spin.event.js used)
export function templateFor(pkg, action) {
  const key = String(action).replace(/\//g, '_');
  if (pkg.templates[key]) return { action: key, file: pkg.templates[key], fallback: false };
  const spin = pkg.templates.spin ?? Object.values(pkg.templates)[0];
  return { action: key, file: spin, fallback: true };
}

export function readLanguage(pkg, lang) {
  const f = pkg.languagesDir && path.join(pkg.languagesDir, `${lang}.json`);
  return f && fs.existsSync(f) ? readJson(f) : {};
}
