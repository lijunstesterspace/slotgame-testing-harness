# engines/pcpv — PlayCheck & Portugal verification engine

The standalone CLI scripts of the PlayCheck & Portugal Plugin Outcome Verification Tool
(`playcheck-portugal-verification-tool-web`), brought in with `git subtree` so their history is kept.
The tool's own web server and UI (`tool/`) are **not** part of this folder: the harness replaces them
(see `docs/pcpv-integration-plan.md`).

| | |
|---|---|
| Source | `playcheck-portugal-verification-tool-web` `main` at `147fc52` (v1.8.0) |
| Imported paths | `app/`, `package.json` (history filtered to these paths) |
| Added here | `package-lock.json` (from the v1.8.0 release build), `setup-runtime.ps1`, `.gitignore`, this file |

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
