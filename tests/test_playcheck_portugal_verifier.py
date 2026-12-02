"""playcheck_portugal_verifier: helpers, key lookup, and pcpv_run end to end against a fake engine.

The fake engine is a set of small node scripts with the real scripts' CLI and --ndjson events. They log every call
(step, argv, the cases each upload got, PLAYWRIGHT_BROWSERS_PATH) so the tests can check what pcpv_run does:
by default one upload of the selected cases and one play of all their rounds (upload_mode=per_case: one upload +
play per case), then one export and one verify - and Stop ending it.
"""
import asyncio
import json
import os
import shutil
import sys
from pathlib import Path

import pytest

from server.infra import cancellation, progress, secrets
from server.services import pcpv_progress
from server.tools.base import HarnessContext
from server.tools.impl import playcheck_portugal_verifier as pv

NODE = shutil.which("node")
needs_node = pytest.mark.skipif(NODE is None, reason="node not available")
GAME_URL = "https://gtp537-game.example.eu/launch/game100V96?moduleId=105271&clientId=40300&username=automate1&password=test1234$&productId=5007"


# ---------------------------------------------------------------- pure helpers

def test_parse_game_url_and_problems(tmp_path):
    g = pv.parse_game_url(GAME_URL)
    assert (g["gtp"], g["moduleId"], g["clientId"], g["user"], g["gameId"]) == (537, 105271, 40300, "automate1", "game100V96")
    assert pv.game_url_problem(GAME_URL) == ""
    assert "missing: clientId, user" in pv.game_url_problem("https://gtp537.example/x?moduleId=1")
    assert pv.game_url_problem("not a url").startswith("game_url must be")
    pkg = tmp_path / "pkg"
    pkg.mkdir()
    assert "no playreview.manifest.json" in pv.package_problem(str(pkg))
    (pkg / "playreview.manifest.json").write_text(json.dumps({"veyron": {"games": [{"module_id": "105271"}, {"module_id": 105272}]}}))
    assert pv.package_modules(str(pkg)) == [105271, 105272]
    assert pv.package_problem(str(pkg), 105271) == ""
    assert "module 999" in pv.package_problem(str(pkg), 999)


def test_cases_csv_roundtrip_and_grouping(tmp_path):
    rows = [
        {"case_id": "A", "stage": "BaseGame", "comment": 'win: 5, "big"', "batch": "1", "index": "2"},
        {"case_id": "A", "stage": "FreeSpin", "comment": "", "batch": "1", "index": "3"},
        {"case_id": "B", "stage": "BaseGame", "comment": "no win", "batch": "1", "index": "4", "expected": "NO_WIN"},
    ]
    f = tmp_path / "cases.csv"
    pv.write_cases_csv(f, rows)
    back = pv.read_cases_csv(f)
    assert [r["comment"] for r in back] == ['win: 5, "big"', "", "no win"]
    groups = pv.group_cases(back)
    assert [(c, len(rs), pv.base_rounds(rs)) for c, rs in groups] == [("A", 2, 1), ("B", 1, 1)]
    # the engine's import writes a BOM + CRLF; read_cases_csv takes both
    (tmp_path / "bom.csv").write_bytes("\ufeffcase_id,stage\r\nX,BaseGame\r\n".encode("utf-8"))
    assert pv.read_cases_csv(tmp_path / "bom.csv") == [{"case_id": "X", "stage": "BaseGame"}]
    assert pv.as_list("a, b\nc") == ["a", "b", "c"] and pv.as_list(["x", " "]) == ["x"] and pv.as_list(None) == []


def test_run_file_url(tmp_path, monkeypatch):
    monkeypatch.setattr(pv, "RUNS_DIR", tmp_path)
    f = tmp_path / "e1" / "pcpv_run" / "reports" / "session 1" / "index.html"
    assert pv.run_file_url(f) == "/api/executions/runs/e1/pcpv_run/reports/session%201/index.html"
    assert pv.run_file_url(tmp_path.parent / "x.html") is None and pv.run_file_url(None) is None


def test_to_harness_event():
    e = pv.to_harness_event("pcpv_run", {"v": 1, "type": "round", "step": "verify_session",
                                         "data": {"txn": 7, "caseId": "A", "round": 1, "status": "FAIL", "failed": ["WIN_X"]}})
    assert (e["type"], e["status"], e["content"]) == ("HARNESS_EVENT", "warning", "[verify] txn 7 A r1: FAIL WIN_X")
    e = pv.to_harness_event("pcpv_run", {"v": 1, "type": "result", "step": "import_testdata", "data": {"rows": 3, "csv": "big"}})
    assert "csv" not in e["pcpv"]["data"] and e["status"] == "success"
    assert pv.to_harness_event("t", {"type": "error", "step": "upload", "msg": "boom"})["status"] == "error"


def test_key_lookup_order(tmp_path, monkeypatch):
    good = tmp_path / "TestDataPlugin.js"
    good.write_text("export default { veyronToken: 'abc=' }")
    bad = tmp_path / "other.js"
    bad.write_text("nothing")
    monkeypatch.setenv("APPDATA", str(tmp_path / "appdata"))
    monkeypatch.setenv("PCPV_ENGINE_DIR", str(tmp_path / "engine"))
    monkeypatch.delenv("PCPV_KEY_FILE", raising=False)
    assert not secrets.find_testdata_plugin_file().ok
    monkeypatch.setenv("PCPV_KEY_FILE", str(good))
    k = secrets.find_testdata_plugin_file()
    assert k.ok and k.source == "PCPV_KEY_FILE"
    assert secrets.find_testdata_plugin_file(good).source == "explicit"
    assert "no veyronToken" in secrets.find_testdata_plugin_file(bad).problem
    assert "not found" in secrets.find_testdata_plugin_file(tmp_path / "missing.js").problem  # no silent fallback
    monkeypatch.delenv("PCPV_KEY_FILE")
    user = secrets.user_key_file()
    user.parent.mkdir(parents=True)
    user.write_text("veyronToken: 'x'")
    assert secrets.find_testdata_plugin_file().source == "user key"


# ---------------------------------------------------------------- fake engine

class MemStore:
    """Stands in for harness.db's executions.progress_json."""

    def __init__(self):
        self.rows: dict[str, dict] = {}
        self.saves = 0

    async def save_progress(self, eid, prog):
        self.rows[eid] = json.loads(json.dumps(prog))
        self.saves += 1
        return True

    async def get_progress(self, eid):
        return json.loads(json.dumps(self.rows[eid])) if eid in self.rows else None


FAKE = {
    "lib.mjs": r"""
import fs from 'node:fs'; import path from 'node:path';
export const out = (step) => {
  const i = process.argv.indexOf('--ndjson'); if (i >= 0) process.argv.splice(i, 1);
  const ev = (type, f) => process.stdout.write(JSON.stringify({ v: 1, type, step, ...f }) + '\n');
  fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ step, argv: process.argv.slice(2), browsers: process.env.PLAYWRIGHT_BROWSERS_PATH ?? null }) + '\n');
  return ev;
};
export const data = () => process.env.AUTOTEST_DATA;
export const count = (name) => { const f = path.join(data(), name); const n = fs.existsSync(f) ? +fs.readFileSync(f, 'utf8') + 1 : 1; fs.writeFileSync(f, String(n)); return n; };
""",
    "import_testdata.mjs": r"""
import fs from 'node:fs'; import { out } from './lib.mjs';
const ev = out('import_testdata'); const o = process.argv[process.argv.indexOf('--out') + 1];
fs.writeFileSync(o, '\ufeffcase_id,stage,comment,batch,index,token,random,expected,note\r\n'
  + 'A,BaseGame,first,1,1,,,,\r\nA,FreeSpin,,1,2,,,,\r\nA,BaseGame,"two, quoted",1,3,,,,\r\nB,BaseGame,b,1,4,,,NO_WIN,\r\nC,FreeSpin,orphan,1,5,,,,\r\n');
ev('result', { data: { cases: ['A', 'B', 'C'], rows: 5, file: o } });
""",
    "upload.mjs": r"""
import fs from 'node:fs'; import path from 'node:path'; import { out, data } from './lib.mjs';
const ev = out('upload'); const csv = fs.readFileSync(process.argv[2], 'utf8');
const cases = [...new Set(csv.trim().split('\n').slice(1).map((l) => l.split(',')[0]))];
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ step: 'upload-cases', cases }) + '\n');
// like the server: a new upload starts its BaseGame entries from the top (play takes them in order)
const cols = (l) => [...l.replace(/\r$/, '').matchAll(/("(?:[^"]|"")*"|[^,]*)(,|$)/g)].slice(0, -1).map((m) => m[1]);
const seeds = csv.trim().split('\n').slice(1).map(cols).filter((c) => c[1] === 'BaseGame').map((c) => `${c[3]}/${c[4]}`);
fs.writeFileSync(path.join(data(), 'queue.json'), JSON.stringify(seeds)); fs.writeFileSync(path.join(data(), 'queue.pos'), '0');
ev('result', { data: { cases, rounds: csv.split('\n').filter((l) => l.includes(',BaseGame,')).length } });
""",
    "play.mjs": r"""
import fs from 'node:fs'; import path from 'node:path'; import { out, count, data } from './lib.mjs';
const ev = out('play'); const n = +process.argv[2]; const call = count('plays.txt');
const nextSeed = () => { const q = JSON.parse(fs.readFileSync(path.join(data(), 'queue.json'), 'utf8')); const f = path.join(data(), 'queue.pos');
  const i = +fs.readFileSync(f, 'utf8'); fs.writeFileSync(f, String(i + 1)); return q[i] ?? '9/9'; };
if (process.env.FAKE_PLAY_HANG) { ev('round', { data: { label: 'spin1', txn: '1000', sessionId: 'S1' } }); setTimeout(() => {}, 600000); }
else {
  const short = +(process.env.FAKE_PLAY_SHORT_ON_CALL ?? 0) === call;
  let played = 0;
  for (let i = 0; i < (short ? n - 1 : n); i++) { const t = 1000 + count('txn.txt'); ev('round', { data: { label: `spin${i + 1}`, txn: String(t), sessionId: 'S1', seeds: [nextSeed()], win: 50 } }); played++; }
  if (short) { ev('error', { msg: `spin ${n}: no game response after 3 tries`, code: 1 }); process.exitCode = 1; }
  ev('result', { data: { sessionId: 'S1', played, requested: n } });
}
""",
    "export_session.mjs": r"""
import fs from 'node:fs'; import path from 'node:path'; import { out, data } from './lib.mjs';
const ev = out('export_session'); const dir = path.join(data(), 'fixtures', process.argv[2]); fs.mkdirSync(dir, { recursive: true });
ev('result', { data: { sessionId: process.argv[2], dir, transactions: 3, missing: [] } });
""",
    "verify_session.mjs": r"""
import fs from 'node:fs'; import path from 'node:path'; import { out, data } from './lib.mjs';
const ev = out('verify_session'); const d = path.join(data(), 'reports', 'session_1'); fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(d, 'index.html'), '<html></html>'); fs.writeFileSync(path.join(d, 'review.csv'), 'x');
const fail = +(process.env.FAKE_VERIFY_FAIL ?? 0);
ev('round', { data: { txn: 1001, caseId: 'A', round: 1, status: 'PASS', failed: [] } });
ev('report', { kind: 'session', path: path.join(d, 'index.html') });
ev('result', { data: { pass: 3 - fail, fail, notPlayed: 0, extra: 0, report: path.join(d, 'index.html'), review: path.join(d, 'review.csv') } });
""",
}


@pytest.fixture
def fake(tmp_path, monkeypatch):
    eng = tmp_path / "engine"
    (eng / "app").mkdir(parents=True)
    for name, src in FAKE.items():
        (eng / "app" / name).write_text(src, encoding="utf-8")
    (eng / "app" / "config.template.json").write_text(json.dumps({"currency": "USD", "roundTimeoutMs": 300000}))
    (eng / "node_modules" / "playwright").mkdir(parents=True)
    (eng / "node_modules" / "playwright" / "package.json").write_text(json.dumps({"version": "1.49.1"}))
    (eng / "node_modules" / "playwright-core").mkdir(parents=True)
    (eng / "node_modules" / "playwright-core" / "browsers.json").write_text(json.dumps({"browsers": [{"name": "chromium", "revision": "1148"}]}))
    (eng / "browsers" / "chromium-1148").mkdir(parents=True)
    (eng / "browsers" / "chromium-1148" / "INSTALLATION_COMPLETE").write_text("")
    pkg = tmp_path / "pkg"
    pkg.mkdir()
    (pkg / "playreview.manifest.json").write_text(json.dumps({"veyron": {"games": [{"module_id": 105271}]}}))
    key = tmp_path / "TestDataPlugin.js"
    key.write_text("veyronToken: 'abc='")
    runs = tmp_path / "runs"
    monkeypatch.setenv("PCPV_ENGINE_DIR", str(eng))
    if NODE:
        monkeypatch.setenv("PCPV_NODE", NODE)
    monkeypatch.setenv("FAKE_LOG", str(tmp_path / "calls.jsonl"))
    monkeypatch.setattr(pv, "RUNS_DIR", runs)
    monkeypatch.setattr(pv, "PCPV_DATA", tmp_path / "pcpvdata")
    store = MemStore()
    pcpv_progress.set_store(store)
    request_finalizer = lambda: pcpv_progress.set_store(None)  # noqa: E731

    class F:
        engine, package, key_file, log = eng, pkg, key, tmp_path / "calls.jsonl"
        progress = store

        @staticmethod
        def ctx(eid="e1", tool="pcpv_run"):
            wd = runs / eid / tool
            wd.mkdir(parents=True, exist_ok=True)
            return HarnessContext(execution_id=eid, user_id="u", user_role="r", session_token="t", work_dir=str(wd))

        @staticmethod
        def calls():
            return [json.loads(l) for l in F.log.read_text().splitlines()] if F.log.exists() else []

        @staticmethod
        def params(**kw):
            return {"game_url": GAME_URL, "package_dir": str(pkg), "testdata_dir": str(tmp_path), "key_file": str(key), **kw}

    yield F
    request_finalizer()


def _run_tool(tool, params, ctx, events=None):
    if events is not None:
        progress.bind(ctx.execution_id, events.append)
    try:
        return asyncio.run(tool.execute(params, ctx))
    finally:
        progress.unbind(ctx.execution_id)


def _seq(calls):
    return [(c["step"], c.get("argv", [None])[0] if c["step"] == "play" else c.get("cases")) for c in calls]


@needs_node
def test_run_uploads_the_selected_cases_once_then_plays_exports_and_verifies(fake):
    events = []
    ctx = fake.ctx()
    res = _run_tool(pv.PcpvRunTool(), fake.params(), ctx, events)
    assert res.success, res.error
    calls = fake.calls()
    assert _seq(calls) == [("import_testdata", None),
                           ("upload", None), ("upload-cases", ["A", "B"]),  # ONE upload of all cases (C: no BaseGame row)
                           ("play", "3"),                                    # all 3 base rounds in one go
                           ("export_session", None), ("verify_session", None)]
    by_step = {c["step"]: c for c in calls if "argv" in c}
    run_dir = Path(ctx.work_dir)
    assert by_step["upload"]["argv"] == [str(run_dir / "cases.csv")]
    assert by_step["export_session"]["argv"] == ["S1", "--from", "1001"]
    assert by_step["verify_session"]["argv"] == [str(run_dir / "fixtures" / "S1"), "--cases", str(run_dir / "cases.csv"),
                                                 "--from", "1001", "--online", "S1"]
    assert all(c["browsers"] == str(fake.engine / "browsers") for c in calls if "argv" in c)  # isolated Playwright
    c = res.content
    assert (c["verdict"], c["pass"], c["fail"], c["rounds_planned"], c["rounds_played"], c["session_id"]) == ("PASS", 3, 0, 3, 3, "S1")
    assert (c["upload_mode"], c["cases"], c["skipped"]) == ("all_at_once", ["A", "B"], ["C"])
    assert c["batches"] == [{"cases": ["A", "B"], "rounds": 3, "played": 3, "txns": ["1001", "1002", "1003"]}]
    assert c["report_url"] == "/api/executions/runs/e1/pcpv_run/reports/session_1/index.html" and c["incomplete"] is None
    assert [r["case_id"] for r in pv.read_cases_csv(run_dir / "cases.csv")] == ["A", "A", "A", "B"]
    cfg = json.loads((run_dir / "config.json").read_text())
    assert cfg["gameUrl"] == GAME_URL and cfg["testDataPluginFile"] == str(fake.key_file) and "veyronToken" not in json.dumps(cfg)
    texts = [e["content"] for e in events]
    assert "Skipped (no BaseGame round): C" in texts
    assert "2 case(s): uploading testdata (3 round(s))" in texts
    assert any(t.startswith("Several cases with free spins in one upload") for t in texts)  # case A has a FreeSpin row
    assert any(t.startswith("[verify] txn 1001 A r1: PASS") for t in texts)
    assert texts[-1].startswith("Done: 3 round(s) PASS, 0 FAIL")


@needs_node
def test_per_case_mode_uploads_and_plays_one_case_at_a_time(fake):
    events = []
    res = _run_tool(pv.PcpvRunTool(), fake.params(upload_mode="per_case"), fake.ctx(), events)
    assert res.success, res.error
    assert _seq(fake.calls()) == [("import_testdata", None),
                                  ("upload", None), ("upload-cases", ["A"]), ("play", "2"),
                                  ("upload", None), ("upload-cases", ["B"]), ("play", "1"),
                                  ("export_session", None), ("verify_session", None)]
    assert [b["cases"] for b in res.content["batches"]] == [["A"], ["B"]] and res.content["rounds_played"] == 3
    texts = [e["content"] for e in events]
    assert "[1/2] A: uploading testdata (2 round(s))" in texts
    assert not any(t.startswith("Several cases with free spins") for t in texts)


@needs_node
def test_selected_cases_go_up_together_and_unknown_case_is_rejected(fake):
    res = _run_tool(pv.PcpvRunTool(), fake.params(case_ids=["B"]), fake.ctx())
    assert res.success and res.content["cases"] == ["B"]
    assert [c["cases"] for c in fake.calls() if c["step"] == "upload-cases"] == [["B"]]
    res = _run_tool(pv.PcpvRunTool(), fake.params(case_ids="B, A"), fake.ctx("e2"))
    assert res.success and res.content["cases"] == ["A", "B"]  # csv order, one upload
    assert [c["cases"] for c in fake.calls() if c["step"] == "upload-cases"][-1] == ["A", "B"]
    res = _run_tool(pv.PcpvRunTool(), fake.params(case_ids="B, Z"), fake.ctx("e3"))
    assert not res.success and "case_ids not found: Z" in res.error
    res = _run_tool(pv.PcpvRunTool(), fake.params(case_ids=["C"]), fake.ctx("e4"))
    assert not res.success and "no selected case has a BaseGame round" in res.error
    res = _run_tool(pv.PcpvRunTool(), fake.params(upload_mode="sometimes"), fake.ctx("e5"))
    assert not res.success and "upload_mode must be one of all_at_once, per_case" in res.error


@needs_node
def test_short_play_still_exports_and_verifies(fake, monkeypatch):
    monkeypatch.setenv("FAKE_PLAY_SHORT_ON_CALL", "1")  # the one play call plays 2 of 3 rounds
    res = _run_tool(pv.PcpvRunTool(), fake.params(), fake.ctx())
    assert res.success
    steps = [c["step"] for c in fake.calls() if "argv" in c]
    assert steps == ["import_testdata", "upload", "play", "export_session", "verify_session"]
    assert res.content["verdict"] == "FAIL"
    assert res.content["incomplete"] == "2 case(s): 2/3 round(s) played - spin 3: no game response after 3 tries"


@needs_node
def test_per_case_short_play_stops_before_the_next_case(fake, monkeypatch):
    monkeypatch.setenv("FAKE_PLAY_SHORT_ON_CALL", "1")  # case A plays 1 of 2 rounds
    res = _run_tool(pv.PcpvRunTool(), fake.params(upload_mode="per_case"), fake.ctx())
    assert res.success
    steps = [c["step"] for c in fake.calls() if "argv" in c]
    assert steps == ["import_testdata", "upload", "play", "export_session", "verify_session"]  # case B not played
    assert res.content["verdict"] == "FAIL" and "A: 1/2 round(s) played - spin 2: no game response" in res.content["incomplete"]


@needs_node
def test_fail_verdict_is_a_successful_tool_result(fake, monkeypatch):
    monkeypatch.setenv("FAKE_VERIFY_FAIL", "1")
    res = _run_tool(pv.PcpvRunTool(), fake.params(), fake.ctx())
    assert res.success and res.content["verdict"] == "FAIL" and res.content["fail"] == 1


@needs_node
def test_stop_ends_the_run_and_no_later_step_starts(fake, monkeypatch):
    monkeypatch.setenv("FAKE_PLAY_HANG", "1")
    ctx = fake.ctx()

    async def main():
        task = asyncio.create_task(pv.PcpvRunTool().execute(fake.params(), ctx))
        for _ in range(200):  # until play has reported its first round
            await asyncio.sleep(0.05)
            if any(c["step"] == "play" for c in fake.calls()):
                await asyncio.sleep(0.3)
                break
        assert cancellation.request_cancel(ctx.execution_id)  # POST /api/executions/{id}/cancel
        return await asyncio.wait_for(task, timeout=30)

    res = asyncio.run(main())
    assert not res.success and res.error.startswith("cancelled: stopped by the user")
    assert [c["step"] for c in fake.calls() if "argv" in c] == ["import_testdata", "upload", "play"]
    assert not cancellation.request_cancel(ctx.execution_id)  # unregistered after the run


def test_bad_input_is_rejected_before_any_step(fake, tmp_path):
    res = _run_tool(pv.PcpvRunTool(), fake.params(game_url="https://example.com/x"), fake.ctx())
    assert not res.success and res.error.startswith("game_url must be")
    res = _run_tool(pv.PcpvRunTool(), fake.params(key_file=str(tmp_path / "nope.js")), fake.ctx())
    assert not res.success and res.error.startswith("key_file: key file not found")
    res = _run_tool(pv.PcpvPlayTool(), {"game_url": GAME_URL, "package_dir": str(fake.package), "rounds": 0}, fake.ctx(tool="pcpv_play"))
    assert not res.success and "rounds must be at least 1" in res.error
    assert fake.calls() == []


def test_fetch_package_is_skipped_without_url(fake):
    res = _run_tool(pv.PcpvFetchPackageTool(), {"package_dir": "C:/pkg"}, fake.ctx(tool="pcpv_fetch_package"))
    assert res.success and res.content == {"skipped": True, "package_dir": "C:/pkg"}
    res = _run_tool(pv.PcpvFetchPackageTool(), {"gt_page_url": "https://example.com/games/1"}, fake.ctx(tool="pcpv_fetch_package"))
    assert not res.success and "gametechnology.io" in res.error


@needs_node
def test_step_tools_run_their_own_script(fake):
    ctx = fake.ctx(tool="pcpv_upload")
    res = _run_tool(pv.PcpvUploadTool(), {**fake.params(), "case_ids": ["B"]}, ctx)
    assert res.success and res.content["case_ids"] == ["B"] and res.content["cases"] == ["B"]
    res = _run_tool(pv.PcpvUploadTool(), fake.params(), fake.ctx("e3", "pcpv_upload"))  # no case_ids: all, one upload
    assert res.success and res.content["case_ids"] == ["A", "B"] and res.content["skipped"] == ["C"]
    assert res.content["base_rounds"] == 3 and res.content["cases"] == ["A", "B"]
    res = _run_tool(pv.PcpvVerifyTool(), {"game_url": GAME_URL, "package_dir": str(fake.package),
                                         "fixtures_dir": str(fake.engine), "session_id": "S9"}, fake.ctx(tool="pcpv_verify"))
    assert res.success and res.content["verdict"] == "PASS"
    assert [c["argv"] for c in fake.calls() if c["step"] == "verify_session"][-1] == [str(fake.engine), "--online", "S9"]


def test_select_cases():
    groups = [("A", [{"stage": "BaseGame"}, {"stage": "FreeSpin"}]), ("B", [{"stage": "BaseGame"}]), ("C", [{"stage": "FreeSpin"}])]
    assert pv.select_cases(groups, []) == (groups[:2], ["C"], "")
    assert pv.select_cases(groups, ["B"]) == ([groups[1]], [], "")
    assert pv.select_cases(groups, ["X"])[2].startswith("case_ids not found: X")


# ---------------------------------------------------------------- run state + resume (server.services.pcpv_progress)

def _steps(calls):
    return [c["step"] for c in calls if "argv" in c]


@needs_node
def test_progress_is_saved_after_every_round_and_tool_log_is_written(fake):
    ctx = fake.ctx()
    res = _run_tool(pv.PcpvRunTool(), fake.params(), ctx)
    assert res.success, res.error
    prog = fake.progress.rows["e1"]
    assert (prog["phase"], prog["rounds_planned"], prog["rounds_covered"], prog["rounds_played"]) == ("done", 3, 3, 3)
    assert (prog["session_id"], prog["first_txn"], prog["extras"]) == ("S1", 1001, [])
    assert [r["seed"] for r in prog["rounds"]] == ["1/1", "1/3", "1/4"]
    assert prog["result"]["verdict"] == "PASS" and prog["run_dir"] == ctx.work_dir
    assert fake.progress.saves >= 3 + 3  # once per round, plus prepare / batch / export / verify / done
    assert "rounds" not in res.content  # the per-round list stays in harness.db
    # tool.log: the standalone tool's round lines, which progress_from_log reads back the same
    log = (Path(ctx.work_dir) / "tool.log").read_text(encoding="utf-8")
    assert "Round 1/3 · txn 1001 · session S1 · seed 1/1 · win 0.5" in log
    back = pcpv_progress.progress_from_log(ctx.work_dir, pv.read_cases_csv(Path(ctx.work_dir) / "cases.csv"))
    assert (back["rounds_covered"], back["first_txn"], back["session_id"]) == (3, 1001, "S1")


@needs_node
def test_resume_run_uploads_and_plays_only_the_rounds_not_covered(fake, monkeypatch):
    monkeypatch.setenv("FAKE_PLAY_SHORT_ON_CALL", "1")  # first run: 2 of 3 rounds
    first = _run_tool(pv.PcpvRunTool(), fake.params(), fake.ctx("e1"))
    assert first.success and first.content["incomplete"]
    p1 = fake.progress.rows["e1"]
    assert (p1["rounds_covered"], p1["phase"]) == (2, "done")
    assert pcpv_progress.actions(p1) == {"resume": True, "rounds_left": 1, "reverify": True, "reason": ""}
    n_before = len(fake.calls())
    # resume-run: a NEW execution continues e1's run folder; game URL etc. come from its config.json
    res = _run_tool(pv.PcpvRunTool(), {"resume_from": "e1"}, fake.ctx("e2"))
    assert res.success, res.error
    calls = fake.calls()[n_before:]
    assert _steps(calls) == ["upload", "play", "export_session", "verify_session"]  # no import
    run_dir = Path(p1["run_dir"])
    up = next(c for c in calls if c["step"] == "upload")
    assert up["argv"] == [str(run_dir / "cases.remaining.csv")]
    assert next(c for c in calls if c["step"] == "upload-cases")["cases"] == ["B"]
    assert next(c for c in calls if c["step"] == "play")["argv"][0] == "1"
    assert next(c for c in calls if c["step"] == "export_session")["argv"] == ["S1", "--from", "1001"]  # the run's first txn
    p2 = fake.progress.rows["e2"]
    assert (p2["rounds_covered"], p2["rounds_played"], p2["resumed_from"], p2["attempts"], p2["phase"]) == (3, 3, "e1", 2, "done")
    assert res.content["report_url"].startswith("/api/executions/runs/e1/pcpv_run/")  # same run folder
    # nothing left: a further resume is refused, reverify is still possible
    again = _run_tool(pv.PcpvRunTool(), {"resume_from": "e2"}, fake.ctx("e3"))
    assert not again.success and "already covered" in again.error


@needs_node
def test_resume_falls_back_to_tool_log_without_a_db_record(fake, monkeypatch):
    monkeypatch.setenv("FAKE_PLAY_SHORT_ON_CALL", "1")
    _run_tool(pv.PcpvRunTool(), fake.params(), fake.ctx("e1"))
    run_dir = fake.progress.rows["e1"]["run_dir"]
    fake.progress.rows.clear()  # e.g. a run folder of the standalone tool, or a lost record
    events = []
    res = _run_tool(pv.PcpvRunTool(), {"run_dir": run_dir}, fake.ctx("e9"), events)
    assert res.success, res.error
    assert any(e["content"].startswith("Continuing the run: 2/3 round(s) done; uploading the remaining 1 round(s)") for e in events)
    assert fake.progress.rows["e9"]["rounds_covered"] == 3


def test_progress_from_log_reads_both_tool_formats_and_counts_extras(tmp_path):
    rows = [{"case_id": "A", "stage": "BaseGame", "batch": "1", "index": "1"},
            {"case_id": "A", "stage": "FreeSpin", "batch": "1", "index": "2"},
            {"case_id": "B", "stage": "BaseGame", "batch": "1", "index": "3"},
            {"case_id": "C", "stage": "BaseGame", "batch": "1", "index": "4"}]
    (tmp_path / "tool.log").write_text("\n".join([
        "第 1/3 局 · 交易 500 · 种子 1/1 · 赢 0",                       # v1.0-v1.4, no session
        "Resumed an unfinished round · txn 501 · session 77 · seed 1/2 · win 0",  # not part of the run
        "Round 2/3 · txn 502 · session 77 · seed 1/1 · win 0",          # server restarted the testdata: extra
        "Round 3/3 · txn 503 · session 77 · seed 1/3 · win 1.5",
    ]), encoding="utf-8")
    p = pcpv_progress.progress_from_log(tmp_path, rows)
    assert (p["rounds_planned"], p["rounds_covered"], p["rounds_played"]) == (3, 2, 3)
    assert (p["first_txn"], p["session_id"], p["extras"], p["source"]) == (500, "77", [502], "log")
    assert [r["case_id"] for r in pcpv_progress.remaining_rows(rows, 2)] == ["C"]
    assert pcpv_progress.remaining_rows(rows, 1) == rows[2:]
    assert pcpv_progress.progress_from_log(tmp_path / "nope", rows) is None
    assert pcpv_progress.round_log_line({"label": "spin1", "txn": "9", "sessionId": "S", "seeds": ["1/1"], "win": 200}, 1, 4) \
        == "Round 1/4 · txn 9 · session S · seed 1/1 · win 2"


@needs_node
def test_reverify_exports_and_verifies_without_playing(fake):
    _run_tool(pv.PcpvRunTool(), fake.params(), fake.ctx("e1"))
    n_before = len(fake.calls())
    res = _run_tool(pv.PcpvRunTool(), {"resume_from": "e1", "verify_only": True}, fake.ctx("e2"))
    assert res.success and res.content["verdict"] == "PASS"
    assert _steps(fake.calls()[n_before:]) == ["export_session", "verify_session"]
    assert fake.progress.rows["e2"]["phase"] == "done"
    res = _run_tool(pv.PcpvRunTool(), {"verify_only": True}, fake.ctx("e3"))
    assert not res.success and "needs resume_from or run_dir" in res.error


@needs_node
def test_stop_then_continue_in_the_same_execution(fake, monkeypatch):
    monkeypatch.setenv("FAKE_PLAY_HANG", "1")
    ctx = fake.ctx()

    async def stop_during_play():
        task = asyncio.create_task(pv.PcpvRunTool().execute(fake.params(), ctx))
        for _ in range(200):
            await asyncio.sleep(0.05)
            if any(c["step"] == "play" for c in fake.calls()):
                await asyncio.sleep(0.3)
                break
        assert cancellation.request_cancel(ctx.execution_id)
        return await asyncio.wait_for(task, timeout=30)

    res = asyncio.run(stop_during_play())
    assert not res.success and res.error.startswith("cancelled")
    prog = fake.progress.rows["e1"]
    assert (prog["phase"], prog["rounds_played"], prog["session_id"]) == ("stopped", 1, None)
    assert not pcpv_progress.is_active(prog["run_dir"])  # the run folder is free again
    monkeypatch.delenv("FAKE_PLAY_HANG")
    # Continue: the same execution resumes its own run
    res = _run_tool(pv.PcpvRunTool(), {"resume_from": "e1"}, ctx)
    assert res.success, res.error
    assert fake.progress.rows["e1"]["attempts"] == 2


@needs_node
def test_a_run_folder_in_use_cannot_be_resumed(fake, monkeypatch):
    monkeypatch.setenv("FAKE_PLAY_SHORT_ON_CALL", "1")
    _run_tool(pv.PcpvRunTool(), fake.params(), fake.ctx("e1"))
    run_dir = fake.progress.rows["e1"]["run_dir"]
    assert pcpv_progress.claim(run_dir)
    try:
        res = _run_tool(pv.PcpvRunTool(), {"resume_from": "e1"}, fake.ctx("e2"))
        assert not res.success and "still going" in res.error
    finally:
        pcpv_progress.release(run_dir)
