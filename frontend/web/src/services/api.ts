import {
  AppBootstrap,
  DbcSignalCatalogEntry,
  DbcSnapshot,
  FlashHistoryEntry,
  HexFile,
  LibraryHexFile,
  RunDetail,
  RunMonitorRequest,
  RunsSnapshot,
  RunSummary,
  SessionPayload,
  VcuState,
} from "../types";

const BASE = "/api";
export const OPERATOR_STORAGE_KEY = "sr_operator_name";

function currentOperatorName(): string | null {
  try {
    return localStorage.getItem(OPERATOR_STORAGE_KEY);
  } catch {
    return null;
  }
}

function buildHeaders(init?: HeadersInit, options: { includeJson?: boolean } = {}): Headers {
  const headers = new Headers(init ?? {});
  const operator = currentOperatorName();
  if (operator && !headers.has("x-operator-name")) {
    headers.set("x-operator-name", operator);
  }
  if (options.includeJson && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  return headers;
}

async function apiFetch<T>(path: string, options: RequestInit = {}): Promise<T> {
  const isFormData = options.body instanceof FormData;
  const res = await fetch(`${BASE}${path}`, {
    credentials: "same-origin",
    ...options,
    headers: isFormData ? buildHeaders(options.headers) : buildHeaders(options.headers, { includeJson: !!options.body && !(options.headers instanceof Headers && options.headers.has("Content-Type")) }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error((body as { error?: string }).error ?? (body as { detail?: string }).detail ?? `HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

export const getOperatorName = () => currentOperatorName() ?? "";

export const setOperatorName = async (name: string): Promise<SessionPayload | null> => {
  const trimmed = name.trim();
  localStorage.setItem(OPERATOR_STORAGE_KEY, trimmed);
  const payload = await apiFetch<{ session?: SessionPayload | null }>("/session", {
    method: "POST",
    body: JSON.stringify({ operatorName: trimmed }),
  });
  return payload.session ?? null;
};

export const clearOperatorName = () => {
  localStorage.removeItem(OPERATOR_STORAGE_KEY);
};

export const fetchBootstrap = (): Promise<AppBootstrap> => apiFetch("/bootstrap");

interface FetchFlashHistoryOptions {
  fileId?: string;
  includeLogs?: boolean;
  limit?: number;
}

export const fetchFlashHistory = (options: FetchFlashHistoryOptions = {}): Promise<FlashHistoryEntry[]> => {
  const params = new URLSearchParams();
  if (options.fileId) params.set("fileId", options.fileId);
  if (options.includeLogs) params.set("includeLogs", "1");
  if (options.limit) params.set("limit", String(options.limit));
  const query = params.toString();
  return apiFetch(`/flash-history${query ? `?${query}` : ""}`);
};

export const fetchVcuState = (): Promise<{ state: VcuState; powerCycle?: boolean; imdWaiting?: boolean }> =>
  apiFetch("/vcu-state");

export const confirmImd = (): Promise<{ ok: boolean }> => apiFetch("/imd-confirm", { method: "POST" });

export const bootloadOnly = () => apiFetch("/bootload", { method: "POST" });

export const bootAndFlash = (formData: FormData) => apiFetch("/boot-and-flash", { method: "POST", body: formData });

export const flashOnly = (formData: FormData) => apiFetch("/flash-only", { method: "POST", body: formData });

export const fetchFlashLogs = (entryId: string, options: { afterLineNo?: number } = {}): Promise<{ logs: string[]; lines?: Array<{ lineNo: number; line: string }>; status: string }> => {
  const params = new URLSearchParams();
  if (options.afterLineNo !== undefined) params.set("afterLineNo", String(options.afterLineNo));
  const query = params.toString();
  return apiFetch(`/flash-history/${entryId}/logs${query ? `?${query}` : ""}`);
};

export const updateFlashHistoryNotes = (entryId: string, notes: string) =>
  apiFetch(`/flash-history/${entryId}/notes`, {
    method: "PATCH",
    body: JSON.stringify({ notes }),
  });

export const getStoredHexFile = async (fileId: string): Promise<File> => {
  const res = await fetch(`${BASE}/hex-files/${fileId}/content`, {
    credentials: "same-origin",
    headers: buildHeaders(),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const blob = await res.blob();
  const disposition = res.headers.get("Content-Disposition") ?? "";
  const name = disposition.match(/filename="?([^"]+)"?/)?.[1] ?? `${fileId}.hex`;
  return new File([blob], name);
};

export const fetchHexFiles = (): Promise<HexFile[]> => apiFetch("/hex-files");

export const fetchHexLibrary = (): Promise<LibraryHexFile[]> => apiFetch("/hex-files/library");

export const updateHexFileNotes = (fileId: string, notes: string): Promise<HexFile> =>
  apiFetch(`/hex-files/${fileId}/notes`, {
    method: "PATCH",
    body: JSON.stringify({ notes }),
  });

export const pruneOrphanedRecords = (): Promise<{ removedFiles: number; removedHistory: number }> =>
  apiFetch("/prune", { method: "POST" });

export const clearAllData = (): Promise<void> => apiFetch("/clear-all", { method: "DELETE" });

export const fetchDbcBootstrap = (): Promise<DbcSnapshot> => apiFetch("/dbc/bootstrap");

export const fetchDbcCatalog = (): Promise<DbcSignalCatalogEntry[]> => apiFetch("/dbc/catalog");

export const uploadDbcFiles = async (files: File[]): Promise<{ items: unknown[]; errors: Array<{ file?: string; error: string }>; snapshot: DbcSnapshot }> => {
  const formData = new FormData();
  files.forEach((file) => formData.append("files", file));
  const operator = currentOperatorName();
  if (operator) formData.append("operator", operator);
  return apiFetch("/dbc/upload", { method: "POST", body: formData });
};

export const deleteDbcFile = (fileId: string): Promise<{ ok: boolean; snapshot: DbcSnapshot }> =>
  apiFetch(`/dbc/files/${fileId}`, { method: "DELETE" });

export const resolveDbcConflict = (conflictKey: string, candidateKey: string): Promise<DbcSnapshot> =>
  apiFetch(`/dbc/conflicts/${encodeURIComponent(conflictKey)}/resolve`, {
    method: "POST",
    body: JSON.stringify({ candidateKey }),
  });

export const masterDbcDownloadUrl = () => `${BASE}/dbc/master/download`;

export const fetchRunsBootstrap = (): Promise<RunsSnapshot> => apiFetch("/runs/bootstrap");

export const fetchRuns = (): Promise<RunSummary[]> => apiFetch("/runs");

export const fetchRunDetail = (runId: string): Promise<RunDetail> => apiFetch(`/runs/${runId}`);

export const fetchRunLogs = (runId: string, options: { afterLineNo?: number } = {}): Promise<{ logs: string[]; lines?: Array<{ lineNo: number; line: string }>; status: string }> => {
  const params = new URLSearchParams();
  if (options.afterLineNo !== undefined) params.set("afterLineNo", String(options.afterLineNo));
  const query = params.toString();
  return apiFetch(`/runs/${runId}/logs${query ? `?${query}` : ""}`);
};

export const startRun = (name: string, monitors: RunMonitorRequest[]) =>
  apiFetch<{ ok: boolean; runId: string; run: RunSummary }>("/runs/start", {
    method: "POST",
    body: JSON.stringify({ name, monitors }),
  });

export const stopRun = (runId: string) => apiFetch<{ ok: boolean; run: RunDetail }>(`/runs/${runId}/stop`, { method: "POST" });
