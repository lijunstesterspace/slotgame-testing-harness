"""PCPV engine --ndjson contract (engines/pcpv/app/lib/output.mjs) and its Python reader (pcpv_runtime.parse_event).

The node-based tests run the real engine scripts; they are skipped when no node is available.
"""
import json
import subprocess
import sys
from pathlib import Path

import pytest

from server.infra import pcpv_runtime as rt

REPO = Path(__file__).resolve().parents[1]
APP = REPO / "engines" / "pcpv" / "app"
TESTDATA = REPO / "tests" / "fixtures" / "testdata_variants"
NODE = rt.node_executable(REPO / "engines" / "pcpv")
needs_node = pytest.mark.skipif(NODE is None, reason="node not available")


def _run(script: Path, *args, cwd=None):
    p = subprocess.run([str(NODE), str(script), *map(str, args)], capture_output=True, cwd=cwd, timeout=120,
                       env=rt.engine_env())
    return p.returncode, p.stdout.decode("utf-8"), p.stderr.decode("utf-8")


def _events(stdout: str) -> list[dict]:
    lines = [l for l in stdout.splitlines() if l.strip()]
    for l in lines:  # every stdout line is a valid event - nothing falls back to the raw-text log
        e = json.loads(l)
        assert e["v"] == rt.NDJSON_VERSION and e["type"] in rt.EVENT_TYPES, l
    return [rt.parse_event(l) for l in lines]


# ---------------------------------------------------------------- parse_event / command

def test_parse_event_passes_valid_events_through():
    line = '{"v":1,"type":"result","step":"verify_session","data":{"pass":3,"fail":1}}'
    assert rt.parse_event(line)["data"] == {"pass": 3, "fail": 1}


@pytest.mark.parametrize("line", ["Report: C:/x/index.html", "[1, 2]", '{"v":2,"type":"log"}', '{"v":1,"type":"debug"}', ""])
def test_parse_event_wraps_anything_else_as_warn_log(line):
    e = rt.parse_event(line + "\n")
    assert (e["type"], e["level"], e["msg"]) == ("log", "warn", line)


def test_command_appends_ndjson_flag(tmp_path, monkeypatch):
    (tmp_path / "runtime").mkdir()
    (tmp_path / "runtime" / ("node.exe" if sys.platform == "win32" else "node")).write_text("")
    monkeypatch.setenv("PCPV_ENGINE_DIR", str(tmp_path))
    assert rt.command("preview", "--pkg", "p", ndjson=True)[-3:] == ["--pkg", "p", "--ndjson"]
    assert rt.command("preview")[-1].endswith("preview.mjs")


# ---------------------------------------------------------------- real scripts

@needs_node
def test_import_testdata_text_output_is_unchanged_and_ndjson_matches(tmp_path):
    code, text, _ = _run(APP / "import_testdata.mjs", TESTDATA)
    assert code == 0 and text.startswith("\ufeffcase_id,stage,")
    code, out, err = _run(APP / "import_testdata.mjs", TESTDATA, "--ndjson")
    assert code == 0 and err == ""
    (ev,) = _events(out)
    assert ev["type"] == "result" and ev["step"] == "import_testdata"
    data = ev["data"]
    assert "\ufeff" + data["csv"] == text
    rows = text.strip().splitlines()[1:]
    assert data["rows"] == len(rows) and data["baseRounds"] == sum(",BaseGame," in r for r in rows)
    assert data["cases"] == sorted(p.stem for p in TESTDATA.glob("*.testdata"))
    # --out: the same bytes in a file, no csv inline
    target = tmp_path / "cases.csv"
    code, out, _ = _run(APP / "import_testdata.mjs", TESTDATA, "--out", target, "--ndjson")
    (ev,) = _events(out)
    assert code == 0 and ev["data"]["csv"] is None and ev["data"]["file"] == str(target)
    assert target.read_bytes() == text.encode("utf-8")


@needs_node
def test_bad_input_exits_2_with_one_error_event(tmp_path):
    code, out, _ = _run(APP / "import_testdata.mjs", tmp_path / "missing", "--ndjson")
    assert code == rt.EXIT_INPUT
    assert [(e["type"], e["code"]) for e in _events(out)] == [("error", 2)]
    code, out, _ = _run(APP / "preview.mjs", "--ndjson")
    assert code == rt.EXIT_INPUT and _events(out)[-1]["msg"].startswith("usage: node app/preview.mjs")


STUB = """
import {{ createOutput }} from {lib};
const out = createOutput('stub');
const mode = process.argv[2];
console.log('plain', {{ a: 1 }}); console.warn('careful');
if (mode === 'throw') throw new Error('boom\\nsecond line');
if (mode === 'reject') await Promise.reject(new Error('async boom'));
if (mode === 'fail') {{ try {{ out.fail('stop here', {{ code: 2, line: 'ERROR stop here' }}); }} finally {{ console.log('finally ran'); }} }}
if (mode === 'error') {{ out.error('round 3 failed'); out.result({{ played: 2 }}); }}
if (mode === 'exit') {{ out.result({{ args: process.argv.slice(2) }}); out.exit(0); console.log('not reached'); }}
console.log('end');
"""


@pytest.fixture
def stub(tmp_path):
    f = tmp_path / "stub.mjs"
    f.write_text(STUB.format(lib=json.dumps((APP / "lib" / "output.mjs").as_uri())), encoding="utf-8")
    return f


@needs_node
@pytest.mark.parametrize("mode,code,tail", [
    ("throw", 1, [("error", "boom")]),               # uncaught: first line of the message, exit 1
    ("reject", 1, [("error", "async boom")]),
    ("fail", 2, [("error", "stop here"), ("log", "finally ran")]),  # try/finally still runs (browsers get closed)
    ("error", 1, [("error", "round 3 failed"), ("result", None), ("log", "end")]),  # error() reports, does not stop
])
def test_stub_error_paths(stub, mode, code, tail):
    rc, out, err = _run(stub, mode, "--ndjson")
    events = _events(out)
    assert rc == code and err == ""
    assert [(e["type"], e.get("level")) for e in events[:2]] == [("log", "info"), ("log", "warn")]
    assert events[0]["msg"] == "plain { a: 1 }"  # console.* is routed into the stream
    assert [(e["type"], e.get("msg")) for e in events[2:]] == tail


@needs_node
def test_flag_is_removed_from_argv_and_exit_stops_the_script(stub):
    rc, out, _ = _run(stub, "--ndjson", "exit", "a")  # flag first: positional arguments must not shift
    events = _events(out)
    assert rc == 0 and events[-1]["data"] == {"args": ["exit", "a"]}


@needs_node
def test_text_mode_is_plain_console_output(stub):
    rc, out, _ = _run(stub, "fail")
    assert rc == 2 and out.splitlines() == ["plain { a: 1 }", "ERROR stop here"]
