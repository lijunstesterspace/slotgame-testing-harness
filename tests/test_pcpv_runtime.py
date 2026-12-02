"""PCPV engine runtime: paths, the isolated Playwright browsers folder, and the install check."""
import asyncio
import json
import os
import sys
from pathlib import Path

import pytest

from server.infra import pcpv_runtime, process_runner

REPO = Path(__file__).resolve().parents[1]


def _fake_engine(tmp: Path, *, playwright="1.49.1", browsers=("chromium-1148", "ffmpeg-1010"), node=True) -> Path:
    eng = tmp / "pcpv"
    (eng / "app").mkdir(parents=True)
    (eng / "app" / "verify_session.mjs").write_text("// stub", encoding="utf-8")
    if node:
        (eng / "runtime").mkdir()
        (eng / "runtime" / ("node.exe" if sys.platform == "win32" else "node")).write_text("", encoding="utf-8")
    if playwright:
        (eng / "node_modules" / "playwright").mkdir(parents=True)
        (eng / "node_modules" / "playwright" / "package.json").write_text(json.dumps({"version": playwright}))
        (eng / "node_modules" / "playwright-core").mkdir(parents=True)
        (eng / "node_modules" / "playwright-core" / "browsers.json").write_text(json.dumps({"browsers": [
            {"name": "chromium", "revision": "1148"}, {"name": "firefox", "revision": "1466"},
            {"name": "ffmpeg", "revision": "1010"}]}))
    for b in browsers:
        (eng / "browsers" / b).mkdir(parents=True)
        (eng / "browsers" / b / "INSTALLATION_COMPLETE").write_text("")
    return eng


@pytest.fixture
def engine(tmp_path, monkeypatch):
    eng = _fake_engine(tmp_path)
    monkeypatch.setenv("PCPV_ENGINE_DIR", str(eng))
    return eng


def test_default_engine_is_the_subtree_in_this_repo(monkeypatch):
    monkeypatch.delenv("PCPV_ENGINE_DIR", raising=False)
    assert pcpv_runtime.engine_dir() == REPO / "engines" / "pcpv"
    for name in pcpv_runtime.SCRIPTS:
        assert pcpv_runtime.script_path(name).is_file(), name


def test_lockfile_pins_the_playwright_the_runtime_expects():
    lock = json.loads((REPO / "engines" / "pcpv" / "package-lock.json").read_text(encoding="utf-8"))
    for pkg in ("playwright", "playwright-core"):
        assert lock["packages"][f"node_modules/{pkg}"]["version"] == pcpv_runtime.PLAYWRIGHT_VERSION


def test_engine_env_points_playwright_at_the_engine_browsers_only(engine, monkeypatch):
    monkeypatch.setenv("PLAYWRIGHT_BROWSERS_PATH", "C:/somewhere/ms-playwright")
    before = dict(os.environ)
    env = pcpv_runtime.engine_env({"AUTOTEST_DATA": "run1", "PLAYWRIGHT_BROWSERS_PATH": "x"})
    assert env["PLAYWRIGHT_BROWSERS_PATH"] == str(engine / "browsers")
    assert env["AUTOTEST_DATA"] == "run1"
    assert dict(os.environ) == before  # the harness's own environment is untouched


def test_engine_env_with_explicit_base():
    env = pcpv_runtime.engine_env(base={"PATH": "p"})
    assert set(env) == {"PATH", "PLAYWRIGHT_BROWSERS_PATH"}


def test_command_uses_the_bundled_node(engine):
    cmd = pcpv_runtime.command("verify_session", "fixtures/1", "--from", 5)
    assert Path(cmd[0]).parent == engine / "runtime"
    assert cmd[1:] == [str(engine / "app" / "verify_session.mjs"), "fixtures/1", "--from", "5"]


def test_unknown_script_is_rejected(engine):
    with pytest.raises(ValueError):
        pcpv_runtime.script_path("server")


def test_check_complete_runtime(engine):
    st = pcpv_runtime.check()
    assert st.ok, st.problems
    assert st.browsers == {"chromium-1148": True, "ffmpeg-1010": True}  # firefox is not required


def test_check_reports_what_is_missing(tmp_path, monkeypatch):
    eng = _fake_engine(tmp_path, playwright="1.50.0", browsers=("chromium-1148",), node=False)
    monkeypatch.setenv("PCPV_NODE", str(tmp_path / "missing-node"))
    monkeypatch.setattr(pcpv_runtime.shutil, "which", lambda _: None)
    st = pcpv_runtime.check(eng)
    assert not st.ok
    text = " | ".join(st.problems)
    assert "no node.exe" in text and "playwright 1.50.0" in text and "ffmpeg-1010 not installed" in text
    assert st.browsers == {"chromium-1148": True, "ffmpeg-1010": False}


def test_process_runner_passes_env(tmp_path):
    res = asyncio.run(process_runner.run(
        [sys.executable, "-c", "import os; print(os.environ.get('PLAYWRIGHT_BROWSERS_PATH'))"],
        tmp_path, env=pcpv_runtime.engine_env(base={"SYSTEMROOT": os.environ.get("SYSTEMROOT", "")})))
    assert res.returncode == 0
    assert res.stdout.strip() == str(pcpv_runtime.browsers_dir())
