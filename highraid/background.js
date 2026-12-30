const LAYER_ID = "highraid";
const CONTROL_NAMESPACE = "highraid";
const CONTROL_TITLE = "HighRaid";
const DEFAULT_PORT = 17320;
const DEFAULT_CSS = `.hr-box {
  position: absolute;
  box-sizing: border-box;
  border: 3px solid var(--hr-color, #34c759);
  border-radius: 6px;
  background: color-mix(in srgb, var(--hr-color, #34c759) 14%, transparent);
  box-shadow:
    0 0 0 1px rgba(0, 0, 0, 0.5),
    0 0 14px color-mix(in srgb, var(--hr-color, #34c759) 55%, transparent);
  pointer-events: none;
}
.hr-box.hr-top {
  border-width: 4px;
  box-shadow:
    0 0 0 1px rgba(0, 0, 0, 0.55),
    0 0 18px color-mix(in srgb, var(--hr-color, #34c759) 75%, transparent);
}
.hr-score {
  position: absolute;
  top: 4px;
  right: 6px;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--hr-color, #34c759);
  color: #ffffff;
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.75);
  font: 700 12px/1.3 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.5);
  pointer-events: none;
}
.hr-score.hr-top-score {
  font-size: 13px;
  padding: 1px 7px;
  box-shadow: 0 0 0 1.5px #ffd60a, 0 2px 6px rgba(0, 0, 0, 0.6);
}
.hr-star {
  position: absolute;
  top: 24px;
  right: 4px;
  font: 700 36px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  color: #ffd60a;
  filter: drop-shadow(0 2px 6px rgba(0, 0, 0, 0.45));
  pointer-events: none;
}`;

const DEFAULT_LOCAL_SETTINGS = {
  enabled: true,
  unifiedControl: false,
  port: DEFAULT_PORT,
  customCss: "",
  bpMode: "prefer",
  congestion: "medium",
  bias: "balanced",
  rules: [],
};

let localSettings = { ...DEFAULT_LOCAL_SETTINGS };
let controlState = {
  isController: false,
  syncedConfig: null,
};
let suppressStorageEcho = false;
let controlHtmlPromise = null;

const settingsReady = chrome.storage.local.get(DEFAULT_LOCAL_SETTINGS).then((stored) => {
  localSettings = {
    ...DEFAULT_LOCAL_SETTINGS,
    ...stored,
    port: Number(stored.port) || DEFAULT_PORT,
  };
});

// tabId -> { port, windowId, active, items, viewport, ruleCounts, totalMatched }
const tabFrames = new Map();

let ws = null;
let wsPort = null;
let wsStatus = "disconnected"; // "disconnected" | "connecting" | "connected"
let reconnectTimer = null;
let reconnectDelay = 1000;
let keepaliveTimer = null;
let lastSentJson = "";

function extractPortableConfig(src) {
  return {
    enabled: src.enabled !== false,
    customCss: typeof src.customCss === "string" ? src.customCss : "",
    bpMode: src.bpMode || "prefer",
    congestion: src.congestion || "medium",
    bias: src.bias || "balanced",
    rules: Array.isArray(src.rules) ? src.rules : [],
  };
}

function activeConfig() {
  return controlState.syncedConfig || extractPortableConfig(localSettings);
}

function effectiveCss() {
  const cfg = activeConfig();
  return cfg.customCss && cfg.customCss.trim() ? cfg.customCss : DEFAULT_CSS;
}

function currentRole() {
  if (!localSettings.unifiedControl || wsStatus !== "connected" || !controlState.syncedConfig) return "local";
  return controlState.isController ? "controller" : "follower";
}

function buildStatusPayload(picked) {
  return {
    status: wsStatus,
    port: localSettings.port,
    matchedCount: picked ? picked.entry.totalMatched : 0,
    assistActive: Boolean(picked),
    ruleCounts: picked ? picked.entry.ruleCounts : {},
    role: currentRole(),
    syncedConfig: controlState.syncedConfig,
  };
}

function broadcastStatus(picked) {
  chrome.runtime
    .sendMessage({ type: "statusUpdate", ...buildStatusPayload(picked) })
    .catch(() => {});
}

function broadcastConfigToTabs(config) {
  for (const entry of tabFrames.values()) {
    try {
      entry.port.postMessage({ type: "configUpdate", config });
    } catch {
      // Ignore stale port.
    }
  }
}

async function loadControlHtml() {
  if (!controlHtmlPromise) {
    controlHtmlPromise = (async () => {
      const [html, css, matcherJs, popupJs] = await Promise.all([
        fetch(chrome.runtime.getURL("popup.html")).then((r) => r.text()),
        fetch(chrome.runtime.getURL("popup.css")).then((r) => r.text()),
        fetch(chrome.runtime.getURL("matcher.js")).then((r) => r.text()),
        fetch(chrome.runtime.getURL("popup.js")).then((r) => r.text()),
      ]);
      const safe = (src) => src.replace(/<\/script/gi, "<\\/script");
      return html
        .replace(/<link\s+rel="stylesheet"\s+href="popup\.css"\s*\/?>/i, `<style>\n${css}\n</style>`)
        .replace(
          /<script\s+src="matcher\.js"><\/script>\s*<script\s+src="popup\.js"><\/script>/i,
          `<script>\n${safe(matcherJs)}\n</script>\n<script>\n${safe(popupJs)}\n</script>`
        );
    })();
  }
  return controlHtmlPromise;
}

function sendRaw(payload) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify(payload));
  return true;
}

function sendRenderOrClear(payload) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  const json = JSON.stringify(payload);
  if (json === lastSentJson) return true;
  lastSentJson = json;
  ws.send(json);
  return true;
}

function sendClear() {
  sendRenderOrClear({ type: "clear", layerId: LAYER_ID });
}

function stopKeepalive() {
  if (keepaliveTimer !== null) {
    clearInterval(keepaliveTimer);
    keepaliveTimer = null;
  }
}

function startKeepalive() {
  stopKeepalive();
  keepaliveTimer = setInterval(() => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "ping", ts: Date.now() }));
    }
  }, 20000);
}

function resetControlState() {
  const hadSync = controlState.syncedConfig !== null;
  controlState = { isController: false, syncedConfig: null };
  if (hadSync) {
    broadcastConfigToTabs(null);
  }
}

function closeSocket() {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  stopKeepalive();
  const prev = ws;
  ws = null;
  wsPort = null;
  wsStatus = "disconnected";
  lastSentJson = "";
  resetControlState();
  if (prev) {
    try {
      prev.close();
    } catch {
      // Ignore close errors.
    }
  }
}

function hasActiveAssistTab() {
  for (const entry of tabFrames.values()) {
    if (entry.active) return true;
  }
  return false;
}

function scheduleReconnect() {
  if (reconnectTimer !== null) return;
  if (!hasActiveAssistTab()) return;
  const delay = reconnectDelay;
  reconnectDelay = Math.min(reconnectDelay * 2, 5000);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectSocket();
  }, delay);
}

async function handleConfigSync(msg) {
  if (msg.namespace !== CONTROL_NAMESPACE || !msg.config || typeof msg.config !== "object") return;
  const normalized = extractPortableConfig(msg.config);
  controlState = {
    isController: Boolean(msg.isController),
    syncedConfig: normalized,
  };

  if (controlState.isController) {
    localSettings = { ...localSettings, ...normalized };
    suppressStorageEcho = true;
    try {
      await chrome.storage.local.set(normalized);
    } finally {
      suppressStorageEcho = false;
    }
  }

  broadcastConfigToTabs(normalized);
  lastSentJson = "";
  await pushActiveOverlay();
}

function connectSocket(force = false) {
  const targetPort = Number(localSettings.port) || DEFAULT_PORT;
  if (!force && ws && wsPort === targetPort && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  closeSocket();
  wsPort = targetPort;
  wsStatus = "connecting";

  let socket;
  try {
    socket = new WebSocket(`ws://127.0.0.1:${targetPort}`);
  } catch {
    wsStatus = "disconnected";
    scheduleReconnect();
    return;
  }

  ws = socket;

  socket.addEventListener("open", async () => {
    if (ws !== socket) return;
    wsStatus = "connected";
    reconnectDelay = 1000;
    lastSentJson = "";
    startKeepalive();

    if (localSettings.unifiedControl) {
      try {
        const html = await loadControlHtml();
        if (ws === socket && socket.readyState === WebSocket.OPEN && localSettings.unifiedControl) {
          sendRaw({
            type: "registerControl",
            namespace: CONTROL_NAMESPACE,
            title: CONTROL_TITLE,
            html,
            config: extractPortableConfig(localSettings),
          });
        }
      } catch {
        // Ignore control bundle errors.
      }
    }

    void pushActiveOverlay();
  });

  socket.addEventListener("message", (event) => {
    if (ws !== socket) return;
    try {
      const msg = JSON.parse(event.data);
      if (msg?.type === "configSync") {
        void handleConfigSync(msg);
      }
    } catch {
      // Ignore malformed server message.
    }
  });

  socket.addEventListener("close", () => {
    if (ws !== socket) return;
    ws = null;
    wsStatus = "disconnected";
    lastSentJson = "";
    stopKeepalive();
    resetControlState();
    void pickActiveEntry().then(broadcastStatus);
    scheduleReconnect();
  });

  socket.addEventListener("error", () => {
    // Error is followed by close.
  });
}

async function pickActiveEntry() {
  if (!activeConfig().enabled) return null;

  const candidates = [];
  for (const [tabId, entry] of tabFrames.entries()) {
    if (!entry.active) continue;
    try {
      const tab = await chrome.tabs.get(tabId);
      if (!tab.active) continue;
      const win = await chrome.windows.get(tab.windowId);
      if (win.state === "minimized") continue;
      candidates.push({ tabId, entry, tab, win });
    } catch {
      tabFrames.delete(tabId);
    }
  }

  if (candidates.length === 0) return null;
  const focused = candidates.find((c) => c.win.focused);
  return focused || candidates[0];
}

function buildNodes(items) {
  return items.map((item) => {
    const isTop = item.rank === 1 || item.rank === 2;
    const node = {
      id: `raid-${item.id}`,
      tag: "div",
      className: isTop ? "hr-box hr-top" : "hr-box",
      attrs: {
        "data-raid-id": String(item.id),
        "data-rule-id": String(item.ruleId || ""),
      },
      style: {
        left: `${item.left}px`,
        top: `${item.top}px`,
        width: `${item.width}px`,
        height: `${item.height}px`,
        "--hr-color": item.color,
      },
    };
    if (item.score !== null && item.score !== undefined) {
      node.attrs["data-score"] = String(item.score);
      if (isTop) node.attrs["data-rank"] = String(item.rank);
      node.children = [
        {
          id: `score-${item.id}`,
          tag: "span",
          className: isTop ? "hr-score hr-top-score" : "hr-score",
          text: String(item.score),
        },
      ];
      if (isTop) {
        node.children.push({
          id: `star-${item.id}`,
          tag: "span",
          className: "hr-star",
          text: "★",
        });
      }
    }
    return node;
  });
}

let pushQueued = false;
let pushing = false;

async function pushActiveOverlay() {
  await settingsReady;
  if (pushing) {
    pushQueued = true;
    return;
  }
  pushing = true;
  try {
    do {
      pushQueued = false;
      const picked = await pickActiveEntry();
      broadcastStatus(picked);
      if (!picked) {
        sendClear();
        continue;
      }

      if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
        connectSocket();
        continue;
      }
      if (ws.readyState !== WebSocket.OPEN) continue;

      const { entry, tab, win } = picked;
      if (!entry.items.length) {
        sendClear();
        continue;
      }

      sendRenderOrClear({
        type: "render",
        layerId: LAYER_ID,
        visible: true,
        target: {
          title: tab.title || "",
          windowRect: {
            left: win.left ?? 0,
            top: win.top ?? 0,
            width: win.width ?? 0,
            height: win.height ?? 0,
          },
          viewport: entry.viewport,
          focused: Boolean(win.focused),
        },
        css: effectiveCss(),
        nodes: buildNodes(entry.items),
      });
    } while (pushQueued);
  } finally {
    pushing = false;
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "highraid-page") return;
  const tabId = port.sender?.tab?.id;
  if (tabId == null) return;

  const entry = {
    port,
    windowId: port.sender?.tab?.windowId ?? null,
    active: false,
    items: [],
    viewport: null,
    ruleCounts: {},
    totalMatched: 0,
  };
  tabFrames.set(tabId, entry);

  if (controlState.syncedConfig) {
    try {
      port.postMessage({ type: "configUpdate", config: controlState.syncedConfig });
    } catch {
      // Ignore stale port.
    }
  }

  port.onMessage.addListener((msg) => {
    if (msg?.type !== "frame") return;
    entry.active = Boolean(msg.active);
    entry.items = Array.isArray(msg.items) ? msg.items : [];
    entry.viewport = msg.viewport || null;
    entry.ruleCounts = msg.ruleCounts && typeof msg.ruleCounts === "object" ? msg.ruleCounts : {};
    entry.totalMatched = Number(msg.totalMatched) || 0;
    void pushActiveOverlay();
  });

  port.onDisconnect.addListener(() => {
    if (tabFrames.get(tabId) === entry) {
      tabFrames.delete(tabId);
      void pushActiveOverlay();
    }
  });
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
  const entry = tabFrames.get(tabId);
  if (entry) {
    try {
      entry.port.postMessage({ type: "resync" });
    } catch {
      // Ignore stale port.
    }
  }
  void pushActiveOverlay();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabFrames.delete(tabId)) {
    void pushActiveOverlay();
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.title || changeInfo.status === "complete") {
    if (tabFrames.has(tabId)) {
      void pushActiveOverlay();
    }
  }
});

chrome.windows.onFocusChanged.addListener(() => {
  void pushActiveOverlay();
});

chrome.windows.onBoundsChanged?.addListener(() => {
  void pushActiveOverlay();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  let reconnectNeeded = false;
  let configChanged = false;
  for (const key of Object.keys(DEFAULT_LOCAL_SETTINGS)) {
    if (!changes[key]) continue;
    if (key === "port") {
      localSettings.port = Number(changes.port.newValue) || DEFAULT_PORT;
      reconnectNeeded = true;
    } else if (key === "unifiedControl") {
      localSettings.unifiedControl = Boolean(changes.unifiedControl.newValue);
      reconnectNeeded = true;
    } else {
      localSettings[key] = changes[key].newValue;
      configChanged = true;
    }
  }

  if (reconnectNeeded) {
    // Reconnecting cleanly registers or unregisters control ownership on OverlayDisplay.
    connectSocket(true);
    return;
  }

  if (configChanged && !suppressStorageEcho) {
    if (localSettings.unifiedControl && ws && ws.readyState === WebSocket.OPEN && controlState.isController) {
      const nextCfg = extractPortableConfig(localSettings);
      controlState.syncedConfig = nextCfg;
      sendRaw({
        type: "updateConfig",
        namespace: CONTROL_NAMESPACE,
        config: nextCfg,
      });
    }
    if (!activeConfig().enabled) {
      sendClear();
    } else {
      lastSentJson = "";
      void pushActiveOverlay();
    }
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "getStatus") {
    settingsReady
      .then(() => {
        if (!ws || ws.readyState === WebSocket.CLOSED) {
          connectSocket();
        }
        return pickActiveEntry();
      })
      .then((picked) => {
        sendResponse(buildStatusPayload(picked));
      });
    return true;
  }

  if (message?.type === "reconnect") {
    settingsReady.then(() => {
      connectSocket(true);
      setTimeout(() => {
        pickActiveEntry().then((picked) => sendResponse(buildStatusPayload(picked)));
      }, 300);
    });
    return true;
  }
});

settingsReady.then(() => {
  connectSocket();
});
