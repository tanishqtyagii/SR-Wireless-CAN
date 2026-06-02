import { useEffect, useMemo, useState } from "react";
import { fetchDbcCatalog, startRun } from "../../services/api";
import { DbcChoice, DbcSignalCatalogEntry, RunMode, RunMonitorConfig, RunMonitorRequest } from "../../types";
import { Button } from "../ui/Button";
import { WindowedList } from "../ui/WindowedList";

type SelectedMonitor = {
  signal: DbcSignalCatalogEntry;
  mode: RunMode;
  config: RunMonitorConfig;
};

interface RunStartModalProps {
  isOpen: boolean;
  onClose: () => void;
  onStarted?: (runId: string) => void;
  operatorName?: string;
  activeRunId?: string | null;
}

const NUMBER_OPERATORS: Array<{ value: NonNullable<RunMonitorConfig["operator"]>; label: string }> = [
  { value: "==", label: "=" },
  { value: "!=", label: "!=" },
  { value: "<", label: "<" },
  { value: "<=", label: "<=" },
  { value: ">", label: ">" },
  { value: ">=", label: ">=" },
];

const MODE_LABELS: Record<RunMode, string> = {
  table: "Table",
  graph: "Graph",
  value: "Value",
};

function modeIcon(mode: RunMode) {
  if (mode === "table") {
    return (
      <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 5.25h16.5v13.5H3.75V5.25Zm0 4.5h16.5m-11.25 0v9m5.25-9v9" />
      </svg>
    );
  }
  if (mode === "graph") {
    return (
      <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 19.5h15M7.5 16.5l3-4.5 3 2.25 4.5-6" />
      </svg>
    );
  }
  return (
    <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M12 6v6l3.75 2.25M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z" />
    </svg>
  );
}

function defaultChoices(signal: DbcSignalCatalogEntry): DbcChoice[] {
  if (signal.choices.length > 0) return signal.choices;
  if (signal.kind === "toggle") {
    return [
      { raw: 0, label: "Off" },
      { raw: 1, label: "On" },
    ];
  }
  return [];
}

function defaultConfig(signal: DbcSignalCatalogEntry, mode: RunMode): RunMonitorConfig {
  if (mode !== "value") return {};
  if (signal.kind === "number") {
    return {
      operator: ">=",
      target: signal.minimum ?? 0,
    };
  }
  const [firstChoice] = defaultChoices(signal);
  return {
    operator: "==",
    targetRaw: firstChoice?.raw ?? 1,
  };
}

function defaultMonitor(signal: DbcSignalCatalogEntry): SelectedMonitor {
  const defaultMode: RunMode = signal.kind === "number" ? "graph" : "value";
  return {
    signal,
    mode: defaultMode,
    config: defaultConfig(signal, defaultMode),
  };
}

function searchText(signal: DbcSignalCatalogEntry): string {
  return [
    signal.displayName,
    signal.messageName,
    signal.signalName,
    signal.unit,
    signal.kind,
    `0x${signal.frameId.toString(16).toUpperCase()}`,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

function selectedSummary(selected: SelectedMonitor[], operatorName?: string, activeRunId?: string | null): string {
  const operator = (operatorName ?? "").trim();
  if (activeRunId) return "A run is already active. Stop it before starting another one.";
  if (!operator) return "Set your operator name before starting a run so it is recorded.";
  if (selected.length === 0) return "Pick one or more variables from the left to build the run.";
  return `${selected.length} variable${selected.length === 1 ? "" : "s"} selected.`;
}

export function RunStartModal({ isOpen, onClose, onStarted, operatorName, activeRunId }: RunStartModalProps) {
  const [runName, setRunName] = useState("");
  const [catalog, setCatalog] = useState<DbcSignalCatalogEntry[]>([]);
  const [selected, setSelected] = useState<SelectedMonitor[]>([]);
  const [search, setSearch] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!isOpen) return;
    const now = new Date();
    setRunName(`Run ${now.toLocaleDateString([], { month: "short", day: "numeric" })} ${now.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`);
    setSelected([]);
    setSearch("");
    setError("");
    setIsLoading(true);
    void fetchDbcCatalog()
      .then((items) => {
        setCatalog(Array.isArray(items) ? items : []);
      })
      .catch((err: unknown) => {
        setCatalog([]);
        setError(err instanceof Error ? err.message : "Unable to load DBC catalog.");
      })
      .finally(() => setIsLoading(false));
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = "unset";
    };
  }, [isOpen]);

  const selectedKeys = useMemo(() => new Set(selected.map((item) => item.signal.signalKey)), [selected]);
  const filteredSignals = useMemo(() => {
    const query = search.trim().toLowerCase();
    return query ? catalog.filter((signal) => searchText(signal).includes(query)) : catalog;
  }, [catalog, search]);

  const cleanOperator = (operatorName ?? "").trim();
  const canSubmit = !!runName.trim() && selected.length > 0 && !isSubmitting && !activeRunId && !!cleanOperator;

  if (!isOpen) return null;

  const addSignal = (signal: DbcSignalCatalogEntry) => {
    setSelected((current) => {
      if (current.some((item) => item.signal.signalKey === signal.signalKey)) return current;
      return [...current, defaultMonitor(signal)];
    });
  };

  const removeSignal = (signalKey: string) => {
    setSelected((current) => current.filter((item) => item.signal.signalKey !== signalKey));
  };

  const updateMode = (signalKey: string, mode: RunMode) => {
    setSelected((current) => current.map((item) => {
      if (item.signal.signalKey !== signalKey) return item;
      return {
        ...item,
        mode,
        config: mode === item.mode ? item.config : defaultConfig(item.signal, mode),
      };
    }));
  };

  const updateConfig = (signalKey: string, nextConfig: Partial<RunMonitorConfig>) => {
    setSelected((current) => current.map((item) => {
      if (item.signal.signalKey !== signalKey) return item;
      return {
        ...item,
        config: {
          ...item.config,
          ...nextConfig,
        },
      };
    }));
  };

  const submit = async () => {
    if (!canSubmit) return;
    setIsSubmitting(true);
    setError("");
    try {
      const monitors: RunMonitorRequest[] = selected.map((item) => ({
        signalKey: item.signal.signalKey,
        displayName: item.signal.displayName,
        mode: item.mode,
        config: item.mode === "value" ? item.config : {},
      }));
      const result = await startRun(runName.trim(), monitors);
      onStarted?.(result.runId);
      onClose();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Unable to start the run.");
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[120] flex items-center justify-center bg-theme-overlay px-4 py-6 backdrop-blur-sm">
      <div className="flex max-h-full w-full max-w-6xl flex-col overflow-hidden rounded-2xl border border-theme-border bg-theme-panel shadow-2xl">
        <div className="flex items-center justify-between border-b border-theme-border px-6 py-4">
          <div>
            <h2 className="text-base font-bold text-theme-text">Start Run</h2>
            <p className="text-xs text-theme-text-muted">Name the run, select master DBC variables, and choose how each one should be monitored.</p>
          </div>
          <button
            onClick={onClose}
            className="rounded-full border border-theme-border p-2 text-theme-text-muted transition-colors hover:bg-theme-bg hover:text-theme-text"
            aria-label="Close run setup"
          >
            <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18 18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        {error && (
          <div className="border-b border-theme-border px-6 py-3">
            <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300">
              {error}
            </div>
          </div>
        )}

        <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[minmax(0,0.95fr)_minmax(0,1.25fr)]">
          <div className="flex min-h-0 flex-col border-b border-theme-border lg:border-b-0 lg:border-r">
            <div className="border-b border-theme-border px-6 py-4">
              <label className="mb-1 block text-[11px] font-bold uppercase tracking-[0.18em] text-theme-text-muted">Run name</label>
              <input
                value={runName}
                onChange={(event) => setRunName(event.target.value)}
                placeholder="e.g. Dyno pull 4"
                className="w-full rounded-lg border border-theme-border bg-theme-bg px-3 py-2 text-sm text-theme-text outline-none transition-colors focus:border-theme-text"
              />
            </div>

            <div className="border-b border-theme-border px-6 py-4">
              <div className="mb-1 flex items-center justify-between gap-3">
                <label className="text-[11px] font-bold uppercase tracking-[0.18em] text-theme-text-muted">Variables</label>
                <span className="text-[11px] text-theme-text-muted">{selected.length} selected</span>
              </div>
              <input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search by signal, message, frame, unit..."
                className="w-full rounded-lg border border-theme-border bg-theme-bg px-3 py-2 text-sm text-theme-text outline-none transition-colors focus:border-theme-text"
              />
            </div>

            <div className="min-h-0 flex-1 px-3 py-3">
              {isLoading ? (
                <div className="flex h-full items-center justify-center text-sm text-theme-text-muted">Loading master DBC catalog…</div>
              ) : (
                <WindowedList
                  items={filteredSignals}
                  itemHeight={94}
                  height={520}
                  className="thin-scrollbar"
                  viewportClassName="h-full pr-1"
                  emptyState={(
                    <div className="flex h-full items-center justify-center text-sm text-theme-text-muted">
                      No matching DBC variables.
                    </div>
                  )}
                  getKey={(signal) => signal.signalKey}
                  renderItem={(signal, _index, style) => {
                    const isSelected = selectedKeys.has(signal.signalKey);
                    return (
                      <div style={style} className="px-1 pb-2">
                        <button
                          onClick={() => addSignal(signal)}
                          disabled={isSelected}
                          className={`h-[86px] w-full rounded-xl border px-4 py-3 text-left transition-colors ${
                            isSelected
                              ? "border-theme-text bg-theme-bg/70"
                              : "border-theme-border bg-theme-panel hover:bg-theme-bg"
                          }`}
                        >
                          <div className="flex items-start justify-between gap-3">
                            <div className="min-w-0">
                              <div className="truncate text-sm font-semibold text-theme-text">{signal.displayName}</div>
                              <div className="mt-1 text-xs text-theme-text-muted">
                                {signal.messageName}.{signal.signalName} · 0x{signal.frameId.toString(16).toUpperCase()} · {signal.kind}
                                {signal.unit ? ` · ${signal.unit}` : ""}
                              </div>
                            </div>
                            <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide ${isSelected ? "bg-theme-text text-theme-bg" : "border border-theme-border text-theme-text-muted"}`}>
                              {isSelected ? "Selected" : "Add"}
                            </span>
                          </div>
                        </button>
                      </div>
                    );
                  }}
                />
              )}
            </div>
          </div>

          <div className="flex min-h-0 flex-col">
            <div className="border-b border-theme-border px-6 py-4">
              <div className="text-[11px] font-bold uppercase tracking-[0.18em] text-theme-text-muted">Selected variables</div>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
              {selected.length === 0 ? (
                <div className="flex h-full items-center justify-center rounded-xl border border-dashed border-theme-border bg-theme-bg/60 px-6 text-center text-sm text-theme-text-muted">
                  Pick one or more variables from the left to build the run.
                </div>
              ) : (
                <div className="space-y-3">
                  {selected.map((item) => {
                    const choices = defaultChoices(item.signal);
                    return (
                      <div key={item.signal.signalKey} className="rounded-2xl border border-theme-border bg-theme-bg/60 p-4">
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <div className="truncate text-sm font-semibold text-theme-text">{item.signal.displayName}</div>
                            <div className="mt-1 text-xs text-theme-text-muted">
                              {item.signal.messageName}.{item.signal.signalName} · {item.signal.kind}
                              {item.signal.unit ? ` · ${item.signal.unit}` : ""}
                            </div>
                          </div>
                          <button
                            onClick={() => removeSignal(item.signal.signalKey)}
                            className="rounded-full border border-theme-border p-1.5 text-theme-text-muted transition-colors hover:bg-theme-panel hover:text-theme-text"
                            aria-label={`Remove ${item.signal.displayName}`}
                          >
                            <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18 18 6M6 6l12 12" />
                            </svg>
                          </button>
                        </div>

                        <div className="mt-4 flex flex-wrap gap-2">
                          {(["table", "graph", "value"] as RunMode[]).map((mode) => {
                            const active = item.mode === mode;
                            return (
                              <button
                                key={mode}
                                onClick={() => updateMode(item.signal.signalKey, mode)}
                                className={`inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-semibold transition-colors ${active ? "border-theme-text bg-theme-text text-theme-bg" : "border-theme-border bg-theme-panel text-theme-text-muted hover:text-theme-text"}`}
                              >
                                {modeIcon(mode)}
                                {MODE_LABELS[mode]}
                              </button>
                            );
                          })}
                        </div>

                        {item.mode === "value" && (
                          <div className="mt-4 rounded-xl border border-theme-border bg-theme-panel p-3">
                            <div className="mb-2 text-[11px] font-bold uppercase tracking-[0.18em] text-theme-text-muted">Condition</div>
                            {item.signal.kind === "number" ? (
                              <div className="grid gap-3 sm:grid-cols-[120px_minmax(0,1fr)]">
                                <select
                                  value={item.config.operator ?? ">="}
                                  onChange={(event) => updateConfig(item.signal.signalKey, { operator: event.target.value as RunMonitorConfig["operator"] })}
                                  className="rounded-lg border border-theme-border bg-theme-bg px-3 py-2 text-sm text-theme-text outline-none"
                                >
                                  {NUMBER_OPERATORS.map((operator) => (
                                    <option key={operator.value} value={operator.value}>{operator.label}</option>
                                  ))}
                                </select>
                                <input
                                  type="number"
                                  value={item.config.target ?? ""}
                                  onChange={(event) => updateConfig(item.signal.signalKey, { target: event.target.value === "" ? undefined : Number(event.target.value) })}
                                  className="rounded-lg border border-theme-border bg-theme-bg px-3 py-2 text-sm text-theme-text outline-none"
                                  placeholder={item.signal.unit ? `Value (${item.signal.unit})` : "Target value"}
                                />
                              </div>
                            ) : (
                              <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)]">
                                <select
                                  value={String(item.config.targetRaw ?? choices[0]?.raw ?? 0)}
                                  onChange={(event) => updateConfig(item.signal.signalKey, { operator: "==", targetRaw: Number(event.target.value) })}
                                  className="rounded-lg border border-theme-border bg-theme-bg px-3 py-2 text-sm text-theme-text outline-none"
                                >
                                  {choices.map((choice) => (
                                    <option key={choice.raw} value={choice.raw}>{choice.label}</option>
                                  ))}
                                </select>
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-theme-border px-6 py-4">
          <div className="text-xs text-theme-text-muted">{selectedSummary(selected, operatorName, activeRunId)}</div>
          <div className="flex items-center gap-3">
            <Button variant="ghost" onClick={onClose}>Cancel</Button>
            <Button variant="primary" onClick={() => void submit()} disabled={!canSubmit} isLoading={isSubmitting}>
              Start Run
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
