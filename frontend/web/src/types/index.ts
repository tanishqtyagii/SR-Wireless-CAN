export type VcuState = "idle" | "bootloading" | "bootloaded" | "flashing" | "error";
export type FlashStatus = "success" | "failed" | "unknown" | "pending";
export type RunStatus = "starting" | "running" | "success" | "failed" | "stopped";
export type RunMode = "table" | "graph" | "value";

export interface SessionPayload {
  id: string;
  operatorName?: string | null;
  createdAt?: string;
  lastSeenAt?: string;
  clientIp?: string | null;
  userAgent?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface FlashHistoryPreview {
  id: string;
  timestamp: string;
  requestedAt?: string;
  startedAt?: string | null;
  completedAt?: string | null;
  status: FlashStatus;
  operator?: string | null;
  action?: string;
  durationMs?: number | null;
}

export interface HexFile {
  id: string;
  name: string;
  displayName?: string;
  storedName?: string;
  size: number;
  uploadedAt: string;
  uploadedBy?: string | null;
  uploadedBySessionId?: string | null;
  lastFlashedAt?: string;
  lastFlashedBy?: string | null;
  lastFlashSessionId?: string | null;
  lastHistoryId?: string | null;
  lastSuccessAt?: string | null;
  lastFailureAt?: string | null;
  flashCount?: number;
  status: "pending" | "success" | "failed";
  notes?: string | null;
  crc32?: string | null;
  sha256?: string | null;
  metadata?: Record<string, unknown> | null;
  recentFlashes?: FlashHistoryPreview[];
}

export interface LibraryHexFile extends HexFile {
  recentFlashes?: FlashHistoryPreview[];
  recentHistory?: FlashHistoryEntry[];
}

export interface FlashHistoryEntry {
  id: string;
  fileId?: string;
  name: string;
  timestamp: string;
  requestedAt?: string;
  startedAt?: string | null;
  completedAt?: string | null;
  status: FlashStatus;
  action?: string;
  phase?: string | null;
  progressPct?: number | null;
  notes?: string | null;
  error?: string | null;
  durationMs?: number | null;
  operator?: string | null;
  logs?: string[];
}

export interface DbcFile {
  id: string;
  name: string;
  displayName?: string;
  storedName?: string;
  size: number;
  uploadedAt: string;
  uploadedBy?: string | null;
  uploadedBySessionId?: string | null;
  crc32?: string | null;
  sha256?: string | null;
}

export interface DbcChoice {
  raw: number;
  label: string;
}

export interface DbcSignalSummary {
  name: string;
  startBit: number;
  length: number;
  kind: "number" | "toggle" | "enum";
  unit?: string;
  choices?: DbcChoice[];
}

export interface DbcConflictCandidate {
  candidateKey: string;
  files: DbcFile[];
  summary: {
    frameId: number;
    messageName: string;
    length: number;
    transmitter: string;
    signalCount: number;
    signals: DbcSignalSummary[];
  };
  isSelected: boolean;
  isNewest: boolean;
}

export interface DbcConflict {
  key: string;
  kind: "message";
  frameId: number;
  title: string;
  resolved: boolean;
  selectedCandidateKey?: string | null;
  newestCandidateKey?: string | null;
  candidates: DbcConflictCandidate[];
}

export interface DbcMasterStatus {
  ready: boolean;
  status: "empty" | "ready" | "needs_resolution";
  messageCount: number;
  signalCount: number;
  fileCount: number;
  conflictCount: number;
  totalConflictCount?: number;
  updatedAt?: string | null;
  downloadUrl: string;
}

export interface DbcSnapshot {
  type?: string;
  serverTime?: string;
  files: DbcFile[];
  master: DbcMasterStatus;
  conflicts: DbcConflict[];
}

export interface DbcSignalCatalogEntry {
  signalKey: string;
  frameId: number;
  messageName: string;
  signalName: string;
  displayName: string;
  kind: "number" | "toggle" | "enum";
  unit?: string;
  minimum?: number | null;
  maximum?: number | null;
  byteOrder: "little_endian" | "big_endian";
  isSigned: boolean;
  length: number;
  startBit: number;
  choices: DbcChoice[];
  comment?: string | null;
}

export interface RunSeries {
  t: number[];
  v: Array<number | string | null>;
  d: Array<string | number | null>;
}

export interface RunMonitorConfig {
  operator?: "=" | "==" | "!=" | "<" | "<=" | ">" | ">=";
  target?: number;
  targetRaw?: number;
}

export interface RunMonitorRequest {
  signalKey: string;
  displayName: string;
  mode: RunMode;
  config: RunMonitorConfig;
}

export interface RunMonitorDetail {
  id?: string;
  signalKey: string;
  frameId: number;
  messageName: string;
  signalName: string;
  displayName: string;
  mode: RunMode;
  config: RunMonitorConfig;
  kind?: "number" | "toggle" | "enum";
  unit?: string;
  choices?: DbcChoice[];
  series?: RunSeries | null;
  matched?: boolean | null;
  matchedAt?: number | null;
  lastValue?: number | string | null;
  lastDisplay?: string | number | null;
  stats?: Record<string, unknown> | null;
}

export interface RunSummary {
  id: string;
  name: string;
  status: RunStatus;
  operator?: string | null;
  sessionId?: string | null;
  startedAt: string;
  endedAt?: string | null;
  durationMs?: number | null;
  error?: string | null;
  config?: {
    monitors?: RunMonitorRequest[];
  } | null;
  summary?: {
    monitorCount?: number;
    matchedCount?: number;
    sampleCount?: number;
  } | null;
  metadata?: Record<string, unknown> | null;
}

export interface RunDetail extends RunSummary {
  monitors: RunMonitorDetail[];
  logs?: string[];
}

export interface RunsSnapshot {
  type?: string;
  serverTime?: string;
  activeRun: RunDetail | null;
  runs: RunSummary[];
  masterReady: boolean;
}

export interface AppBootstrap {
  type?: string;
  session?: SessionPayload | null;
  flash?: {
    state: {
      state: VcuState;
      powerCycle?: boolean;
      imdWaiting?: boolean;
      phase?: string | null;
      progressPct?: number | null;
      activeHistoryId?: string | null;
    };
    history: FlashHistoryEntry[];
    files: HexFile[];
    activeEntry?: FlashHistoryEntry | null;
    activeLogs?: { logs: string[]; status?: string | null };
  };
  dbc?: DbcSnapshot;
  runs?: RunsSnapshot;
}
