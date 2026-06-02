# VCU FastAPI WebSocket Backend

This package keeps the existing wireless-flash workflow and adds a structured DBC merge system plus a live telemetry run system that works across devices through the shared websocket layer.

## Included capabilities

- HEX file upload, flash history, websocket-backed flash status, and a deduped library view with per-flash activity history
- structured DBC upload/merge flow with conflict resolution
- generated master DBC persistence in SQLite + on-disk export
- live run creation with selectable DBC variables and monitor modes:
  - Table
  - Graph
  - Value / condition
- simulation-mode telemetry replay using the bundled `.trc` CAN trace
- hardware-mode telemetry capture through `python-can`
- one-container Docker image that builds the React frontend and serves it from FastAPI

## Run locally

```bash
pip install -r requirements.txt
uvicorn main:app --host 0.0.0.0 --port 8000
```

## Docker

### Simulated mode

```bash
docker compose up --build
```

Open:

- `http://localhost:8000` – frontend
- `http://localhost:8000/api/health` – backend health

Simulation mode is enabled for both flashing and telemetry runs in the default compose file. Telemetry replay uses the bundled `latest/full_endtoend_2_Friday.trc` trace.

### Hardware mode

If the host already exposes a working `can0` interface:

```bash
docker compose -f docker-compose.yml -f docker-compose.hardware.yml up --build
```

That override switches both flashing and telemetry capture into hardware mode and grants the container the raw/network capabilities required for SocketCAN access.

## Main flows

### DBC tab

- upload one or many `.dbc` files at once
- every upload records the operator/session and upload timestamp
- identical message definitions are merged automatically
- compatible additive signal differences are unioned automatically
- conflicting message definitions are surfaced in a resolution UI
- the most recently uploaded candidate is indicated in the conflict set
- once conflicts are resolved, a single master DBC becomes available for download and run selection
- the master DBC signal catalog is browsable through a bounded search/list window so large signal sets stay responsive

### Runs tab / Start Run flow

- start a run from the Flash page or the Runs page
- simulation runs loop continuously until they are explicitly stopped when `RUN_SIM_LOOP=1`
- choose any number of master-DBC signals through live search
- assign each signal one of three monitor modes:
  - **Table**: stores the signal time series for later replay
  - **Graph**: streams the series live and stores it for later reproduction
  - **Value**: stores whether the configured condition happened, and the first run timestamp where it did
- only requested CAN signals are decoded/stored during a run
- all connected users can open the live run and watch the same stream through `/api/ws`

## Important endpoints

- `GET /api/bootstrap`
- `GET /api/health`
- `GET /api/dbc/bootstrap`
- `GET /api/dbc/catalog`
- `POST /api/dbc/upload`
- `POST /api/dbc/conflicts/{key}/resolve`
- `GET /api/dbc/master/download`
- `GET /api/runs/bootstrap`
- `GET /api/runs/{id}`
- `POST /api/runs/start`
- `POST /api/runs/{id}/stop`

## Notes

- The frontend now consumes the real backend websocket instead of only relying on browser-local cross-tab broadcasts.
- The Library tab groups identical HEX payloads into one stored file record while still surfacing separate flash history entries and recent activity times.
- Persisted application data lives under `./db` in Docker, including uploaded HEX files, DBC files, runs, logs, and the generated master DBC.
- Default run simulation speed is controlled by `RUN_SIM_SPEED`.
