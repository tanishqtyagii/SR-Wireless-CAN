from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, Form, HTTPException, Request, Response, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse
from fastapi.staticfiles import StaticFiles

from backend.connections import ConnectionManager
from backend.dbc_manager import DbcManager
from backend.dbc_parser import DbcParseError
from backend.operations import OperationManager, OperationRejected, SessionIdentity
from backend.run_manager import RunManager
from backend.settings import Settings
from backend.utils import now_iso
import db.schema as db
import db.telemetry as telemetry

settings = Settings()
settings.ensure_dirs()
db.init_db()
telemetry.init_db()

connections = ConnectionManager()
flash_manager = OperationManager(settings, connections)
dbc_manager = DbcManager(settings, connections)
run_manager = RunManager(settings, connections, dbc_manager)

app = FastAPI(title="VCU Flash Backend", version="2.0.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins or ["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.on_event("startup")
async def _startup() -> None:
    loop = asyncio.get_running_loop()
    flash_manager.bind_loop(loop)
    dbc_manager.bind_loop(loop)
    run_manager.bind_loop(loop)
    flash_manager.prune_orphans()
    dbc_manager.initialize()
    run_manager.initialize()


# ── Session helpers ──────────────────────────────────────────────────────────


def _set_session_cookie(response: Response, session_id: str) -> None:
    response.set_cookie(
        key=settings.session_cookie_name,
        value=session_id,
        max_age=60 * 60 * 24 * 30,
        httponly=True,
        samesite="lax",
        secure=False,
        path="/",
    )


def _client_ip(request: Request) -> str | None:
    forwarded = request.headers.get("x-forwarded-for")
    if forwarded:
        return forwarded.split(",", 1)[0].strip()
    return request.client.host if request.client else None


def _pick_operator_name(request: Request, explicit: str | None = None) -> str | None:
    if explicit and explicit.strip():
        return explicit.strip()
    header = request.headers.get("x-operator-name")
    if header and header.strip():
        return header.strip()
    query = request.query_params.get("operator")
    if query and query.strip():
        return query.strip()
    return None


def _ensure_session(request: Request, *, operator_name: str | None = None, session_id_override: str | None = None) -> SessionIdentity:
    session_id = session_id_override or request.cookies.get(settings.session_cookie_name) or request.headers.get("x-session-id")
    if not session_id:
        session_id = db.create_session_id()
    session = flash_manager.touch_session(
        session_id,
        operator_name=_pick_operator_name(request, operator_name),
        client_ip=_client_ip(request),
        user_agent=request.headers.get("user-agent"),
        metadata={"path": str(request.url.path)},
    )
    return SessionIdentity(
        id=session["id"],
        operator_name=session.get("operatorName"),
        client_ip=session.get("clientIp"),
        user_agent=session.get("userAgent"),
    )


def _json_response(payload: Any, *, session_id: str | None = None, status_code: int = 200) -> JSONResponse:
    response = JSONResponse(payload, status_code=status_code)
    if session_id:
        _set_session_cookie(response, session_id)
    return response


def _error_response(error: OperationRejected, *, session_id: str | None = None) -> JSONResponse:
    return _json_response(error.as_dict(), session_id=session_id, status_code=error.status_code)


def _build_app_bootstrap(session_id: str | None = None) -> dict[str, Any]:
    flash_snapshot = flash_manager.build_snapshot(session_id=session_id)
    return {
        **flash_snapshot,
        "type": "app.bootstrap",
        "serverTime": now_iso(),
        "session": db.get_session(session_id) if session_id else None,
        "flash": flash_snapshot,
        "dbc": dbc_manager.build_snapshot(),
        "runs": run_manager.build_snapshot(),
    }


async def _resolve_firmware_payload(
    *,
    upload: UploadFile | None,
    file_id: str | None,
) -> tuple[str, bytes, dict[str, Any] | None]:
    if upload is not None and upload.filename:
        data = await upload.read()
        return upload.filename, data, None
    if file_id:
        record = flash_manager.get_file_record(file_id)
        path = flash_manager.get_file_path(file_id)
        if record is None or path is None:
            raise HTTPException(status_code=404, detail="Stored file not found")
        return record.get("displayName") or record.get("name") or f"{file_id}.hex", path.read_bytes(), record
    raise HTTPException(status_code=400, detail="Missing firmware file")


# ── Health / bootstrap ───────────────────────────────────────────────────────


@app.get("/api/health")
def api_health() -> dict[str, Any]:
    return {
        "ok": True,
        "state": flash_manager.get_state_payload(),
        "flashSimulate": settings.flash_simulate,
        "runSimulate": settings.run_simulate,
        "masterReady": bool(dbc_manager.get_master_definition()),
        "activeRun": run_manager.get_active_run(),
    }


@app.get("/api/bootstrap")
def api_bootstrap(request: Request) -> JSONResponse:
    session = _ensure_session(request)
    return _json_response(_build_app_bootstrap(session.id), session_id=session.id)


@app.post("/api/session")
async def api_session(request: Request) -> JSONResponse:
    body = await request.json() if request.headers.get("content-type", "").startswith("application/json") else {}
    operator_name = _pick_operator_name(request, body.get("operatorName") if isinstance(body, dict) else None)
    session = _ensure_session(request, operator_name=operator_name)
    payload = {
        "session": db.get_session(session.id),
        "state": flash_manager.get_state_payload(),
        "dbc": dbc_manager.build_snapshot(),
        "runs": run_manager.build_snapshot(),
    }
    return _json_response(payload, session_id=session.id)


# ── VCU state ────────────────────────────────────────────────────────────────


@app.get("/api/vcu-state")
def api_vcu_state(request: Request) -> JSONResponse:
    session = _ensure_session(request)
    return _json_response(flash_manager.get_state_payload(), session_id=session.id)


@app.post("/api/imd-confirm")
def api_imd_confirm(request: Request) -> JSONResponse:
    session = _ensure_session(request)
    return _json_response(flash_manager.confirm_imd(session=session), session_id=session.id)


# ── Hex file library ─────────────────────────────────────────────────────────


@app.get("/api/hex-files")
def api_list_hex_files(request: Request, limit: int = 500) -> JSONResponse:
    session = _ensure_session(request)
    return _json_response(
        db.list_hex_files(limit=limit, include_recent_flashes=True),
        session_id=session.id,
    )


@app.get("/api/hex-files/library")
def api_list_hex_library(request: Request, limit: int = 2000) -> JSONResponse:
    session = _ensure_session(request)
    safe_limit = max(1, min(limit, 5000))
    return _json_response(db.list_hex_library_files(limit=safe_limit, recent_history_limit=4), session_id=session.id)


@app.get("/api/hex-files/stored-ids")
def api_stored_ids(request: Request) -> JSONResponse:
    session = _ensure_session(request)
    items = [item["id"] for item in db.list_hex_files(limit=5000) if flash_manager.get_file_path(item["id"]) is not None]
    return _json_response(items, session_id=session.id)


@app.post("/api/hex-files/upload")
async def api_upload_hex(
    request: Request,
    file: UploadFile = File(...),
    display_name: str | None = Form(default=None),
    displayName: str | None = Form(default=None),
    notes: str | None = Form(default=None),
    operator: str | None = Form(default=None),
) -> JSONResponse:
    session = _ensure_session(request, operator_name=operator)
    data = await file.read()
    try:
        record = flash_manager.upload_hex(
            session,
            filename=file.filename or "firmware.hex",
            data=data,
            display_name=display_name or displayName,
            notes=notes,
        )
    except OperationRejected as exc:
        return _error_response(exc, session_id=session.id)
    return _json_response({"item": record}, session_id=session.id)


@app.get("/api/hex-files/{file_id}/content")
def api_get_hex_content(file_id: str, request: Request) -> Response:
    session = _ensure_session(request)
    record = flash_manager.get_file_record(file_id)
    path = flash_manager.get_file_path(file_id)
    if record is None or path is None:
        raise HTTPException(status_code=404, detail="File not found")
    raw_name = record.get("displayName") or record.get("name") or file_id
    base_name = raw_name[:-4] if raw_name.lower().endswith(".hex") else raw_name
    download_name = f"{Path(base_name).name}.hex"
    response = FileResponse(path, media_type="application/octet-stream", filename=download_name)
    _set_session_cookie(response, session.id)
    return response


@app.patch("/api/hex-files/{file_id}/notes")
async def api_update_hex_notes(file_id: str, request: Request) -> JSONResponse:
    session = _ensure_session(request)
    body = await request.json()
    updated = flash_manager.update_hex_notes(file_id, str(body.get("notes", "")))
    if not updated:
        raise HTTPException(status_code=404, detail="File not found")
    return _json_response(updated, session_id=session.id)


# ── Flash history ────────────────────────────────────────────────────────────


@app.get("/api/flash-history")
def api_list_flash_history(
    request: Request,
    fileId: str | None = None,
    includeLogs: bool = False,
    limit: int = 250,
) -> JSONResponse:
    session = _ensure_session(request)
    items = db.list_flash_history(limit=limit, file_id=fileId, include_logs=includeLogs)
    return _json_response(items, session_id=session.id)


@app.get("/api/flash-history/{entry_id}/logs")
def api_flash_logs(entry_id: str, request: Request, afterLineNo: int | None = None) -> JSONResponse:
    session = _ensure_session(request)
    if db.get_flash_history_entry(entry_id, include_logs=False) is None:
        raise HTTPException(status_code=404, detail="History entry not found")
    return _json_response(db.get_flash_logs(entry_id, after_line_no=afterLineNo), session_id=session.id)


@app.patch("/api/flash-history/{entry_id}/notes")
async def api_update_history_notes(entry_id: str, request: Request) -> JSONResponse:
    session = _ensure_session(request)
    body = await request.json()
    updated = flash_manager.update_history_notes(entry_id, str(body.get("notes", "")))
    if not updated:
        raise HTTPException(status_code=404, detail="History entry not found")
    return _json_response(updated, session_id=session.id)


# ── DBC tab / master DBC ─────────────────────────────────────────────────────


@app.get("/api/dbc/bootstrap")
def api_dbc_bootstrap(request: Request) -> JSONResponse:
    session = _ensure_session(request)
    return _json_response(dbc_manager.build_snapshot(), session_id=session.id)


@app.get("/api/dbc/catalog")
def api_dbc_catalog(request: Request) -> JSONResponse:
    session = _ensure_session(request)
    master = dbc_manager.get_master_status()
    if not master.get("ready"):
        return _json_response(
            {"error": "Master DBC is not ready. Resolve conflicts first."},
            session_id=session.id,
            status_code=409,
        )
    return _json_response(dbc_manager.get_catalog(), session_id=session.id)


@app.post("/api/dbc/upload")
async def api_dbc_upload(
    request: Request,
    files: list[UploadFile] = File(...),
    operator: str | None = Form(default=None),
) -> JSONResponse:
    session = _ensure_session(request, operator_name=operator)
    if not files:
        raise HTTPException(status_code=400, detail="No DBC files were uploaded")
    items: list[dict[str, Any]] = []
    errors: list[dict[str, Any]] = []
    for upload in files:
        try:
            data = await upload.read()
            record = dbc_manager.upload_dbc_bytes(
                filename=upload.filename or "database.dbc",
                data=data,
                session_id=session.id,
                operator_name=session.operator_name,
            )
            items.append(record)
        except DbcParseError as exc:
            errors.append({"file": upload.filename, "error": str(exc)})
    status_code = 207 if errors and items else (400 if errors and not items else 200)
    return _json_response(
        {
            "items": items,
            "errors": errors,
            "snapshot": dbc_manager.build_snapshot(),
        },
        session_id=session.id,
        status_code=status_code,
    )


@app.delete("/api/dbc/files/{file_id}")
def api_dbc_delete(file_id: str, request: Request) -> JSONResponse:
    session = _ensure_session(request)
    ok = dbc_manager.remove_file(file_id)
    if not ok:
        raise HTTPException(status_code=404, detail="DBC file not found")
    return _json_response({"ok": True, "snapshot": dbc_manager.build_snapshot()}, session_id=session.id)


@app.post("/api/dbc/conflicts/{conflict_key}/resolve")
async def api_dbc_resolve(conflict_key: str, request: Request) -> JSONResponse:
    body = await request.json()
    session = _ensure_session(request)
    candidate_key = str(body.get("candidateKey") or "").strip()
    if not candidate_key:
        raise HTTPException(status_code=400, detail="candidateKey is required")
    try:
        snapshot = dbc_manager.resolve_conflict(
            conflict_key,
            candidate_key,
            session_id=session.id,
            operator_name=session.operator_name,
        )
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    return _json_response(snapshot, session_id=session.id)


@app.get("/api/dbc/master/download")
def api_dbc_master_download(request: Request) -> Response:
    session = _ensure_session(request)
    if not settings.master_dbc_path.exists():
        raise HTTPException(status_code=404, detail="Master DBC has not been generated yet")
    response = FileResponse(
        settings.master_dbc_path,
        media_type="text/plain; charset=utf-8",
        filename="master.dbc",
    )
    _set_session_cookie(response, session.id)
    return response


# ── Runs / telemetry ─────────────────────────────────────────────────────────


@app.get("/api/runs/bootstrap")
def api_runs_bootstrap(request: Request) -> JSONResponse:
    session = _ensure_session(request)
    return _json_response(run_manager.build_snapshot(), session_id=session.id)


@app.get("/api/runs")
def api_runs_list(request: Request) -> JSONResponse:
    session = _ensure_session(request)
    return _json_response(telemetry.list_runs(limit=120), session_id=session.id)


@app.get("/api/runs/active")
def api_runs_active(request: Request) -> JSONResponse:
    session = _ensure_session(request)
    active = run_manager.get_active_run()
    return _json_response(active or {"activeRun": None}, session_id=session.id)


@app.get("/api/runs/{run_id}")
def api_runs_detail(run_id: str, request: Request) -> JSONResponse:
    session = _ensure_session(request)
    detail = run_manager.get_run_detail(run_id)
    if detail is None:
        raise HTTPException(status_code=404, detail="Run not found")
    return _json_response(detail, session_id=session.id)


@app.get("/api/runs/{run_id}/logs")
def api_runs_logs(run_id: str, request: Request, afterLineNo: int | None = None) -> JSONResponse:
    session = _ensure_session(request)
    if telemetry.get_run(run_id) is None:
        raise HTTPException(status_code=404, detail="Run not found")
    return _json_response(telemetry.get_run_logs(run_id, after_line_no=afterLineNo), session_id=session.id)


@app.post("/api/runs/start")
async def api_runs_start(request: Request) -> JSONResponse:
    session = _ensure_session(request)
    body = await request.json()
    try:
        result = run_manager.start_run(
            session,
            name=str(body.get("name") or body.get("runName") or ""),
            monitors=list(body.get("monitors") or []),
        )
    except OperationRejected as exc:
        return _error_response(exc, session_id=session.id)
    return _json_response(result, session_id=session.id)


@app.post("/api/runs/{run_id}/stop")
def api_runs_stop(run_id: str, request: Request) -> JSONResponse:
    session = _ensure_session(request)
    try:
        result = run_manager.stop_run(run_id, session=session)
    except OperationRejected as exc:
        return _error_response(exc, session_id=session.id)
    return _json_response(result, session_id=session.id)


# ── Flash operations ─────────────────────────────────────────────────────────


@app.post("/api/bootload")
async def api_bootload(request: Request) -> JSONResponse:
    operator_name = None
    if request.headers.get("content-type", "").startswith("application/json"):
        try:
            body = await request.json()
            if isinstance(body, dict):
                operator_name = body.get("operator") or body.get("operatorName")
        except Exception:
            operator_name = None
    session = _ensure_session(request, operator_name=operator_name)
    try:
        result = flash_manager.start_bootload(session)
    except OperationRejected as exc:
        return _error_response(exc, session_id=session.id)
    return _json_response(result, session_id=session.id)


@app.post("/api/boot-and-flash")
async def api_boot_and_flash(
    request: Request,
    file: UploadFile | None = File(default=None),
    display_name: str | None = Form(default=None),
    displayName: str | None = Form(default=None),
    notes: str | None = Form(default=None),
    operator: str | None = Form(default=None),
    fileId: str | None = Form(default=None),
) -> JSONResponse:
    session = _ensure_session(request, operator_name=operator)
    try:
        filename, data, stored = await _resolve_firmware_payload(upload=file, file_id=fileId)
        result = flash_manager.start_boot_and_flash(
            session,
            filename=filename,
            data=data,
            display_name=display_name or displayName or (stored.get("displayName") if stored else None),
            notes=notes if notes is not None else (stored.get("notes") if stored else None),
        )
    except HTTPException as exc:
        return _json_response({"error": exc.detail}, session_id=session.id, status_code=exc.status_code)
    except OperationRejected as exc:
        return _error_response(exc, session_id=session.id)
    return _json_response(result, session_id=session.id)


@app.post("/api/flash-only")
async def api_flash_only(
    request: Request,
    file: UploadFile | None = File(default=None),
    display_name: str | None = Form(default=None),
    displayName: str | None = Form(default=None),
    notes: str | None = Form(default=None),
    operator: str | None = Form(default=None),
    fileId: str | None = Form(default=None),
) -> JSONResponse:
    session = _ensure_session(request, operator_name=operator)
    try:
        filename, data, stored = await _resolve_firmware_payload(upload=file, file_id=fileId)
        result = flash_manager.start_flash_only(
            session,
            filename=filename,
            data=data,
            display_name=display_name or displayName or (stored.get("displayName") if stored else None),
            notes=notes if notes is not None else (stored.get("notes") if stored else None),
        )
    except HTTPException as exc:
        return _json_response({"error": exc.detail}, session_id=session.id, status_code=exc.status_code)
    except OperationRejected as exc:
        return _error_response(exc, session_id=session.id)
    return _json_response(result, session_id=session.id)


# ── Maintenance ──────────────────────────────────────────────────────────────


@app.post("/api/prune")
def api_prune(request: Request) -> JSONResponse:
    session = _ensure_session(request)
    return _json_response(flash_manager.prune_orphans(), session_id=session.id)


@app.delete("/api/clear-all")
def api_clear_all(request: Request, clearSessions: bool = False) -> JSONResponse:
    session = _ensure_session(request)
    flash_manager.clear_all(clear_sessions=clearSessions)
    dbc_manager.clear_all()
    run_manager.clear_all()
    return _json_response({"ok": True}, session_id=session.id)


# ── WebSocket ────────────────────────────────────────────────────────────────


async def _websocket_session(websocket: WebSocket) -> SessionIdentity:
    session_id = websocket.cookies.get(settings.session_cookie_name) or websocket.query_params.get("sessionId") or db.create_session_id()
    operator_name = websocket.query_params.get("operator")
    session = flash_manager.touch_session(
        session_id,
        operator_name=operator_name,
        client_ip=websocket.client.host if websocket.client else None,
        user_agent=websocket.headers.get("user-agent"),
        metadata={"path": websocket.url.path},
    )
    return SessionIdentity(
        id=session["id"],
        operator_name=session.get("operatorName"),
        client_ip=session.get("clientIp"),
        user_agent=session.get("userAgent"),
    )


@app.websocket("/ws")
@app.websocket("/api/ws")
async def websocket_endpoint(websocket: WebSocket) -> None:
    session = await _websocket_session(websocket)
    await connections.connect(websocket, session_id=session.id, operator_name=session.operator_name)
    try:
        await websocket.send_json(_build_app_bootstrap(session.id))
        await websocket.send_json({"type": "session", "session": db.get_session(session.id), "serverTime": now_iso()})
        while True:
            message = await websocket.receive_json()
            msg_type = str(message.get("type") or "").strip()
            if msg_type in {"ping", "heartbeat"}:
                await websocket.send_json({"type": "pong", "serverTime": now_iso()})
                continue
            if msg_type in {"session.update", "hello"}:
                operator_name = message.get("operatorName") or message.get("operator")
                session = SessionIdentity(
                    id=message.get("sessionId") or session.id,
                    operator_name=operator_name or session.operator_name,
                    client_ip=session.client_ip,
                    user_agent=session.user_agent,
                )
                updated = flash_manager.touch_session(
                    session.id,
                    operator_name=session.operator_name,
                    client_ip=session.client_ip,
                    user_agent=session.user_agent,
                    metadata={"path": websocket.url.path, "source": "websocket"},
                )
                await connections.update_session(websocket, session_id=session.id, operator_name=updated.get("operatorName"))
                await websocket.send_json({"type": "session", "session": updated, "serverTime": now_iso()})
                continue
            if msg_type in {"imd.confirm", "action.imd_confirm"}:
                flash_manager.confirm_imd(session=session)
                await websocket.send_json({"type": "ack", "action": "imd.confirm", "serverTime": now_iso()})
                continue
            if msg_type in {"snapshot.get", "bootstrap", "app.bootstrap"}:
                await websocket.send_json(_build_app_bootstrap(session.id))
                continue
            if msg_type in {"dbc.get"}:
                await websocket.send_json(dbc_manager.build_snapshot())
                continue
            if msg_type in {"runs.get"}:
                await websocket.send_json(run_manager.build_snapshot())
                continue
            if msg_type in {"action.bootload", "bootload"}:
                try:
                    result = flash_manager.start_bootload(session)
                    await websocket.send_json({"type": "ack", "action": "bootload", **result, "serverTime": now_iso()})
                except OperationRejected as exc:
                    await websocket.send_json({"type": "error", **exc.as_dict(), "serverTime": now_iso()})
                continue
            if msg_type in {"action.run.stop", "run.stop"}:
                try:
                    result = run_manager.stop_run(str(message.get("runId") or ""), session=session)
                    await websocket.send_json({"type": "ack", "action": "run.stop", **result, "serverTime": now_iso()})
                except OperationRejected as exc:
                    await websocket.send_json({"type": "error", **exc.as_dict(), "serverTime": now_iso()})
                continue
            await websocket.send_json({"type": "error", "code": "UNKNOWN_MESSAGE", "error": f"Unknown websocket message '{msg_type}'", "serverTime": now_iso()})
    except WebSocketDisconnect:
        await connections.disconnect(websocket)
    except Exception:
        await connections.disconnect(websocket)


# ── Frontend hosting (optional) ──────────────────────────────────────────────


dist_dir = settings.root_dir / "frontend" / "web" / "dist"
if dist_dir.is_dir():
    app.mount("/", StaticFiles(directory=dist_dir, html=True), name="frontend")
else:

    @app.get("/")
    def root() -> PlainTextResponse:
        return PlainTextResponse(
            "VCU backend is running. Build the frontend and place it in frontend/web/dist to serve it here."
        )


if __name__ == "__main__":
    import uvicorn
    uvicorn.run("main:app", host="0.0.0.0", port=5000, reload=True, log_level="info")
