# PlayCheck & Portugal Outcome Verification — Integration Plan

> Status: **P0 in progress** (2026-11-30). Done on branch `feat/pcpv-engine`: tool v1.7 + v1.8 are on the tool's `main` (`147fc52`, tags `v1.7.0` / `v1.8.0`); `engines/pcpv/` imported with `git subtree` (history kept, `app/` + `package.json`), lockfile, `setup-runtime.ps1`, `server/infra/pcpv_runtime.py` (isolated `PLAYWRIGHT_BROWSERS_PATH`). `preview.mjs` run from `engines/pcpv` gives output identical to the tool; the imported scripts have no non-English text; every script has `--ndjson` output (text output unchanged). Still open in P0: headless / cwd-independent check of every script, the 248-transaction regression.
> Source tool: `playcheck-portugal-verification-tool-web` (branch `auto-download-playcheck`, commit `b7ef49d`, v1.7; last tag `v1.6.0` = `d5ad68f`).
> Harness baseline: `main` at `d814b18` (app 1.2.2).
> 2026-12-02 (`feat/pcpv-resume-state`, run state & resume): `pcpv_run` saves its run state (session, first transaction, every played round, covered rounds) in `executions.progress_json` after every round and writes the tool's round lines to the run folder's `tool.log` (fallback, also for run folders of the standalone tool; `server/services/pcpv_progress.py` ports `progressFromLog`). New `pcpv_run` params `resume_from` / `run_dir` / `verify_only`; the tool's Continue / resume-run / reverify are `POST /api/executions/{id}/continue` (same execution) / `resume-run` (new execution, `resumed_from`) / `reverify` (new execution, export + verify), plus `GET /api/executions/{id}/progress`. Still open: UI buttons for them, a live run of a resume.
> 2026-12-02 (`feat/pcpv-upload-all`): `pcpv_run` uploads the selected cases (or all) in ONE upload by default and plays them in one go; `upload_mode=per_case` keeps the one-case-at-a-time run for free-spin seed mismatches; `pcpv_upload` takes `case_ids`.
> P1 backend landed on `feat/pcpv-engine` (app 1.3.0): `pcpv_*` Plugins (7, incl. the `pcpv_run` orchestrator), scenario `pc_portugal_outcome`, pipeline `pc-portugal-outcome-pipeline`, `NodeStepRunner` (Stop = process-tree kill), live progress over SSE, `secrets.py`. Still open in P1: the form panel, PyInstaller bundling of `engines/pcpv`, execution-param redaction, the live smoke + 248 regression through the harness.
> When a phase lands, update `Slot Game Testing Harness Design Doc.md` in the same PR (see `CLAUDE.md`) and mark the phase done here.

## 1. Goal

Bring every feature of the standalone PlayCheck & Portugal verification tool into the harness as one scenario, so testers use one app. The tool's verification logic is proven on live runs (game100 on GTP537 / GTP618, 248-transaction regression set); the harness's existing `playcheck_verifier` and `portugal_plugin_*` Plugins are not (Design Doc ch. 13 #14). **Where the two disagree, the tool's behaviour is the reference.**

## 2. The tool today

Node app. `tool/server.mjs` (local web server, port 5180) + `tool/public/index.html` (Settings / Cases / Run / Reports) orchestrate standalone CLI scripts in `app/`, each spawned as a child process:

| Script | Role | Main args |
|---|---|---|
| `app/import_testdata.mjs <dir>` | `.testdata` folder → `cases.csv` (one row per `<Spin>`, expected rules pre-filled) | |
| `app/upload.mjs <file>` | upload one case's testdata (Axiom `POST /Upload/TestDataContent`, clear via `DELETE /Manage/Content/File`) | `--clear` |
| `app/play.mjs <n>` | auto-play n rounds (key `Space` / click, continue click, settle timeout), per-event screenshots, video | |
| `app/export_session.mjs <sessionId>` | download each transaction's Veyron data from PlayCheck `ListGames/<sessionId>` (with paging) | `--from --to` |
| `app/verify_session.mjs <fixtures>` | map transactions to cases by seed, run all checks, write the report | `--cases --from --online --only --lang --currency` |
| `app/fetch_package.mjs` | v1.7: download the newest PlayCheck build package from gametechnology.io, unzip | `--url --out --force --release` |
| `app/preview.mjs` | local preview / package check (like `playreview preview`) | `--pkg --out --sources` |
| `app/lib/host/*` | v1.6 "platform stand-in": loads any JS PlayReview package, runs its `*.event.js` templates and `portugal_processor.js`, reads the Portugal alphabet from the package source | |

Runtime contract between server and scripts: env `AUTOTEST_CONFIG` (per-run `config.json`), `AUTOTEST_DATA` (run dir), `AUTOTEST_PROFILE` (Playwright profile, PlayCheck login kept), `GT_PROFILE` (gametechnology.io profile), `PLAYWRIGHT_BROWSERS_PATH`; scripts print progress lines (`PACKAGE {json}`, `Report: <path>`, ...) that the server parses. In the harness the scripts run with `--ndjson` instead (one JSON event per line: `log` / `round` / `report` / `result` / `error`; exit codes 0 / 1 / 2 — see `engines/pcpv/README.md`), so the Plugins never parse text.

Server routes: `/api/settings`, `/api/check`, `/api/cases`, `/api/run`, `/api/resume-run`, `/api/stop`, `/api/reverify`, `/api/fetch-package`, `/api/reports`, `/api/state`, `/api/live`, `/api/import-key`, `/api/pick-file`, `/api/pick-folder`. Also: keep-awake while running (`SetThreadExecutionState`), localhost-only + same-origin JSON POST, report path check.

### Checks (`verify_session.mjs`, `lib/expect.mjs`, `lib/core.mjs`)

- `MODULE` (transaction module ≠ configured module)
- `CHEAT_HIT base PreGen`, `CHEAT_HIT freespin PreGen`, `CHEAT Token spinCount` (±1, warning)
- Seed mapping: a transaction whose seed was already used → *Extra spin* (not counted); a case round no transaction used → *Not played*
- `GAME responses == Veyron events` (when the game was played by the tool)
- `PORTUGAL local plugin ran`, `PORTUGAL online == local plugin` (exact string), `PORTUGAL events == Veyron events`, `PORTUGAL sum(MG) == payout`, length < 4000
- `PLAYCHECK reel grids extracted` (both empty = fail, never empty == empty), `PLAYCHECK reel grids online == local`, `PLAYCHECK images online == local`, `PLAYCHECK host globals`, `PLAYCHECK local output` (warning: undefined / NaN / `[object Object]` / missing images)
- `ONLINE PlayCheck / Portugal plugin available` (e.g. "game not supported" on the GTP → one clear failure; local checks still run)
- Expected-result rules (game100): `NO_WIN`, `WIN_X`, `WIN_X_GE/GT/LT`, `LINE_WIN`, `COLLECT_WIN`, `UPGRADE_BRONZE/SILVER/GOLD`, `FS_TRIGGER(_BRONZE/SILVER/GOLD)`, `FS_NO_TRIGGER`, `FS_PLAYED`, `JACKPOT_MINI/MEGA/GRAND`, `JACKPOT_X`, `LEVEL`, `SPIN_COUNT`, `HAS_SYMBOL`

Report per run: overview, per-transaction side-by-side pages (online vs local PlayCheck, Portugal, game screenshots), video, `review.csv`, junit.

### Secrets

Upload / account key = `veyronToken` in slot-core's `TestDataPlugin.js`, base64-decoded, sent as `x-api-key` (accepted by Axiom on GTP537 / 601 / 618 for testdata, `/UserAccounts`, balance). Lookup order: file chosen in Settings → env `PCPV_KEY_FILE` → `%APPDATA%\PlayCheck-Portugal-Verification-Tool\TestDataPlugin.js` → `keys\TestDataPlugin.js`. Never committed, logged, or written to reports. No personal Okta token is used.

## 3. Key decision: Node stays, as a sidecar engine

Local PlayCheck rendering and the local Portugal string **must execute the package's own JavaScript**, so the harness needs Node regardless. Because the tool's `app/` scripts are already standalone CLIs, the harness replaces only `tool/server.mjs`: Python Plugins spawn the same scripts through `server/infra/process_runner.py`, parse their output lines into `harness_event`s (SSE), and kill the process on cancel.

Long term, IO that the harness already does in Python (Axiom API, upload, account management, playing the game, PlayCheck export) moves to Python, the browser becomes the installed Chrome / Edge (`launch_chromium`), and Node is left as a pure **renderer** (host + `portugal_processor.js` + grid extraction). Then the release no longer needs Node Playwright or the 148 MB Chromium.

## 4. Target shape in the harness

New scenario `pc_portugal_outcome` — "PlayCheck & Portugal Outcome Verification" — and pipeline `pc-portugal-outcome-pipeline`:

| Stage | Plugin | Notes |
|---|---|---|
| fetch_package | `pcpv_package_fetch` | optional; gametechnology.io, tester signs in once (persistent profile) |
| package_check | `pcpv_package_check` | `preview.mjs --sources`: game name, CLI version, templates, alphabet, package issues |
| prepare_cases | `pcpv_cases` | testdata folder → cases + expected rules; validation errors stop the run before upload |
| accounts | `pcpv_accounts` | optional; check / create / set balance, replace the link's account (confirm first) |
| upload_and_play | `pcpv_run` | upload the selected cases (one upload by default; `upload_mode=per_case`: clear → upload → play per case) → play; resume from the saved run state (`resume_from` / `run_dir`); keep-awake; Stop ends the process tree |
| export_session | `pcpv_export` | PlayCheck ListGames → Veyron transactions |
| verify | `pcpv_verify` | all checks in §2 |
| report | (part of verify, or `pcpv_report`) | report folder chosen by the tester + harness artifacts; listed in HistoryPage |

Modes: full run · re-export & re-verify an existing session · offline (existing transaction folder → package_check, verify, report).
Result semantics follow the harness convention: a `FAIL` / `REVIEW` verdict returns `success=True` with the verdict in `content.verdict` and the report in `content.report_url`.
UI: a form panel (like `EasyHelpReviewPanel`), not chat parsing; folders via `window.pywebview.api.pick_folder`. Key: new `server/infra/secrets.py` with the tool's lookup order (testers keep their imported key) and an "Import key…" action; `testdata_verifier_local` switches to it instead of a pasted `axiom_api_key`. Execution-record params must be redacted before they are stored.

## 5. Phases

| Phase | App version | Work | Acceptance |
|---|---|---|---|
| P0 | — | Merge the tool's `auto-download-playcheck` (v1.7) into its `main` and tag it. Bring the tool in with `git subtree` as `engines/pcpv/` (keeps history). Make sure every script runs headless from a given cwd/env; translate remaining non-English comments/docs. | `verify_session.mjs` on the 248-transaction game100 set gives results identical to tool v1.7 |
| P1 | 1.3.0 | `pcpv_*` Plugins (sidecar), scenario, pipeline, form panel, `secrets.py`, PyInstaller bundles `node.exe` + `engines/pcpv` (+ browser for now); Design Doc sections 2.2, 4.1, 6, 10.2, 12.2/12.3, 13 | game100 smoke (6 rounds) + 248 regression identical; exe runs on a PC without Node |
| P2 | 1.4.0 | Move IO to Python: one Axiom client (shared with `testdata_verifier_local`), play via `game_session`, export via `playcheck.py`, testdata parsing via `testdata_verify_common` (keeps `<Spin>` attributes, fixes LJPC import); one Portugal alphabet source order: package source > imported Output Guide > `symbol_profiles` | same regression; smaller package |
| P3 | 2.0.0 | Fold `playcheck_verification` (single cheat run → "quick mode") and `portugal_plugin` (paste-and-decode → "decode mode") into the new scenario and remove them (MAJOR); game adapters for game99 / game103 (LJPC) / game104 and a .NET-package mode (no local render); archive the tool repo | one live run per supported game |

## 6. Risks and rules

- Do not commit `node.exe`, `node_modules`, or browsers; copy them in at build time (this repo already tracks `node_modules/` and `.deps/` — do not add to that).
- Keys never in the repo, logs, reports, or stored execution params.
- Keep the tool's release zips usable until P1 passes acceptance; both run side by side for a while.
- The harness's unverified PlayCheck selectors / cheat path (ch. 13 #14) are replaced by the tool's proven extraction, not merged with it.
- `play.mjs` click positions and timings are calibrated for game100 at 1280×800; other games need their own calibration (P3).
