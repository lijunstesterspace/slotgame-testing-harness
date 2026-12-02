from __future__ import annotations
import json
import sqlite3
import time
from pathlib import Path
from typing import Any
import aiosqlite

from server.config import DB_PATH
from server.infra.logger import log
from server.infra.security import new_id


SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS executions (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, intent TEXT NOT NULL,
  workflow_stage INTEGER NOT NULL, status TEXT NOT NULL,
  llm_provider TEXT, llm_model TEXT,
  llm_tokens_in INTEGER DEFAULT 0, llm_tokens_out INTEGER DEFAULT 0,
  started_at INTEGER NOT NULL, finished_at INTEGER,
  total_ms INTEGER DEFAULT 0, error_message TEXT,
  progress_json TEXT, resumed_from TEXT
);
CREATE INDEX IF NOT EXISTS idx_executions_user ON executions(user_id, started_at DESC);
CREATE TABLE IF NOT EXISTS tool_calls (
  id TEXT PRIMARY KEY, execution_id TEXT NOT NULL,
  tool_name TEXT NOT NULL, params_json TEXT NOT NULL,
  success INTEGER NOT NULL, result_snippet TEXT, artifacts_json TEXT,
  started_at INTEGER NOT NULL, execution_ms INTEGER DEFAULT 0, error_message TEXT
);
CREATE TABLE IF NOT EXISTS test_records (
  id TEXT PRIMARY KEY, execution_id TEXT, user_id TEXT,
  case_name TEXT NOT NULL, format_type TEXT NOT NULL, module_id TEXT NOT NULL,
  base_batch INTEGER NOT NULL, base_index INTEGER NOT NULL,
  bonus_batch INTEGER, bonus_index INTEGER, file_name TEXT,
  xml_snippet TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS llm_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL,
  provider TEXT NOT NULL, model TEXT NOT NULL,
  tokens_in INTEGER DEFAULT 0, tokens_out INTEGER DEFAULT 0,
  started_at INTEGER NOT NULL, duration_ms INTEGER NOT NULL, success INTEGER NOT NULL
);
"""

# Columns added after the first release: CREATE TABLE IF NOT EXISTS leaves an existing harness.db as it is, so
# init_db adds whichever of these the table still lacks (an older DB keeps working, the new columns start NULL).
# progress_json: a long tool's resumable run state (pcpv_run, see server/services/pcpv_progress.py);
# resumed_from: the execution whose run a resume-run / reverify execution continues.
_MIGRATIONS: dict[str, list[tuple[str, str]]] = {
    "executions": [("progress_json", "TEXT"), ("resumed_from", "TEXT")],
}


_LIST_COLS = ("id, user_id, intent, workflow_stage, status, llm_provider, llm_model, llm_tokens_in, llm_tokens_out, "
              "started_at, finished_at, total_ms, error_message, resumed_from")


class StorageAsync:
    _inst: "StorageAsync | None" = None

    def __init__(self, db_path: Path = DB_PATH):
        self.db_path = Path(db_path)

    @classmethod
    def singleton(cls) -> "StorageAsync":
        if cls._inst is None:
            cls._inst = StorageAsync()
        return cls._inst

    # ---- setup ----
    async def init_db(self) -> None:
        async with aiosqlite.connect(self.db_path) as db:
            await db.executescript(SCHEMA_SQL)
            for table, cols in _MIGRATIONS.items():
                cur = await db.execute(f"PRAGMA table_info({table})")
                have = {r[1] for r in await cur.fetchall()}
                for name, typ in cols:
                    if name not in have:
                        await db.execute(f"ALTER TABLE {table} ADD COLUMN {name} {typ}")
            await db.commit()

    # ---- executions ----
    async def new_execution(self, *, user_id: str, intent: str, workflow_stage: int,
                            llm_provider: str | None, llm_model: str | None, status: str = "PENDING",
                            resumed_from: str | None = None) -> str:
        eid = new_id("exe")
        async with aiosqlite.connect(self.db_path) as db:
            await db.execute(
                """INSERT INTO executions (id, user_id, intent, workflow_stage, status, llm_provider, llm_model, started_at,
                   resumed_from) VALUES (?,?,?,?,?,?,?,?,?)""",
                (eid, user_id, intent, workflow_stage, status, llm_provider, llm_model, int(time.time() * 1000),
                 resumed_from),
            )
            await db.commit()
        return eid

    async def update_execution_status(self, execution_id: str, status: str, **fields: Any) -> None:
        cols = ["status = ?"]
        params: list[Any] = [status]
        for k, v in fields.items():
            cols.append(f"{k} = ?")
            params.append(v)
        params.append(execution_id)
        async with aiosqlite.connect(self.db_path) as db:
            await db.execute(f"UPDATE executions SET {', '.join(cols)} WHERE id = ?", tuple(params))
            await db.commit()

    async def get_execution(self, execution_id: str) -> dict | None:
        async with aiosqlite.connect(self.db_path) as db:
            db.row_factory = sqlite3.Row
            cur = await db.execute("SELECT * FROM executions WHERE id = ?", (execution_id,))
            row = await cur.fetchone()
            return dict(row) if row else None

    async def save_progress(self, execution_id: str, progress: dict | None) -> bool:
        """Store a tool's resumable run state on its execution row. False when no such execution exists."""
        data = None if progress is None else json.dumps(progress, ensure_ascii=False)
        async with aiosqlite.connect(self.db_path) as db:
            cur = await db.execute("UPDATE executions SET progress_json = ? WHERE id = ?", (data, execution_id))
            await db.commit()
            return cur.rowcount > 0

    async def get_progress(self, execution_id: str) -> dict | None:
        async with aiosqlite.connect(self.db_path) as db:
            cur = await db.execute("SELECT progress_json FROM executions WHERE id = ?", (execution_id,))
            row = await cur.fetchone()
        if not row or not row[0]:
            return None
        try:
            val = json.loads(row[0])
        except ValueError:
            return None
        return val if isinstance(val, dict) else None

    async def list_executions(self, user_id: str, page: int = 1, size: int = 20) -> list[dict]:
        off = (max(1, page) - 1) * max(1, size)
        async with aiosqlite.connect(self.db_path) as db:
            db.row_factory = sqlite3.Row
            cur = await db.execute(
                # progress_json can hold hundreds of rounds: the list only says whether a row has one
                f"SELECT {_LIST_COLS}, progress_json IS NOT NULL AS has_progress FROM executions "
                "WHERE user_id = ? ORDER BY started_at DESC LIMIT ? OFFSET ?",
                (user_id, int(size), int(off)),
            )
            return [dict(r) for r in await cur.fetchall()]

    # ---- tool_calls ----
    async def new_tool_call(self, *, execution_id: str, tool_name: str, params: dict) -> str:
        tid = new_id("tc")
        async with aiosqlite.connect(self.db_path) as db:
            await db.execute(
                """INSERT INTO tool_calls (id, execution_id, tool_name, params_json, success, started_at)
                   VALUES (?,?,?,?,0,?)""",
                (tid, execution_id, tool_name, json.dumps(params, ensure_ascii=False), int(time.time() * 1000)),
            )
            await db.commit()
        return tid

    async def complete_tool_call(self, tool_call_id: str, *, success: bool, result_snippet: str | None,
                                 artifacts: list[str] | None, execution_ms: int, error_message: str | None) -> None:
        async with aiosqlite.connect(self.db_path) as db:
            await db.execute(
                """UPDATE tool_calls SET success=?, result_snippet=?, artifacts_json=?, execution_ms=?, error_message=?
                   WHERE id = ?""",
                (1 if success else 0, result_snippet,
                 json.dumps(artifacts or [], ensure_ascii=False) if artifacts is not None else None,
                 int(execution_ms), error_message, tool_call_id),
            )
            await db.commit()

    async def list_tool_calls(self, execution_id: str) -> list[dict]:
        async with aiosqlite.connect(self.db_path) as db:
            db.row_factory = sqlite3.Row
            cur = await db.execute(
                "SELECT * FROM tool_calls WHERE execution_id = ? ORDER BY started_at ASC",
                (execution_id,),
            )
            return [dict(r) for r in await cur.fetchall()]

    # ---- test_records ----
    async def insert_test_records(self, records: list[dict]) -> None:
        now = int(time.time() * 1000)
        rows = [
            (
                r.get("id") or new_id("tr"),
                r.get("execution_id"), r.get("user_id"), r["case_name"], r["format_type"],
                r["module_id"], int(r["base_batch"]), int(r["base_index"]),
                int(r["bonus_batch"]) if r.get("bonus_batch") is not None else None,
                int(r["bonus_index"]) if r.get("bonus_index") is not None else None,
                r.get("file_name"), r["xml_snippet"], now,
            )
            for r in records
        ]
        async with aiosqlite.connect(self.db_path) as db:
            await db.executemany(
                """INSERT INTO test_records (id, execution_id, user_id, case_name, format_type, module_id,
                   base_batch, base_index, bonus_batch, bonus_index, file_name, xml_snippet, created_at)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                rows,
            )
            await db.commit()

    async def list_test_records(self, execution_id: str | None = None, user_id: str | None = None) -> list[dict]:
        q, params = "SELECT * FROM test_records WHERE 1=1", []
        if execution_id:
            q += " AND execution_id = ?"
            params.append(execution_id)
        if user_id:
            q += " AND user_id = ?"
            params.append(user_id)
        q += " ORDER BY created_at DESC LIMIT 1000"
        async with aiosqlite.connect(self.db_path) as db:
            db.row_factory = sqlite3.Row
            cur = await db.execute(q, tuple(params))
            return [dict(r) for r in await cur.fetchall()]

    # ---- llm_audit ----
    async def insert_llm_audit(self, *, user_id: str, provider: str, model: str,
                               tokens_in: int, tokens_out: int, duration_ms: int, success: bool) -> None:
        async with aiosqlite.connect(self.db_path) as db:
            await db.execute(
                """INSERT INTO llm_audit (user_id, provider, model, tokens_in, tokens_out, started_at, duration_ms, success)
                   VALUES (?,?,?,?,?,?,?,?)""",
                (user_id, provider, model, int(tokens_in), int(tokens_out),
                 int(time.time() * 1000), int(duration_ms), 1 if success else 0),
            )
            await db.commit()
