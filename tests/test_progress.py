"""Live progress from a running tool: the queue binds a sink for the call, emit() reaches it, unbind after."""
import asyncio

from server.infra import progress
from server.services.execution_queue import SerialExecutionQueue
from server.tools.base import HarnessContext, ToolInfo, ToolPlugin, ToolRegistry, ToolResult


class _FakeStorage:
    async def new_tool_call(self, **kw):
        return "tc1"

    async def complete_tool_call(self, *a, **kw):
        return None


class _Talker(ToolPlugin):
    @property
    def info(self):
        return ToolInfo(name="talker", description="emits progress")

    async def _run_impl(self, params, ctx):
        await progress.emit(ctx.execution_id, progress.event("step 1", tool="talker"))
        await progress.emit(ctx.execution_id, progress.event("step 2", tool="talker", status="warning"))
        return ToolResult(success=True, content={"ok": True})


def _queue():
    reg = ToolRegistry()
    reg.register(_Talker())
    return SerialExecutionQueue(reg, storage=_FakeStorage())


CTX = HarnessContext(execution_id="e1", user_id="u", user_role="r", session_token="t", work_dir="")


def test_progress_reaches_on_progress_and_is_unbound_after(tmp_path, monkeypatch):
    monkeypatch.setattr("server.services.execution_queue.RUNS_DIR", tmp_path)
    got = []

    async def sink(evt):
        got.append(evt)

    res = asyncio.run(_queue().submit(execution_id="e1", tool_name="talker", params={}, context=CTX, on_progress=sink))
    assert res.success
    assert [(e["type"], e["content"], e["status"], e["toolName"]) for e in got] == [
        ("HARNESS_EVENT", "step 1", "running", "talker"), ("HARNESS_EVENT", "step 2", "warning", "talker")]
    assert "e1" not in progress._sinks


def test_on_event_is_the_default_sink(tmp_path, monkeypatch):
    monkeypatch.setattr("server.services.execution_queue.RUNS_DIR", tmp_path)
    got = []
    asyncio.run(_queue().submit(execution_id="e1", tool_name="talker", params={}, context=CTX, on_event=got.append))
    assert [e["type"] for e in got] == ["TOOL_CALL", "HARNESS_EVENT", "HARNESS_EVENT", "TOOL_RES"]


def test_emit_without_sink_or_with_failing_sink_is_harmless():
    asyncio.run(progress.emit("nobody", {"x": 1}))
    progress.bind("e2", lambda evt: 1 / 0)
    try:
        asyncio.run(progress.emit("e2", {"x": 1}))
    finally:
        progress.unbind("e2")
