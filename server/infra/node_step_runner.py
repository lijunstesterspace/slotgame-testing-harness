"""NodeStepRunner — runs the PCPV engine's steps as child processes, one at a time.

Port of the standalone tool's ``runNode`` / ``killTree`` (engines/pcpv history, ``tool/server.mjs``):

* every step is ``node engines/pcpv/app/<step>.mjs ... --ndjson``; each stdout line is parsed with
  ``pcpv_runtime.parse_event`` and handed to ``on_event`` as it arrives (stderr lines become ``warn`` logs);
* ``cancel()`` is synchronous so it can be registered with ``server.infra.cancellation``: it marks the runner
  stopped and ends the **whole process tree** of the running step — node plus the Chromium it launched and the
  ffmpeg recording the video. On Windows that is ``taskkill /pid <pid> /T /F`` by full path (a portable or
  frozen runtime may not have System32 on PATH), with ``Process.kill()`` as fallback when taskkill fails; on
  POSIX the step runs in its own session and the process group is killed. A step that would start after
  ``cancel()`` does not start at all;
* a step that exceeds its timeout is ended the same way.
"""
from __future__ import annotations

import asyncio
import contextlib
import os
import signal
import subprocess
import sys
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Awaitable, Callable, Mapping, Sequence

from server.infra import pcpv_runtime
from server.infra.logger import log

EventCallback = Callable[[dict], "Awaitable[Any] | Any"]
_LINE_LIMIT = 32 * 1024 * 1024  # one ndjson line can be large (import_testdata's inline csv, verify results)


@dataclass
class StepOutcome:
    step: str
    returncode: int | None = None
    result: dict | None = None
    error: dict | None = None             # the step's own "error" event (last one)
    rounds: list[dict] = field(default_factory=list)
    reports: list[dict] = field(default_factory=list)
    log_tail: list[str] = field(default_factory=list)
    cancelled: bool = False
    timed_out: bool = False
    duration_ms: int = 0

    @property
    def ok(self) -> bool:
        return self.returncode == pcpv_runtime.EXIT_OK and not self.cancelled and not self.timed_out

    def describe_failure(self) -> str:
        if self.cancelled:
            return f"{self.step}: stopped by the user"
        if self.timed_out:
            return f"{self.step}: timed out"
        if self.error:
            return f"{self.step}: {self.error.get('msg', '')}".strip()
        tail = " | ".join(self.log_tail[-3:])
        return f"{self.step}: exit code {self.returncode}" + (f" ({tail})" if tail else "")


def _taskkill_path() -> str:
    return str(Path(os.environ.get("SystemRoot") or r"C:\Windows") / "System32" / "taskkill.exe")


def kill_tree(proc: asyncio.subprocess.Process | subprocess.Popen, why: str = "") -> None:
    """End ``proc`` and every process it started. Never raises; returns at once (Windows: taskkill runs in a thread)."""
    if proc.returncode is not None:
        return
    pid = proc.pid
    if sys.platform == "win32":
        def _run() -> None:
            try:
                r = subprocess.run([_taskkill_path(), "/pid", str(pid), "/T", "/F"], capture_output=True,
                                   timeout=20, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
                if r.returncode == 0:
                    log.info("pcpv.kill_tree", pid=pid, why=why)
                    return
                log.warn("pcpv.kill_tree_failed", pid=pid, why=why,
                         detail=(r.stderr or r.stdout or b"").decode("utf-8", "replace").strip()[:300])
            except Exception as e:  # taskkill missing / timed out
                log.warn("pcpv.kill_tree_failed", pid=pid, why=why, detail=str(e))
            with contextlib.suppress(Exception):
                os.kill(pid, signal.SIGTERM)  # Windows: TerminateProcess on the node process itself (thread-safe)
        threading.Thread(target=_run, name=f"kill-tree-{pid}", daemon=True).start()
        return
    try:
        os.killpg(os.getpgid(pid), signal.SIGKILL)
        log.info("pcpv.kill_tree", pid=pid, why=why)
    except Exception as e:
        log.warn("pcpv.kill_tree_failed", pid=pid, why=why, detail=str(e))
        with contextlib.suppress(Exception):
            proc.kill()


def _spawn_kwargs() -> dict:
    if sys.platform == "win32":
        return {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)}  # windowsHide, like runNode
    return {"start_new_session": True}  # own process group -> killpg ends the browser too


class NodeStepRunner:
    def __init__(self, *, cwd: str | os.PathLike, env: Mapping[str, str] | None = None,
                 on_event: EventCallback | None = None, log_tail: int = 20):
        self.cwd = Path(cwd)
        self.env = dict(env) if env is not None else pcpv_runtime.engine_env()
        self.on_event = on_event
        self.cancel_requested = False
        self.current_step: str | None = None
        self._proc: asyncio.subprocess.Process | None = None
        self._log_tail = log_tail

    # -- cancellation (sync: called from server.infra.cancellation.request_cancel) --------------------
    def cancel(self) -> None:
        self.cancel_requested = True
        if self._proc is not None:
            kill_tree(self._proc, why=f"stop requested during {self.current_step}")

    async def _notify(self, evt: dict) -> None:
        if self.on_event is None:
            return
        try:
            ret = self.on_event(evt)
            if asyncio.iscoroutine(ret):
                await ret
        except Exception:
            pass

    async def run(self, step: str, cmd: Sequence[str], *, timeout_sec: float) -> StepOutcome:
        out = StepOutcome(step=step)
        if self.cancel_requested:  # Stop clicked before this step: it must not start
            out.cancelled = True
            return out
        t0 = time.perf_counter()
        self.cwd.mkdir(parents=True, exist_ok=True)
        try:
            proc = await asyncio.create_subprocess_exec(
                *map(str, cmd), stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
                cwd=str(self.cwd), env=self.env, limit=_LINE_LIMIT, **_spawn_kwargs())
        except (FileNotFoundError, PermissionError) as e:
            out.returncode = 127
            out.error = {"msg": f"cannot start {cmd[0]}: {e}", "code": 127}
            return out
        self._proc, self.current_step = proc, step
        if self.cancel_requested:  # cancel() raced the spawn
            kill_tree(proc, why="stop requested")

        async def _stdout() -> None:
            assert proc.stdout
            async for raw in proc.stdout:
                line = raw.decode("utf-8", "replace").rstrip("\r\n")
                if not line.strip():
                    continue
                evt = pcpv_runtime.parse_event(line)
                kind = evt["type"]
                if kind == "log":
                    out.log_tail = (out.log_tail + [evt.get("msg", "")])[-self._log_tail:]
                elif kind == "round":
                    out.rounds.append(evt.get("data") or {})
                elif kind == "report":
                    out.reports.append({"kind": evt.get("kind"), "path": evt.get("path")})
                elif kind == "result":
                    out.result = evt.get("data") or {}
                elif kind == "error":
                    out.error = {"msg": evt.get("msg", ""), "code": evt.get("code")}
                await self._notify(evt)

        async def _stderr() -> None:
            assert proc.stderr
            async for raw in proc.stderr:
                line = raw.decode("utf-8", "replace").rstrip("\r\n")
                if line.strip():
                    out.log_tail = (out.log_tail + [line])[-self._log_tail:]
                    await self._notify({"v": pcpv_runtime.NDJSON_VERSION, "type": "log", "step": step,
                                        "level": "warn", "msg": line})

        try:
            await asyncio.wait_for(asyncio.gather(_stdout(), _stderr(), proc.wait()), timeout=timeout_sec)
        except asyncio.TimeoutError:
            out.timed_out = True
            kill_tree(proc, why=f"{step} timed out after {timeout_sec}s")
            with contextlib.suppress(Exception):
                await asyncio.wait_for(proc.wait(), timeout=30)
        finally:
            self._proc = None
            self.current_step = None
        out.returncode = proc.returncode
        out.cancelled = self.cancel_requested
        out.duration_ms = int((time.perf_counter() - t0) * 1000)
        return out


@contextlib.contextmanager
def keep_awake():
    """Keep Windows from sleeping while a run plays the game (sleep freezes the game window and the run).

    ``SetThreadExecutionState`` is per thread: set and cleared on the calling (event-loop) thread.
    No-op elsewhere.
    """
    if sys.platform != "win32":
        yield
        return
    import ctypes
    es_continuous, es_system_required = 0x80000000, 0x00000001
    k32 = ctypes.windll.kernel32  # type: ignore[attr-defined]
    k32.SetThreadExecutionState(es_continuous | es_system_required)
    try:
        yield
    finally:
        k32.SetThreadExecutionState(es_continuous)
