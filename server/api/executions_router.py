from __future__ import annotations
import asyncio
import json
from datetime import datetime
from pathlib import Path
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import FileResponse, StreamingResponse
from pydantic import BaseModel

from server.config import RUNS_DIR
from server.infra import cancellation
from server.services import pcpv_progress
from server.infra.security import require_user
from server.main import shared
from server.infra.storage import StorageAsync

router = APIRouter(prefix="/api/executions", tags=["Executions"])

# Statuses after which no further event will ever be published for an execution.
_TERMINAL_STATUSES = {"SUCCESS", "FAILED"}


@router.get("/mine")
async def list_mine(page: int = Query(1, ge=1), size: int = Query(20, ge=1, le=200),
                    user=Depends(require_user())):
    storage: StorageAsync = shared.storage
    rows = await storage.list_executions(user_id=user["id"], page=page, size=size)
    return {"items": rows, "page": page, "size": size}


@router.get("/{eid}")
async def get_execution(eid: str, user=Depends(require_user())):
    storage: StorageAsync = shared.storage
    row = await storage.get_execution(eid)
    if row is None or row["user_id"] != user["id"]:
        from fastapi import HTTPException
        raise HTTPException(status_code=404, detail="not_found")
    calls = await storage.list_tool_calls(eid)
    records = await storage.list_test_records(execution_id=eid, user_id=user["id"])
    return {"execution": row, "tool_calls": calls, "records": records}


@router.get("/stream/{eid}")
async def stream_execution(eid: str, request: Request, user=Depends(require_user())):
    storage: StorageAsync = shared.storage
    row = await storage.get_execution(eid)
    if row is None or row["user_id"] != user["id"]:
        from fastapi import HTTPException
        raise HTTPException(status_code=404, detail="not_found")

    async def event_generator():
        # 1) replay historical tool calls
        calls = await storage.list_tool_calls(eid)
        for c in calls:
            params = c["params_json"]
            yield _sse("harness_event", {"type": "TOOL_CALL", "toolName": c["tool_name"],
                                         "content": params,
                                         "status": "running",
                                         "timestamp": _fmt(c["started_at"])})
            yield _sse("harness_event", {"type": "TOOL_RES", "toolName": c["tool_name"],
                                         "content": (c["error_message"] or c["result_snippet"] or ""),
                                         "status": "success" if c["success"] else "error",
                                         "timestamp": _fmt(c["started_at"] + c["execution_ms"])})
        # 2) subscribe to live events
        q: asyncio.Queue = asyncio.Queue()
        shared.sse_hub.subscribe(eid, q)
        try:
            # The run may already be over: a tool that fails its pre-flight checks (file not found,
            # <Key> / URL mismatch, env_required, ...) returns within milliseconds — before the
            # browser has opened this stream — and its `done` was then published to no subscriber.
            # Without this check the client only ever sees pings and waits out its full timeout.
            # Checked after subscribing, so a run that ends in between is caught by one or the other.
            current = await storage.get_execution(eid)
            if current and current["status"] in _TERMINAL_STATUSES:
                yield _sse("done", {"success": current["status"] == "SUCCESS", "execution_id": eid,
                                    "total_ms": current.get("total_ms") or 0, "timestamp": _now_ts()})
                return
            while True:
                if await request.is_disconnected():
                    break
                try:
                    evt = await asyncio.wait_for(q.get(), timeout=1.0)
                except asyncio.TimeoutError:
                    yield _sse("ping", {"ts": _now_ts()})
                    continue
                if evt.get("__done"):
                    yield _sse("done", {k: v for k, v in evt.items() if not k.startswith("__")})
                    break
                yield _sse("harness_event", evt)
        finally:
            shared.sse_hub.unsubscribe(eid, q)

    return StreamingResponse(event_generator(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


class LLMAuditReq(BaseModel):
    provider: str
    model: str
    tokens_in: int = 0
    tokens_out: int = 0
    duration_ms: int = 0
    success: bool = True


@router.post("/audit-llm")
async def audit_llm(req: LLMAuditReq, user=Depends(require_user())):
    storage: StorageAsync = shared.storage
    await storage.insert_llm_audit(user_id=user["id"], provider=req.provider, model=req.model,
                                    tokens_in=req.tokens_in, tokens_out=req.tokens_out,
                                    duration_ms=req.duration_ms, success=req.success)
    return {"ok": True}


class NewExecutionReq(BaseModel):
    intent: str = ""
    workflow_stage: int = 1
    llm_provider: str | None = None
    llm_model: str | None = None


@router.post("/new")
async def new_execution(req: NewExecutionReq, user=Depends(require_user())):
    storage: StorageAsync = shared.storage
    eid = await storage.new_execution(user_id=user["id"], intent=req.intent[:500],
                                      workflow_stage=int(req.workflow_stage),
                                      status="RUNNING",
                                      llm_provider=req.llm_provider, llm_model=req.llm_model)
    return {"execution_id": eid}


@router.post("/{eid}/cancel")
async def cancel_execution(eid: str, user=Depends(require_user())):
    """Stop a running execution. Only takes effect for tools that registered a cancel callback
    (see server/infra/cancellation.py) — the browser-driven tools' Selenium sessions.
    The execution's own exception handling (not this endpoint) is what finalizes its status once
    the cancelled call unwinds, so this only reports whether a cancellable task was found."""
    storage: StorageAsync = shared.storage
    row = await storage.get_execution(eid)
    if row is None or row["user_id"] != user["id"]:
        raise HTTPException(status_code=404, detail="not_found")
    cancelled = cancellation.request_cancel(eid)
    return {"ok": cancelled}


# ---- PCPV run state: progress, continue / resume-run / reverify ----
# The standalone PCPV tool's Continue (a paused run, same server session), resume-run (an unfinished run from the
# Reports list, state rebuilt from tool.log) and reverify (export + verify again, no play) become operations on a
# pcpv_run execution. Its progress is saved in executions.progress_json (server/services/pcpv_progress.py); a run
# folder's tool.log is the fallback. All three run pcpv_run in the background - follow them on
# GET /api/executions/stream/{id} like any async tool, Stop with POST /api/executions/{id}/cancel.
#   continue    the SAME execution plays the rounds not covered yet, then exports + verifies the whole run
#   resume-run  a NEW execution (resumed_from = this one) does the same in this run's folder
#   reverify    a NEW execution exports + verifies this run again without playing

class PcpvResumeReq(BaseModel):
    """Optional overrides; by default the run folder's config.json (game URL, package, key) and the run's own
    upload mode / online setting are used."""
    game_url: str | None = None
    package_dir: str | None = None
    key_file: str | None = None
    upload_mode: str | None = None
    online: bool | None = None


async def _pcpv_state(eid: str, user: dict) -> tuple[dict, dict | None, bool]:
    storage: StorageAsync = shared.storage
    row = await storage.get_execution(eid)
    if row is None or row["user_id"] != user["id"]:
        raise HTTPException(status_code=404, detail="not_found")
    saved = await pcpv_progress.load(eid)
    run_dir = Path((saved or {}).get("run_dir") or (RUNS_DIR / eid / "pcpv_run"))
    prog = saved
    if prog is None and (run_dir / "cases.csv").is_file():  # no record: the run folder's tool.log
        from server.tools.impl.playcheck_portugal_verifier import read_cases_csv
        prog = pcpv_progress.progress_from_log(run_dir, read_cases_csv(run_dir / "cases.csv"))
    running = (pcpv_progress.is_active(run_dir) or _launch_key(run_dir) in _launching
               or (row["status"] == "RUNNING" and cancellation.is_registered(eid)))
    return row, prog, running


# run folders whose continue / resume-run / reverify was started and has not finished yet: covers the time the call
# waits for the queue, before pcpv_run claims the folder, so a second click cannot start a duplicate
_launching: set[str] = set()


def _launch_key(run_dir: Path) -> str:
    return str(run_dir.resolve()).lower()


@router.get("/{eid}/progress")
async def pcpv_progress_of(eid: str, user=Depends(require_user())):
    """A pcpv_run execution's saved run state and which of continue / resume-run / reverify apply."""
    _row, prog, running = await _pcpv_state(eid, user)
    acts = pcpv_progress.actions(prog, running=running)
    summary = None
    if prog:
        summary = {k: v for k, v in prog.items() if k != "rounds"}
        summary["rounds_recorded"] = len(prog.get("rounds") or [])
    return {"execution_id": eid, "running": running, "progress": summary,
            "actions": {"continue": acts["resume"], "resume_run": acts["resume"], "reverify": acts["reverify"],
                        "rounds_left": acts.get("rounds_left", 0), "reason": acts["reason"]}}


def _resume_params(eid: str, req: PcpvResumeReq | None, **extra) -> dict:
    params = {k: v for k, v in (req.model_dump() if req else {}).items() if v not in (None, "")}
    return {**params, "resume_from": eid, **extra}


async def _pcpv_start(eid: str, req: PcpvResumeReq | None, user: dict, *, op: str) -> dict:
    from server.api.tools_router import start_in_background
    row, prog, running = await _pcpv_state(eid, user)
    acts = pcpv_progress.actions(prog, running=running)
    if running:
        raise HTTPException(status_code=409, detail="pcpv_run_still_going")
    if op == "reverify" and not acts["reverify"]:
        raise HTTPException(status_code=400, detail=f"cannot_reverify: {acts['reason'] or 'no PlayCheck session known'}")
    if op != "reverify" and not acts["resume"]:
        raise HTTPException(status_code=400, detail=f"nothing_to_resume: {acts['reason'] or 'every round is covered'}")
    storage: StorageAsync = shared.storage
    if op == "continue":
        target = eid
    else:
        target = await storage.new_execution(user_id=user["id"], intent=f"pcpv_{op.replace('-', '_')}:{eid}",
                                             workflow_stage=row["workflow_stage"], status="PENDING",
                                             llm_provider=None, llm_model=None, resumed_from=eid)
    params = _resume_params(eid, req, **({"verify_only": True} if op == "reverify" else {}))
    key = _launch_key(Path(prog["run_dir"]))
    _launching.add(key)
    await start_in_background(eid=target, tool_name="pcpv_run", params=params, user=user,
                              on_finish=lambda: _launching.discard(key))
    return {"ok": True, "execution_id": target, "resumed_from": eid, "operation": op}


@router.post("/{eid}/continue")
async def pcpv_continue(eid: str, req: PcpvResumeReq | None = None, user=Depends(require_user())):
    return await _pcpv_start(eid, req, user, op="continue")


@router.post("/{eid}/resume-run")
async def pcpv_resume_run(eid: str, req: PcpvResumeReq | None = None, user=Depends(require_user())):
    return await _pcpv_start(eid, req, user, op="resume-run")


@router.post("/{eid}/reverify")
async def pcpv_reverify(eid: str, req: PcpvResumeReq | None = None, user=Depends(require_user())):
    return await _pcpv_start(eid, req, user, op="reverify")


@router.get("/runs/{execution_id}/{tool_name}/{filename:path}")
async def download_run_file(execution_id: str, tool_name: str, filename: str, user=Depends(require_user())):
    """Serve a file a Plugin wrote into its own work_dir (RUNS_DIR/<execution_id>/<tool_name>/...) —
    e.g. a verifier tool's standalone report.html, which previously had no download route at
    all and just sat on disk unreachable from the UI."""
    base = (RUNS_DIR / execution_id / tool_name).resolve()
    target = (base / filename).resolve()
    try:
        target.relative_to(base)
    except ValueError:
        raise HTTPException(status_code=400, detail="invalid_filename")
    if not target.is_file():
        raise HTTPException(status_code=404, detail="file_not_found")
    return FileResponse(target, filename=target.name)


# ---- helpers ----
def _now_ts() -> str:
    return datetime.now().strftime("%H:%M:%S")

def _fmt(ts_ms: int) -> str:
    try:
        return datetime.fromtimestamp(ts_ms / 1000).strftime("%H:%M:%S")
    except Exception:
        return _now_ts()

def _sse(event: str, data: dict) -> str:
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"
