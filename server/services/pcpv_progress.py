"""Resumable run state of ``pcpv_run`` (PlayCheck & Portugal Outcome Verification).

The standalone PCPV tool kept a run's state in server memory and, after a restart, rebuilt it by parsing the run
folder's ``tool.log`` (``progressFromLog`` in its ``tool/server.mjs``). In the harness the state is stored on the
execution row (``executions.progress_json``, written after every played round) and ``tool.log`` is the fallback:
pcpv_run writes the tool's own round lines to it, so a run folder can be resumed when its DB record is missing -
including a run folder made by the standalone tool.

Coverage rule (the tool's): walk the played rounds' seeds in order against the base rounds of ``cases.csv``. A seed
that is the next expected ``batch/index`` covers that round; any other seed is an *extra spin* (e.g. the server
started the uploaded testdata from the top again). The rounds after the last covered one are what a resume uploads
and plays.

Progress record (``v`` 1), all JSON, never a secret (the game URL with its password stays in the run folder's
``config.json``)::

    v, tool, phase, run_dir, cases_csv, upload_mode, online, cases, skipped,
    rounds_planned, rounds_covered, rounds_played, session_id, session_ids, first_txn,
    rounds [{txn, sessionId, seed, win, label, counted}], extras [txn], batches, incomplete,
    fixtures_dir, result {verdict, pass, fail, notPlayed, extra, report_url}, resumed_from, attempts, updated_at

``phase``: ``play`` (rounds being played - or the app stopped while they were), ``stopped`` (Stop), ``export``,
``verify``, ``done``, ``failed`` (a step could not run).
"""
from __future__ import annotations

import re
import time
from pathlib import Path
from typing import Any, Iterable, Protocol

from server.infra.logger import log

PROGRESS_VERSION = 1
LOG_FILE = "tool.log"
TOOL = "pcpv_run"

# The tool's round line (session widened from a number to any token); the Chinese form is what tool v1.0-v1.4
# wrote. A "Resumed an unfinished round" line does not match: a round finishing a pending round of an earlier
# session is not part of the run.
ROUND_RE = re.compile(r"(?:第 \d+/\d+ 局 · 交易|Round \d+/\d+ · txn) (\d+)(?: · session (\S+))? · (?:种子|seed) (\S+)")


# ------------------------------------------------------------------ pure helpers

def is_base(row: dict) -> bool:
    return str(row.get("stage", "")).lower().startswith("base")


def seed_of(row: dict) -> str:
    return f"{row.get('batch', '')}/{row.get('index', '')}"


def round_seed(r: dict) -> str | None:
    seeds = r.get("seeds")
    if isinstance(seeds, list) and seeds:
        return str(seeds[0])
    return None


def _js_num(v: float) -> str:
    """How JS prints a number in a template string: 10 -> '10', 0.5 -> '0.5'."""
    return str(int(v)) if float(v).is_integer() else repr(float(v))


def round_log_line(r: dict, played: int, total: int) -> str:
    """The tool's log line for one played round (tool/server.mjs ``play``), so ``progress_from_log`` reads it back."""
    try:
        win = _js_num((float(r.get("win") or 0)) / 100)
    except (TypeError, ValueError):
        win = "0"
    head = "Resumed an unfinished round" if r.get("label") == "resume" else f"Round {played}/{total}"
    return f"{head} · txn {r.get('txn')} · session {r.get('sessionId')} · seed {round_seed(r) or '?'} · win {win}"


class Coverage:
    """The tool's seed walk, fed one played round at a time."""

    def __init__(self, base_rows: list[dict], covered: int = 0):
        self.want = [seed_of(r) for r in base_rows]
        self.pos = covered
        self.extras: list[int] = []

    def feed(self, txn: Any, seed: str | None) -> bool:
        if self.pos < len(self.want) and seed is not None and seed == self.want[self.pos]:
            self.pos += 1
            return True
        try:
            self.extras.append(int(txn))
        except (TypeError, ValueError):
            pass
        return False


def remaining_rows(rows: list[dict], covered: int) -> list[dict]:
    """cases.csv rows of the base rounds not covered yet (each with the FreeSpin rows that follow it)."""
    out, k = [], -1
    for r in rows:
        if is_base(r):
            k += 1
        if k >= covered:
            out.append(r)
    return out


def progress_from_log(run_dir: str | Path, rows: list[dict]) -> dict | None:
    """Port of the tool's ``progressFromLog``: the run's progress from ``tool.log``. None when there is no log."""
    f = Path(run_dir) / LOG_FILE
    if not f.is_file():
        return None
    cov = Coverage([r for r in rows if is_base(r)])
    played, first_txn, session_id = 0, None, None
    rounds: list[dict] = []
    for line in f.read_text(encoding="utf-8", errors="replace").splitlines():
        m = ROUND_RE.search(line)
        if not m:
            continue
        played += 1
        if m.group(2):
            session_id = m.group(2)
        first_txn = first_txn if first_txn is not None else int(m.group(1))
        cov.feed(m.group(1), m.group(3))
        rounds.append({"txn": m.group(1), "sessionId": m.group(2), "seed": m.group(3), "counted": True})
    planned = len(cov.want)
    return {"v": PROGRESS_VERSION, "tool": TOOL, "source": "log", "phase": "done" if cov.pos >= planned else "play",
            "run_dir": str(Path(run_dir)), "rounds_planned": planned, "rounds_covered": cov.pos, "rounds_played": played,
            "first_txn": first_txn, "session_id": session_id, "session_ids": [session_id] if session_id else [],
            "extras": cov.extras, "rounds": rounds}


def actions(progress: dict | None, *, running: bool = False) -> dict[str, Any]:
    """What can be done with a run: resume (continue / resume-run) when base rounds are left, reverify when a
    PlayCheck session is known. Nothing while the run is still going."""
    if not progress:
        return {"resume": False, "reverify": False, "reason": "no saved progress for this run"}
    if running:
        return {"resume": False, "reverify": False, "reason": "the run is still going"}
    left = int(progress.get("rounds_planned") or 0) - int(progress.get("rounds_covered") or 0)
    can_verify = bool(progress.get("session_id")) and progress.get("first_txn") is not None
    reason = "" if left > 0 or can_verify else "every round is covered and no PlayCheck session is known"
    return {"resume": left > 0, "rounds_left": max(left, 0), "reverify": can_verify, "reason": reason}


# ------------------------------------------------------------------ persistence (harness.db, best effort)

class ProgressStore(Protocol):
    async def save_progress(self, execution_id: str, progress: dict | None) -> bool: ...
    async def get_progress(self, execution_id: str) -> dict | None: ...


_store: ProgressStore | None = None


def set_store(store: ProgressStore | None) -> None:
    """Tests swap in their own store; None = the app's harness.db."""
    global _store
    _store = store


def _get_store() -> ProgressStore:
    if _store is not None:
        return _store
    from server.infra.storage import StorageAsync
    return StorageAsync.singleton()


async def save(execution_id: str, progress: dict) -> bool:
    """Write the run's progress to its execution row. Never raises: a failed write must not stop a run
    (tool.log is still written and is the fallback)."""
    progress["updated_at"] = int(time.time() * 1000)
    try:
        return await _get_store().save_progress(execution_id, progress)
    except Exception as e:
        log.warn("pcpv.progress_save_failed", eid=execution_id, detail=str(e))
        return False


async def load(execution_id: str | None, rows: list[dict] | None = None, run_dir: str | Path | None = None) -> dict | None:
    """A run's progress: the execution row's record, else - with ``rows`` (cases.csv) and a run folder -
    the one ``progress_from_log`` reads from the folder's tool.log."""
    prog = None
    if execution_id:
        try:
            prog = await _get_store().get_progress(execution_id)
        except Exception as e:
            log.warn("pcpv.progress_load_failed", eid=execution_id, detail=str(e))
    if prog and prog.get("tool") == TOOL:
        prog.setdefault("source", "db")
        return prog
    folder = run_dir or (prog or {}).get("run_dir")
    if folder and rows is not None:
        return progress_from_log(folder, rows)
    return None


# ------------------------------------------------------------------ one run per run folder

_active: set[str] = set()


def _key(run_dir: str | Path) -> str:
    return str(Path(run_dir).resolve()).lower()


def claim(run_dir: str | Path) -> bool:
    """Reserve a run folder for one pcpv_run; False when another call is using it (a resume of a run that is
    still going, or two resumes of the same run)."""
    k = _key(run_dir)
    if k in _active:
        return False
    _active.add(k)
    return True


def release(run_dir: str | Path) -> None:
    _active.discard(_key(run_dir))


def is_active(run_dir: str | Path) -> bool:
    return _key(run_dir) in _active


def append_log(run_dir: str | Path, lines: Iterable[str]) -> None:
    try:
        with open(Path(run_dir) / LOG_FILE, "a", encoding="utf-8") as fh:
            for line in lines:
                fh.write(line + "\n")
    except OSError as e:
        log.warn("pcpv.tool_log_failed", run_dir=str(run_dir), detail=str(e))
