# engines/pcpv — PlayCheck & Portugal verification engine

The standalone CLI scripts of the PlayCheck & Portugal Plugin Outcome Verification Tool
(`playcheck-portugal-verification-tool-web`), brought in with `git subtree` so their history is kept.
The tool's own web server and UI (`tool/`) are **not** part of this folder: the harness replaces them
(see `docs/pcpv-integration-plan.md`).

| | |
|---|---|
| Source | `playcheck-portugal-verification-tool-web` `main` at `147fc52` (v1.8.0) |
| Imported paths | `app/`, `package.json` (history filtered to these paths) |
| Added here | `package-lock.json` (from the v1.8.0 release build), `setup-runtime.ps1`, `.gitignore`, this file, `--ndjson` output (`app/lib/output.mjs`) |

## Runtime (not in git)

```powershell
.\engines\pcpv\setup-runtime.ps1                       # node.exe from PATH -> runtime\, npm ci, Chromium
.\engines\pcpv\setup-runtime.ps1 -ReuseBrowsers <tool>\browsers   # copy chromium-1148 instead of downloading
```

| Folder | Content |
|---|---|
| `runtime/node.exe` | portable Node (18+), copied from the Node on PATH |
| `node_modules/` | `playwright` / `playwright-core` 1.49.1 (lockfile) |
| `browsers/` | `chromium-1148`, `ffmpeg-1010` — the builds Playwright 1.49.1 expects |

## Playwright isolation

The engine (Node Playwright 1.49.1) and the harness (Python Playwright, `server/requirements.txt`) never
share browsers. `server/infra/pcpv_runtime.py` builds the child-process environment with
`PLAYWRIGHT_BROWSERS_PATH=engines/pcpv/browsers`; the harness's own `os.environ` is not changed, so its
Python Playwright keeps launching the installed Chrome / Edge (`launch_chromium`).

```python
from server.infra import pcpv_runtime, process_runner
st = pcpv_runtime.check()                     # node, playwright version, browsers -> st.ok / st.problems
cmd = pcpv_runtime.command("preview", "--pkg", pkg_dir, "--out", out_dir)
env = pcpv_runtime.engine_env({"AUTOTEST_DATA": run_dir, "AUTOTEST_CONFIG": cfg, "AUTOTEST_PROFILE": profile})
await process_runner.run(cmd, work_dir=run_dir, env=env)
```

## Machine-readable output (`--ndjson`)

Every script accepts `--ndjson` (or env `PCPV_NDJSON=1`). Without it the output is the original human-readable text,
byte for byte, so the standalone tool's `tool/server.mjs` keeps working. With it, **every stdout line is one JSON
object** (`app/lib/output.mjs`; Python reader: `pcpv_runtime.parse_event`):

| `type` | Fields | Emitted by |
|---|---|---|
| `log` | `level` (`info` / `warn`), `msg` | all; every `console.*` call is routed here, so stray library output cannot break the stream |
| `round` | `data` | `play` (one played round: `label`, `txn`, `sessionId`, `seeds`, `win`, `eventShots`, …), `verify_session` (one verified round: `txn`, `caseId`, `round`, `status` = `PASS` / `FAIL` / `ERROR` / `NOT_PLAYED`, `failed`, `warnings`, `error`, `extra`, `facts`, `compare`), `preview` (one rendered transaction) |
| `report` | `kind`, `path` | `verify_session` (`session`, `review-csv`), `preview` (`package-check`), `play` (`video`), `upload` (`testdata`) |
| `result` | `data` | every script, at most once: the step's outcome (`verify_session`: `pass` / `fail` / `notPlayed` / `extra` / `transactions` / `report` / `review`; `play`: `sessionId`, `played`, `firstTxn`, `out`; `export_session`: `dir`, `transactions`, `missing`, `status`; `fetch_package`: the `PACKAGE` meta; `import_testdata`: `cases`, `rows`, `baseRounds`, `file` or `csv`; `upload`: `cases`, `rounds`, `file`; `preview`: counts + `profile` / `report`) |
| `error` | `msg`, `code` | the step failed; the process exits with `code` |

Every event also carries `"v": 1` and `"step"` (the script name). Exit codes, both modes:

| Code | Meaning |
|---|---|
| 0 | the step ran to the end — FAIL / ERROR verdicts of rounds are results, not process errors |
| 1 | runtime error: browser, network, upload, a round could not be played (play still emits its partial `result`), uncaught exception |
| 2 | bad input / precondition found by the script: usage, folder not found, unreadable `.testdata`, not a JS PlayReview package, every transaction from another module, bad gametechnology.io URL |

A step killed from outside (Stop) has no exit code of its own. `import_testdata` also takes `--out <file>`.

## Updating from the tool repository

The filter is deterministic, so a re-filtered branch shares its history with what is already here and
`git subtree pull` merges only the new commits:

```bash
git clone --no-local <path-or-url of the tool repo> pcpv-filter && cd pcpv-filter
git checkout -B pcpv-engine origin/main
FILTER_BRANCH_SQUELCH_WARNING=1 git filter-branch -f --prune-empty --index-filter '
git ls-files -s | grep -P "\t(app/|package\.json$)" | GIT_INDEX_FILE=$GIT_INDEX_FILE.new git update-index --index-info
if [ -f "$GIT_INDEX_FILE.new" ]; then mv "$GIT_INDEX_FILE.new" "$GIT_INDEX_FILE"; else git rm -r -q --cached --ignore-unmatch .; fi' pcpv-engine
cd <harness> && git subtree pull --prefix=engines/pcpv <path>/pcpv-filter pcpv-engine
```

If the tool's `package.json` dependencies change, regenerate `package-lock.json` (`npm install --package-lock-only`
in this folder) and update `PLAYWRIGHT_VERSION` in `server/infra/pcpv_runtime.py`.
