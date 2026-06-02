import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { AppHeader } from "../components/layout/AppHeader";
import { MiniLineChart } from "../components/runs/MiniLineChart";
import { RunStartModal } from "../components/runs/RunStartModal";
import { Button } from "../components/ui/Button";
import { NameModal } from "../components/ui/NameModal";
import { Panel } from "../components/ui/Panel";
import { LiveIndicator } from "../components/ui/LiveIndicator";
import { StatusPill } from "../components/ui/StatusPill";
import { OPERATOR_STORAGE_KEY, fetchRunDetail, fetchRunLogs, fetchRunsBootstrap, stopRun } from "../services/api";
import { subscribeToMessages } from "../services/ws";
import { RunDetail, RunMonitorDetail, RunSeries, RunsSnapshot, RunSummary } from "../types";

const EMPTY_SNAPSHOT: RunsSnapshot = {
  activeRun: null,
  runs: [],
  masterReady: false,
};

function formatDateTime(iso?: string | null): string {
  if (!iso) return "-";
  return new Date(iso).toLocaleString("en-US", {
    timeZone: "America/Los_Angeles",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function formatDuration(durationMs?: number | null): string {
  if (durationMs === null || durationMs === undefined || durationMs < 0) return "-";
  const totalSeconds = Math.floor(durationMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function isRunLive(run?: Pick<RunSummary, "status" | "endedAt"> | null): boolean {
  if (!run) return false;
  return (run.status === "starting" || run.status === "running") && !run.endedAt;
}

function effectiveDurationMs(
  run: Pick<RunSummary, "status" | "endedAt" | "startedAt" | "durationMs"> | null | undefined,
  nowMs: number,
): number | null | undefined {
  if (!run) return null;
  if (isRunLive(run)) {
    const startedMs = new Date(run.startedAt).getTime();
    return Number.isFinite(startedMs) ? Math.max(0, nowMs - startedMs) : run.durationMs;
  }
  return run.durationMs;
}

function monitorCondition(monitor: RunMonitorDetail): string {
  if (monitor.mode !== "value") return "";
  if (monitor.kind === "number") {
    return `${monitor.config.operator ?? "=="} ${monitor.config.target ?? ""}${monitor.unit ? ` ${monitor.unit}` : ""}`;
  }
  const targetRaw = monitor.config.targetRaw;
  const match = monitor.choices?.find((choice) => choice.raw === targetRaw);
  return `is ${match?.label ?? targetRaw ?? "-"}`;
}

function coerceSeriesSize(series?: RunSeries | null): number {
  return series?.t.length ?? 0;
}

function mergeSeries(base: RunSeries | null | undefined, next: Partial<RunSeries>): RunSeries {
  return {
    t: [...(base?.t ?? []), ...(next.t ?? [])],
    v: [...(base?.v ?? []), ...(next.v ?? [])],
    d: [...(base?.d ?? []), ...(next.d ?? [])],
  };
}

function appendRunLog(detail: RunDetail | null, payload: { runId?: string; line?: string; lineNo?: number }): RunDetail | null {
  if (!detail || !payload.runId || detail.id !== payload.runId || typeof payload.line !== "string") return detail;
  const logs = [...(detail.logs ?? [])];
  if (typeof payload.lineNo === "number" && payload.lineNo > 0) {
    while (logs.length < payload.lineNo - 1) {
      logs.push("");
    }
    logs[payload.lineNo - 1] = payload.line;
  } else {
    logs.push(payload.line);
  }
  return {
    ...detail,
    logs,
  };
}

function applyRunSample(
  detail: RunDetail,
  payload: {
    runId?: string;
    samples?: Record<string, Partial<RunSeries> & { mode?: string }>;
    values?: Array<{ signalKey?: string; matched?: boolean; matchedAt?: number | null; lastValue?: number | string | null; lastDisplay?: string | number | null }>;
    status?: string;
  },
): RunDetail {
  if (!payload.runId || detail.id !== payload.runId) return detail;
  const sampleMap = payload.samples ?? {};
  const valueMap = new Map((payload.values ?? []).map((entry) => [entry.signalKey ?? "", entry]));
  return {
    ...detail,
    status: (payload.status as RunDetail["status"] | undefined) ?? detail.status,
    monitors: detail.monitors.map((monitor) => {
      const sampleUpdate = sampleMap[monitor.signalKey];
      const valueUpdate = valueMap.get(monitor.signalKey);
      return {
        ...monitor,
        series: sampleUpdate ? mergeSeries(monitor.series, sampleUpdate) : monitor.series,
        matched: valueUpdate?.matched ?? monitor.matched,
        matchedAt: valueUpdate?.matchedAt ?? monitor.matchedAt,
        lastValue: valueUpdate?.lastValue ?? monitor.lastValue,
        lastDisplay: valueUpdate?.lastDisplay ?? monitor.lastDisplay,
      };
    }),
  };
}

function dedupeRuns(activeRun: RunDetail | null, runs: RunSummary[]): RunSummary[] {
  const map = new Map<string, RunSummary>();
  if (activeRun) {
    map.set(activeRun.id, activeRun);
  }
  runs.forEach((run) => {
    if (!map.has(run.id)) map.set(run.id, run);
  });
  return Array.from(map.values()).sort((left, right) => (right.startedAt || "").localeCompare(left.startedAt || ""));
}

function modeLabel(mode: RunMonitorDetail["mode"]): string {
  if (mode === "table") return "Table";
  if (mode === "graph") return "Graph";
  return "Value";
}

export default function RunsPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const locationRunId = (location.state as { runId?: string } | null)?.runId ?? null;

  const [operatorName, setOperatorName] = useState<string>(() => localStorage.getItem(OPERATOR_STORAGE_KEY) ?? "");
  const [snapshot, setSnapshot] = useState<RunsSnapshot>(EMPTY_SNAPSHOT);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(locationRunId);
  const [selectedDetail, setSelectedDetail] = useState<RunDetail | null>(null);
  const [isLoadingDetail, setIsLoadingDetail] = useState(false);
  const [error, setError] = useState("");
  const [startModalOpen, setStartModalOpen] = useState(false);
  const [stoppingRunId, setStoppingRunId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const selectedRunIdRef = useRef<string | null>(selectedRunId);
  const detailCacheRef = useRef<Map<string, RunDetail>>(new Map());
  const runLogLineRef = useRef<Map<string, number>>(new Map());
  const initialRunIdRef = useRef<string | null>(locationRunId);

  useEffect(() => {
    selectedRunIdRef.current = selectedRunId;
  }, [selectedRunId]);

  useEffect(() => {
    const handle = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(handle);
  }, []);

  const applySnapshot = useCallback((next: RunsSnapshot) => {
    const cachedActive = next.activeRun ? detailCacheRef.current.get(next.activeRun.id) : null;
    const mergedActive = next.activeRun
      ? {
          ...cachedActive,
          ...next.activeRun,
          logs: next.activeRun.logs ?? cachedActive?.logs,
        }
      : null;

    setSnapshot({
      activeRun: mergedActive,
      runs: dedupeRuns(mergedActive, next.runs ?? []),
      masterReady: !!next.masterReady,
      serverTime: next.serverTime,
      type: next.type,
    });

    if (mergedActive) {
      detailCacheRef.current.set(mergedActive.id, mergedActive);
      if (selectedRunIdRef.current === mergedActive.id) {
        setSelectedDetail(mergedActive);
      }
    }

    const nextSelection = selectedRunIdRef.current ?? initialRunIdRef.current ?? mergedActive?.id ?? next.runs[0]?.id ?? null;
    if (nextSelection) {
      setSelectedRunId(nextSelection);
      initialRunIdRef.current = null;
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void fetchRunsBootstrap()
      .then((payload) => {
        if (!cancelled) applySnapshot(payload);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "Unable to load runs.");
      });

    const unsubscribe = subscribeToMessages((payload) => {
      const message = payload as {
        type?: string;
        runs?: RunsSnapshot;
        activeRun?: RunDetail | null;
        run?: RunDetail;
        runId?: string;
        line?: string;
        lineNo?: number;
        samples?: Record<string, Partial<RunSeries>>;
        values?: Array<{ signalKey?: string; matched?: boolean; matchedAt?: number | null; lastValue?: number | string | null; lastDisplay?: string | number | null }>;
        status?: string;
        masterReady?: boolean;
        serverTime?: string;
        runsList?: RunSummary[];
      } & Partial<RunsSnapshot>;
      if (message.type === "runs.snapshot") {
        applySnapshot({
          activeRun: message.activeRun ?? null,
          runs: Array.isArray(message.runs) ? message.runs : [],
          masterReady: !!message.masterReady,
          serverTime: message.serverTime,
          type: message.type,
        });
        return;
      }
      if (message.type === "app.bootstrap" && message.runs && !Array.isArray(message.runs)) {
        applySnapshot(message.runs);
        return;
      }
      if (message.type === "run.sample") {
        setSnapshot((current) => {
          const nextActive = current.activeRun ? applyRunSample(current.activeRun, message) : current.activeRun;
          if (nextActive) {
            detailCacheRef.current.set(nextActive.id, nextActive);
          }
          return {
            ...current,
            activeRun: nextActive,
          };
        });
        setSelectedDetail((current) => {
          const nextDetail = current ? applyRunSample(current, message) : current;
          if (nextDetail) {
            detailCacheRef.current.set(nextDetail.id, nextDetail);
          }
          return nextDetail;
        });
        return;
      }
      if (message.type === "run.log" && message.runId && typeof message.line === "string") {
        const lastLineNo = runLogLineRef.current.get(message.runId) ?? 0;
        const nextLineNo = typeof message.lineNo === "number" ? message.lineNo : lastLineNo + 1;
        if (nextLineNo <= lastLineNo) {
          return;
        }
        runLogLineRef.current.set(message.runId, nextLineNo);

        setSelectedDetail((current) => appendRunLog(current, message));
        setSnapshot((current) => ({
          ...current,
          activeRun: appendRunLog(current.activeRun, message),
        }));

        const cached = detailCacheRef.current.get(message.runId);
        if (cached) {
          detailCacheRef.current.set(message.runId, appendRunLog(cached, message) ?? cached);
        }
        return;
      }
      if ((message.type === "run.finished" || message.type === "run.status") && message.run) {
        const cached = detailCacheRef.current.get(message.run.id);
        const mergedRun = cached?.logs && !message.run.logs ? { ...message.run, logs: cached.logs } : message.run;
        if ((mergedRun.logs ?? []).length > 0) {
          runLogLineRef.current.set(mergedRun.id, mergedRun.logs?.length ?? 0);
        }
        detailCacheRef.current.set(mergedRun.id, mergedRun);
        if (selectedRunIdRef.current === mergedRun.id) {
          setSelectedDetail(mergedRun);
        }
      }
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [applySnapshot]);

  useEffect(() => {
    if (!selectedRunId) {
      setSelectedDetail(null);
      return;
    }

    if (snapshot.activeRun && snapshot.activeRun.id === selectedRunId) {
      setSelectedDetail(snapshot.activeRun);
      detailCacheRef.current.set(snapshot.activeRun.id, snapshot.activeRun);
      return;
    }

    const cached = detailCacheRef.current.get(selectedRunId);
    if (cached) {
      setSelectedDetail(cached);
      return;
    }

    let cancelled = false;
    setIsLoadingDetail(true);
    void fetchRunDetail(selectedRunId)
      .then((detail) => {
        if (cancelled) return;
        if ((detail.logs ?? []).length > 0) {
          runLogLineRef.current.set(detail.id, detail.logs?.length ?? 0);
        }
        detailCacheRef.current.set(detail.id, detail);
        setSelectedDetail(detail);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "Unable to load run detail.");
      })
      .finally(() => {
        if (!cancelled) setIsLoadingDetail(false);
      });

    return () => {
      cancelled = true;
    };
  }, [selectedRunId, snapshot.activeRun]);

  useEffect(() => {
    if (!snapshot.activeRun) return;
    let cancelled = false;
    const runId = snapshot.activeRun.id;
    void fetchRunLogs(runId)
      .then((payload) => {
        if (cancelled) return;
        const logs = payload.logs ?? [];
        const lastLineNo = payload.lines?.length ? payload.lines[payload.lines.length - 1].lineNo : logs.length;
        runLogLineRef.current.set(runId, lastLineNo);
        const applyLogs = (detail: RunDetail | null) => detail && detail.id === runId ? { ...detail, logs } : detail;
        setSelectedDetail((current) => applyLogs(current));
        const cached = detailCacheRef.current.get(runId);
        if (cached) detailCacheRef.current.set(runId, { ...cached, logs });
        setSnapshot((current) => ({
          ...current,
          activeRun: current.activeRun && current.activeRun.id === runId ? { ...current.activeRun, logs } : current.activeRun,
        }));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [snapshot.activeRun?.id]);

  const runs = useMemo(() => dedupeRuns(snapshot.activeRun, snapshot.runs), [snapshot.activeRun, snapshot.runs]);

  const stopActiveRun = async () => {
    if (!snapshot.activeRun) return;
    setStoppingRunId(snapshot.activeRun.id);
    setError("");
    try {
      const result = await stopRun(snapshot.activeRun.id);
      detailCacheRef.current.set(result.run.id, result.run);
      setSelectedDetail((current) => current?.id === result.run.id ? result.run : current);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Unable to stop the active run.");
    } finally {
      setStoppingRunId(null);
    }
  };

  const refresh = async () => {
    setError("");
    try {
      const next = await fetchRunsBootstrap();
      applySnapshot(next);
      if (selectedRunIdRef.current) {
        const detail = await fetchRunDetail(selectedRunIdRef.current);
        detailCacheRef.current.set(detail.id, detail);
        setSelectedDetail(detail);
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Unable to refresh runs.");
    }
  };

  return (
    <div className="flex h-[100dvh] flex-col gap-4 overflow-hidden bg-theme-bg p-4 font-sans text-theme-text">
      {!operatorName && (
        <NameModal onConfirm={(name) => {
          localStorage.setItem(OPERATOR_STORAGE_KEY, name);
          setOperatorName(name);
        }} />
      )}

      <RunStartModal
        isOpen={startModalOpen}
        onClose={() => setStartModalOpen(false)}
        operatorName={operatorName}
        activeRunId={snapshot.activeRun?.id ?? null}
        onStarted={(runId) => {
          setSelectedRunId(runId);
          navigate("/runs", { replace: true, state: { runId } });
        }}
      />

      <AppHeader
        operatorName={operatorName}
        onSwitchOperator={() => {
          localStorage.removeItem(OPERATOR_STORAGE_KEY);
          setOperatorName("");
        }}
        right={(
          <div className="flex items-center gap-2">
            {snapshot.activeRun && <StatusPill status={snapshot.activeRun.status} size="sm" />}
            <Button variant="outline" size="sm" onClick={() => void refresh()}>Refresh</Button>
            {snapshot.activeRun ? (
              <Button variant="danger" size="sm" onClick={() => void stopActiveRun()} isLoading={stoppingRunId === snapshot.activeRun.id}>
                Stop Run
              </Button>
            ) : (
              <Button variant="secondary" size="sm" onClick={() => setStartModalOpen(true)} disabled={!snapshot.masterReady}>
                Start Run
              </Button>
            )}
          </div>
        )}
      />

      {error && (
        <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300">
          {error}
        </div>
      )}

      {!snapshot.masterReady && (
        <div className="rounded-xl border border-yellow-200 bg-yellow-50 px-4 py-3 text-sm text-yellow-800 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-300">
          The master DBC is not ready yet. Upload and resolve DBC conflicts in the DBC tab before starting a run.
        </div>
      )}

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 lg:grid-cols-12">
        <div className="flex min-h-0 flex-col gap-4 lg:col-span-4">
          <Panel className="border border-theme-border bg-theme-panel shadow-sm">
            <div className="flex items-center justify-between border-b border-theme-border px-5 py-4">
              <div className="text-xs font-bold uppercase tracking-[0.18em] text-theme-text-muted">Live run</div>
              <LiveIndicator live={!!snapshot.activeRun && isRunLive(snapshot.activeRun)} idleLabel="Idle" />
            </div>
            <div className="p-5">
              {snapshot.activeRun ? (
                <button
                  onClick={() => setSelectedRunId(snapshot.activeRun?.id ?? null)}
                  className="w-full rounded-2xl border border-theme-text bg-theme-bg p-4 text-left"
                >
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <div className="text-base font-semibold text-theme-text">{snapshot.activeRun.name}</div>
                      <div className="mt-1 text-xs text-theme-text-muted">Started {formatDateTime(snapshot.activeRun.startedAt)} · {snapshot.activeRun.operator || "Unknown"}</div>
                    </div>
                    <StatusPill status={snapshot.activeRun.status} size="sm" />
                  </div>
                  <div className="mt-4 grid grid-cols-3 gap-3 text-left text-xs">
                    <div className="rounded-xl border border-theme-border bg-theme-panel p-3">
                      <div className="text-theme-text-muted">Monitors</div>
                      <div className="mt-1 text-lg font-bold text-theme-text">{snapshot.activeRun.monitors.length}</div>
                    </div>
                    <div className="rounded-xl border border-theme-border bg-theme-panel p-3">
                      <div className="text-theme-text-muted">Duration</div>
                      <div className="mt-1 text-lg font-bold text-theme-text">{formatDuration(effectiveDurationMs(snapshot.activeRun, nowMs))}</div>
                    </div>
                    <div className="rounded-xl border border-theme-border bg-theme-panel p-3">
                      <div className="text-theme-text-muted">Live</div>
                      <div className="mt-2">
                        <LiveIndicator
                          live={isRunLive(snapshot.activeRun)}
                          liveLabel={snapshot.activeRun.status === "starting" ? "Starting" : "Live"}
                          idleLabel="Ended"
                        />
                      </div>
                    </div>
                  </div>
                </button>
              ) : (
                <div className="rounded-2xl border border-dashed border-theme-border bg-theme-bg/60 px-6 py-10 text-center text-sm text-theme-text-muted">
                  No run is active right now.
                </div>
              )}
            </div>
          </Panel>

          <Panel className="flex min-h-0 flex-1 flex-col border border-theme-border bg-theme-panel shadow-sm">
            <div className="flex items-center justify-between border-b border-theme-border px-5 py-4">
              <div className="text-xs font-bold uppercase tracking-[0.18em] text-theme-text-muted">Runs</div>
              <div className="text-xs text-theme-text-muted">{runs.length}</div>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-3">
              {runs.length === 0 ? (
                <div className="flex h-full items-center justify-center text-sm text-theme-text-muted">No runs captured yet.</div>
              ) : (
                <div className="space-y-2">
                  {runs.map((run) => {
                    const active = run.id === selectedRunId;
                    const live = isRunLive(run);
                    return (
                      <button
                        key={run.id}
                        onClick={() => setSelectedRunId(run.id)}
                        className={`w-full rounded-2xl border p-4 text-left transition-colors ${active ? "border-theme-text bg-theme-bg" : "border-theme-border bg-theme-panel hover:bg-theme-bg/60"}`}
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <div className="truncate text-sm font-semibold text-theme-text">{run.name}</div>
                            <div className="mt-1 truncate text-xs text-theme-text-muted">{formatDateTime(run.startedAt)} · {run.operator || "Unknown"}</div>
                          </div>
                          <div className="flex flex-col items-end gap-2">
                            <StatusPill status={run.status} size="sm" />
                            <LiveIndicator live={live} idleLabel="Ended" />
                          </div>
                        </div>
                        <div className="mt-3 flex flex-wrap gap-3 text-[11px] text-theme-text-muted">
                          <span>{run.summary?.monitorCount ?? run.config?.monitors?.length ?? 0} monitors</span>
                          <span>{formatDuration(effectiveDurationMs(run, nowMs))}</span>
                          {run.summary?.matchedCount !== undefined && <span>{run.summary.matchedCount} matched</span>}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </Panel>
        </div>

        <div className="flex min-h-0 flex-col lg:col-span-8">
          <Panel className="flex min-h-0 flex-1 flex-col border border-theme-border bg-theme-panel shadow-sm">
            <div className="flex items-center justify-between border-b border-theme-border px-5 py-4">
              <div className="text-xs font-bold uppercase tracking-[0.18em] text-theme-text-muted">Run detail</div>
              <div className="flex items-center gap-2">
                {selectedDetail && <LiveIndicator live={isRunLive(selectedDetail)} idleLabel="Ended" />}
                {selectedDetail && <StatusPill status={selectedDetail.status} size="sm" />}
              </div>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-5">
              {!selectedRunId ? (
                <div className="flex h-full items-center justify-center text-sm text-theme-text-muted">Select a run to inspect it.</div>
              ) : isLoadingDetail && !selectedDetail ? (
                <div className="flex h-full items-center justify-center text-sm text-theme-text-muted">Loading run detail…</div>
              ) : selectedDetail ? (
                <div className="space-y-5">
                  <div className="rounded-2xl border border-theme-border bg-theme-bg/60 p-5">
                    <div className="flex flex-wrap items-start justify-between gap-4">
                      <div>
                        <h2 className="text-lg font-bold text-theme-text">{selectedDetail.name}</h2>
                        <div className="mt-1 text-sm text-theme-text-muted">{selectedDetail.operator || "Unknown"} · started {formatDateTime(selectedDetail.startedAt)}</div>
                      </div>
                      <div className="grid grid-cols-2 gap-3 text-xs sm:grid-cols-4">
                        <div className="rounded-xl border border-theme-border bg-theme-panel p-3">
                          <div className="text-theme-text-muted">Duration</div>
                          <div className="mt-1 text-base font-bold text-theme-text">{formatDuration(effectiveDurationMs(selectedDetail, nowMs))}</div>
                        </div>
                        <div className="rounded-xl border border-theme-border bg-theme-panel p-3">
                          <div className="text-theme-text-muted">Monitors</div>
                          <div className="mt-1 text-base font-bold text-theme-text">{selectedDetail.monitors.length}</div>
                        </div>
                        <div className="rounded-xl border border-theme-border bg-theme-panel p-3">
                          <div className="text-theme-text-muted">Live</div>
                          <div className="mt-2">
                            <LiveIndicator live={isRunLive(selectedDetail)} idleLabel="Ended" />
                          </div>
                        </div>
                        <div className="rounded-xl border border-theme-border bg-theme-panel p-3">
                          <div className="text-theme-text-muted">Error</div>
                          <div className="mt-1 text-base font-bold text-theme-text">{selectedDetail.error ? "Yes" : "No"}</div>
                        </div>
                      </div>
                    </div>
                    {selectedDetail.error && (
                      <div className="mt-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300">
                        {selectedDetail.error}
                      </div>
                    )}
                  </div>

                  <div className="grid gap-4 xl:grid-cols-2">
                    {selectedDetail.monitors.map((monitor) => (
                      <div key={monitor.signalKey} className="rounded-2xl border border-theme-border bg-theme-bg/50 p-4">
                        <div className="mb-4 flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <div className="truncate text-sm font-semibold text-theme-text">{monitor.displayName}</div>
                            <div className="mt-1 text-xs text-theme-text-muted">{monitor.messageName}.{monitor.signalName} · {modeLabel(monitor.mode)}{monitor.unit ? ` · ${monitor.unit}` : ""}</div>
                          </div>
                          {monitor.mode === "value" ? (
                            <span className={`rounded-full px-2.5 py-1 text-[10px] font-bold uppercase tracking-wide ${monitor.matched ? "bg-green-100 text-green-800 dark:bg-emerald-950/40 dark:text-emerald-300" : "bg-theme-panel text-theme-text-muted border border-theme-border"}`}>
                              {monitor.matched ? "Matched" : "No Match"}
                            </span>
                          ) : (
                            <span className="rounded-full border border-theme-border px-2.5 py-1 text-[10px] font-bold uppercase tracking-wide text-theme-text-muted">
                              {coerceSeriesSize(monitor.series)} samples
                            </span>
                          )}
                        </div>

                        {monitor.mode === "graph" && (
                          <>
                            <MiniLineChart series={monitor.series} />
                            <div className="mt-3 flex items-center justify-between text-xs text-theme-text-muted">
                              <span>Latest</span>
                              <span className="font-semibold text-theme-text">{monitor.lastDisplay ?? monitor.lastValue ?? "-"}</span>
                            </div>
                          </>
                        )}

                        {monitor.mode === "table" && (
                          <div className="overflow-hidden rounded-xl border border-theme-border bg-theme-panel">
                            <div className="max-h-64 overflow-auto">
                              <table className="w-full border-collapse text-xs">
                                <thead>
                                  <tr className="border-b border-theme-border bg-theme-bg/60 text-left text-theme-text-muted">
                                    <th className="px-3 py-2">t (s)</th>
                                    <th className="px-3 py-2">Value</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {(monitor.series?.t ?? []).slice(-14).map((time, index, array) => {
                                    const offset = (monitor.series?.t.length ?? 0) - array.length + index;
                                    const display = monitor.series?.d[offset] ?? monitor.series?.v[offset] ?? "-";
                                    return (
                                      <tr key={`${monitor.signalKey}-${time}-${index}`} className="border-b border-theme-border last:border-b-0">
                                        <td className="px-3 py-2 text-theme-text-muted">{time.toFixed(3)}</td>
                                        <td className="px-3 py-2 text-theme-text">{String(display)}</td>
                                      </tr>
                                    );
                                  })}
                                </tbody>
                              </table>
                            </div>
                          </div>
                        )}

                        {monitor.mode === "value" && (
                          <div className="space-y-3">
                            <div className="rounded-xl border border-theme-border bg-theme-panel p-4">
                              <div className="text-[11px] font-bold uppercase tracking-[0.18em] text-theme-text-muted">Condition</div>
                              <div className="mt-2 text-sm font-semibold text-theme-text">{monitorCondition(monitor)}</div>
                            </div>
                            <div className="grid grid-cols-2 gap-3 text-sm">
                              <div className="rounded-xl border border-theme-border bg-theme-panel p-4">
                                <div className="text-[11px] uppercase tracking-wide text-theme-text-muted">Matched</div>
                                <div className="mt-2 text-lg font-bold text-theme-text">{monitor.matched ? "Yes" : "No"}</div>
                              </div>
                              <div className="rounded-xl border border-theme-border bg-theme-panel p-4">
                                <div className="text-[11px] uppercase tracking-wide text-theme-text-muted">Time in run</div>
                                <div className="mt-2 text-lg font-bold text-theme-text">{monitor.matchedAt !== null && monitor.matchedAt !== undefined ? `${monitor.matchedAt.toFixed(3)}s` : "-"}</div>
                              </div>
                            </div>
                            <div className="rounded-xl border border-theme-border bg-theme-panel p-4 text-sm">
                              <div className="text-[11px] uppercase tracking-wide text-theme-text-muted">Last observed</div>
                              <div className="mt-2 font-semibold text-theme-text">{monitor.lastDisplay ?? monitor.lastValue ?? "-"}</div>
                            </div>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>

                  <div className="rounded-2xl border border-theme-border bg-theme-bg/50 p-4">
                    <div className="mb-3 text-xs font-bold uppercase tracking-[0.18em] text-theme-text-muted">Run log</div>
                    <div className="max-h-72 overflow-auto rounded-xl border border-theme-border bg-theme-panel p-3">
                      {(selectedDetail.logs ?? []).length === 0 ? (
                        <div className="text-sm text-theme-text-muted">No log lines recorded yet.</div>
                      ) : (
                        <div className="space-y-1">
                          {selectedDetail.logs?.map((line, index) => (
                            <div key={`${selectedDetail.id}-log-${index}`} className="font-mono text-xs leading-relaxed text-theme-text-muted whitespace-pre-wrap">
                              {line}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              ) : (
                <div className="flex h-full items-center justify-center text-sm text-theme-text-muted">Run detail is unavailable.</div>
              )}
            </div>
          </Panel>
        </div>
      </div>
    </div>
  );
}
