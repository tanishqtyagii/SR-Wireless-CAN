import { getOperatorName } from "./api";
import { VcuState } from "../types";

type MessageListener = (payload: unknown) => void;
type StateListener = (state: VcuState) => void;

let socket: WebSocket | null = null;
let reconnectTimer: number | null = null;
let reconnectAttempt = 0;
let manuallyClosed = false;
let heartbeatTimer: number | null = null;
const queuedFrames: string[] = [];

const HEARTBEAT_INTERVAL_MS = 20000;

const messageListeners = new Set<MessageListener>();
const stateListeners = new Set<StateListener>();

function websocketUrl(): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}/api/ws`;
}

function extractFlashState(payload: unknown): VcuState | null {
  if (!payload || typeof payload !== "object") return null;
  const message = payload as {
    state?: { state?: VcuState };
    flash?: { state?: { state?: VcuState } };
  };
  return message.state?.state ?? message.flash?.state?.state ?? null;
}

function notifyState(payload: unknown) {
  const next = extractFlashState(payload);
  if (!next) return;
  stateListeners.forEach((listener) => listener(next));
}

function dispatch(payload: unknown) {
  notifyState(payload);
  messageListeners.forEach((listener) => listener(payload));
}

function flushQueue() {
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  while (queuedFrames.length > 0) {
    const frame = queuedFrames.shift();
    if (!frame) break;
    socket.send(frame);
  }
}

function stopHeartbeat() {
  if (heartbeatTimer !== null) {
    window.clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function startHeartbeat() {
  stopHeartbeat();
  heartbeatTimer = window.setInterval(() => {
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify({ type: "ping" }));
  }, HEARTBEAT_INTERVAL_MS);
}

function scheduleReconnect() {
  if (manuallyClosed) return;
  const delay = Math.min(8000, 500 * 2 ** reconnectAttempt);
  reconnectAttempt += 1;
  if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
  reconnectTimer = window.setTimeout(() => openSocket(), delay);
}

function openSocket() {
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
    return;
  }

  manuallyClosed = false;
  socket = new WebSocket(websocketUrl());

  socket.addEventListener("open", () => {
    reconnectAttempt = 0;
    startHeartbeat();
    const operator = getOperatorName();
    if (operator) {
      socket?.send(JSON.stringify({ type: "session.update", operatorName: operator }));
    }
    socket?.send(JSON.stringify({ type: "app.bootstrap" }));
    flushQueue();
  });

  socket.addEventListener("message", (event) => {
    try {
      dispatch(JSON.parse(event.data));
    } catch {
      // Ignore malformed frames.
    }
  });

  socket.addEventListener("close", () => {
    stopHeartbeat();
    socket = null;
    scheduleReconnect();
  });

  socket.addEventListener("error", () => {
    try {
      socket?.close();
    } catch {
      // Ignore shutdown errors.
    }
  });
}

function closeIfUnused() {
  if (messageListeners.size > 0 || stateListeners.size > 0) return;
  if (!socket) return;
  manuallyClosed = true;
  stopHeartbeat();
  if (reconnectTimer !== null) {
    window.clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  try {
    socket.close();
  } catch {
    // Ignore close races.
  }
  socket = null;
}

export function ensureWebsocket(): void {
  openSocket();
}

export function sendWebsocket(payload: unknown): void {
  const frame = JSON.stringify(payload);
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    queuedFrames.push(frame);
    openSocket();
    return;
  }
  socket.send(frame);
}

export function subscribeToMessages(listener: MessageListener): () => void {
  messageListeners.add(listener);
  openSocket();
  return () => {
    messageListeners.delete(listener);
    closeIfUnused();
  };
}

export function subscribeToBroadcast(listener: StateListener): () => void {
  stateListeners.add(listener);
  openSocket();
  return () => {
    stateListeners.delete(listener);
    closeIfUnused();
  };
}
