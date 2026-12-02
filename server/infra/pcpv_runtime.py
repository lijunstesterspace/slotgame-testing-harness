"""Runtime of the PCPV engine (``engines/pcpv``, the PlayCheck & Portugal verification tool's scripts).

Where the engine's Node, scripts and browsers are, and the environment a PCPV child process gets.

Playwright isolation: the engine runs Node Playwright 1.49.1 with its own Chromium (chromium-1148) in
``engines/pcpv/browsers``. ``PLAYWRIGHT_BROWSERS_PATH`` is set only in the env dict built by
:func:`engine_env` and handed to the child process. The harness's own ``os.environ`` is never changed, so the
harness's Python Playwright keeps its own browser lookup (installed Chrome / Edge, see ``launch_chromium``).

The runtime (``runtime/node.exe``, ``node_modules/``, ``browsers/``) is not in git; it is installed by
``engines/pcpv/setup-runtime.ps1``.
"""
from __future__ import annotations

import json
import os
import shutil
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Mapping

# The version pinned by engines/pcpv/package-lock.json.
PLAYWRIGHT_VERSION = "1.49.1"
# Browsers the engine uses (chromium for play / export / fetch_package, ffmpeg for play's video).
REQUIRED_BROWSERS = ("chromium", "ffmpeg")
# Machine-readable output of the scripts (--ndjson, engines/pcpv/app/lib/output.mjs): one JSON object per stdout line,
# {"v": 1, "type": <EVENT_TYPES>, "step": <script>, ...}. Exit codes: 0 ran to the end (FAIL verdicts are results),
# 1 runtime error, 2 bad input / precondition.
NDJSON_VERSION = 1
EVENT_TYPES = ("log", "round", "report", "result", "error")
EXIT_OK, EXIT_ERROR, EXIT_INPUT = 0, 1, 2
# Standalone CLI scripts in engines/pcpv/app (see docs/pcpv-integration-plan.md section 2).
SCRIPTS = (
    "import_testdata", "upload", "play", "export_session", "verify_session", "fetch_package", "preview",
)

# server/infra/pcpv_runtime.py -> repo root (or the PyInstaller _MEIPASS dir, which mirrors the repo layout)
_ROOT = Path(__file__).resolve().parents[2]


def engine_dir() -> Path:
    """engines/pcpv; ``PCPV_ENGINE_DIR`` overrides it (tests, a runtime outside the repo)."""
    override = os.environ.get("PCPV_ENGINE_DIR")
    return Path(override).resolve() if override else _ROOT / "engines" / "pcpv"


def browsers_dir(engine: Path | None = None) -> Path:
    return (engine or engine_dir()) / "browsers"


def node_executable(engine: Path | None = None) -> Path | None:
    """The engine's portable node (runtime/node.exe); else ``PCPV_NODE``; else node on PATH (development)."""
    engine = engine or engine_dir()
    bundled = engine / "runtime" / ("node.exe" if sys.platform == "win32" else "node")
    if bundled.is_file():
        return bundled
    env_node = os.environ.get("PCPV_NODE")
    if env_node and Path(env_node).is_file():
        return Path(env_node)
    on_path = shutil.which("node")
    return Path(on_path) if on_path else None


def script_path(name: str, engine: Path | None = None) -> Path:
    if name not in SCRIPTS:
        raise ValueError(f"unknown PCPV script {name!r}; expected one of {', '.join(SCRIPTS)}")
    return (engine or engine_dir()) / "app" / f"{name}.mjs"


def engine_env(extra: Mapping[str, str] | None = None, base: Mapping[str, str] | None = None) -> dict[str, str]:
    """A new environment for a PCPV child process; ``os.environ`` itself is left unchanged.

    ``extra`` carries the per-run contract (``AUTOTEST_CONFIG``, ``AUTOTEST_DATA``, ``AUTOTEST_PROFILE``,
    ``GT_PROFILE``). ``PLAYWRIGHT_BROWSERS_PATH`` always points at the engine's own browsers folder; an
    ``extra`` value for it is ignored so the two Playwright installations cannot be mixed by accident.
    """
    env = dict(os.environ if base is None else base)
    env.update({k: str(v) for k, v in (extra or {}).items()})
    env["PLAYWRIGHT_BROWSERS_PATH"] = str(browsers_dir())
    return env


def command(name: str, *args: object, ndjson: bool = False) -> list[str]:
    """``[node, engines/pcpv/app/<name>.mjs, *args]`` (+ ``--ndjson``); raises if no node is available."""
    node = node_executable()
    if node is None:
        raise RuntimeError("PCPV engine: no node.exe - run engines\\pcpv\\setup-runtime.ps1")
    return [str(node), str(script_path(name)), *map(str, args), *(["--ndjson"] if ndjson else [])]


def parse_event(line: str) -> dict:
    """One stdout line of a script started with ``--ndjson`` -> its event dict.

    Anything that is not a valid event (it should not happen: the engine routes every console call into the stream,
    but e.g. a native crash message could still appear) comes back as a ``warn`` log event carrying the raw text,
    so nothing is lost and callers only ever handle the five event types.
    """
    text = line.strip()
    try:
        event = json.loads(text)
    except ValueError:
        event = None
    if (not isinstance(event, dict) or event.get("v") != NDJSON_VERSION
            or event.get("type") not in EVENT_TYPES):
        return {"v": NDJSON_VERSION, "type": "log", "step": None, "level": "warn", "msg": text}
    return event


@dataclass
class RuntimeStatus:
    engine: str
    node: str | None
    playwright_version: str | None
    browsers: dict[str, bool] = field(default_factory=dict)  # e.g. {"chromium-1148": True, "ffmpeg-1010": False}
    problems: list[str] = field(default_factory=list)

    @property
    def ok(self) -> bool:
        return not self.problems


def _json(path: Path) -> dict | None:
    try:
        return json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return None


def check(engine: Path | None = None) -> RuntimeStatus:
    """What is installed, without starting node (cheap enough for an environment check / health route)."""
    engine = engine or engine_dir()
    node = node_executable(engine)
    pkg = _json(engine / "node_modules" / "playwright" / "package.json")
    status = RuntimeStatus(engine=str(engine), node=str(node) if node else None,
                           playwright_version=(pkg or {}).get("version"))
    if not (engine / "app" / "verify_session.mjs").is_file():
        status.problems.append(f"engine scripts not found in {engine / 'app'}")
    if node is None:
        status.problems.append("no node.exe (engines/pcpv/runtime) - run engines\\pcpv\\setup-runtime.ps1")
    if status.playwright_version is None:
        status.problems.append("node_modules/playwright missing - run engines\\pcpv\\setup-runtime.ps1")
    elif status.playwright_version != PLAYWRIGHT_VERSION:
        status.problems.append(f"node_modules has playwright {status.playwright_version}, the engine pins {PLAYWRIGHT_VERSION}")
    revisions = _json(engine / "node_modules" / "playwright-core" / "browsers.json") or {}
    for b in revisions.get("browsers", []):
        if b.get("name") in REQUIRED_BROWSERS:
            name = f"{b['name']}-{b['revision']}"
            status.browsers[name] = (browsers_dir(engine) / name / "INSTALLATION_COMPLETE").is_file()
            if not status.browsers[name]:
                status.problems.append(f"{name} not installed in {browsers_dir(engine)}")
    return status

