import { ChangeEvent, DragEvent, useEffect, useMemo, useRef, useState } from "react";
import { AppHeader } from "../components/layout/AppHeader";
import { Button } from "../components/ui/Button";
import { NameModal } from "../components/ui/NameModal";
import { Panel } from "../components/ui/Panel";
import { WindowedList } from "../components/ui/WindowedList";
import {
  OPERATOR_STORAGE_KEY,
  deleteDbcFile,
  fetchDbcBootstrap,
  fetchDbcCatalog,
  masterDbcDownloadUrl,
  resolveDbcConflict,
  uploadDbcFiles,
} from "../services/api";
import { subscribeToMessages } from "../services/ws";
import { DbcConflict, DbcConflictCandidate, DbcSignalCatalogEntry, DbcSnapshot } from "../types";

const EMPTY_SNAPSHOT: DbcSnapshot = {
  files: [],
  master: {
    ready: false,
    status: "empty",
    messageCount: 0,
    signalCount: 0,
    fileCount: 0,
    conflictCount: 0,
    downloadUrl: "/api/dbc/master/download",
    updatedAt: null,
  },
  conflicts: [],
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

function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function frameLabel(frameId: number): string {
  return `0x${frameId.toString(16).toUpperCase()}`;
}

function uploadTimeForCandidate(candidate: DbcConflictCandidate): string {
  return candidate.files.reduce((latest, file) => {
    if (!file.uploadedAt) return latest;
    return file.uploadedAt > latest ? file.uploadedAt : latest;
  }, "");
}

function conflictPriority(conflict: DbcConflict): number {
  return conflict.resolved ? 1 : 0;
}

function matchesCatalogSearch(entry: DbcSignalCatalogEntry, query: string): boolean {
  if (!query) return true;
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const haystack = [
    entry.displayName,
    entry.messageName,
    entry.signalName,
    frameLabel(entry.frameId),
    String(entry.frameId),
    entry.unit ?? "",
    entry.comment ?? "",
    ...entry.choices.map((choice) => choice.label),
  ].join(" ").toLowerCase();
  return haystack.includes(needle);
}

function signalKindClass(kind: DbcSignalCatalogEntry["kind"]): string {
  if (kind === "number") return "border-theme-border bg-theme-bg text-theme-text-muted";
  if (kind === "toggle") return "border-blue-200 bg-blue-100 text-blue-800 dark:border-blue-900/60 dark:bg-blue-950/40 dark:text-blue-300";
  return "border-emerald-200 bg-emerald-100 text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-300";
}

export default function DbcPage() {
  const [snapshot, setSnapshot] = useState<DbcSnapshot>(EMPTY_SNAPSHOT);
  const [catalog, setCatalog] = useState<DbcSignalCatalogEntry[]>([]);
  const [catalogQuery, setCatalogQuery] = useState("");
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState("");
  const [operatorName, setOperatorName] = useState<string>(() => localStorage.getItem(OPERATOR_STORAGE_KEY) ?? "");
  const [isUploading, setIsUploading] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [error, setError] = useState("");
  const [resolvingKey, setResolvingKey] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let cancelled = false;
    void fetchDbcBootstrap()
      .then((payload) => {
        if (!cancelled) setSnapshot(payload);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "Unable to load DBC state.");
      });

    const unsubscribe = subscribeToMessages((payload) => {
      const message = payload as { type?: string; dbc?: DbcSnapshot } & Partial<DbcSnapshot>;
      if (message.type === "dbc.snapshot") {
        setSnapshot({
          files: message.files ?? [],
          master: message.master ?? EMPTY_SNAPSHOT.master,
          conflicts: message.conflicts ?? [],
        });
      } else if (message.type === "app.bootstrap" && message.dbc) {
        setSnapshot(message.dbc);
      }
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (!snapshot.master.ready) {
      setCatalog([]);
      setCatalogError("");
      return;
    }
    let cancelled = false;
    setCatalogLoading(true);
    setCatalogError("");
    void fetchDbcCatalog()
      .then((entries) => {
        if (!cancelled) setCatalog(Array.isArray(entries) ? entries : []);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setCatalog([]);
          setCatalogError(err instanceof Error ? err.message : "Unable to load master DBC variables.");
        }
      })
      .finally(() => {
        if (!cancelled) setCatalogLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [snapshot.master.ready, snapshot.master.updatedAt]);

  const sortedConflicts = useMemo(
    () => [...snapshot.conflicts].sort((left, right) => conflictPriority(left) - conflictPriority(right) || left.frameId - right.frameId),
    [snapshot.conflicts],
  );

  const filteredCatalog = useMemo(
    () => catalog.filter((entry) => matchesCatalogSearch(entry, catalogQuery)),
    [catalog, catalogQuery],
  );

  const uploadFiles = async (files: File[]) => {
    if (!files.length) return;
    if (!operatorName.trim()) {
      setError("Set your operator name before uploading DBCs so the upload is recorded.");
      return;
    }
    setIsUploading(true);
    setError("");
    try {
      const result = await uploadDbcFiles(files);
      setSnapshot(result.snapshot);
      if (result.errors.length > 0) {
        setError(result.errors.map((entry) => `${entry.file ?? "DBC"}: ${entry.error}`).join(" • "));
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Unable to upload DBC files.");
    } finally {
      setIsUploading(false);
    }
  };

  const handleInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from((event.target.files ?? []) as FileList) as File[];
    void uploadFiles(files);
    event.target.value = "";
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragActive(false);
    const dropped = Array.from((event.dataTransfer.files ?? []) as FileList) as File[];
    const files = dropped.filter((file) => file.name.toLowerCase().endsWith(".dbc"));
    void uploadFiles(files);
  };

  const handleDelete = async (fileId: string) => {
    setError("");
    try {
      const result = await deleteDbcFile(fileId);
      setSnapshot(result.snapshot);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Unable to delete DBC file.");
    }
  };

  const handleResolve = async (conflictKey: string, candidateKey: string) => {
    setResolvingKey(conflictKey);
    setError("");
    try {
      const next = await resolveDbcConflict(conflictKey, candidateKey);
      setSnapshot(next);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Unable to resolve DBC conflict.");
    } finally {
      setResolvingKey(null);
    }
  };

  return (
    <div className="flex min-h-screen flex-col bg-theme-bg p-4 font-sans text-theme-text">
      {!operatorName && (
        <NameModal onConfirm={(name) => {
          localStorage.setItem(OPERATOR_STORAGE_KEY, name);
          setOperatorName(name);
        }} />
      )}

      <div className="flex flex-1 flex-col gap-4">
        <AppHeader
          operatorName={operatorName}
          onSwitchOperator={() => {
            localStorage.removeItem(OPERATOR_STORAGE_KEY);
            setOperatorName("");
          }}
          right={(
            <div className="flex items-center gap-2">
              <Button variant="outline" size="sm" onClick={() => void fetchDbcBootstrap().then(setSnapshot).catch(() => undefined)}>Refresh</Button>
              <Button variant="secondary" size="sm" onClick={() => fileInputRef.current?.click()} isLoading={isUploading}>Upload DBCs</Button>
              <a
                href={snapshot.master.fileCount > 0 ? masterDbcDownloadUrl() : undefined}
                className={`inline-flex items-center justify-center rounded border px-3 py-1.5 text-xs font-medium ${snapshot.master.fileCount > 0 ? "border-theme-border bg-theme-panel text-theme-text hover:bg-theme-panel-hover" : "pointer-events-none border-theme-border bg-theme-bg text-theme-text-muted opacity-60"}`}
              >
                Download Master
              </a>
              <input ref={fileInputRef} type="file" accept=".dbc" multiple className="hidden" onChange={handleInputChange} />
            </div>
          )}
        />

        {error && (
          <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300">
            {error}
          </div>
        )}

        <main className="flex-1 pr-1">
          <div className="grid grid-cols-1 items-start gap-4 pb-6 lg:grid-cols-12">
            <div className="flex flex-col gap-4 lg:col-span-4">
            <Panel className="border border-theme-border bg-theme-panel shadow-sm">
              <div className="border-b border-theme-border px-5 py-4">
                <div className="text-xs font-bold uppercase tracking-[0.18em] text-theme-text-muted">Master DBC</div>
                <div className="mt-1 text-sm font-semibold text-theme-text">
                  {snapshot.master.ready ? "Ready for runs" : snapshot.master.fileCount === 0 ? "No DBCs uploaded" : "Needs conflict resolution"}
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3 p-5">
                <div className="rounded-xl border border-theme-border bg-theme-bg p-3">
                  <div className="text-[11px] uppercase tracking-wide text-theme-text-muted">Files</div>
                  <div className="mt-1 text-2xl font-bold text-theme-text">{snapshot.master.fileCount}</div>
                </div>
                <div className="rounded-xl border border-theme-border bg-theme-bg p-3">
                  <div className="text-[11px] uppercase tracking-wide text-theme-text-muted">Messages</div>
                  <div className="mt-1 text-2xl font-bold text-theme-text">{snapshot.master.messageCount}</div>
                </div>
                <div className="rounded-xl border border-theme-border bg-theme-bg p-3">
                  <div className="text-[11px] uppercase tracking-wide text-theme-text-muted">Signals</div>
                  <div className="mt-1 text-2xl font-bold text-theme-text">{snapshot.master.signalCount}</div>
                </div>
                <div className="rounded-xl border border-theme-border bg-theme-bg p-3">
                  <div className="text-[11px] uppercase tracking-wide text-theme-text-muted">Conflicts</div>
                  <div className="mt-1 text-2xl font-bold text-theme-text">{snapshot.master.conflictCount}</div>
                </div>
              </div>
              <div className="border-t border-theme-border px-5 py-4 text-xs text-theme-text-muted">
                Updated {formatDateTime(snapshot.master.updatedAt)}
              </div>
            </Panel>

            <Panel className="border border-theme-border bg-theme-panel shadow-sm">
              <div className="flex items-center justify-between border-b border-theme-border px-5 py-4">
                <div className="text-xs font-bold uppercase tracking-[0.18em] text-theme-text-muted">Master signals</div>
                <div className="text-xs text-theme-text-muted">{filteredCatalog.length}{catalog.length > 0 ? ` / ${catalog.length}` : ""}</div>
              </div>
              <div className="p-5">
                {!snapshot.master.ready ? (
                  <div className="rounded-2xl border border-dashed border-theme-border bg-theme-bg/50 px-4 py-8 text-center text-sm text-theme-text-muted">
                    Build the master DBC to browse signals here.
                  </div>
                ) : catalogLoading ? (
                  <div className="rounded-2xl border border-theme-border bg-theme-bg/50 px-4 py-8 text-center text-sm text-theme-text-muted">
                    Loading master signal catalog…
                  </div>
                ) : catalogError ? (
                  <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300">
                    {catalogError}
                  </div>
                ) : (
                  <div className="space-y-3">
                    <input
                      value={catalogQuery}
                      onChange={(event) => setCatalogQuery(event.target.value)}
                      placeholder="Search master DBC variables"
                      className="w-full rounded-xl border border-theme-border bg-theme-bg px-3 py-2 text-sm text-theme-text outline-none transition focus:border-theme-text"
                    />
                    <div className="overflow-hidden rounded-2xl border border-theme-border bg-theme-bg/50 p-1">
                      <WindowedList
                        items={filteredCatalog}
                        itemHeight={92}
                        height={448}
                        className="rounded-xl thin-scrollbar"
                        viewportClassName="px-1"
                        emptyState={<div className="px-4 text-center text-sm text-theme-text-muted">No variables match this search.</div>}
                        getKey={(entry) => entry.signalKey}
                        renderItem={(entry, _index, style) => (
                          <div style={style} className="px-1 pb-2">
                            <div className="flex h-[84px] items-start justify-between gap-3 rounded-xl border border-theme-border bg-theme-panel/80 px-4 py-3">
                              <div className="min-w-0">
                                <div className="truncate text-sm font-semibold text-theme-text">{entry.displayName}</div>
                                <div className="mt-1 truncate text-[11px] text-theme-text-muted">{entry.messageName}.{entry.signalName}</div>
                                <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-theme-text-muted">
                                  <span>{frameLabel(entry.frameId)}</span>
                                  <span>{entry.length}b</span>
                                  <span>{entry.byteOrder === "little_endian" ? "Intel" : "Motorola"}</span>
                                  {entry.unit && <span>{entry.unit}</span>}
                                  {entry.minimum !== null && entry.minimum !== undefined && entry.maximum !== null && entry.maximum !== undefined && (
                                    <span>{entry.minimum} to {entry.maximum}</span>
                                  )}
                                  {entry.comment && <span className="truncate max-w-[16rem]" title={entry.comment}>{entry.comment}</span>}
                                </div>
                              </div>
                              <div className="flex shrink-0 flex-col items-end gap-1.5">
                                <span className={`rounded-full border px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-[0.18em] ${signalKindClass(entry.kind)}`}>
                                  {entry.kind}
                                </span>
                                {entry.choices.length > 0 && (
                                  <span className="rounded-full border border-theme-border px-2 py-0.5 text-[10px] font-bold uppercase tracking-[0.18em] text-theme-text-muted">
                                    {entry.choices.length} states
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>
                        )}
                      />
                    </div>
                  </div>
                )}
              </div>
            </Panel>

            <Panel className="border border-theme-border bg-theme-panel shadow-sm">
              <div className="border-b border-theme-border px-5 py-4">
                <div className="text-xs font-bold uppercase tracking-[0.18em] text-theme-text-muted">Upload / merge</div>
              </div>
              <div className="p-5">
                <div
                  onDragOver={(event) => {
                    event.preventDefault();
                    setDragActive(true);
                  }}
                  onDragLeave={() => setDragActive(false)}
                  onDrop={handleDrop}
                  className={`flex min-h-52 cursor-pointer flex-col items-center justify-center rounded-2xl border-2 border-dashed px-6 text-center transition-colors ${dragActive ? "border-theme-text bg-theme-bg" : "border-theme-border bg-theme-bg/60 hover:bg-theme-bg"}`}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <svg className="mb-4 h-10 w-10 text-theme-text-muted" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.7}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M12 16.5V6.75m0 0L8.25 10.5M12 6.75l3.75 3.75" />
                    <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 15.75v1.5A2.25 2.25 0 0 0 6 19.5h12a2.25 2.25 0 0 0 2.25-2.25v-1.5" />
                  </svg>
                  <div className="text-sm font-semibold text-theme-text">Drop DBC files or click to upload</div>
                </div>
              </div>
            </Panel>
          </div>

          <div className="flex flex-col gap-4 lg:col-span-8">
            <Panel className="border border-theme-border bg-theme-panel shadow-sm">
              <div className="flex items-center justify-between border-b border-theme-border px-5 py-4">
                <div className="text-xs font-bold uppercase tracking-[0.18em] text-theme-text-muted">Uploaded DBCs</div>
                <div className="text-xs text-theme-text-muted">{snapshot.files.length} file{snapshot.files.length === 1 ? "" : "s"}</div>
              </div>
              <div className="thin-scrollbar max-h-[22rem] overflow-auto">
                {snapshot.files.length === 0 ? (
                  <div className="flex h-40 items-center justify-center px-6 text-sm text-theme-text-muted">No DBCs uploaded yet.</div>
                ) : (
                  <table className="w-full border-collapse text-sm">
                    <thead className="sticky top-0 z-10 bg-theme-panel">
                      <tr className="border-b border-theme-border text-left text-[11px] uppercase tracking-[0.18em] text-theme-text-muted">
                        <th className="px-5 py-3">File</th>
                        <th className="px-4 py-3">Size</th>
                        <th className="px-4 py-3">Uploaded by</th>
                        <th className="px-4 py-3">Uploaded at</th>
                        <th className="px-5 py-3"></th>
                      </tr>
                    </thead>
                    <tbody>
                      {snapshot.files.map((file, index) => (
                        <tr key={file.id} className={`border-b border-theme-border last:border-b-0 ${index % 2 === 0 ? "" : "bg-theme-bg/35"}`}>
                          <td className="px-5 py-4 align-top">
                            <div className="font-semibold text-theme-text">{file.displayName || file.name}</div>
                            <div className="mt-1 text-xs text-theme-text-muted">{file.id}</div>
                          </td>
                          <td className="px-4 py-4 align-top text-theme-text-muted">{formatSize(file.size)}</td>
                          <td className="px-4 py-4 align-top text-theme-text-muted">{file.uploadedBy || "Unknown"}</td>
                          <td className="px-4 py-4 align-top text-theme-text-muted">{formatDateTime(file.uploadedAt)}</td>
                          <td className="px-5 py-4 align-top text-right">
                            <Button variant="ghost" size="sm" onClick={() => void handleDelete(file.id)}>Remove</Button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </Panel>

            <Panel className="border border-theme-border bg-theme-panel shadow-sm">
              <div className="border-b border-theme-border px-5 py-4">
                <div className="text-xs font-bold uppercase tracking-[0.18em] text-theme-text-muted">Merge conflicts</div>
              </div>
              <div className="px-5 py-5">
                {sortedConflicts.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-theme-border bg-theme-bg/50 px-6 py-12 text-center text-sm text-theme-text-muted">
                    {snapshot.master.fileCount === 0
                      ? "Upload DBCs to build the merge set."
                      : "No merge conflicts remain. The master DBC is ready for live runs."}
                  </div>
                ) : (
                  <div className="space-y-4">
                    {sortedConflicts.map((conflict) => (
                      <div key={conflict.key} className="rounded-2xl border border-theme-border bg-theme-bg/50 p-4">
                        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                          <div>
                            <div className="text-sm font-semibold text-theme-text">{conflict.title}</div>
                            <div className="mt-1 text-xs text-theme-text-muted">Frame {frameLabel(conflict.frameId)} · {conflict.candidates.length} candidate version{conflict.candidates.length === 1 ? "" : "s"}</div>
                          </div>
                          <span className={`rounded-full px-3 py-1 text-[10px] font-bold uppercase tracking-[0.18em] ${conflict.resolved ? "bg-green-100 text-green-800 dark:bg-emerald-950/40 dark:text-emerald-300" : "bg-yellow-100 text-yellow-800 dark:bg-amber-950/40 dark:text-amber-300"}`}>
                            {conflict.resolved ? "Resolved" : "Needs review"}
                          </span>
                        </div>

                        <div className="grid gap-4 xl:grid-cols-2">
                          {conflict.candidates.map((candidate) => {
                            const latestUpload = uploadTimeForCandidate(candidate);
                            const signalPreview = candidate.summary.signals.slice(0, 10);
                            return (
                              <div key={candidate.candidateKey} className={`rounded-2xl border p-4 ${candidate.isSelected ? "border-theme-text bg-theme-panel" : "border-theme-border bg-theme-panel/70"}`}>
                                <div className="mb-3 flex flex-wrap items-center gap-2">
                                  <span className="rounded-full border border-theme-border px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-[0.18em] text-theme-text-muted">
                                    {candidate.summary.messageName}
                                  </span>
                                  <span className="rounded-full border border-theme-border px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-[0.18em] text-theme-text-muted">
                                    {candidate.summary.signalCount} signals
                                  </span>
                                  {candidate.isNewest && (
                                    <span className="rounded-full bg-blue-100 px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-[0.18em] text-blue-800 dark:bg-blue-950/40 dark:text-blue-300">Newest upload</span>
                                  )}
                                  {candidate.isSelected && (
                                    <span className="rounded-full bg-green-100 px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-[0.18em] text-green-800 dark:bg-emerald-950/40 dark:text-emerald-300">Selected</span>
                                  )}
                                </div>

                                <div className="mb-4 text-xs text-theme-text-muted">
                                  Latest upload {formatDateTime(latestUpload)} · DLC {candidate.summary.length} · TX {candidate.summary.transmitter || "-"}
                                </div>

                                <div className="space-y-2 rounded-xl border border-theme-border bg-theme-bg p-3">
                                  <div className="text-[11px] font-bold uppercase tracking-[0.18em] text-theme-text-muted">Contributing files</div>
                                  {candidate.files.map((file) => (
                                    <div key={file.id} className="flex items-center justify-between gap-3 text-xs">
                                      <div className="min-w-0">
                                        <div className="truncate font-medium text-theme-text">{file.displayName || file.name}</div>
                                        <div className="truncate text-theme-text-muted">{file.uploadedBy || "Unknown"}</div>
                                      </div>
                                      <div className="shrink-0 text-right text-theme-text-muted">{formatDateTime(file.uploadedAt)}</div>
                                    </div>
                                  ))}
                                </div>

                                <div className="mt-4 space-y-2 rounded-xl border border-theme-border bg-theme-bg p-3">
                                  <div className="text-[11px] font-bold uppercase tracking-[0.18em] text-theme-text-muted">Signal summary</div>
                                  {signalPreview.map((signal) => (
                                    <div key={`${candidate.candidateKey}-${signal.name}`} className="flex items-center justify-between gap-3 text-xs">
                                      <div className="min-w-0 truncate text-theme-text">{signal.name}</div>
                                      <div className="shrink-0 text-theme-text-muted">bit {signal.startBit} · {signal.length}b · {signal.kind}</div>
                                    </div>
                                  ))}
                                  {candidate.summary.signals.length > signalPreview.length && (
                                    <div className="text-xs text-theme-text-muted">+{candidate.summary.signals.length - signalPreview.length} more signals</div>
                                  )}
                                </div>

                                <div className="mt-4 flex justify-end">
                                  <Button
                                    variant={candidate.isSelected ? "secondary" : "primary"}
                                    size="sm"
                                    disabled={resolvingKey === conflict.key && candidate.isSelected}
                                    isLoading={resolvingKey === conflict.key && !candidate.isSelected}
                                    onClick={() => void handleResolve(conflict.key, candidate.candidateKey)}
                                  >
                                    {candidate.isSelected ? "Keeping this version" : "Keep this version"}
                                  </Button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </Panel>
            </div>
          </div>
        </main>
      </div>
    </div>
  );
}
