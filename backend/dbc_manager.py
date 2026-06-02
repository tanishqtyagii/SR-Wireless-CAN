from __future__ import annotations

import asyncio
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from backend.connections import ConnectionManager
from backend.dbc_parser import DbcDefinition, DbcMessage, DbcParseError, DbcSignal, generate_dbc, messages_overlap_bits, parse_dbc
from backend.settings import Settings
from backend.utils import crc32_hex, now_iso, safe_json, sanitize_download_name, sha256_hex
import db.telemetry as telemetry


@dataclass(slots=True)
class DbcUploadResult:
    file: dict[str, Any]
    created: bool = True


class DbcManager:
    def __init__(self, settings: Settings, connections: ConnectionManager) -> None:
        self.settings = settings
        self.connections = connections
        self._loop: asyncio.AbstractEventLoop | None = None
        self._lock = threading.RLock()
        self._snapshot: dict[str, Any] = {
            "type": "dbc.snapshot",
            "serverTime": now_iso(),
            "files": [],
            "master": {
                "ready": False,
                "status": "empty",
                "messageCount": 0,
                "signalCount": 0,
                "fileCount": 0,
                "conflictCount": 0,
                "downloadUrl": "/api/dbc/master/download",
                "updatedAt": None,
            },
            "conflicts": [],
        }
        self._master_definition: DbcDefinition | None = None
        self._catalog: list[dict[str, Any]] = []

    def bind_loop(self, loop: asyncio.AbstractEventLoop) -> None:
        self._loop = loop

    def _schedule(self, coro: Any) -> None:
        if self._loop is None:
            return
        try:
            asyncio.run_coroutine_threadsafe(coro, self._loop)
        except RuntimeError:
            return

    def _broadcast_snapshot(self) -> None:
        if self._loop is None:
            return
        self._schedule(self.connections.broadcast(self.build_snapshot()))

    def initialize(self) -> None:
        with self._lock:
            self._rebuild_locked()

    def build_snapshot(self) -> dict[str, Any]:
        with self._lock:
            return safe_json(self._snapshot)

    def get_catalog(self) -> list[dict[str, Any]]:
        with self._lock:
            return safe_json(self._catalog)

    def get_master_definition(self) -> DbcDefinition | None:
        with self._lock:
            return self._master_definition

    def get_master_text(self) -> str | None:
        master = telemetry.get_dbc_master()
        return master.get("content")

    def get_master_status(self) -> dict[str, Any]:
        with self._lock:
            return dict(self._snapshot.get("master") or {})

    def upload_dbc_bytes(
        self,
        *,
        filename: str,
        data: bytes,
        session_id: str | None,
        operator_name: str | None,
    ) -> dict[str, Any]:
        if not filename.lower().endswith(".dbc"):
            raise DbcParseError("Only .dbc files are allowed.")
        if not data:
            raise DbcParseError("Empty DBC file payload.")
        if len(data) > self.settings.max_dbc_bytes:
            raise DbcParseError(f"DBC file exceeds maximum size of {self.settings.max_dbc_bytes} bytes.")

        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError:
            text = data.decode("latin-1")
        definition = parse_dbc(text, source_name=filename)
        safe_name = sanitize_download_name(filename)
        record_payload = definition.to_dict()
        crc32 = crc32_hex(data)
        sha256 = sha256_hex(data)
        record_id = telemetry._new_id("dbc")
        with self._lock:
            path = self.settings.dbc_upload_dir / f"{record_id}.dbc"
            path.write_bytes(data)
            record = telemetry.add_dbc_file(
                record_id,
                name=safe_name,
                display_name=filename,
                stored_name=path.name,
                size=len(data),
                uploaded_by=operator_name,
                uploaded_by_session_id=session_id,
                crc32=crc32,
                sha256=sha256,
                parsed=record_payload,
                metadata={"originalFilename": filename},
            )
            self._rebuild_locked()
        self._broadcast_snapshot()
        return record

    def remove_file(self, file_id: str) -> bool:
        with self._lock:
            record = telemetry.delete_dbc_file(file_id)
            if record is None:
                return False
            path = self.settings.dbc_upload_dir / (record.get("storedName") or f"{file_id}.dbc")
            try:
                if path.exists():
                    path.unlink()
            except Exception:
                pass
            self._rebuild_locked()
        self._broadcast_snapshot()
        return True

    def resolve_conflict(
        self,
        conflict_key: str,
        candidate_key: str,
        *,
        session_id: str | None,
        operator_name: str | None,
    ) -> dict[str, Any]:
        with self._lock:
            conflicts = {item["key"]: item for item in self._snapshot.get("conflicts") or []}
            conflict = conflicts.get(conflict_key)
            if conflict is None:
                raise KeyError(conflict_key)
            valid_keys = {candidate["candidateKey"] for candidate in conflict.get("candidates") or []}
            if candidate_key not in valid_keys:
                raise KeyError(candidate_key)
            telemetry.set_dbc_resolution(
                conflict_key,
                candidate_key,
                updated_by=operator_name,
                updated_by_session_id=session_id,
                metadata={"fileIds": [item["id"] for candidate in conflict.get("candidates") or [] for item in candidate.get("files") or []]},
            )
            self._rebuild_locked()
            snapshot = self._snapshot
        self._broadcast_snapshot()
        return snapshot

    def clear_all(self) -> None:
        with self._lock:
            telemetry.clear_all()
            for path in self.settings.dbc_upload_dir.glob("*.dbc"):
                try:
                    path.unlink()
                except Exception:
                    pass
            try:
                if self.settings.master_dbc_path.exists():
                    self.settings.master_dbc_path.unlink()
            except Exception:
                pass
            self._rebuild_locked()
        self._broadcast_snapshot()

    # ── Merge / rebuild ──────────────────────────────────────────────────────

    def _rebuild_locked(self) -> None:
        files = telemetry.list_dbc_files(limit=500)
        master = telemetry.get_dbc_master()
        if not files:
            self._master_definition = None
            self._catalog = []
            try:
                if self.settings.master_dbc_path.exists():
                    self.settings.master_dbc_path.unlink()
            except Exception:
                pass
            empty_summary = {
                "type": "dbc.snapshot",
                "serverTime": now_iso(),
                "files": [],
                "master": {
                    "ready": False,
                    "status": "empty",
                    "messageCount": 0,
                    "signalCount": 0,
                    "fileCount": 0,
                    "conflictCount": 0,
                    "updatedAt": master.get("updatedAt"),
                    "downloadUrl": "/api/dbc/master/download",
                },
                "conflicts": [],
            }
            telemetry.update_dbc_master(status="empty", content=None, summary=empty_summary["master"], conflict_count=0)
            self._snapshot = empty_summary
            return

        file_defs: list[tuple[dict[str, Any], DbcDefinition]] = []
        nodes: set[str] = set()
        for row in files:
            parsed = row.get("parsed")
            if not isinstance(parsed, dict):
                continue
            definition = DbcDefinition.from_dict(parsed)
            file_defs.append((row, definition))
            nodes.update(definition.nodes)

        grouped: dict[int, list[dict[str, Any]]] = {}
        for file_row, definition in file_defs:
            for message in definition.messages:
                grouped.setdefault(message.frame_id, []).append({"file": file_row, "message": message})

        resolutions = telemetry.list_dbc_resolutions()
        conflicts: list[dict[str, Any]] = []
        chosen_messages: list[DbcMessage] = []

        for frame_id in sorted(grouped):
            message_entries = sorted(
                grouped[frame_id],
                key=lambda item: item["file"].get("uploadedAt") or "",
            )
            compatible, merged_or_candidates = self._merge_message_entries(message_entries)
            if compatible:
                chosen_messages.append(merged_or_candidates)  # type: ignore[arg-type]
                continue

            candidates: list[dict[str, Any]] = merged_or_candidates  # type: ignore[assignment]
            conflict_key = f"msg:{frame_id}"
            resolution = resolutions.get(conflict_key)
            selected_key = resolution.get("selectedCandidateKey") if resolution else None
            newest_candidate_key = None
            if candidates:
                newest_candidate_key = max(
                    candidates,
                    key=lambda item: max(file.get("uploadedAt") or "" for file in item.get("files") or [{}]),
                )["candidateKey"]
            resolved = bool(selected_key and any(candidate["candidateKey"] == selected_key for candidate in candidates))
            effective_key = selected_key if resolved else newest_candidate_key
            chosen = next((candidate for candidate in candidates if candidate["candidateKey"] == effective_key), None)
            if chosen is not None and isinstance(chosen.get("messageObject"), DbcMessage):
                chosen_messages.append(chosen["messageObject"])
            conflicts.append(
                {
                    "key": conflict_key,
                    "kind": "message",
                    "frameId": frame_id,
                    "title": f"Message conflict on 0x{frame_id:X}",
                    "resolved": resolved,
                    "selectedCandidateKey": selected_key,
                    "newestCandidateKey": newest_candidate_key,
                    "candidates": [self._serialize_candidate(candidate, selected_key, newest_candidate_key) for candidate in candidates],
                }
            )

        telemetry.delete_missing_dbc_resolutions({conflict["key"] for conflict in conflicts})

        provisional = DbcDefinition(
            source_name="master.dbc",
            version="MASTER",
            nodes=sorted(nodes),
            messages=sorted(chosen_messages, key=lambda item: item.frame_id),
            comment="Generated master DBC",
        )
        unresolved = [item for item in conflicts if not item.get("resolved")]
        ready = not unresolved and bool(provisional.messages)
        status = "ready" if ready else "needs_resolution"
        content = generate_dbc(provisional, version_label="MASTER")
        self.settings.master_dbc_path.parent.mkdir(parents=True, exist_ok=True)
        self.settings.master_dbc_path.write_text(content, encoding="utf-8")
        signal_count = sum(len(message.signals) for message in provisional.messages)
        master_payload = {
            "ready": ready,
            "status": status,
            "messageCount": len(provisional.messages),
            "signalCount": signal_count,
            "fileCount": len(file_defs),
            "conflictCount": len(unresolved),
            "totalConflictCount": len(conflicts),
            "updatedAt": now_iso(),
            "downloadUrl": "/api/dbc/master/download",
        }
        telemetry.update_dbc_master(
            status=status,
            content=content,
            summary=master_payload,
            conflict_count=len(unresolved),
            metadata={"totalConflictCount": len(conflicts)},
        )
        self._master_definition = provisional if ready else None
        self._catalog = provisional.build_catalog() if ready else []
        self._snapshot = {
            "type": "dbc.snapshot",
            "serverTime": now_iso(),
            "files": [self._slim_file_payload(row) for row, _definition in file_defs],
            "master": master_payload,
            "conflicts": conflicts,
        }

    def _merge_message_entries(self, entries: list[dict[str, Any]]) -> tuple[bool, DbcMessage | list[dict[str, Any]]]:
        if not entries:
            raise ValueError("entries cannot be empty")
        if len(entries) == 1:
            message = self._copy_message(entries[0]["message"])
            return True, message

        lengths = {entry["message"].length for entry in entries}
        if len(lengths) > 1:
            return False, self._build_candidate_groups(entries)

        latest_entry = entries[-1]
        merged = self._copy_message(latest_entry["message"])
        signal_map = merged.signals_by_name()
        signals = list(merged.signals)

        for entry in entries[:-1]:
            message: DbcMessage = entry["message"]
            for signal in message.signals:
                existing = signal_map.get(signal.name)
                if existing is not None:
                    if existing.signature() != signal.signature():
                        return False, self._build_candidate_groups(entries)
                    if not existing.comment and signal.comment:
                        existing.comment = signal.comment
                    continue
                if any(messages_overlap_bits(signal, other) for other in signals if other.name != signal.name):
                    return False, self._build_candidate_groups(entries)
                copied = self._copy_signal(signal)
                signals.append(copied)
                signal_map[copied.name] = copied

        merged.signals = sorted(signals, key=lambda item: (item.start_bit, item.name))
        merged.comment = latest_entry["message"].comment or next(
            (entry["message"].comment for entry in reversed(entries) if entry["message"].comment),
            None,
        )
        return True, merged

    def _build_candidate_groups(self, entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
        groups: dict[str, dict[str, Any]] = {}
        for entry in entries:
            message: DbcMessage = entry["message"]
            key = message.data_signature()
            if key not in groups:
                copied = self._copy_message(message)
                groups[key] = {
                    "candidateKey": f"msg:{message.frame_id}:cand:{key}",
                    "messageObject": copied,
                    "files": [],
                    "summary": self._message_summary(copied),
                }
            groups[key]["files"].append(self._slim_file_payload(entry["file"]))
        return sorted(
            groups.values(),
            key=lambda item: max(file.get("uploadedAt") or "" for file in item.get("files") or [{}]),
        )

    def _serialize_candidate(
        self,
        candidate: dict[str, Any],
        selected_key: str | None,
        newest_key: str | None,
    ) -> dict[str, Any]:
        payload = {
            "candidateKey": candidate["candidateKey"],
            "files": candidate.get("files") or [],
            "summary": candidate.get("summary") or {},
            "isSelected": candidate["candidateKey"] == selected_key,
            "isNewest": candidate["candidateKey"] == newest_key,
        }
        return payload

    def _message_summary(self, message: DbcMessage) -> dict[str, Any]:
        return {
            "frameId": message.frame_id,
            "messageName": message.name,
            "length": message.length,
            "transmitter": message.transmitter,
            "signalCount": len(message.signals),
            "signals": [
                {
                    "name": signal.name,
                    "startBit": signal.start_bit,
                    "length": signal.length,
                    "kind": signal.kind,
                    "unit": signal.unit,
                    "choices": signal.choice_items(),
                }
                for signal in sorted(message.signals, key=lambda item: (item.start_bit, item.name))
            ],
        }

    def _copy_signal(self, signal: DbcSignal) -> DbcSignal:
        return DbcSignal.from_dict(signal.to_dict())

    def _copy_message(self, message: DbcMessage) -> DbcMessage:
        return DbcMessage.from_dict(message.to_dict())

    def _slim_file_payload(self, row: dict[str, Any]) -> dict[str, Any]:
        return {
            "id": row.get("id"),
            "name": row.get("name"),
            "displayName": row.get("displayName"),
            "storedName": row.get("storedName"),
            "size": row.get("size"),
            "uploadedAt": row.get("uploadedAt"),
            "uploadedBy": row.get("uploadedBy"),
            "uploadedBySessionId": row.get("uploadedBySessionId"),
            "crc32": row.get("crc32"),
            "sha256": row.get("sha256"),
        }
