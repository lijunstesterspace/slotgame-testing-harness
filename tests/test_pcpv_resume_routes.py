"""PCPV run state on the execution row and the execution operations built on it.

executions.progress_json / resumed_from (added to an existing harness.db by init_db), and
GET /api/executions/{id}/progress, POST /api/executions/{id}/continue | resume-run | reverify - the harness's form
of the standalone tool's Continue, resume-run and reverify. The background tool call itself is stubbed here; what
pcpv_run does with resume_from / verify_only is covered in test_playcheck_portugal_verifier.py.
"""
from __future__ import annotations

import asyncio
import sqlite3
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from server.main import app, shared  # first: the routers import server.main
from server.api import executions_router, tools_router  # noqa: E402
from server.infra.storage import StorageAsync
from server.services import pcpv_progress

CSV = "case_id,stage,comment,batch,index,token,random,expected,note\nA,BaseGame,,1,1,,,,\nA,FreeSpin,,1,2,,,,\nB,BaseGame,,1,3,,,,\n"


@pytest.fixture()
def env(tmp_path, monkeypatch):
    store = StorageAsync(tmp_path / "harness.db")
    asyncio.run(store.init_db())
    monkeypatch.setattr(shared, "storage", store)
    monkeypatch.setattr(executions_router, "RUNS_DIR", tmp_path / "runs")
    pcpv_progress.set_store(store)
    started: list[dict] = []

    async def fake_start(*, eid, tool_name, params, user, on_finish=None):
        started.append({"eid": eid, "tool": tool_name, "params": params, "on_finish": on_finish})

    monkeypatch.setattr(tools_router, "start_in_background", fake_start)
    executions_router._launching.clear()

    class E:
        db, runs = store, tmp_path / "runs"
        calls = started
        client = TestClient(app)

        @staticmethod
        def execution(progress: dict | None = None, status: str = "SUCCESS") -> str:
            async def make():
                eid = await store.new_execution(user_id="local", intent="pipeline", workflow_stage=1,
                                                llm_provider=None, llm_model=None)
                await store.update_execution_status(eid, status)
                if progress is not None:
                    await store.save_progress(eid, progress)
                return eid
            return asyncio.run(make())

        @staticmethod
        def run_dir(eid: str, log: str | None = None) -> Path:
            d = tmp_path / "runs" / eid / "pcpv_run"
            d.mkdir(parents=True, exist_ok=True)
            (d / "cases.csv").write_text(CSV, encoding="utf-8")
            if log is not None:
                (d / "tool.log").write_text(log, encoding="utf-8")
            return d

    yield E
    pcpv_progress.set_store(None)


def _prog(run_dir: Path, covered: int, **kw) -> dict:
    return {"v": 1, "tool": "pcpv_run", "phase": "stopped", "run_dir": str(run_dir), "rounds_planned": 2,
            "rounds_covered": covered, "rounds_played": covered, "session_id": "77", "session_ids": ["77"],
            "first_txn": 500, "rounds": [{"txn": "500", "seed": "1/1", "counted": True}], "extras": [], **kw}


def test_init_db_adds_the_new_columns_to_an_old_database(tmp_path):
    db = tmp_path / "old.db"
    con = sqlite3.connect(db)
    con.execute("""CREATE TABLE executions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, intent TEXT NOT NULL,
      workflow_stage INTEGER NOT NULL, status TEXT NOT NULL, llm_provider TEXT, llm_model TEXT,
      llm_tokens_in INTEGER DEFAULT 0, llm_tokens_out INTEGER DEFAULT 0, started_at INTEGER NOT NULL,
      finished_at INTEGER, total_ms INTEGER DEFAULT 0, error_message TEXT)""")
    con.execute("INSERT INTO executions (id, user_id, intent, workflow_stage, status, started_at) VALUES ('old','u','i',1,'SUCCESS',1)")
    con.commit()
    con.close()
    store = StorageAsync(db)

    async def go():
        await store.init_db()
        await store.init_db()  # idempotent
        assert await store.get_progress("old") is None
        assert await store.save_progress("old", {"tool": "pcpv_run", "rounds_covered": 1})
        assert not await store.save_progress("missing", {"x": 1})
        assert (await store.get_progress("old"))["rounds_covered"] == 1
        new = await store.new_execution(user_id="u", intent="i", workflow_stage=1, llm_provider=None, llm_model=None,
                                        resumed_from="old")
        rows = {r["id"]: r for r in await store.list_executions("u")}
        assert rows["old"]["has_progress"] == 1 and "progress_json" not in rows["old"]
        assert rows[new]["resumed_from"] == "old" and rows[new]["has_progress"] == 0
    asyncio.run(go())


def test_progress_route_reports_the_actions(env):
    eid = env.execution()
    rd = env.run_dir(eid)
    asyncio.run(env.db.save_progress(eid, _prog(rd, 1)))
    body = env.client.get(f"/api/executions/{eid}/progress").json()
    assert body["running"] is False and "rounds" not in body["progress"] and body["progress"]["rounds_recorded"] == 1
    assert body["actions"] == {"continue": True, "resume_run": True, "reverify": True, "rounds_left": 1, "reason": ""}
    assert env.client.get("/api/executions/exe_nope/progress").status_code == 404


def test_continue_runs_in_the_same_execution_and_blocks_a_second_click(env):
    eid = env.execution()
    rd = env.run_dir(eid)
    asyncio.run(env.db.save_progress(eid, _prog(rd, 1)))
    r = env.client.post(f"/api/executions/{eid}/continue", json={"game_url": "https://gtp1/x", "package_dir": ""})
    assert r.status_code == 200 and r.json()["execution_id"] == eid
    call = env.calls[-1]
    assert (call["eid"], call["tool"]) == (eid, "pcpv_run")
    assert call["params"] == {"game_url": "https://gtp1/x", "resume_from": eid}  # empty overrides dropped
    # still queued (pcpv_run has not claimed the folder yet): a second click must not start a duplicate
    assert env.client.post(f"/api/executions/{eid}/continue").status_code == 409
    assert env.client.get(f"/api/executions/{eid}/progress").json()["running"] is True
    call["on_finish"]()
    assert env.client.post(f"/api/executions/{eid}/continue").status_code == 200


def test_resume_run_and_reverify_start_a_new_execution(env):
    eid = env.execution()
    rd = env.run_dir(eid)
    asyncio.run(env.db.save_progress(eid, _prog(rd, 1)))
    r = env.client.post(f"/api/executions/{eid}/resume-run").json()
    new = r["execution_id"]
    assert new != eid and env.calls[-1]["params"] == {"resume_from": eid}
    row = asyncio.run(env.db.get_execution(new))
    assert row["resumed_from"] == eid and row["intent"] == f"pcpv_resume_run:{eid}"
    env.calls[-1]["on_finish"]()
    r = env.client.post(f"/api/executions/{eid}/reverify").json()
    assert env.calls[-1]["params"] == {"resume_from": eid, "verify_only": True}
    assert asyncio.run(env.db.get_execution(r["execution_id"]))["intent"] == f"pcpv_reverify:{eid}"


def test_nothing_to_resume_or_verify_is_rejected(env):
    eid = env.execution()
    rd = env.run_dir(eid)
    asyncio.run(env.db.save_progress(eid, _prog(rd, 2)))  # every round covered
    r = env.client.post(f"/api/executions/{eid}/continue")
    assert r.status_code == 400 and r.json()["detail"].startswith("nothing_to_resume")
    assert env.client.post(f"/api/executions/{eid}/reverify").status_code == 200
    bare = env.execution()  # not a pcpv run at all
    r = env.client.post(f"/api/executions/{bare}/reverify")
    assert r.status_code == 400 and "no saved progress" in r.json()["detail"]
    assert env.calls[-1]["eid"] != bare


def test_a_run_without_a_db_record_falls_back_to_its_tool_log(env):
    eid = env.execution(status="RUNNING")  # e.g. the app was closed mid-run, before this record existed
    env.run_dir(eid, log="Round 1/2 · txn 500 · session 77 · seed 1/1 · win 0\n")
    body = env.client.get(f"/api/executions/{eid}/progress").json()
    assert body["progress"]["source"] == "log" and body["progress"]["rounds_covered"] == 1
    assert body["running"] is False  # RUNNING in the DB, but nothing is running it
    assert body["actions"]["continue"] is True
    assert env.client.post(f"/api/executions/{eid}/resume-run").status_code == 200
