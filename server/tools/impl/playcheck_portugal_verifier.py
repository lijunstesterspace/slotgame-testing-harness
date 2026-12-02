"""Plugin module: playcheck_portugal_verifier — PlayCheck & Portugal Outcome Verification (scenario pc_portugal_outcome).

The verification logic is the standalone PCPV tool's, run as a sidecar: every tool here starts the engine scripts in
``engines/pcpv/app`` (Node) through :class:`server.infra.node_step_runner.NodeStepRunner` with ``--ndjson`` and turns
their events into ``harness_event`` progress (``server.infra.progress``) for ``GET /api/executions/stream/{id}``.
See docs/pcpv-integration-plan.md and engines/pcpv/README.md.

Step tools (each usable on its own, e.g. re-export / re-verify / offline verify / package check):
    pcpv_fetch_package  newest PlayCheck build package from gametechnology.io (skipped when no page URL is given)
    pcpv_preview        package check + local render of Veyron transactions (preview.mjs)
    pcpv_upload         upload the selected cases (or all) as one testdata to Axiom (import_testdata.mjs + upload.mjs)
    pcpv_play           auto-play N rounds of the uploaded testdata (play.mjs)
    pcpv_export         download a PlayCheck session's Veyron transactions (export_session.mjs)
    pcpv_verify         verify exported transactions against the cases, offline + online (verify_session.mjs)
Orchestrator (the scenario's main stage):
    pcpv_run            import -> upload -> play -> export -> verify, in ONE tool call, so the whole run holds the
                        execution queue's lock and registers one cancel callback.

Upload modes (pcpv_run ``upload_mode``):
    all_at_once (default)  the selected cases (empty = all) go up as ONE testdata, then all their rounds are played
                           in one go;
    per_case               each case is uploaded and played before the next.
The server takes BaseGame entries in order, but every free spin takes the NEXT FreeSpin entry, cycling over all
FreeSpin rows of the uploaded file — so with several cases in one upload a case's free spins can get another case's
seeds (seen on the tool's V96 full run). verify_session maps every transaction to its case round by seed and reports
such a mismatch; rerun those cases with ``per_case`` when it happens.

Result semantics (harness convention): a FAIL verdict is ``success=True`` with ``content.verdict`` and
``content.report_url``; ``success=False`` means the step could not run (bad input, runtime error, stopped).
Only the key file's *path* travels through params / records; the engine reads the token itself.
"""
from __future__ import annotations

import contextlib
import csv
import io
import json
import re
from pathlib import Path
from typing import Any
from urllib.parse import parse_qsl, quote, urlparse

from server.config import DATA_DIR, RUNS_DIR
from server.infra import cancellation, pcpv_runtime, progress, secrets
from server.infra.node_step_runner import NodeStepRunner, StepOutcome, keep_awake
from server.tools.base import HarnessContext, ToolInfo, ToolInputSchema, ToolParameter, ToolPlugin, ToolResult

PLUGIN_VERSION = "0.1.0"
PCPV_DATA = DATA_DIR / "pcpv"            # browser profiles (PlayCheck / gametechnology.io logins) + packages
CASES_HEADER = ["case_id", "stage", "comment", "batch", "index", "token", "random", "expected", "note"]

# per-step limits (seconds) — generous: a step that hangs is ended by the runner, not by these being tight
T_IMPORT, T_PREVIEW, T_UPLOAD, T_EXPORT, T_VERIFY, T_FETCH = 180, 900, 300, 3600, 4 * 3600, 1200
ROUND_TIMEOUT_S = 300  # engines/pcpv/app/config.template.json roundTimeoutMs


# ------------------------------------------------------------------ helpers (pure, unit-tested)

def parse_game_url(url: str) -> dict[str, Any]:
    """Same reading as the engine's lib/config.mjs: the GTP from the host, the rest from the query."""
    try:
        u = urlparse(url)
    except ValueError:
        return {}
    if u.scheme not in ("http", "https") or not u.hostname:
        return {}
    q = {k.lower(): v for k, v in parse_qsl(u.query)}
    gtp = re.search(r"gtp(\d+)", u.hostname, re.I)
    to_int = lambda v: int(v) if v and v.isdigit() else None  # noqa: E731
    return {"gtp": int(gtp.group(1)) if gtp else None, "moduleId": to_int(q.get("moduleid")),
            "clientId": to_int(q.get("clientid")), "user": q.get("username"),
            "gameId": q.get("gameid") or u.path.rstrip("/").split("/")[-1]}


def game_url_problem(url: str) -> str:
    g = parse_game_url(url or "")
    missing = [k for k in ("gtp", "moduleId", "clientId", "user") if not g.get(k)]
    if missing:
        return ("game_url must be the complete game launch URL (gtpNNN host, moduleId, clientId, username); "
                f"missing: {', '.join(missing)}")
    return ""


def package_modules(package_dir: str) -> list[int] | None:
    """Module ids in <package>/playreview.manifest.json; None when it is not a PlayCheck package folder."""
    mf = Path(package_dir or "-") / "playreview.manifest.json"
    if not mf.is_file():
        return None
    try:
        games = json.loads(mf.read_text(encoding="utf-8-sig")).get("veyron", {}).get("games", [])
        return [int(g["module_id"]) for g in games if str(g.get("module_id", "")).isdigit()]
    except (ValueError, OSError, AttributeError):
        return []


def package_problem(package_dir: str, module_id: int | None = None) -> str:
    mods = package_modules(package_dir)
    if mods is None:
        return f"package_dir: no playreview.manifest.json in {package_dir!r} - select the root folder of the PlayCheck package"
    if module_id is not None and module_id not in mods:
        return f"the PlayCheck package supports modules {mods}, but the game URL is module {module_id} - use this game's package"
    return ""


def read_cases_csv(path: Path) -> list[dict[str, str]]:
    text = path.read_text(encoding="utf-8-sig")
    rows = list(csv.reader(io.StringIO(text, newline="")))
    if not rows:
        return []
    head = [h.strip().lower() for h in rows[0]]
    return [dict(zip(head, r + [""] * (len(head) - len(r)))) for r in rows[1:] if any(c.strip() for c in r)]


def write_cases_csv(path: Path, rows: list[dict[str, str]]) -> None:
    buf = io.StringIO()
    w = csv.writer(buf, lineterminator="\n")
    w.writerow(CASES_HEADER)
    for r in rows:
        w.writerow([r.get(k, "") for k in CASES_HEADER])
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(buf.getvalue(), encoding="utf-8")


def group_cases(rows: list[dict[str, str]]) -> list[tuple[str, list[dict[str, str]]]]:
    """Cases in csv order (one .testdata file = one case = consecutive rows with the same case_id)."""
    groups: list[tuple[str, list[dict[str, str]]]] = []
    for r in rows:
        cid = r.get("case_id", "")
        if not cid:
            continue
        if not groups or groups[-1][0] != cid:
            groups.append((cid, []))
        groups[-1][1].append(r)
    return groups


def base_rounds(rows: list[dict[str, str]]) -> int:
    return sum(1 for r in rows if r.get("stage", "").lower().startswith("base"))


UPLOAD_MODES = ("all_at_once", "per_case")


def select_cases(groups: list[tuple[str, list[dict[str, str]]]], wanted: list[str]) -> tuple[list, list[str], str]:
    """(selected groups in csv order, ids skipped because they have no BaseGame round, error).

    ``wanted`` empty = every case. A case without a BaseGame round cannot be uploaded (a FreeSpin row must follow a
    BaseGame row) and has nothing to play, so it is skipped rather than failing the run.
    """
    ids = [c for c, _ in groups]
    unknown = [c for c in wanted if c not in ids]
    if unknown:
        return [], [], f"case_ids not found: {', '.join(unknown)}; cases: {', '.join(ids)}"
    chosen = [g for g in groups if not wanted or g[0] in wanted]
    selected = [g for g in chosen if base_rounds(g[1])]
    skipped = [c for c, rs in chosen if not base_rounds(rs)]
    if not selected:
        return [], skipped, "no selected case has a BaseGame round"
    return selected, skipped, ""


def as_list(value: Any) -> list[str]:
    if value is None or value == "":
        return []
    if isinstance(value, str):
        return [x.strip() for x in re.split(r"[,\n]", value) if x.strip()]
    return [str(x).strip() for x in value if str(x).strip()]


def run_file_url(path: str | Path | None) -> str | None:
    """URL of a file under RUNS_DIR via GET /api/executions/runs/{eid}/{tool}/{file} (None when outside)."""
    if not path:
        return None
    try:
        rel = Path(path).resolve().relative_to(RUNS_DIR.resolve())
    except ValueError:
        return None
    if len(rel.parts) < 3:
        return None
    return "/api/executions/runs/" + "/".join(quote(p) for p in rel.parts)


def _short(data: dict | None, keys: tuple[str, ...]) -> str:
    return ", ".join(f"{k}={data[k]}" for k in keys if data and data.get(k) is not None)


def to_harness_event(tool: str, evt: dict) -> dict:
    """One engine event -> a harness_event for the ExecutionConsole (raw event kept under ``pcpv``)."""
    kind, step = evt.get("type"), evt.get("step") or tool
    status, content = "running", ""
    if kind == "log":
        content = f"[{step}] {evt.get('msg', '')}"
        status = "warning" if evt.get("level") == "warn" else "running"
    elif kind == "round":
        d = evt.get("data") or {}
        if step == "play":
            seeds = "; ".join(d.get("seeds") or [])
            content = f"[play] {d.get('label')} · txn {d.get('txn')} · win {d.get('win')}" + (f" · seeds {seeds}" if seeds else "")
        elif step == "verify_session":
            failed = "; ".join(d.get("failed") or [])
            content = (f"[verify] txn {d.get('txn')} {d.get('caseId')} r{d.get('round')}: {d.get('status')}"
                       + (f" {failed}" if failed else "") + (f" {d.get('error')}" if d.get("status") == "ERROR" else ""))
            status = "success" if d.get("status") == "PASS" else "warning"
        else:
            content = f"[{step}] {d.get('txn')}: {d.get('status')}"
    elif kind == "report":
        content = f"[{step}] report ({evt.get('kind')}): {evt.get('path')}"
    elif kind == "result":
        d = {k: v for k, v in (evt.get("data") or {}).items() if k != "csv"}  # import_testdata's inline csv
        evt = {**evt, "data": d}
        content = f"[{step}] done" + (f": {_short(d, ('pass', 'fail', 'notPlayed', 'extra', 'played', 'sessionId', 'transactions', 'rounds', 'label'))}" if d else "")
        status = "success"
    elif kind == "error":
        content, status = f"[{step}] ERROR {evt.get('msg', '')}", "error"
    return progress.event(content, tool=tool, status=status, pcpv=evt)


# ------------------------------------------------------------------ base class

def _p(name: str, typ: str = "string", desc: str = "", *, required: bool = False, default: Any = None) -> ToolParameter:
    return ToolParameter(name=name, type=typ, description=desc, required=required, default=default)


P_GAME_URL = lambda req=True: _p("game_url", desc="Complete game launch URL (gtpNNN host, moduleId, clientId, username, password)", required=req)  # noqa: E731
P_PACKAGE = lambda req=True: _p("package_dir", desc="Root folder of the game's PlayCheck package (has playreview.manifest.json)", required=req)  # noqa: E731
P_RUN_DIR = _p("run_dir", desc="Run folder shared by step tools (config.json, reports/, fixtures/, uploads/). Default: this tool's own work folder")
P_KEY = _p("key_file", desc="Path of slot-core's TestDataPlugin.js (Axiom key). Default lookup: PCPV_KEY_FILE, the PCPV tool's imported key, engines/pcpv/keys")
P_SHOT = _p("event_shot_delay_ms", "number", "Delay before the per-event game screenshot", default=3000)


class _PcpvTool(ToolPlugin):
    name = ""
    description = ""
    params: list[ToolParameter] = []
    timeout = 600
    needs_browser = True

    @property
    def info(self) -> ToolInfo:
        return ToolInfo(name=self.name, description=self.description,
                        inputSchema=ToolInputSchema(properties=self.params),
                        permissions=["process:node", "network", "browser"] if self.needs_browser else ["process:node"],
                        timeout_seconds=self.timeout, version=PLUGIN_VERSION)

    # -- shared plumbing --------------------------------------------------------------------------
    def runtime_problem(self, browser: bool | None = None) -> str:
        st = pcpv_runtime.check()
        browser = self.needs_browser if browser is None else browser
        problems = st.problems if browser else [p for p in st.problems if "not installed" not in p and "playwright" not in p]
        return "pcpv_runtime_missing: " + "; ".join(problems) if problems else ""

    @staticmethod
    def run_dir(params: dict, ctx: HarnessContext) -> Path:
        d = Path(params.get("run_dir") or ctx.work_dir or (RUNS_DIR / ctx.execution_id / "pcpv")).resolve()
        d.mkdir(parents=True, exist_ok=True)
        return d

    @staticmethod
    def write_config(run_dir: Path, *, game_url: str, package_dir: str, key_file: Path | None = None,
                     event_shot_delay_ms: int = 3000) -> Path:
        tpl = json.loads((pcpv_runtime.engine_dir() / "app" / "config.template.json").read_text(encoding="utf-8-sig"))
        cfg = {**tpl, "gameUrl": game_url, "playcheckPackage": str(Path(package_dir).resolve()),
               "eventShotDelayMs": int(event_shot_delay_ms or 3000), "playcheckSessionId": None}
        if key_file is not None:
            cfg["testDataPluginFile"] = str(key_file)
        path = run_dir / "config.json"
        path.write_text(json.dumps(cfg, indent=2), encoding="utf-8")
        return path

    def runner(self, ctx: HarnessContext, run_dir: Path, config: Path | None = None) -> NodeStepRunner:
        PCPV_DATA.mkdir(parents=True, exist_ok=True)
        extra = {"AUTOTEST_DATA": str(run_dir), "AUTOTEST_PROFILE": str(PCPV_DATA / "profile"),
                 "GT_PROFILE": str(PCPV_DATA / "profile-gametechnology")}
        if config is not None:
            extra["AUTOTEST_CONFIG"] = str(config)

        async def forward(evt: dict) -> None:
            await progress.emit(ctx.execution_id, to_harness_event(self.name, evt))

        return NodeStepRunner(cwd=run_dir, env=pcpv_runtime.engine_env(extra), on_event=forward)

    @contextlib.contextmanager
    def cancellable(self, ctx: HarnessContext, runner: NodeStepRunner):
        """Stop (POST /api/executions/{id}/cancel) ends the running step's whole process tree."""
        cancellation.register(ctx.execution_id, runner.cancel)
        try:
            yield
        finally:
            cancellation.unregister(ctx.execution_id)

    async def say(self, ctx: HarnessContext, text: str, status: str = "running") -> None:
        await progress.emit(ctx.execution_id, progress.event(text, tool=self.name, status=status))

    @staticmethod
    def failed(step: StepOutcome, content: Any = None) -> ToolResult:
        return ToolResult(success=False, error=("cancelled: " if step.cancelled else "") + step.describe_failure(),
                          content=content)

    def check_game(self, params: dict, *, package: bool = True) -> str:
        if problem := game_url_problem(params.get("game_url", "")):
            return problem
        if package:
            return package_problem(params.get("package_dir", ""), parse_game_url(params["game_url"])["moduleId"])
        return ""

    async def import_cases(self, runner: NodeStepRunner, testdata_dir: str, run_dir: Path) -> tuple[StepOutcome, list[dict[str, str]]]:
        all_csv = run_dir / "cases.all.csv"
        imp = await runner.run("import_testdata", pcpv_runtime.command("import_testdata", testdata_dir, "--out", all_csv, ndjson=True),
                               timeout_sec=T_IMPORT)
        return imp, (read_cases_csv(all_csv) if imp.ok and all_csv.is_file() else [])


# ------------------------------------------------------------------ step tools

class PcpvFetchPackageTool(_PcpvTool):
    name = "pcpv_fetch_package"
    description = ("Download the newest PlayCheck build package of a game from its gametechnology.io Regulatory assets "
                   "page and unzip it (the tester signs in once in the tool's browser profile). Skipped - and "
                   "package_dir passed through - when no page URL is given.")
    params = [
        _p("gt_page_url", desc="gametechnology.io Regulatory assets URL (…/games/<id>-<name>/projects/<id>/dev/regulatoryAssets); empty = skip"),
        _p("package_dir", desc="Returned unchanged when the download is skipped"),
        _p("packages_dir", desc="Where packages are downloaded to (default: server/data/pcpv/packages)"),
        _p("release_id", desc="A specific PlayCheck release id instead of the newest"),
        _p("force", "boolean", "Download again even when the release is already there", default=False),
    ]
    timeout = T_FETCH

    async def _run_impl(self, params: dict[str, Any], ctx: HarnessContext) -> ToolResult:
        url = (params.get("gt_page_url") or "").strip()
        if not url:
            return ToolResult(success=True, content={"skipped": True, "package_dir": params.get("package_dir") or ""})
        if not re.match(r"^https://(www\.)?gametechnology\.io/games/\d+", url, re.I):
            return ToolResult(success=False, error="gt_page_url must be a gametechnology.io Regulatory assets URL (…/games/<id>-<name>/projects/<id>/dev/regulatoryAssets)")
        if problem := self.runtime_problem():
            return ToolResult(success=False, error=problem)
        run_dir = self.run_dir(params, ctx)
        out_dir = Path(params.get("packages_dir") or PCPV_DATA / "packages")
        args: list[Any] = ["--url", url, "--out", out_dir]
        if params.get("release_id"):
            args += ["--release", params["release_id"]]
        if params.get("force"):
            args.append("--force")
        runner = self.runner(ctx, run_dir)
        with self.cancellable(ctx, runner):
            step = await runner.run("fetch_package", pcpv_runtime.command("fetch_package", *args, ndjson=True), timeout_sec=T_FETCH)
        if not step.ok or not step.result:
            return self.failed(step)
        meta = step.result
        return ToolResult(success=True, content={"skipped": False, "package_dir": meta.get("dir"), "release_id": meta.get("releaseId"),
                                                 "label": meta.get("label"), "meta": meta})


class PcpvPreviewTool(_PcpvTool):
    name = "pcpv_preview"
    description = ("Package check + local preview (like `playreview preview`): reads the JS PlayReview package, runs its "
                   "templates and portugal_processor for each Veyron transaction given, and writes package-check.html.")
    params = [
        P_PACKAGE(),
        _p("veyron_dir", desc="Optional folder / file of Veyron transactions to render"),
        _p("langs", desc="Languages, comma-separated", default="en"),
        _p("currency", desc="Currency code", default="USD"),
        _p("sources", "boolean", "Also write the package's TypeScript sources", default=True),
        P_RUN_DIR,
    ]
    timeout = T_PREVIEW
    needs_browser = False

    async def _run_impl(self, params: dict[str, Any], ctx: HarnessContext) -> ToolResult:
        if package_modules(params["package_dir"]) is None:
            return ToolResult(success=False, error=package_problem(params["package_dir"]))
        if problem := self.runtime_problem():
            return ToolResult(success=False, error=problem)
        run_dir = self.run_dir(params, ctx)
        args: list[Any] = ["--pkg", params["package_dir"], "--out", run_dir / "package-check",
                           "--lang", params.get("langs") or "en", "--currency", params.get("currency") or "USD"]
        if params.get("veyron_dir"):
            args += ["--veyron", params["veyron_dir"]]
        if params.get("sources"):
            args.append("--sources")
        runner = self.runner(ctx, run_dir)
        with self.cancellable(ctx, runner):
            step = await runner.run("preview", pcpv_runtime.command("preview", *args, ndjson=True), timeout_sec=T_PREVIEW)
        if not step.ok or step.result is None:
            return self.failed(step)
        r = step.result
        verdict = "PASS" if not r.get("packageErrors") and not r.get("transactionsWithErrors") else "FAIL"
        return ToolResult(success=True, artifacts=[p for p in (r.get("report"), r.get("profile")) if p],
                          content={"verdict": verdict, **r, "package_dir": params["package_dir"],
                                   "report_url": run_file_url(r.get("report")), "transactions_detail": step.rounds})


class PcpvUploadTool(_PcpvTool):
    name = "pcpv_upload"
    description = ("Upload the selected cases (empty = all) as ONE testdata to the Axiom GTP of the game URL (clears the "
                   "account's previous testdata first); then play their base rounds with pcpv_play. With several "
                   "cases a free spin can take another case's FreeSpin seed - verify reports it; upload that case alone then.")
    params = [
        P_GAME_URL(), P_PACKAGE(),
        _p("testdata_dir", desc="Folder with the .testdata files (one file = one case)", required=True),
        _p("case_ids", "array", "Cases to upload (file names without .testdata); empty = all"),
        P_KEY, P_RUN_DIR,
    ]
    timeout = T_IMPORT + T_UPLOAD
    needs_browser = False

    async def _run_impl(self, params: dict[str, Any], ctx: HarnessContext) -> ToolResult:
        if problem := self.check_game(params) or self.runtime_problem():
            return ToolResult(success=False, error=problem)
        key = secrets.find_testdata_plugin_file(params.get("key_file"))
        if not key.ok:
            return ToolResult(success=False, error=f"key_file: {key.problem}")
        run_dir = self.run_dir(params, ctx)
        config = self.write_config(run_dir, game_url=params["game_url"], package_dir=params["package_dir"], key_file=key.path)
        runner = self.runner(ctx, run_dir, config)
        with self.cancellable(ctx, runner):
            imp, rows = await self.import_cases(runner, params["testdata_dir"], run_dir)
            if not imp.ok:
                return self.failed(imp)
            selected, skipped, problem = select_cases(group_cases(rows), as_list(params.get("case_ids")))
            if problem:
                return ToolResult(success=False, error=problem)
            cases_csv = run_dir / "cases.csv"  # what pcpv_verify's cases_csv should be for this upload
            write_cases_csv(cases_csv, [r for _, rs in selected for r in rs])
            up = await runner.run("upload", pcpv_runtime.command("upload", cases_csv, ndjson=True), timeout_sec=T_UPLOAD)
        if not up.ok or up.result is None:
            return self.failed(up)
        return ToolResult(success=True, content={**up.result, "case_ids": [c for c, _ in selected], "skipped": skipped,
                                                 "base_rounds": sum(base_rounds(rs) for _, rs in selected),
                                                 "cases_csv": str(cases_csv), "run_dir": str(run_dir), "key_source": key.source})


class PcpvPlayTool(_PcpvTool):
    name = "pcpv_play"
    description = ("Auto-play N rounds of the uploaded testdata in the tool's browser profile (per-event screenshots, "
                   "video). Returns the PlayCheck session id and transaction numbers for pcpv_export.")
    params = [
        P_GAME_URL(), P_PACKAGE(),
        _p("rounds", "number", "Base-game rounds to play (free spins of a round are played to the end)", required=True),
        P_SHOT, P_RUN_DIR,
    ]
    timeout = 6 * 3600

    async def _run_impl(self, params: dict[str, Any], ctx: HarnessContext) -> ToolResult:
        n = int(params.get("rounds") or 0)
        if n < 1:
            return ToolResult(success=False, error="rounds must be at least 1")
        if problem := self.check_game(params) or self.runtime_problem():
            return ToolResult(success=False, error=problem)
        run_dir = self.run_dir(params, ctx)
        config = self.write_config(run_dir, game_url=params["game_url"], package_dir=params["package_dir"],
                                   event_shot_delay_ms=params.get("event_shot_delay_ms") or 3000)
        runner = self.runner(ctx, run_dir, config)
        with self.cancellable(ctx, runner), keep_awake():
            step = await runner.run("play", pcpv_runtime.command("play", n, ndjson=True), timeout_sec=n * ROUND_TIMEOUT_S + 300)
        content = {**(step.result or {}), "rounds_detail": step.rounds, "run_dir": str(run_dir)}
        if step.cancelled or step.timed_out or step.result is None:
            return self.failed(step, content)
        if step.error:  # play stopped early; the rounds played so far are still valid
            content["incomplete"] = step.error.get("msg")
        return ToolResult(success=True, content=content)


class PcpvExportTool(_PcpvTool):
    name = "pcpv_export"
    description = "Download the Veyron data of a PlayCheck login session's transactions (PlayCheck ListGames, all pages)."
    params = [
        P_GAME_URL(), P_PACKAGE(),
        _p("session_id", desc="PlayCheck session id (pcpv_play returns it)", required=True),
        _p("from_txn", "number", "First transaction number"),
        _p("to_txn", "number", "Last transaction number"),
        P_RUN_DIR,
    ]
    timeout = T_EXPORT

    async def _run_impl(self, params: dict[str, Any], ctx: HarnessContext) -> ToolResult:
        if problem := self.check_game(params) or self.runtime_problem():
            return ToolResult(success=False, error=problem)
        run_dir = self.run_dir(params, ctx)
        config = self.write_config(run_dir, game_url=params["game_url"], package_dir=params["package_dir"])
        args: list[Any] = [params["session_id"]]
        if params.get("from_txn") is not None:
            args += ["--from", int(params["from_txn"])]
        if params.get("to_txn") is not None:
            args += ["--to", int(params["to_txn"])]
        runner = self.runner(ctx, run_dir, config)
        with self.cancellable(ctx, runner):
            step = await runner.run("export_session", pcpv_runtime.command("export_session", *args, ndjson=True), timeout_sec=T_EXPORT)
        if not step.ok or step.result is None:
            return self.failed(step)
        return ToolResult(success=True, content={**step.result, "run_dir": str(run_dir)})


class PcpvVerifyTool(_PcpvTool):
    name = "pcpv_verify"
    description = ("Verify exported Veyron transactions against the cases: seed mapping, cheat hit, expected-result rules, "
                   "local PlayCheck render and Portugal plugin, and (online) the live PlayCheck / Portugal report.")
    params = [
        P_GAME_URL(), P_PACKAGE(),
        _p("fixtures_dir", desc="Exported transactions folder (pcpv_export's dir)", required=True),
        _p("cases_csv", desc="cases.csv of the run (maps transactions to cases); empty = checks without expectations"),
        _p("from_txn", "number", "First transaction number to verify"),
        _p("session_id", desc="PlayCheck session id for the online comparison; empty = offline only"),
        P_RUN_DIR,
    ]
    timeout = T_VERIFY

    async def _run_impl(self, params: dict[str, Any], ctx: HarnessContext) -> ToolResult:
        online = bool(params.get("session_id"))
        if problem := self.check_game(params) or self.runtime_problem(browser=online):
            return ToolResult(success=False, error=problem)
        if not Path(params["fixtures_dir"]).is_dir():
            return ToolResult(success=False, error=f"fixtures_dir not found: {params['fixtures_dir']}")
        run_dir = self.run_dir(params, ctx)
        config = self.write_config(run_dir, game_url=params["game_url"], package_dir=params["package_dir"])
        runner = self.runner(ctx, run_dir, config)
        with self.cancellable(ctx, runner):
            step = await runner.run("verify_session", verify_command(params["fixtures_dir"], params.get("cases_csv"),
                                                                    params.get("from_txn"), params.get("session_id")),
                                    timeout_sec=T_VERIFY)
        return verify_result(step)


def verify_command(fixtures: str | Path, cases_csv: str | Path | None, from_txn: Any, session_id: Any) -> list[str]:
    args: list[Any] = [fixtures]
    if cases_csv:
        args += ["--cases", cases_csv]
    if from_txn not in (None, ""):
        args += ["--from", int(from_txn)]
    if session_id:
        args += ["--online", session_id]
    return pcpv_runtime.command("verify_session", *args, ndjson=True)


def verify_result(step: StepOutcome, extra: dict | None = None) -> ToolResult:
    if step.result is None or step.cancelled or step.timed_out:
        return _PcpvTool.failed(step, extra)
    r = step.result
    verdict = "PASS" if not r.get("fail") and not (extra or {}).get("incomplete") else "FAIL"
    content = {"verdict": verdict, **r, **(extra or {}), "report_url": run_file_url(r.get("report")),
               "review_url": run_file_url(r.get("review")), "rounds_detail": step.rounds}
    return ToolResult(success=True, content=content, artifacts=[p for p in (r.get("report"), r.get("review")) if p])


# ------------------------------------------------------------------ orchestrator

class PcpvRunTool(_PcpvTool):
    name = "pcpv_run"
    description = ("Full PlayCheck & Portugal outcome run in one call: import the testdata folder, upload the selected "
                   "cases (empty = all) - by default together in one upload, or one case at a time with "
                   "upload_mode=per_case - play their rounds, export the PlayCheck session and verify every transaction "
                   "offline + online. Holds the execution queue for the whole run; Stop ends the running step's "
                   "node / Chromium / ffmpeg process tree.")
    params = [
        P_GAME_URL(), P_PACKAGE(),
        _p("testdata_dir", desc="Folder with the .testdata files (one file = one case)", required=True),
        _p("case_ids", "array", "Cases to run (file names without .testdata); empty = all"),
        ToolParameter(name="upload_mode", type="string", default="all_at_once", enum=list(UPLOAD_MODES),
                      description="all_at_once: the selected cases in ONE upload, then all their rounds are played; "
                                  "per_case: each case uploaded and played before the next (use it when a free spin "
                                  "took another case's seed)"),
        P_KEY, P_SHOT,
        _p("online", "boolean", "Compare with the live PlayCheck / Portugal report as well", default=True),
    ]
    timeout = 8 * 3600

    async def _run_impl(self, params: dict[str, Any], ctx: HarnessContext) -> ToolResult:
        if problem := self.check_game(params) or self.runtime_problem():
            return ToolResult(success=False, error=problem)
        key = secrets.find_testdata_plugin_file(params.get("key_file"))
        if not key.ok:
            return ToolResult(success=False, error=f"key_file: {key.problem}")
        run_dir = self.run_dir({}, ctx)
        config = self.write_config(run_dir, game_url=params["game_url"], package_dir=params["package_dir"], key_file=key.path,
                                   event_shot_delay_ms=params.get("event_shot_delay_ms") or 3000)
        runner = self.runner(ctx, run_dir, config)
        with self.cancellable(ctx, runner), keep_awake():
            return await self._run(runner, params, ctx, run_dir)

    async def _run(self, runner: NodeStepRunner, params: dict, ctx: HarnessContext, run_dir: Path) -> ToolResult:
        mode = params.get("upload_mode") or "all_at_once"
        if mode not in UPLOAD_MODES:
            return ToolResult(success=False, error=f"upload_mode must be one of {', '.join(UPLOAD_MODES)}")
        await self.say(ctx, f"Run folder: {run_dir}")
        imp, rows = await self.import_cases(runner, params["testdata_dir"], run_dir)
        if not imp.ok:
            return self.failed(imp)
        groups, skipped, problem = select_cases(group_cases(rows), as_list(params.get("case_ids")))
        if problem:
            return ToolResult(success=False, error=problem + (f" in {params['testdata_dir']}" if "BaseGame" in problem else ""))
        cases_csv = run_dir / "cases.csv"
        write_cases_csv(cases_csv, [r for _, rs in groups for r in rs])
        planned = sum(base_rounds(rs) for _, rs in groups)
        if skipped:
            await self.say(ctx, f"Skipped (no BaseGame round): {', '.join(skipped)}", "warning")
        # one batch = one upload followed by playing its base rounds
        if mode == "per_case":
            batches = [(cid, [cid], rs) for cid, rs in groups]
            await self.say(ctx, f"Cases: {len(groups)} case(s), {planned} round(s) - each case uploaded and played on its own")
        else:
            batches = [(f"{len(groups)} case(s)", [c for c, _ in groups], [r for _, rs in groups for r in rs])]
            await self.say(ctx, f"Cases: {len(groups)} case(s), {planned} round(s) - one upload, then all rounds are played")
            if len(groups) > 1 and any(not r.get("stage", "").lower().startswith("base") for _, rs in groups for r in rs):
                await self.say(ctx, "Several cases with free spins in one upload: if verify shows a free spin with "
                                    "another case's seed, rerun those cases with upload_mode=per_case", "warning")

        state: dict[str, Any] = {"run_dir": str(run_dir), "cases_csv": str(cases_csv), "upload_mode": mode,
                                 "cases": [c for c, _ in groups], "skipped": skipped, "rounds_planned": planned,
                                 "rounds_played": 0, "batches": [], "session_ids": [], "first_txn": None, "incomplete": None}
        for k, (label, ids, rs) in enumerate(batches, start=1):
            n = base_rounds(rs)
            batch_csv = cases_csv if mode == "all_at_once" else run_dir / "uploads" / f"case_{k:02d}.csv"
            if batch_csv != cases_csv:
                write_cases_csv(batch_csv, rs)
            tag = f"[{k}/{len(batches)}] {label}" if mode == "per_case" else label
            await self.say(ctx, f"{tag}: uploading testdata ({n} round(s))")
            up = await runner.run("upload", pcpv_runtime.command("upload", batch_csv, ndjson=True), timeout_sec=T_UPLOAD)
            if not up.ok:
                if up.cancelled:
                    break
                return self.failed(up, state)
            await self.say(ctx, f"{tag}: playing {n} round(s) - do not touch the game window")
            pl = await runner.run("play", pcpv_runtime.command("play", n, ndjson=True), timeout_sec=n * ROUND_TIMEOUT_S + 300)
            # a "resume" round finishes a pending round of an earlier session; from the 2nd batch on it is this
            # run's own previous round (the tool counts it the same way)
            counted = [r for r in pl.rounds if r.get("label") != "resume" or k > 1]
            for r in pl.rounds:
                sid = r.get("sessionId")
                if sid and str(sid) not in state["session_ids"]:
                    state["session_ids"].append(str(sid))
            if state["first_txn"] is None and counted and counted[0].get("txn"):
                state["first_txn"] = int(counted[0]["txn"])
            state["rounds_played"] += len(counted)
            state["batches"].append({"cases": ids, "rounds": n, "played": len(counted),
                                     "txns": [r.get("txn") for r in counted]})
            if pl.cancelled:
                break
            if len(counted) < n:
                reason = (pl.error or {}).get("msg") or ("timed out" if pl.timed_out else "the game window was closed")
                state["incomplete"] = f"{label}: {len(counted)}/{n} round(s) played - {reason}"
                await self.say(ctx, f"Stopping the play phase: {state['incomplete']}; exporting and verifying what was played", "warning")
                break

        if runner.cancel_requested:
            return ToolResult(success=False, content=state,
                              error=f"cancelled: stopped by the user after {state['rounds_played']}/{planned} round(s)")
        if not state["rounds_played"] or not state["session_ids"] or state["first_txn"] is None:
            return ToolResult(success=False, content=state,
                              error="no round was played" + (f" ({state['incomplete']})" if state["incomplete"] else ""))
        session_id = state["session_ids"][-1]
        if len(state["session_ids"]) > 1:
            await self.say(ctx, f"Rounds were played in {len(state['session_ids'])} PlayCheck sessions ({', '.join(state['session_ids'])}); "
                                f"exporting {session_id} - rounds of the others show as not played", "warning")
        state["session_id"] = session_id

        await self.say(ctx, f"Exporting the transactions of session {session_id} from PlayCheck (from {state['first_txn']})")
        ex = await runner.run("export_session", pcpv_runtime.command("export_session", session_id, "--from", state["first_txn"], ndjson=True),
                              timeout_sec=T_EXPORT)
        if not ex.ok or not ex.result:
            return self.failed(ex, state)
        state["fixtures_dir"] = ex.result.get("dir")

        await self.say(ctx, "Comparing offline + online, writing the report")
        ver = await runner.run("verify_session", verify_command(state["fixtures_dir"], cases_csv, state["first_txn"],
                                                                session_id if params.get("online", True) else None),
                               timeout_sec=T_VERIFY)
        res = verify_result(ver, state)
        if res.success:
            c = res.content
            await self.say(ctx, f"Done: {c.get('pass', 0)} round(s) PASS, {c.get('fail', 0)} FAIL"
                                + (f" (incl. {c['notPlayed']} not played)" if c.get("notPlayed") else "")
                                + (f" · {c['extra']} extra spin(s)" if c.get("extra") else ""),
                           "success" if c["verdict"] == "PASS" else "warning")
        return res


PCPV_TOOLS = [PcpvFetchPackageTool(), PcpvPreviewTool(), PcpvUploadTool(), PcpvPlayTool(), PcpvExportTool(),
              PcpvVerifyTool(), PcpvRunTool()]
