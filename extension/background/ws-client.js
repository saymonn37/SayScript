/* Resilient WebSocket client to the PHP server (auto-reconnect + keepalive).
 * Mirrors the server's script set into chrome.storage + re-registers on change.
 * Bursts of script_changed (e.g. importing hundreds) are debounced into one
 * persist + re-registration to avoid O(n²) churn. */

import { state, persistScripts } from './store.js';
import { syncRegistrations } from './registration.js';
import { updateBadge } from './badge.js';

const DEFAULT_PORT = 8165;
let WS_URL = `ws://localhost:${DEFAULT_PORT}`;
let connectPending = false;

/** The installer writes server-config.json ({"port": N}) — used when the default
 *  port was taken. Missing/invalid file → default port. Re-read on every attempt
 *  so a port change is picked up without reloading the extension. */
async function loadServerUrl() {
  try {
    const res = await fetch(chrome.runtime.getURL('server-config.json'), { cache: 'no-store' });
    if (res.ok) {
      const port = Number((await res.json()).port);
      if (Number.isInteger(port) && port > 0 && port < 65536) return `ws://localhost:${port}`;
    }
  } catch { /* no config → default */ }
  return `ws://localhost:${DEFAULT_PORT}`;
}

let socket = null;
let reqSeq = 0;
const pending = new Map();      // req id -> { resolve, reject, timer }
let reconnectTimer = null;
let reconnectDelay = 1000;       // backoff, capped
let keepAliveTimer = null;
let changeDebounce = null;

export function connect() {
  clearTimeout(reconnectTimer);
  if (connectPending) return;
  connectPending = true;
  loadServerUrl().then((url) => { WS_URL = url; }).finally(() => {
    connectPending = false;
    doConnect();
  });
}

function doConnect() {

  // Never open a second socket if one is already live or handshaking.
  if (socket && (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN)) {
    return;
  }

  let ws;
  try {
    ws = new WebSocket(WS_URL);
  } catch (e) {
    scheduleReconnect();
    return;
  }
  socket = ws;

  // Reference `ws` (not the module-level `socket`) inside handlers so a later
  // connect() can't make this handler act on a different socket.
  ws.addEventListener('open', () => {
    if (socket !== ws) { try { ws.close(); } catch {} return; } // superseded
    console.log('[SayScript] connected to', WS_URL);
    state.connected = true;
    reconnectDelay = 1000;
    ws.send(JSON.stringify({ action: 'fetch_all_scripts' }));
    startKeepAlive();
    updateBadge();
  });

  ws.addEventListener('message', (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    handleServerMessage(msg);
  });

  ws.addEventListener('close', () => {
    if (socket !== ws) return; // a newer socket already took over
    state.connected = false;
    rejectAllPending('Lost the connection to the SayScript server');
    stopKeepAlive();
    updateBadge();
    scheduleReconnect();
  });

  ws.addEventListener('error', () => {
    try { ws.close(); } catch { /* ignore */ }
  });
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 1.6, 15000);
}

function startKeepAlive() {
  stopKeepAlive();
  // Traffic keeps both the socket and the MV3 service worker alive.
  keepAliveTimer = setInterval(() => {
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ action: 'ping' }));
    }
  }, 20000);
}

function stopKeepAlive() {
  if (keepAliveTimer) { clearInterval(keepAliveTimer); keepAliveTimer = null; }
}

// Coalesce bursts of script changes (e.g. importing 271 scripts → 271
// script_changed events) into a SINGLE persist + re-registration.
function scheduleApplyChanges(delayMs) {
  clearTimeout(changeDebounce);
  changeDebounce = setTimeout(() => {
    changeDebounce = null;
    persistScripts().catch(() => {});
    syncRegistrations();
  }, delayMs);
}

/** Send an action to the server and resolve with its direct reply (matched by
 *  a `req` id the server echoes back). `error` / `*_failed` replies reject. */
export function request(payload, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      reject(new Error('Not connected to the SayScript server'));
      return;
    }
    const req = 'bg' + (++reqSeq);
    const timer = setTimeout(() => {
      pending.delete(req);
      reject(new Error('The SayScript server did not answer in time'));
    }, timeoutMs);
    pending.set(req, { resolve, reject, timer });
    socket.send(JSON.stringify({ ...payload, req }));
  });
}

/** Resolve once the socket is open (e.g. right after the worker woke up). */
export async function waitForConnection(timeoutMs = 8000) {
  const until = Date.now() + timeoutMs;
  connect();
  while (!state.connected) {
    if (Date.now() > until) throw new Error('The SayScript server is not running');
    await new Promise((r) => setTimeout(r, 200));
  }
}

function rejectAllPending(message) {
  for (const [req, p] of pending) {
    clearTimeout(p.timer);
    p.reject(new Error(message));
    pending.delete(req);
  }
}

function settlePending(msg) {
  const p = msg.req != null && pending.get(msg.req);
  if (!p) return;
  pending.delete(msg.req);
  clearTimeout(p.timer);
  if (msg.type === 'error' || /_failed$/.test(msg.type)) p.reject(new Error(msg.message || 'Server error'));
  else p.resolve(msg);
}

function handleServerMessage(msg) {
  settlePending(msg);
  switch (msg.type) {
    case 'all_scripts':
      state.scripts.clear();
      for (const s of msg.scripts) state.scripts.set(s.filename, s);
      // Initial load: apply promptly, but still debounced so a reconnect storm
      // doesn't double-register.
      scheduleApplyChanges(150);
      break;

    case 'script_changed':
      state.scripts.set(msg.script.filename, msg.script);
      scheduleApplyChanges(500);
      break;

    case 'script_deleted':
      state.scripts.delete(msg.filename);
      scheduleApplyChanges(500);
      break;

    case 'update_ack':
      // Our own write (e.g. a script update) — the server does not echo it
      // back as script_changed, so apply it here.
      if (msg.script) {
        state.scripts.set(msg.script.filename, msg.script);
        scheduleApplyChanges(300);
      }
      break;

    case 'pong':
    case 'delete_ack':
      break;
  }
}
