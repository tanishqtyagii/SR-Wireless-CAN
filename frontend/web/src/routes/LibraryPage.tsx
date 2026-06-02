import { Suspense, lazy, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { AppHeader } from "../components/layout/AppHeader";
import { Button } from "../components/ui/Button";
import { Panel } from "../components/ui/Panel";
import { StatusPill } from "../components/ui/StatusPill";
import { WindowedList } from "../components/ui/WindowedList";
import { OPERATOR_STORAGE_KEY, fetchFlashHistory, fetchFlashLogs, fetchHexLibrary, updateHexFileNotes } from "../services/api";
import { subscribeToMessages } from "../services/ws";
import { FlashHistoryEntry, FlashHistoryPreview, LibraryHexFile } from "../types";

const DetailDrawer = lazy(() =>
  import("../components/ui/DetailDrawer").then((module) => ({ default: module.DetailDrawer })),
);

let _cachedFiles: LibraryHexFile[] = [];
const _cachedHistoryByFile = new Map<string, FlashHistoryEntry[]>();
const _cachedLogsByHistory = new Map<string, string[]>();
let _filesPrefetch: Promise<LibraryHexFile[]> | null = null;

let _persistedFile: LibraryHexFile | null = null;
let _persistedNotes = "";

function prefetchFiles(): Promise<LibraryHexFile[]> {
  if (!_filesPrefetch) {
    _filesPrefetch = fetchHexLibrary()
      .then((data) => {
        _cachedFiles = Array.isArray(data) ? data : [];
        return _cachedFiles;
      })
      .catch(() => _cachedFiles);
  }
  return _filesPrefetch;
}

void prefetchFiles();

function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDate(iso: string | undefined | null): string {
  if (!iso) return "-";
  return new Date(iso).toLocaleDateString("en-US", {
    timeZone: "America/Los_Angeles",
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function formatDateTime(iso: string | undefined | null): string {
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

function formatActivityTime(iso: string | undefined | null): string {
  if (!iso) return "-";
  return new Date(iso).toLocaleString("en-US", {
    timeZone: "America/Los_Angeles",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function attachCachedLogs(entries: FlashHistoryEntry[]): FlashHistoryEntry[] {
  return entries.map((entry) => {
    const logs = _cachedLogsByHistory.get(entry.id);
    return logs ? { ...entry, logs } : entry;
  });
}

function recentEntries(file: LibraryHexFile): Array<FlashHistoryEntry | FlashHistoryPreview> {
  if (Array.isArray(file.recentHistory) && file.recentHistory.length > 0) return file.recentHistory;
  return file.recentFlashes ?? [];
}

function searchText(file: LibraryHexFile): string {
  return [
    file.displayName,
    file.name,
    file.id,
    file.uploadedBy,
    file.lastFlashedBy,
    file.status,
    file.notes,
    file.crc32,
    file.sha256,
    ...recentEntries(file).flatMap((entry) => [entry.operator ?? "", entry.status ?? "", entry.timestamp ?? ""]),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

function activityTone(status?: string): string {
  if (status === "success") {
    return "border-green-200 bg-green-100 text-green-800 dark:border-emerald-900/50 dark:bg-emerald-950/30 dark:text-emerald-300";
  }
  if (status === "failed") {
    return "border-red-200 bg-red-100 text-red-800 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300";
  }
  return "border-theme-border bg-theme-bg text-theme-text-muted";
}

export default function LibraryPage() {
  const [files, setFiles] = useState<LibraryHexFile[]>(_cachedFiles);
  const [search, setSearch] = useState("");
  const [loadingId, setLoadingId] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<LibraryHexFile | null>(_persistedFile);
  const [drawerNotes, setDrawerNotes] = useState(_persistedNotes);
  const [savingNotes, setSavingNotes] = useState(false);
  const [fileHistory, setFileHistory] = useState<FlashHistoryEntry[]>(
    _persistedFile
      ? attachCachedLogs(_cachedHistoryByFile.get(_persistedFile.id) ?? (_persistedFile.recentHistory ?? []))
      : [],
  );
  const [historyLoading, setHistoryLoading] = useState(false);
  const [logLoadingId, setLogLoadingId] = useState<string | null>(null);
  const drawerNotesRef = useRef<HTMLTextAreaElement>(null);
  const navigate = useNavigate();
  const [operatorName, setOperatorName] = useState<string>(() => localStorage.getItem(OPERATOR_STORAGE_KEY) ?? "");
  const refreshInFlightRef = useRef<Promise<void> | null>(null);
  const historyInFlightRef = useRef<{ fileId: string; task: Promise<void> } | null>(null);

  const loadFiles = () => {
    if (refreshInFlightRef.current) {
      return refreshInFlightRef.current;
    }

    const task = fetchHexLibrary()
      .then((data) => {
        const nextFiles = Array.isArray(data) ? data : [];
        _cachedFiles = nextFiles;
        _filesPrefetch = Promise.resolve(nextFiles);
        setFiles(nextFiles);
        setSelectedFile((current) => {
          if (!current) return current;
          const refreshed = nextFiles.find((file) => file.id === current.id) ?? current;
          _persistedFile = refreshed;
          return refreshed;
        });
      })
      .catch(() => undefined)
      .finally(() => {
        refreshInFlightRef.current = null;
      });

    refreshInFlightRef.current = task;
    return task;
  };

  const loadFileHistory = (fileId: string) => {
    const existing = historyInFlightRef.current;
    if (existing && existing.fileId === fileId) {
      return existing.task;
    }

    setHistoryLoading(true);
    const task = fetchFlashHistory({ fileId, limit: 40 })
      .then((entries) => {
        const nextEntries = attachCachedLogs(Array.isArray(entries) ? entries : []);
        _cachedHistoryByFile.set(fileId, nextEntries);
        if (_persistedFile?.id === fileId) {
          setFileHistory(nextEntries);
        }
      })
      .catch(() => {
        if (_persistedFile?.id === fileId) {
          setFileHistory(attachCachedLogs(_cachedHistoryByFile.get(fileId) ?? []));
        }
      })
      .finally(() => {
        if (historyInFlightRef.current?.task === task) {
          historyInFlightRef.current = null;
        }
        setHistoryLoading(false);
      });

    historyInFlightRef.current = { fileId, task };
    return task;
  };

  useEffect(() => {
    if (_cachedFiles.length > 0) {
      setFiles(_cachedFiles);
    } else {
      void prefetchFiles().then((items) => setFiles(items));
    }

    const fallbackPoll = window.setInterval(() => {
      void loadFiles();
      if (_persistedFile) {
        void loadFileHistory(_persistedFile.id);
      }
    }, 15000);

    const unsubscribe = subscribeToMessages((payload) => {
      const message = payload as {
        type?: string;
        file?: { id?: string };
        historyEntry?: { fileId?: string; status?: string };
      };
      const affectsLibrary =
        message.type === "app.bootstrap" ||
        message.type === "snapshot" ||
        !!message.file ||
        (!!message.historyEntry && ["success", "failed", "pending"].includes(message.historyEntry.status ?? ""));
      if (!affectsLibrary) return;
      void loadFiles();
      if (_persistedFile) {
        const touchesSelected =
          message.file?.id === _persistedFile.id ||
          message.historyEntry?.fileId === _persistedFile.id ||
          message.type === "app.bootstrap";
        if (touchesSelected) {
          void loadFileHistory(_persistedFile.id);
        }
      }
    });

    return () => {
      window.clearInterval(fallbackPoll);
      unsubscribe();
    };
  }, []);

  const filteredFiles = useMemo(() => {
    const query = search.trim().toLowerCase();
    return query ? files.filter((file) => searchText(file).includes(query)) : files;
  }, [files, search]);

  const refresh = () => {
    void loadFiles();
    if (selectedFile) {
      void loadFileHistory(selectedFile.id);
    }
  };

  const openDrawer = (file: LibraryHexFile) => {
    _persistedFile = file;
    _persistedNotes = file.notes ?? "";
    setSelectedFile(file);
    setDrawerNotes(file.notes ?? "");
    const cachedOrInlineHistory = _cachedHistoryByFile.get(file.id) ?? (file.recentHistory ?? []);
    setFileHistory(attachCachedLogs(cachedOrInlineHistory));
    void loadFileHistory(file.id);
  };

  const closeDrawer = () => {
    _persistedFile = null;
    _persistedNotes = "";
    setSelectedFile(null);
    setDrawerNotes("");
    setFileHistory([]);
  };

  const saveDrawerNotes = async () => {
    if (!selectedFile) return;
    setSavingNotes(true);
    try {
      const updated = await updateHexFileNotes(selectedFile.id, drawerNotes);
      _cachedFiles = _cachedFiles.map((file) =>
        file.id === selectedFile.id ? { ...file, notes: updated.notes } : file,
      );
      setFiles(_cachedFiles);
      setSelectedFile((prev) => (prev ? { ...prev, notes: updated.notes } : null));
      _persistedNotes = updated.notes ?? "";
    } catch {
      // Ignore note-save failures in the drawer.
    } finally {
      setSavingNotes(false);
    }
  };

  const handleLoad = async (file: LibraryHexFile) => {
    setLoadingId(file.id);
    setLoadError(null);
    try {
      navigate("/", {
        state: {
          hexFileId: file.id,
          displayName: file.displayName || file.name,
          notes: file.notes || "",
        },
      });
    } catch {
      setLoadError(`\"${file.displayName || file.name}\" could not be loaded.`);
      setLoadingId(null);
    }
  };

  const handleDownload = (file: LibraryHexFile) => {
    const a = document.createElement("a");
    a.href = `/api/hex-files/${file.id}/content`;
    a.download = file.displayName || file.name;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  };

  const loadLogs = async (entryId: string) => {
    if (_cachedLogsByHistory.has(entryId)) {
      setFileHistory((prev) =>
        prev.map((entry) => (entry.id === entryId ? { ...entry, logs: _cachedLogsByHistory.get(entryId) } : entry)),
      );
      return;
    }

    setLogLoadingId(entryId);
    try {
      const data = await fetchFlashLogs(entryId);
      const logs = data.logs ?? [];
      _cachedLogsByHistory.set(entryId, logs);
      setFileHistory((prev) => prev.map((entry) => (entry.id === entryId ? { ...entry, logs } : entry)));
    } catch {
      // Ignore per-entry log failures.
    } finally {
      setLogLoadingId(null);
    }
  };

  return (
    <div className="flex h-screen min-h-screen flex-col gap-4 overflow-hidden bg-theme-bg p-4 font-sans text-theme-text">
      <AppHeader
        operatorName={operatorName}
        onSwitchOperator={() => {
          localStorage.removeItem(OPERATOR_STORAGE_KEY);
          setOperatorName("");
        }}
        right={(
          <button
            onClick={refresh}
            className="rounded-full border border-theme-border px-2.5 py-1.5 text-xs text-theme-text-muted transition-colors hover:text-theme-text"
            title="Refresh"
          >
            Refresh
          </button>
        )}
      />

      <div className="min-h-0 flex-1 overflow-hidden">
        <Panel className="flex h-full flex-col border border-theme-border bg-theme-panel shadow-sm">
          <div className="shrink-0 border-b border-theme-border px-6 pt-5 pb-4">
            <div className="flex flex-col gap-4 xl:flex-row xl:items-center xl:justify-between">
              <div>
                <h2 className="text-sm font-bold tracking-wide text-theme-text">HEX FILE LIBRARY</h2>
              </div>
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
                <div className="w-full sm:w-72">
                  <input
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                    placeholder="Search files, operators, hash..."
                    className="w-full rounded-xl border border-theme-border bg-theme-bg px-3 py-2 text-sm text-theme-text outline-none transition-colors focus:border-theme-text"
                  />
                </div>
                <span className="text-xs text-theme-text-muted">
                  {filteredFiles.length}
                  {files.length !== filteredFiles.length ? ` / ${files.length}` : ""} file{filteredFiles.length !== 1 ? "s" : ""}
                </span>
              </div>
            </div>
          </div>

          {loadError && (
            <div className="mx-6 mt-4 rounded border border-red-200 bg-red-50 px-4 py-2 text-xs text-red-600">
              {loadError}
            </div>
          )}

          <div className="min-h-0 flex-1 px-4 py-4">
            <WindowedList
              items={filteredFiles}
              itemHeight={204}
              className="thin-scrollbar"
              viewportClassName="h-full pr-1"
              emptyState={(
                <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
                  <svg className="h-10 w-10 text-theme-text-muted opacity-40" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={1.5}
                      d="M7 21h10a2 2 0 002-2V9.414a1 1 0 00-.293-.707l-5.414-5.414A1 1 0 0012.586 3H7a2 2 0 00-2 2v14a2 2 0 002 2z"
                    />
                  </svg>
                  <p className="text-sm text-theme-text-muted">
                    {files.length === 0 ? "No hex files uploaded yet" : "No files match this search"}
                  </p>
                </div>
              )}
              getKey={(file) => file.id}
              renderItem={(file, _index, style) => {
                const previews = recentEntries(file).slice(0, 4);
                return (
                  <div style={style} className="px-1 pb-3">
                    <article className="h-[190px] rounded-2xl border border-theme-border bg-theme-bg/40 px-4 py-4 transition-colors hover:bg-theme-bg/70">
                      <div className="flex h-full flex-col justify-between gap-4">
                        <div className="flex items-start justify-between gap-3">
                          <div className="flex min-w-0 items-start gap-3">
                            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-theme-border bg-theme-bg">
                              <svg className="h-4 w-4 text-theme-text-muted" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 21h10a2 2 0 002-2V9.414a1 1 0 00-.293-.707l-5.414-5.414A1 1 0 0012.586 3H7a2 2 0 00-2 2v14a2 2 0 002 2z" />
                              </svg>
                            </div>
                            <div className="min-w-0">
                              <button
                                className="block max-w-[28rem] truncate text-left text-sm font-semibold text-theme-text underline-offset-2 hover:underline"
                                onClick={() => openDrawer(file)}
                              >
                                {file.displayName || file.name}
                              </button>
                              <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-theme-text-muted">
                                <span className="font-mono">{file.id}</span>
                                {file.uploadedBy && <span>{file.uploadedBy}</span>}
                                {file.sha256 && <span>SHA {file.sha256.slice(0, 12)}</span>}
                                {file.crc32 && <span>CRC {file.crc32}</span>}
                              </div>
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-2">
                            <StatusPill status={file.status} size="sm" />
                            <button
                              onClick={() => handleDownload(file)}
                              className="rounded border border-theme-border p-1.5 text-theme-text-muted transition-colors hover:bg-theme-bg hover:text-theme-text"
                              title="Download .hex"
                            >
                              <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                <path strokeLinecap="round" strokeLinejoin="round" d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5M16.5 12L12 16.5m0 0L7.5 12m4.5 4.5V3" />
                              </svg>
                            </button>
                            <Button
                              variant="secondary"
                              className="px-3 py-1 text-xs font-semibold"
                              onClick={() => void handleLoad(file)}
                              isLoading={loadingId === file.id}
                              disabled={loadingId !== null}
                            >
                              Load
                            </Button>
                          </div>
                        </div>

                        <div className="grid gap-3 lg:grid-cols-[repeat(3,minmax(0,11rem))_minmax(0,1fr)]">
                          <div className="rounded-xl border border-theme-border bg-theme-panel/70 px-3 py-2">
                            <div className="text-[10px] font-bold uppercase tracking-[0.18em] text-theme-text-muted">Size</div>
                            <div className="mt-1 text-sm font-semibold text-theme-text">{formatSize(file.size)}</div>
                          </div>
                          <div className="rounded-xl border border-theme-border bg-theme-panel/70 px-3 py-2">
                            <div className="text-[10px] font-bold uppercase tracking-[0.18em] text-theme-text-muted">Uploaded</div>
                            <div className="mt-1 text-sm font-semibold text-theme-text">{formatDate(file.uploadedAt)}</div>
                            <div className="text-[11px] text-theme-text-muted">{formatActivityTime(file.uploadedAt)}</div>
                          </div>
                          <div className="rounded-xl border border-theme-border bg-theme-panel/70 px-3 py-2">
                            <div className="text-[10px] font-bold uppercase tracking-[0.18em] text-theme-text-muted">Flashes</div>
                            <div className="mt-1 text-sm font-semibold text-theme-text">{file.flashCount ?? 0}</div>
                            <div className="text-[11px] text-theme-text-muted">
                              {file.lastFlashedAt ? formatActivityTime(file.lastFlashedAt) : "Never flashed"}
                            </div>
                          </div>

                          <div className="rounded-xl border border-theme-border bg-theme-panel/70 px-3 py-2">
                            <div className="mb-2 flex items-center justify-between gap-3">
                              <div className="text-[10px] font-bold uppercase tracking-[0.18em] text-theme-text-muted">Recent activity</div>
                              {(file.flashCount ?? 0) > previews.length && (
                                <button
                                  onClick={() => openDrawer(file)}
                                  className="text-[10px] font-semibold uppercase tracking-[0.16em] text-theme-text-muted transition-colors hover:text-theme-text"
                                >
                                  +{(file.flashCount ?? 0) - previews.length} more
                                </button>
                              )}
                            </div>
                            {previews.length === 0 ? (
                              <div className="text-xs text-theme-text-muted">No flash activity yet.</div>
                            ) : (
                              <div className="flex flex-wrap gap-2">
                                {previews.map((entry) => (
                                  <button
                                    key={`${file.id}-${entry.id}`}
                                    onClick={() => openDrawer(file)}
                                    className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[10px] font-semibold uppercase tracking-[0.14em] ${activityTone(entry.status)}`}
                                    title={`${formatDateTime(entry.timestamp)}${entry.operator ? ` · ${entry.operator}` : ""}`}
                                  >
                                    <span>{formatActivityTime(entry.timestamp)}</span>
                                    {entry.operator && <span className="normal-case tracking-normal opacity-80">{entry.operator}</span>}
                                  </button>
                                ))}
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    </article>
                  </div>
                );
              }}
            />
          </div>
        </Panel>
      </div>

      <Suspense fallback={null}>
        <DetailDrawer isOpen={!!selectedFile} onClose={closeDrawer} title={selectedFile ? (selectedFile.displayName || selectedFile.name) : ""}>
          {selectedFile && (
            <div className="flex flex-col gap-5">
              <div className="flex flex-col gap-1.5">
                {selectedFile.displayName && selectedFile.displayName !== selectedFile.name && (
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="shrink-0 text-xs text-theme-text-muted">Original</span>
                    <span className="truncate text-xs font-mono text-theme-text-muted">{selectedFile.name}</span>
                  </div>
                )}
                <div className="flex items-baseline justify-between gap-3">
                  <span className="shrink-0 text-xs text-theme-text-muted">ID</span>
                  <span className="text-xs font-mono text-theme-text-muted">{selectedFile.id}</span>
                </div>
                <div className="flex items-baseline justify-between gap-3">
                  <span className="shrink-0 text-xs text-theme-text-muted">Size</span>
                  <span className="text-xs text-theme-text">{formatSize(selectedFile.size)}</span>
                </div>
                {selectedFile.sha256 && (
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="shrink-0 text-xs text-theme-text-muted">SHA256</span>
                    <span className="truncate text-xs font-mono text-theme-text-muted">{selectedFile.sha256}</span>
                  </div>
                )}
                {selectedFile.crc32 && (
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="shrink-0 text-xs text-theme-text-muted">CRC32</span>
                    <span className="text-xs font-mono text-theme-text-muted">{selectedFile.crc32}</span>
                  </div>
                )}
                <div className="flex items-center justify-between gap-3">
                  <span className="shrink-0 text-xs text-theme-text-muted">Status</span>
                  <StatusPill status={selectedFile.status} size="sm" />
                </div>
                <div className="flex items-baseline justify-between gap-3">
                  <span className="shrink-0 text-xs text-theme-text-muted">Uploaded</span>
                  <span className="text-xs text-theme-text">{formatDateTime(selectedFile.uploadedAt)}</span>
                </div>
                <div className="flex items-baseline justify-between gap-3">
                  <span className="shrink-0 text-xs text-theme-text-muted">Flash count</span>
                  <span className="text-xs text-theme-text">{selectedFile.flashCount ?? 0}</span>
                </div>
                <div className="flex items-baseline justify-between gap-3">
                  <span className="shrink-0 text-xs text-theme-text-muted">Last flashed</span>
                  <span className="text-xs text-theme-text">{formatDateTime(selectedFile.lastFlashedAt)}</span>
                </div>
                {selectedFile.lastFlashedBy && (
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="shrink-0 text-xs text-theme-text-muted">Last flashed by</span>
                    <span className="text-xs text-theme-text">{selectedFile.lastFlashedBy}</span>
                  </div>
                )}
              </div>

              <div className="border-t border-theme-border" />

              <div className="flex flex-col gap-2">
                <label htmlFor="drawer-notes" className="text-xs font-bold tracking-wider text-theme-text-muted">
                  NOTES
                </label>
                <textarea
                  id="drawer-notes"
                  ref={drawerNotesRef}
                  value={drawerNotes}
                  onChange={(event) => setDrawerNotes(event.target.value)}
                  rows={3}
                  className="w-full resize-none rounded border border-theme-border bg-theme-bg px-3 py-2 text-sm text-theme-text placeholder:text-theme-text-muted placeholder:opacity-40 focus:outline-none focus:ring-1 focus:ring-theme-primary"
                  placeholder="Add notes..."
                />
                <Button variant="secondary" className="self-end px-3 py-1 text-xs font-semibold" onClick={saveDrawerNotes} isLoading={savingNotes}>
                  Save
                </Button>
              </div>

              <div className="border-t border-theme-border" />

              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-3">
                  <p className="text-xs font-bold tracking-wider text-theme-text-muted">FLASH LOG</p>
                  {historyLoading && <span className="text-[11px] text-theme-text-muted">Refreshing...</span>}
                </div>
                {fileHistory.length === 0 ? (
                  <div className="rounded border border-theme-border bg-theme-bg px-3 py-2 text-xs text-theme-text-muted">
                    No flash history for this file yet.
                  </div>
                ) : (
                  fileHistory.map((entry) => (
                    <div key={entry.id} className="flex flex-col gap-2 rounded border border-theme-border bg-theme-bg p-3">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs text-theme-text-muted">
                          <span className="font-mono text-theme-text">{entry.id}</span>
                          <span className="mx-1.5 opacity-50">&middot;</span>
                          {new Date(entry.timestamp).toLocaleString("en-US", {
                            timeZone: "America/Los_Angeles",
                            month: "short",
                            day: "numeric",
                            hour: "numeric",
                            minute: "2-digit",
                          })} PST
                          {entry.operator && <span className="ml-1.5 opacity-70">&middot; {entry.operator}</span>}
                        </span>
                        <StatusPill status={entry.status} size="sm" />
                      </div>
                      {entry.logs ? (
                        <div className="thin-scrollbar max-h-32 overflow-y-auto rounded border border-theme-border bg-theme-panel p-2">
                          {entry.logs.map((line, index) => (
                            <div
                              key={`${entry.id}-${index}`}
                              className="whitespace-pre-wrap text-xs font-mono leading-relaxed text-theme-text-muted"
                            >
                              {line}
                            </div>
                          ))}
                        </div>
                      ) : (
                        <Button
                          variant="secondary"
                          className="self-start px-2.5 py-1 text-[11px] font-semibold"
                          onClick={() => void loadLogs(entry.id)}
                          isLoading={logLoadingId === entry.id}
                        >
                          Load logs
                        </Button>
                      )}
                    </div>
                  ))
                )}
              </div>

              <div className="border-t border-theme-border" />

              <div className="flex items-center gap-3">
                <Button
                  variant="primary"
                  className="flex-1 text-xs font-semibold"
                  onClick={() => void handleLoad(selectedFile)}
                  isLoading={loadingId === selectedFile.id}
                  disabled={loadingId !== null}
                >
                  Load into Flash
                </Button>
                <button
                  onClick={() => handleDownload(selectedFile)}
                  className="flex items-center gap-1.5 rounded border border-theme-border px-3 py-2 text-xs font-medium text-theme-text-muted transition-colors hover:bg-theme-bg hover:text-theme-text"
                  title="Download .hex"
                >
                  <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5M16.5 12L12 16.5m0 0L7.5 12m4.5 4.5V3" />
                  </svg>
                  Download
                </button>
              </div>
            </div>
          )}
        </DetailDrawer>
      </Suspense>
    </div>
  );
}
