from __future__ import annotations

import asyncio
import json
import re
import threading
import time
import zlib
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from backend.connections import ConnectionManager
from backend.dbc_manager import DbcManager
from backend.dbc_parser import DbcDefinition, DbcMessage, DbcSignal, decode_signal
from backend.operations import OperationRejected, SessionIdentity
from backend.settings import Settings
from backend.utils import format_log_line, now_iso, safe_json
import db.telemetry as telemetry


_TRACE_RE = re.compile(
    r'^\s*\d+\)\s+(?P<offset>[0-9.]+)\s+(?P<kind>Rx|Tx)\s+(?P<frame>[0-9A-Fa-f]+)\s+'
    r'(?P<length>\d+)\s+(?P<data>(?:[0-9A-Fa-f]{2}\s+)*)'
)


@dataclass(slots=True)
class MonitorSpec:
    signal_key: str
    frame_id: int
    message_name: str
    signal_name: str
    display_name: str
    mode: str
    config: dict[str, Any]
    signal: DbcSignal


@dataclass(slots=True)
class ActiveMonitor:
    spec: MonitorSpec
    times: list[float] = field(default_factory=list)
    values: list[Any] = field(default_factory=list)
    displays: list[Any] = field(default_factory=list)
    matched: bool | None = None
    matched_at: float | None = None
    last_raw: int | None = None
    last_value: Any = None
    last_display: Any = None
    pending_times: list[float] = field(default_factory=list)
    pending_values: list[Any] = field(default_factory=list)
    pending_displays: list[Any] = field(default_factory=list)
    dirty_value_update: bool = False


@dataclass(slots=True)
class ActiveRunContext:
    run_id: str
    name: str
    operator: str | None
    session_id: str | None
    definition: DbcDefinition
    started_at_iso: str
    started_monotonic: float
    stop_event: threading.Event
    watch_map: dict[int, list[ActiveMonitor]]
    monitors_by_key: dict[str, ActiveMonitor]
    status: str = "starting"
    error: str | None = None
    flush_interval_seconds: float = 0.25
    last_flush_monotonic: float = field(default_factory=time.monotonic)
    next_log_line: int = 0


class RunManager:
    def __init__(self, settings: Settings, connections: ConnectionManager, dbc_manager: DbcManager) -> None:
        self.settings = settings
        self.connections = connections
        self.dbc_manager = dbc_manager
        self._loop: asyncio.AbstractEventLoop | None = None
        self._lock = threading.RLock()
        self._active: ActiveRunContext | None = None
        self._trace_cache: list[tuple[float, int, bytes]] | None = None

    def bind_loop(self, loop: asyncio.AbstractEventLoop) -> None:
        self._loop = loop

    def _schedule(self, coro: Any) -> None:
        if self._loop is None:
            return
        try:
            asyncio.run_coroutine_threadsafe(coro, self._loop)
        except RuntimeError:
            return

    def _broadcast(self, payload: dict[str, Any]) -> None:
        if self._loop is None:
            return
        self._schedule(self.connections.broadcast(safe_json(payload)))

    def initialize(self) -> None:
        # Nothing else required beyond DB init; state is restored from DB as failed if needed.
        pass

    # ── Public API ───────────────────────────────────────────────────────────

    def build_snapshot(self) -> dict[str, Any]:
        with self._lock:
            active = self._serialize_active_run(self._active) if self._active else None
        return {
            "type": "runs.snapshot",
            "serverTime": now_iso(),
            "activeRun": active,
            "runs": telemetry.list_runs(limit=120),
            "masterReady": bool(self.dbc_manager.get_master_definition()),
        }

    def get_active_run(self) -> dict[str, Any] | None:
        with self._lock:
            return self._serialize_active_run(self._active) if self._active else None

    def get_run_detail(self, run_id: str) -> dict[str, Any] | None:
        with self._lock:
            if self._active and self._active.run_id == run_id:
                return self._serialize_active_run(self._active, include_full_series=True, include_logs=True)
        run = telemetry.get_run(run_id)
        if run is None:
            return None
        monitors = telemetry.list_run_monitors(run_id, include_series=True)
        details = []
        for monitor in monitors:
            series = _decode_series(monitor.pop("seriesBlob", None), monitor.get("seriesEncoding"))
            details.append({**monitor, "series": series})
        return {
            **run,
            "monitors": details,
            "logs": telemetry.get_run_logs(run_id).get("logs") or [],
        }

    def start_run(self, session: SessionIdentity, *, name: str, monitors: list[dict[str, Any]]) -> dict[str, Any]:
        clean_name = (name or "").strip()
        if not clean_name:
            raise OperationRejected("RUN_NAME_REQUIRED", "Run name is required.", 400)
        if not monitors:
            raise OperationRejected("RUN_MONITORS_REQUIRED", "Select at least one variable to monitor.", 400)

        definition = self.dbc_manager.get_master_definition()
        if definition is None:
            raise OperationRejected(
                "MASTER_DBC_NOT_READY",
                "Resolve DBC conflicts and build a master DBC before starting a run.",
                409,
            )

        with self._lock:
            if self._active is not None:
                raise OperationRejected("RUN_ALREADY_ACTIVE", "A run is already active.", 409)

            specs = self._build_monitor_specs(definition, monitors)
            started_at = now_iso()
            config_payload = {
                "monitors": [
                    {
                        "signalKey": spec.signal_key,
                        "displayName": spec.display_name,
                        "mode": spec.mode,
                        "config": spec.config,
                    }
                    for spec in specs
                ]
            }
            run_row = telemetry.add_run(
                name=clean_name,
                status="starting",
                operator=session.operator_name,
                session_id=session.id,
                started_at=started_at,
                config=config_payload,
                summary={"monitorCount": len(specs)},
                metadata={"simulate": self.settings.run_simulate},
            )
            for spec in specs:
                telemetry.upsert_run_monitor(
                    run_id=run_row["id"],
                    signal_key=spec.signal_key,
                    frame_id=spec.frame_id,
                    message_name=spec.message_name,
                    signal_name=spec.signal_name,
                    display_name=spec.display_name,
                    mode=spec.mode,
                    config=spec.config,
                    series_blob=None,
                    series_encoding=None,
                    stats={"lastValue": None, "lastDisplay": None},
                    matched=None,
                    matched_at=None,
                )
            watch_map: dict[int, list[ActiveMonitor]] = {}
            monitors_by_key: dict[str, ActiveMonitor] = {}
            for spec in specs:
                monitor = ActiveMonitor(spec=spec)
                watch_map.setdefault(spec.frame_id, []).append(monitor)
                monitors_by_key[spec.signal_key] = monitor
            ctx = ActiveRunContext(
                run_id=run_row["id"],
                name=run_row["name"],
                operator=run_row.get("operator"),
                session_id=run_row.get("sessionId"),
                definition=definition,
                started_at_iso=started_at,
                started_monotonic=time.monotonic(),
                stop_event=threading.Event(),
                watch_map=watch_map,
                monitors_by_key=monitors_by_key,
            )
            self._active = ctx
            self._append_log_locked(ctx, f"Run '{clean_name}' queued with {len(specs)} monitored variables.")
            threading.Thread(target=self._worker, args=(ctx,), daemon=True, name=f"run-{ctx.run_id}").start()
        self._broadcast(self.build_snapshot())
        return {"ok": True, "runId": run_row["id"], "run": run_row}

    def stop_run(self, run_id: str, session: SessionIdentity | None = None) -> dict[str, Any]:
        with self._lock:
            if self._active is None or self._active.run_id != run_id:
                raise OperationRejected("RUN_NOT_ACTIVE", "That run is not active.", 404)
            self._active.stop_event.set()
            self._append_log_locked(self._active, f"Stop requested by {session.operator_name or 'operator'}.")
            payload = self._serialize_active_run(self._active)
        self._broadcast({"type": "run.status", "serverTime": now_iso(), "run": payload})
        return {"ok": True, "run": payload}

    def clear_all(self) -> None:
        with self._lock:
            active = self._active
            if active is not None:
                active.stop_event.set()
            self._active = None
        telemetry.clear_all()
        self._broadcast(self.build_snapshot())

    # ── Worker / data collection ─────────────────────────────────────────────

    def _worker(self, ctx: ActiveRunContext) -> None:
        try:
            telemetry.update_run(ctx.run_id, status="running")
            with self._lock:
                if self._active and self._active.run_id == ctx.run_id:
                    self._active.status = "running"
                    self._append_log_locked(ctx, "Run started.")
            self._broadcast(self.build_snapshot())

            if self.settings.run_simulate:
                self._run_simulation(ctx)
                if ctx.stop_event.is_set():
                    self._finish(ctx, status="stopped", error=None)
                else:
                    self._finish(ctx, status="success", error=None)
            else:
                self._run_hardware(ctx)
                if ctx.stop_event.is_set():
                    self._finish(ctx, status="stopped", error=None)
                else:
                    self._finish(ctx, status="success", error=None)
        except Exception as exc:
            self._finish(ctx, status="failed", error=str(exc))

    def _run_simulation(self, ctx: ActiveRunContext) -> None:
        trace = self._load_trace()
        if not trace:
            raise RuntimeError(f"Simulation trace not found or empty: {self.settings.run_sim_trace}")

        speed = max(self.settings.run_sim_speed, 0.01)
        if self.settings.run_sim_loop:
            self._append_log_locked(
                ctx,
                f"Simulation mode using trace {self.settings.run_sim_trace.name}; replay loops until the run is stopped.",
            )
        else:
            self._append_log_locked(ctx, f"Simulation mode using trace {self.settings.run_sim_trace.name}.")

        while not ctx.stop_event.is_set():
            prev_offset = None
            for offset_seconds, frame_id, data in trace:
                if ctx.stop_event.is_set():
                    break
                if prev_offset is not None:
                    delta = max(0.0, offset_seconds - prev_offset)
                    if delta > 0:
                        delay = delta / speed
                        if delay >= 0.001 and ctx.stop_event.wait(delay):
                            break
                prev_offset = offset_seconds
                elapsed = max(0.0, time.monotonic() - ctx.started_monotonic)
                self._process_frame(ctx, frame_id, data, sample_time_seconds=elapsed)
            self._flush_pending(ctx, force=True)
            if not self.settings.run_sim_loop or ctx.stop_event.is_set():
                break

        if ctx.stop_event.is_set():
            self._append_log_locked(ctx, "Simulation trace replay stopped.")
        elif not self.settings.run_sim_loop:
            self._append_log_locked(ctx, "Simulation trace replay complete.")


    def _run_hardware(self, ctx: ActiveRunContext) -> None:
        try:
            import can  # type: ignore
        except Exception as exc:
            raise RuntimeError("python-can is required for hardware run capture.") from exc
        self._append_log_locked(
            ctx,
            f"Hardware mode listening on {self.settings.run_can_interface}:{self.settings.run_can_channel}.",
        )
        bus = can.interface.Bus(interface=self.settings.run_can_interface, channel=self.settings.run_can_channel)
        try:
            while not ctx.stop_event.is_set():
                message = bus.recv(timeout=0.25)
                if message is None:
                    self._flush_pending(ctx)
                    continue
                elapsed = time.monotonic() - ctx.started_monotonic
                self._process_frame(ctx, int(message.arbitration_id), bytes(message.data), sample_time_seconds=elapsed)
            self._flush_pending(ctx, force=True)
        finally:
            try:
                bus.shutdown()
            except Exception:
                pass

    def _process_frame(self, ctx: ActiveRunContext, frame_id: int, data: bytes, *, sample_time_seconds: float) -> None:
        monitors = ctx.watch_map.get(frame_id)
        if not monitors:
            return
        for monitor in monitors:
            decoded = decode_signal(monitor.spec.signal, data)
            monitor.last_raw = int(decoded["raw"])
            monitor.last_value = decoded.get("value")
            monitor.last_display = decoded.get("display")
            if monitor.spec.mode in {"table", "graph"}:
                monitor.times.append(round(sample_time_seconds, 3))
                monitor.values.append(decoded.get("value"))
                monitor.displays.append(decoded.get("display"))
                monitor.pending_times.append(round(sample_time_seconds, 3))
                monitor.pending_values.append(decoded.get("value"))
                monitor.pending_displays.append(decoded.get("display"))
            else:
                matched_now = self._evaluate_value_condition(monitor.spec, decoded)
                if monitor.matched is None:
                    monitor.matched = False
                if matched_now and not monitor.matched:
                    monitor.matched = True
                    monitor.matched_at = round(sample_time_seconds, 3)
                monitor.dirty_value_update = True
        self._flush_pending(ctx)

    def _flush_pending(self, ctx: ActiveRunContext, *, force: bool = False) -> None:
        now = time.monotonic()
        if not force and (now - ctx.last_flush_monotonic) < ctx.flush_interval_seconds:
            return
        samples: dict[str, Any] = {}
        values: list[dict[str, Any]] = []
        for key, monitor in ctx.monitors_by_key.items():
            if monitor.pending_times:
                samples[key] = {
                    "mode": monitor.spec.mode,
                    "t": monitor.pending_times,
                    "v": monitor.pending_values,
                    "d": monitor.pending_displays,
                }
                monitor.pending_times = []
                monitor.pending_values = []
                monitor.pending_displays = []
            if monitor.spec.mode == "value" and (monitor.dirty_value_update or force):
                values.append(
                    {
                        "signalKey": key,
                        "matched": bool(monitor.matched),
                        "matchedAt": monitor.matched_at,
                        "lastValue": monitor.last_value,
                        "lastDisplay": monitor.last_display,
                    }
                )
                monitor.dirty_value_update = False
        if samples or values or force:
            self._broadcast(
                {
                    "type": "run.sample",
                    "serverTime": now_iso(),
                    "runId": ctx.run_id,
                    "samples": samples,
                    "values": values,
                    "status": ctx.status,
                }
            )
        ctx.last_flush_monotonic = now

    def _finish(self, ctx: ActiveRunContext, *, status: str, error: str | None) -> None:
        with self._lock:
            if self._active is None or self._active.run_id != ctx.run_id:
                return
            ctx.status = status
            ctx.error = error
            if error:
                self._append_log_locked(ctx, f"Run failed: {error}")
            elif status == "stopped":
                self._append_log_locked(ctx, "Run stopped.")
            else:
                self._append_log_locked(ctx, "Run completed successfully.")
            self._flush_pending(ctx, force=True)

            ended_at = now_iso()
            duration_ms = int((time.monotonic() - ctx.started_monotonic) * 1000)
            summary = {
                "monitorCount": len(ctx.monitors_by_key),
                "matchedCount": sum(1 for monitor in ctx.monitors_by_key.values() if monitor.matched),
                "sampleCount": sum(len(monitor.times) for monitor in ctx.monitors_by_key.values() if monitor.spec.mode in {"table", "graph"}),
            }
            telemetry.update_run(
                ctx.run_id,
                status=status,
                ended_at=ended_at,
                duration_ms=duration_ms,
                error=error,
                summary=summary,
            )
            for key, monitor in ctx.monitors_by_key.items():
                telemetry.upsert_run_monitor(
                    run_id=ctx.run_id,
                    signal_key=key,
                    frame_id=monitor.spec.frame_id,
                    message_name=monitor.spec.message_name,
                    signal_name=monitor.spec.signal_name,
                    display_name=monitor.spec.display_name,
                    mode=monitor.spec.mode,
                    config=monitor.spec.config,
                    series_blob=_encode_series(monitor.times, monitor.values, monitor.displays) if monitor.spec.mode in {"table", "graph"} else None,
                    series_encoding="zlib+json" if monitor.spec.mode in {"table", "graph"} else None,
                    stats={
                        "lastValue": monitor.last_value,
                        "lastDisplay": monitor.last_display,
                        "sampleCount": len(monitor.times),
                        "matched": monitor.matched,
                    },
                    matched=monitor.matched,
                    matched_at=monitor.matched_at,
                )
            payload = self._serialize_active_run(ctx, include_full_series=True, include_logs=True)
            self._active = None
        self._broadcast({"type": "run.finished", "serverTime": now_iso(), "run": payload})
        self._broadcast(self.build_snapshot())

    # ── Helpers ──────────────────────────────────────────────────────────────

    def _build_monitor_specs(self, definition: DbcDefinition, monitor_payloads: list[dict[str, Any]]) -> list[MonitorSpec]:
        messages = definition.messages_by_frame_id()
        seen: set[str] = set()
        specs: list[MonitorSpec] = []
        for payload in monitor_payloads:
            signal_key = str(payload.get("signalKey") or "").strip()
            if not signal_key:
                raise OperationRejected("RUN_SIGNAL_REQUIRED", "Each monitor needs a signal.", 400)
            if signal_key in seen:
                raise OperationRejected("RUN_SIGNAL_DUPLICATE", f"Signal {signal_key} was selected more than once.", 400)
            seen.add(signal_key)
            try:
                frame_part, signal_name = signal_key.split(":", 1)
                frame_id = int(frame_part)
            except Exception as exc:
                raise OperationRejected("RUN_SIGNAL_INVALID", f"Invalid signal key: {signal_key}", 400) from exc
            message = messages.get(frame_id)
            if message is None:
                raise OperationRejected("RUN_SIGNAL_UNKNOWN", f"Message 0x{frame_id:X} not present in master DBC.", 400)
            signal = message.signals_by_name().get(signal_name)
            if signal is None:
                raise OperationRejected("RUN_SIGNAL_UNKNOWN", f"Signal {signal_name} not present in master DBC.", 400)
            mode = str(payload.get("mode") or "").strip().lower()
            if mode not in {"table", "graph", "value"}:
                raise OperationRejected("RUN_MODE_INVALID", f"Invalid monitor mode: {mode}", 400)
            config = payload.get("config") if isinstance(payload.get("config"), dict) else {}
            display_name = str(payload.get("displayName") or f"{message.name}.{signal.name}")
            specs.append(
                MonitorSpec(
                    signal_key=signal_key,
                    frame_id=frame_id,
                    message_name=message.name,
                    signal_name=signal.name,
                    display_name=display_name,
                    mode=mode,
                    config=config,
                    signal=signal,
                )
            )
        return specs

    def _evaluate_value_condition(self, spec: MonitorSpec, decoded: dict[str, Any]) -> bool:
        operator = str(spec.config.get("operator") or spec.config.get("comparison") or "==")
        operator = "==" if operator == "=" else operator
        if spec.signal.kind in {"toggle", "enum"}:
            target_raw = spec.config.get("targetRaw")
            try:
                left = int(decoded.get("raw"))
                right = int(target_raw)
            except Exception:
                return False
        else:
            target_value = spec.config.get("target")
            try:
                left = float(decoded.get("value"))
                right = float(target_value)
            except Exception:
                return False
        if operator == "==":
            return left == right
        if operator == "!=":
            return left != right
        if operator == "<":
            return left < right
        if operator == "<=":
            return left <= right
        if operator == ">":
            return left > right
        if operator == ">=":
            return left >= right
        return False

    def _append_log_locked(self, ctx: ActiveRunContext, message: str) -> None:
        line = format_log_line(message)
        ctx.next_log_line += 1
        line_no = telemetry.append_run_log(ctx.run_id, line, line_no=ctx.next_log_line)
        self._broadcast(
            {
                "type": "run.log",
                "serverTime": now_iso(),
                "runId": ctx.run_id,
                "lineNo": line_no,
                "line": line,
                "status": ctx.status,
            }
        )

    def _serialize_active_run(
        self,
        ctx: ActiveRunContext | None,
        *,
        include_full_series: bool = False,
        include_logs: bool = False,
    ) -> dict[str, Any] | None:
        if ctx is None:
            return None
        duration_ms = int((time.monotonic() - ctx.started_monotonic) * 1000)
        monitors: list[dict[str, Any]] = []
        for key, monitor in sorted(ctx.monitors_by_key.items(), key=lambda item: item[0]):
            if include_full_series:
                series = {
                    "t": monitor.times,
                    "v": monitor.values,
                    "d": monitor.displays,
                } if monitor.spec.mode in {"table", "graph"} else None
            else:
                series = {
                    "t": monitor.times[-self.settings.run_live_tail_points :],
                    "v": monitor.values[-self.settings.run_live_tail_points :],
                    "d": monitor.displays[-self.settings.run_live_tail_points :],
                } if monitor.spec.mode in {"table", "graph"} else None
            monitors.append(
                {
                    "signalKey": key,
                    "frameId": monitor.spec.frame_id,
                    "messageName": monitor.spec.message_name,
                    "signalName": monitor.spec.signal_name,
                    "displayName": monitor.spec.display_name,
                    "mode": monitor.spec.mode,
                    "config": monitor.spec.config,
                    "series": series,
                    "matched": monitor.matched,
                    "matchedAt": monitor.matched_at,
                    "lastValue": monitor.last_value,
                    "lastDisplay": monitor.last_display,
                    "kind": monitor.spec.signal.kind,
                    "unit": monitor.spec.signal.unit,
                    "choices": monitor.spec.signal.choice_items(),
                }
            )
        payload = {
            "id": ctx.run_id,
            "name": ctx.name,
            "status": ctx.status,
            "operator": ctx.operator,
            "sessionId": ctx.session_id,
            "startedAt": ctx.started_at_iso,
            "endedAt": None,
            "durationMs": duration_ms,
            "error": ctx.error,
            "monitors": monitors,
        }
        if include_logs:
            payload["logs"] = telemetry.get_run_logs(ctx.run_id).get("logs") or []
        return payload

    def _load_trace(self) -> list[tuple[float, int, bytes]]:
        if self._trace_cache is not None:
            return self._trace_cache
        path = self.settings.run_sim_trace
        if not path.exists():
            self._trace_cache = []
            return self._trace_cache
        frames: list[tuple[float, int, bytes]] = []
        first_offset = None
        with path.open("r", encoding="utf-8", errors="ignore") as handle:
            for raw_line in handle:
                match = _TRACE_RE.match(raw_line)
                if not match:
                    continue
                length = int(match.group("length"))
                raw_bytes = bytes.fromhex(match.group("data"))[:length]
                frame_id = int(match.group("frame"), 16)
                offset_ms = float(match.group("offset"))
                if first_offset is None:
                    first_offset = offset_ms
                frames.append(((offset_ms - first_offset) / 1000.0, frame_id, raw_bytes))
        self._trace_cache = frames
        return self._trace_cache


def _encode_series(times: list[float], values: list[Any], displays: list[Any]) -> bytes:
    payload = json.dumps({"t": times, "v": values, "d": displays}, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return zlib.compress(payload, level=6)


def _decode_series(blob: bytes | None, encoding: str | None) -> dict[str, Any] | None:
    if blob is None:
        return None
    if encoding == "zlib+json":
        try:
            return json.loads(zlib.decompress(blob).decode("utf-8"))
        except Exception:
            return None
    try:
        return json.loads(blob.decode("utf-8"))
    except Exception:
        return None
