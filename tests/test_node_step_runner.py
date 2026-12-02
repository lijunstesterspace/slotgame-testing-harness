"""NodeStepRunner: ndjson events, exit codes, timeout, and Stop ending the whole process tree.

The child processes here are small Python scripts (sys.executable) printing the engine's --ndjson events, so the
runner is tested without node. The tree-kill test starts a grandchild, like node starting Chromium / ffmpeg.
"""
import asyncio
import json
import os
import sys
import time

import pytest

from server.infra.node_step_runner import NodeStepRunner


def _script(tmp_path, body: str) -> list[str]:
    f = tmp_path / "child.py"
    f.write_text("import json, sys, time, subprocess, os\n"
                 "def ev(t, **k): print(json.dumps({'v': 1, 'type': t, 'step': 'x', **k}), flush=True)\n" + body,
                 encoding="utf-8")
    return [sys.executable, str(f)]


def _run(coro):
    return asyncio.run(coro)


def test_events_are_parsed_and_forwarded_in_order(tmp_path):
    cmd = _script(tmp_path, """
ev('log', level='info', msg='hello')
ev('round', data={'txn': 1})
ev('report', kind='session', path='/r/index.html')
print('not json', flush=True)
sys.stderr.write('a warning\\n'); sys.stderr.flush()
ev('result', data={'pass': 1, 'blob': 'x' * 200000})
""")
    seen = []
    runner = NodeStepRunner(cwd=tmp_path, env=dict(os.environ), on_event=seen.append)
    out = _run(runner.run("x", cmd, timeout_sec=30))
    assert out.ok and out.returncode == 0
    assert out.rounds == [{"txn": 1}] and out.reports == [{"kind": "session", "path": "/r/index.html"}]
    assert out.result["pass"] == 1 and len(out.result["blob"]) == 200000  # long line, past asyncio's 64 KB default
    stdout_types = [e["type"] for e in seen if e.get("msg") != "a warning"]
    assert stdout_types == ["log", "round", "report", "log", "result"]
    assert {"type": "log", "level": "warn", "msg": "not json"}.items() <= seen[3].items()
    assert any(e.get("msg") == "a warning" and e["level"] == "warn" for e in seen)


def test_error_event_and_exit_code(tmp_path):
    cmd = _script(tmp_path, "ev('error', msg='bad input', code=2)\nsys.exit(2)\n")
    out = _run(NodeStepRunner(cwd=tmp_path, env=dict(os.environ)).run("upload", cmd, timeout_sec=30))
    assert not out.ok and out.returncode == 2 and out.describe_failure() == "upload: bad input"


def test_missing_executable(tmp_path):
    out = _run(NodeStepRunner(cwd=tmp_path, env=dict(os.environ)).run("x", [str(tmp_path / "no-node")], timeout_sec=5))
    assert out.returncode == 127 and "cannot start" in out.describe_failure()


def test_timeout_ends_the_step(tmp_path):
    cmd = _script(tmp_path, "ev('log', level='info', msg='start')\ntime.sleep(60)\n")
    t0 = time.monotonic()
    out = _run(NodeStepRunner(cwd=tmp_path, env=dict(os.environ)).run("play", cmd, timeout_sec=1.5))
    assert out.timed_out and not out.ok and time.monotonic() - t0 < 20
    assert out.describe_failure() == "play: timed out"


def test_step_after_cancel_does_not_start(tmp_path):
    marker = tmp_path / "started"
    cmd = _script(tmp_path, f"open({str(marker)!r}, 'w').close()\n")
    runner = NodeStepRunner(cwd=tmp_path, env=dict(os.environ))
    runner.cancel()
    out = _run(runner.run("export_session", cmd, timeout_sec=10))
    assert out.cancelled and out.returncode is None and not marker.exists()


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX process-group path; Windows uses taskkill /T /F")
def test_cancel_kills_the_whole_tree(tmp_path):
    # the child starts a grandchild (like node -> Chromium) and reports its pid, then waits
    cmd = _script(tmp_path, """
g = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(120)'])
ev('log', level='info', msg=f'grandchild {g.pid}')
time.sleep(120)
""")
    grandchild = {}

    async def main():
        runner = NodeStepRunner(cwd=tmp_path, env=dict(os.environ))

        def on_event(e):
            if e.get("msg", "").startswith("grandchild"):
                grandchild["pid"] = int(e["msg"].split()[1])
                runner.cancel()  # what POST /api/executions/{id}/cancel calls

        runner.on_event = on_event
        return await runner.run("play", cmd, timeout_sec=60)

    t0 = time.monotonic()
    out = _run(main())
    assert out.cancelled and time.monotonic() - t0 < 30
    pid = grandchild["pid"]
    for _ in range(50):  # reaped by init shortly after SIGKILL
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            break
        with open(f"/proc/{pid}/stat") as f:
            if f.read().split()[2] == "Z":
                break
        time.sleep(0.1)
    else:
        pytest.fail(f"grandchild {pid} still running after cancel")
