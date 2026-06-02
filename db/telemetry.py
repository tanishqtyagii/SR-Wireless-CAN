from __future__ import annotations

import json
import os
import sqlite3
from pathlib import Path
from typing import Any

import db.schema as base

DB_PATH = base.DB_PATH

_CREATE_SQL = """
PRAGMA foreign_keys=ON;
PRAGMA busy_timeout=5000;

CREATE TABLE IF NOT EXISTS dbc_files (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    display_name TEXT,
    stored_name TEXT,
    size INTEGER NOT NULL,
    uploaded_at TEXT NOT NULL,
    uploaded_by TEXT,
    uploaded_by_session_id TEXT,
    crc32 TEXT,
    sha256 TEXT,
    parsed_json TEXT,
    metadata_json TEXT,
    FOREIGN KEY (uploaded_by_session_id) REFERENCES sessions(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS dbc_resolutions (
    conflict_key TEXT PRIMARY KEY,
    selected_candidate_key TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    updated_by TEXT,
    updated_by_session_id TEXT,
    metadata_json TEXT,
    FOREIGN KEY (updated_by_session_id) REFERENCES sessions(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS dbc_master (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    status TEXT NOT NULL DEFAULT 'empty',
    content TEXT,
    summary_json TEXT,
    conflict_count INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    metadata_json TEXT
);

INSERT OR IGNORE INTO dbc_master (id, status, updated_at, conflict_count) VALUES (1, 'empty', CURRENT_TIMESTAMP, 0);

CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    status TEXT NOT NULL,
    operator TEXT,
    session_id TEXT,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    duration_ms INTEGER,
    error TEXT,
    config_json TEXT,
    summary_json TEXT,
    metadata_json TEXT,
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS run_monitors (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    signal_key TEXT NOT NULL,
    frame_id INTEGER NOT NULL,
    message_name TEXT,
    signal_name TEXT NOT NULL,
    display_name TEXT NOT NULL,
    mode TEXT NOT NULL,
    config_json TEXT,
    series_blob BLOB,
    series_encoding TEXT,
    stats_json TEXT,
    matched INTEGER,
    matched_at REAL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE,
    UNIQUE (run_id, signal_key)
);

CREATE TABLE IF NOT EXISTS run_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    line_no INTEGER NOT NULL,
    line_text TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE,
    UNIQUE (run_id, line_no)
);

CREATE INDEX IF NOT EXISTS idx_dbc_files_uploaded_at ON dbc_files(uploaded_at DESC);
CREATE INDEX IF NOT EXISTS idx_dbc_files_sha256 ON dbc_files(sha256);
CREATE INDEX IF NOT EXISTS idx_runs_started_at ON runs(started_at DESC);
CREATE INDEX IF NOT EXISTS idx_run_monitors_run_id ON run_monitors(run_id);
CREATE INDEX IF NOT EXISTS idx_run_logs_run_line ON run_logs(run_id, line_no);
"""


def _connect() -> sqlite3.Connection:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys=ON")
    conn.execute("PRAGMA busy_timeout=5000")
    return conn


def _table_columns(conn: sqlite3.Connection, table: str) -> set[str]:
    return {row[1] for row in conn.execute(f"PRAGMA table_info({table})").fetchall()}


def _json(value: Any) -> str | None:
    return base._json(value)


def _parse_json(value: str | None) -> Any:
    return base._parse_json(value)


def _now() -> str:
    return base._now()


def _new_id(prefix: str) -> str:
    return base._new_id(prefix)


def _migrate(conn: sqlite3.Connection) -> None:
    # Ensure tables exist even on iterative development.
    conn.executescript(_CREATE_SQL)

    dbc_cols = _table_columns(conn, "dbc_files")
    dbc_additions = {
        "display_name": "TEXT",
        "stored_name": "TEXT",
        "uploaded_by": "TEXT",
        "uploaded_by_session_id": "TEXT",
        "crc32": "TEXT",
        "sha256": "TEXT",
        "parsed_json": "TEXT",
        "metadata_json": "TEXT",
    }
    for column, decl in dbc_additions.items():
        if column not in dbc_cols:
            conn.execute(f"ALTER TABLE dbc_files ADD COLUMN {column} {decl}")

    resolutions_cols = _table_columns(conn, "dbc_resolutions")
    if "metadata_json" not in resolutions_cols:
        conn.execute("ALTER TABLE dbc_resolutions ADD COLUMN metadata_json TEXT")

    master_cols = _table_columns(conn, "dbc_master")
    master_additions = {
        "summary_json": "TEXT",
        "conflict_count": "INTEGER NOT NULL DEFAULT 0",
        "metadata_json": "TEXT",
    }
    for column, decl in master_additions.items():
        if column not in master_cols:
            conn.execute(f"ALTER TABLE dbc_master ADD COLUMN {column} {decl}")
    conn.execute("UPDATE dbc_master SET updated_at = COALESCE(updated_at, ?)", (_now(),))

    run_cols = _table_columns(conn, "runs")
    run_additions = {
        "config_json": "TEXT",
        "summary_json": "TEXT",
        "metadata_json": "TEXT",
        "duration_ms": "INTEGER",
        "error": "TEXT",
        "operator": "TEXT",
        "session_id": "TEXT",
        "ended_at": "TEXT",
    }
    for column, decl in run_additions.items():
        if column not in run_cols:
            conn.execute(f"ALTER TABLE runs ADD COLUMN {column} {decl}")

    monitor_cols = _table_columns(conn, "run_monitors")
    monitor_additions = {
        "series_blob": "BLOB",
        "series_encoding": "TEXT",
        "stats_json": "TEXT",
        "matched": "INTEGER",
        "matched_at": "REAL",
    }
    for column, decl in monitor_additions.items():
        if column not in monitor_cols:
            conn.execute(f"ALTER TABLE run_monitors ADD COLUMN {column} {decl}")


# ── Row adapters ─────────────────────────────────────────────────────────────


def _dbc_file_row(row: sqlite3.Row | None) -> dict[str, Any] | None:
    if row is None:
        return None
    return {
        "id": row["id"],
        "name": row["name"],
        "displayName": row["display_name"],
        "storedName": row["stored_name"],
        "size": row["size"],
        "uploadedAt": row["uploaded_at"],
        "uploadedBy": row["uploaded_by"],
        "uploadedBySessionId": row["uploaded_by_session_id"],
        "crc32": row["crc32"],
        "sha256": row["sha256"],
        "parsed": _parse_json(row["parsed_json"]),
        "metadata": _parse_json(row["metadata_json"]),
    }


def _dbc_master_row(row: sqlite3.Row | None) -> dict[str, Any]:
    if row is None:
        return {
            "status": "empty",
            "content": None,
            "summary": None,
            "conflictCount": 0,
            "updatedAt": _now(),
            "metadata": None,
        }
    return {
        "status": row["status"],
        "content": row["content"],
        "summary": _parse_json(row["summary_json"]),
        "conflictCount": int(row["conflict_count"] or 0),
        "updatedAt": row["updated_at"],
        "metadata": _parse_json(row["metadata_json"]),
    }


def _run_row(row: sqlite3.Row | None) -> dict[str, Any] | None:
    if row is None:
        return None
    return {
        "id": row["id"],
        "name": row["name"],
        "status": row["status"],
        "operator": row["operator"],
        "sessionId": row["session_id"],
        "startedAt": row["started_at"],
        "endedAt": row["ended_at"],
        "durationMs": row["duration_ms"],
        "error": row["error"],
        "config": _parse_json(row["config_json"]),
        "summary": _parse_json(row["summary_json"]),
        "metadata": _parse_json(row["metadata_json"]),
    }


def _monitor_row(row: sqlite3.Row | None, *, include_series: bool = False) -> dict[str, Any] | None:
    if row is None:
        return None
    payload: dict[str, Any] = {
        "id": row["id"],
        "runId": row["run_id"],
        "signalKey": row["signal_key"],
        "frameId": row["frame_id"],
        "messageName": row["message_name"],
        "signalName": row["signal_name"],
        "displayName": row["display_name"],
        "mode": row["mode"],
        "config": _parse_json(row["config_json"]),
        "seriesEncoding": row["series_encoding"],
        "stats": _parse_json(row["stats_json"]),
        "matched": None if row["matched"] is None else bool(row["matched"]),
        "matchedAt": row["matched_at"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }
    if include_series:
        payload["seriesBlob"] = row["series_blob"]
    return payload


# ── Init / maintenance ───────────────────────────────────────────────────────


def init_db() -> None:
    with base.transaction() as conn:
        conn.executescript(_CREATE_SQL)
        _migrate(conn)
        restarted_at = _now()
        conn.execute(
            """
            UPDATE runs
            SET status = CASE WHEN status IN ('starting', 'running') THEN 'failed' ELSE status END,
                ended_at = COALESCE(ended_at, ?),
                error = CASE
                    WHEN status IN ('starting', 'running') AND (error IS NULL OR error = '') THEN 'Backend restarted while a run was active.'
                    ELSE error
                END
            WHERE status IN ('starting', 'running')
            """,
            (restarted_at,),
        )


def clear_all() -> None:
    with base.transaction() as conn:
        conn.execute("DELETE FROM run_logs")
        conn.execute("DELETE FROM run_monitors")
        conn.execute("DELETE FROM runs")
        conn.execute("DELETE FROM dbc_resolutions")
        conn.execute("DELETE FROM dbc_files")
        conn.execute(
            "UPDATE dbc_master SET status = 'empty', content = NULL, summary_json = NULL, conflict_count = 0, metadata_json = NULL, updated_at = ? WHERE id = 1",
            (_now(),),
        )


# ── DBC files / master ───────────────────────────────────────────────────────


def list_dbc_files(limit: int = 200) -> list[dict[str, Any]]:
    with _connect() as conn:
        rows = conn.execute("SELECT * FROM dbc_files ORDER BY uploaded_at DESC LIMIT ?", (limit,)).fetchall()
        return [_dbc_file_row(row) for row in rows if row is not None]  # type: ignore[list-item]


def get_dbc_file(file_id: str) -> dict[str, Any] | None:
    with _connect() as conn:
        row = conn.execute("SELECT * FROM dbc_files WHERE id = ?", (file_id,)).fetchone()
        return _dbc_file_row(row)


def add_dbc_file(
    file_id: str | None = None,
    *,
    name: str,
    display_name: str | None,
    stored_name: str,
    size: int,
    uploaded_by: str | None,
    uploaded_by_session_id: str | None,
    crc32: str | None,
    sha256: str | None,
    parsed: dict[str, Any],
    metadata: dict[str, Any] | None = None,
) -> dict[str, Any]:
    file_id = file_id or _new_id("dbc")
    uploaded_at = _now()
    with base.transaction() as conn:
        conn.execute(
            """
            INSERT INTO dbc_files (
                id, name, display_name, stored_name, size, uploaded_at,
                uploaded_by, uploaded_by_session_id, crc32, sha256, parsed_json, metadata_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                file_id,
                name,
                display_name,
                stored_name,
                size,
                uploaded_at,
                uploaded_by,
                uploaded_by_session_id,
                crc32,
                sha256,
                _json(parsed),
                _json(metadata),
            ),
        )
        row = conn.execute("SELECT * FROM dbc_files WHERE id = ?", (file_id,)).fetchone()
        return _dbc_file_row(row)  # type: ignore[return-value]


def delete_dbc_file(file_id: str) -> dict[str, Any] | None:
    with base.transaction() as conn:
        row = conn.execute("SELECT * FROM dbc_files WHERE id = ?", (file_id,)).fetchone()
        if row is None:
            return None
        payload = _dbc_file_row(row)
        conn.execute("DELETE FROM dbc_files WHERE id = ?", (file_id,))
        return payload


def list_dbc_resolutions() -> dict[str, dict[str, Any]]:
    with _connect() as conn:
        rows = conn.execute("SELECT * FROM dbc_resolutions ORDER BY updated_at DESC").fetchall()
        return {
            row["conflict_key"]: {
                "conflictKey": row["conflict_key"],
                "selectedCandidateKey": row["selected_candidate_key"],
                "updatedAt": row["updated_at"],
                "updatedBy": row["updated_by"],
                "updatedBySessionId": row["updated_by_session_id"],
                "metadata": _parse_json(row["metadata_json"]),
            }
            for row in rows
        }


def set_dbc_resolution(
    conflict_key: str,
    selected_candidate_key: str,
    *,
    updated_by: str | None,
    updated_by_session_id: str | None,
    metadata: dict[str, Any] | None = None,
) -> dict[str, Any]:
    now = _now()
    with base.transaction() as conn:
        conn.execute(
            """
            INSERT INTO dbc_resolutions (
                conflict_key, selected_candidate_key, updated_at, updated_by, updated_by_session_id, metadata_json
            ) VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(conflict_key) DO UPDATE SET
                selected_candidate_key = excluded.selected_candidate_key,
                updated_at = excluded.updated_at,
                updated_by = excluded.updated_by,
                updated_by_session_id = excluded.updated_by_session_id,
                metadata_json = excluded.metadata_json
            """,
            (conflict_key, selected_candidate_key, now, updated_by, updated_by_session_id, _json(metadata)),
        )
    return list_dbc_resolutions().get(conflict_key) or {
        "conflictKey": conflict_key,
        "selectedCandidateKey": selected_candidate_key,
        "updatedAt": now,
        "updatedBy": updated_by,
        "updatedBySessionId": updated_by_session_id,
        "metadata": metadata,
    }


def delete_missing_dbc_resolutions(valid_keys: set[str]) -> int:
    with base.transaction() as conn:
        rows = conn.execute("SELECT conflict_key FROM dbc_resolutions").fetchall()
        stale = [row["conflict_key"] for row in rows if row["conflict_key"] not in valid_keys]
        if not stale:
            return 0
        placeholders = ",".join("?" for _ in stale)
        conn.execute(f"DELETE FROM dbc_resolutions WHERE conflict_key IN ({placeholders})", stale)
        return len(stale)


def get_dbc_master() -> dict[str, Any]:
    with _connect() as conn:
        row = conn.execute("SELECT * FROM dbc_master WHERE id = 1").fetchone()
        return _dbc_master_row(row)


def update_dbc_master(
    *,
    status: str,
    content: str | None,
    summary: dict[str, Any] | None,
    conflict_count: int,
    metadata: dict[str, Any] | None = None,
) -> dict[str, Any]:
    now = _now()
    with base.transaction() as conn:
        conn.execute(
            """
            UPDATE dbc_master
            SET status = ?, content = ?, summary_json = ?, conflict_count = ?, metadata_json = ?, updated_at = ?
            WHERE id = 1
            """,
            (status, content, _json(summary), int(conflict_count), _json(metadata), now),
        )
        row = conn.execute("SELECT * FROM dbc_master WHERE id = 1").fetchone()
        return _dbc_master_row(row)


# ── Runs ─────────────────────────────────────────────────────────────────────


def add_run(
    *,
    name: str,
    status: str,
    operator: str | None,
    session_id: str | None,
    started_at: str,
    config: dict[str, Any] | None,
    summary: dict[str, Any] | None = None,
    metadata: dict[str, Any] | None = None,
) -> dict[str, Any]:
    run_id = _new_id("run")
    with base.transaction() as conn:
        conn.execute(
            """
            INSERT INTO runs (id, name, status, operator, session_id, started_at, config_json, summary_json, metadata_json)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (run_id, name, status, operator, session_id, started_at, _json(config), _json(summary), _json(metadata)),
        )
        row = conn.execute("SELECT * FROM runs WHERE id = ?", (run_id,)).fetchone()
        return _run_row(row)  # type: ignore[return-value]


def update_run(run_id: str, **fields: Any) -> dict[str, Any] | None:
    allowed = {
        "name": "name",
        "status": "status",
        "operator": "operator",
        "session_id": "session_id",
        "started_at": "started_at",
        "ended_at": "ended_at",
        "duration_ms": "duration_ms",
        "error": "error",
        "config": "config_json",
        "summary": "summary_json",
        "metadata": "metadata_json",
    }
    updates: dict[str, Any] = {}
    for key, value in fields.items():
        if key in allowed:
            column = allowed[key]
            updates[column] = _json(value) if column.endswith("_json") else value
    if not updates:
        return get_run(run_id)
    set_clause = ", ".join(f"{column} = ?" for column in updates)
    values = list(updates.values()) + [run_id]
    with base.transaction() as conn:
        conn.execute(f"UPDATE runs SET {set_clause} WHERE id = ?", values)
        row = conn.execute("SELECT * FROM runs WHERE id = ?", (run_id,)).fetchone()
        return _run_row(row)


def list_runs(limit: int = 100) -> list[dict[str, Any]]:
    with _connect() as conn:
        rows = conn.execute("SELECT * FROM runs ORDER BY started_at DESC LIMIT ?", (limit,)).fetchall()
        return [_run_row(row) for row in rows if row is not None]  # type: ignore[list-item]


def get_run(run_id: str) -> dict[str, Any] | None:
    with _connect() as conn:
        row = conn.execute("SELECT * FROM runs WHERE id = ?", (run_id,)).fetchone()
        return _run_row(row)


def get_active_run() -> dict[str, Any] | None:
    with _connect() as conn:
        row = conn.execute(
            "SELECT * FROM runs WHERE status IN ('starting', 'running') ORDER BY started_at DESC LIMIT 1"
        ).fetchone()
        return _run_row(row)


def upsert_run_monitor(
    *,
    run_id: str,
    signal_key: str,
    frame_id: int,
    message_name: str | None,
    signal_name: str,
    display_name: str,
    mode: str,
    config: dict[str, Any] | None,
    series_blob: bytes | None,
    series_encoding: str | None,
    stats: dict[str, Any] | None,
    matched: bool | None,
    matched_at: float | None,
) -> dict[str, Any]:
    now = _now()
    with base.transaction() as conn:
        existing = conn.execute(
            "SELECT id FROM run_monitors WHERE run_id = ? AND signal_key = ?",
            (run_id, signal_key),
        ).fetchone()
        monitor_id = existing["id"] if existing else _new_id("rmon")
        if existing is None:
            conn.execute(
                """
                INSERT INTO run_monitors (
                    id, run_id, signal_key, frame_id, message_name, signal_name, display_name,
                    mode, config_json, series_blob, series_encoding, stats_json, matched,
                    matched_at, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    monitor_id,
                    run_id,
                    signal_key,
                    frame_id,
                    message_name,
                    signal_name,
                    display_name,
                    mode,
                    _json(config),
                    sqlite3.Binary(series_blob) if series_blob is not None else None,
                    series_encoding,
                    _json(stats),
                    None if matched is None else (1 if matched else 0),
                    matched_at,
                    now,
                    now,
                ),
            )
        else:
            conn.execute(
                """
                UPDATE run_monitors
                SET frame_id = ?,
                    message_name = ?,
                    signal_name = ?,
                    display_name = ?,
                    mode = ?,
                    config_json = ?,
                    series_blob = ?,
                    series_encoding = ?,
                    stats_json = ?,
                    matched = ?,
                    matched_at = ?,
                    updated_at = ?
                WHERE id = ?
                """,
                (
                    frame_id,
                    message_name,
                    signal_name,
                    display_name,
                    mode,
                    _json(config),
                    sqlite3.Binary(series_blob) if series_blob is not None else None,
                    series_encoding,
                    _json(stats),
                    None if matched is None else (1 if matched else 0),
                    matched_at,
                    now,
                    monitor_id,
                ),
            )
        row = conn.execute("SELECT * FROM run_monitors WHERE id = ?", (monitor_id,)).fetchone()
        return _monitor_row(row, include_series=True)  # type: ignore[return-value]


def list_run_monitors(run_id: str, *, include_series: bool = False) -> list[dict[str, Any]]:
    with _connect() as conn:
        rows = conn.execute(
            "SELECT * FROM run_monitors WHERE run_id = ? ORDER BY display_name ASC",
            (run_id,),
        ).fetchall()
        return [_monitor_row(row, include_series=include_series) for row in rows if row is not None]  # type: ignore[list-item]


def append_run_log(
    run_id: str,
    line_text: str,
    *,
    created_at: str | None = None,
    line_no: int | None = None,
) -> int:
    created_at = created_at or _now()
    attempts = 0
    while True:
        conn = _connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            next_line = line_no
            if next_line is None:
                row = conn.execute(
                    "SELECT COALESCE(MAX(line_no), 0) + 1 AS next_line FROM run_logs WHERE run_id = ?",
                    (run_id,),
                ).fetchone()
                next_line = int(row["next_line"] if row else 1)
            conn.execute(
                "INSERT INTO run_logs (run_id, line_no, line_text, created_at) VALUES (?, ?, ?, ?)",
                (run_id, next_line, line_text, created_at),
            )
            conn.commit()
            return int(next_line)
        except sqlite3.IntegrityError:
            conn.rollback()
            attempts += 1
            if line_no is not None:
                line_no = None
            if attempts >= 8:
                raise
        finally:
            conn.close()


def get_run_logs(run_id: str, *, after_line_no: int | None = None, limit: int = 4000) -> dict[str, Any]:
    with _connect() as conn:
        entry = conn.execute("SELECT status FROM runs WHERE id = ?", (run_id,)).fetchone()
        if entry is None:
            return {"logs": [], "status": None}
        if after_line_no is None:
            rows = conn.execute(
                "SELECT line_no, line_text FROM run_logs WHERE run_id = ? ORDER BY line_no ASC LIMIT ?",
                (run_id, limit),
            ).fetchall()
        else:
            rows = conn.execute(
                "SELECT line_no, line_text FROM run_logs WHERE run_id = ? AND line_no > ? ORDER BY line_no ASC LIMIT ?",
                (run_id, after_line_no, limit),
            ).fetchall()
        return {
            "logs": [row["line_text"] for row in rows],
            "lines": [{"lineNo": row["line_no"], "line": row["line_text"]} for row in rows],
            "status": entry["status"],
        }


def remove_dbc_file_resolutions(file_ids: set[str]) -> int:
    """Best-effort cleanup for stored metadata references to deleted files."""
    if not file_ids:
        return 0
    rows = list_dbc_resolutions().values()
    removed = 0
    for row in rows:
        metadata = row.get("metadata") or {}
        related = set(metadata.get("fileIds") or [])
        if related and related <= file_ids:
            with base.transaction() as conn:
                conn.execute("DELETE FROM dbc_resolutions WHERE conflict_key = ?", (row["conflictKey"],))
            removed += 1
    return removed
