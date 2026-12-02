"""Live progress from inside a running tool.

The execution queue binds a sink for an execution while one of its tool calls runs (the async route's SSE
publisher, or for the sync route a publisher straight to the SSE hub). A tool that runs for minutes calls
``await progress.emit(ctx.execution_id, event)`` to push ``harness_event`` items to
``GET /api/executions/stream/{id}`` while it works. With no sink bound (tests, a direct call) emit is a no-op,
and a failing sink never breaks the tool.
"""
from __future__ import annotations

import asyncio
from datetime import datetime
from typing import Any, Awaitable, Callable

Sink = Callable[[dict], "Awaitable[Any] | Any"]
_sinks: dict[str, Sink] = {}


def bind(execution_id: str, sink: Sink) -> None:
    _sinks[execution_id] = sink


def unbind(execution_id: str) -> None:
    _sinks.pop(execution_id, None)


def event(content: str, *, tool: str | None = None, status: str = "running", **extra: Any) -> dict:
    """A ``harness_event`` payload in the shape the frontend's ExecutionConsole already renders."""
    evt = {"type": "HARNESS_EVENT", "content": content, "status": status,
           "timestamp": datetime.now().strftime("%H:%M:%S"), **extra}
    if tool:
        evt["toolName"] = tool
    return evt


async def emit(execution_id: str, evt: dict) -> None:
    sink = _sinks.get(execution_id)
    if sink is None:
        return
    try:
        ret = sink(evt)
        if asyncio.iscoroutine(ret):
            await ret
    except Exception:
        pass
