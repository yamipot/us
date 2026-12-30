(() => {
  const M = globalThis.HighRaidMatcher;
  if (!M) return;

  let localSettings = { ...M.DEFAULT_SETTINGS };
  let remoteConfig = null;
  let port = null;
  let reconnectTimer = null;
  let rafId = 0;
  let observer = null;
  let tickTimer = null;
  let lastPayloadKey = "";

  function activeSettings() {
    return remoteConfig ? { ...localSettings, ...remoteConfig } : localSettings;
  }

  function isAssistPage() {
    const hash = location.hash.split("?")[0].replace(/\/+$/, "");
    if (hash === "#quest/assist/unclaimed" || hash.startsWith("#quest/assist/unclaimed/")) {
      return false;
    }
    return hash === "#quest/assist" || hash.startsWith("#quest/assist/");
  }

  function hasBlockingPopup() {
    return Boolean(document.querySelector(".pop-usual.pop-show, .pop-start-assist.pop-show"));
  }

  function readRaidCard(el, index) {
    const name = (el.dataset.chapterName || el.querySelector(".txt-raid-name")?.textContent || "").trim();
    const gauge = el.querySelector(".prt-raid-gauge-inner");
    const hpPercent = M.parseHpPercent(gauge?.style?.width || "");
    const playersInfo = M.parsePlayers(el.querySelector(".prt-flees-in")?.textContent || "");
    const remainingSec = M.parseRaidRemainingTime(el.querySelector(".prt-remaining-time")?.textContent || "");
    const apEl = el.querySelector(".prt-use-ap");
    let bpReduced = false;
    if (apEl) {
      if (apEl.classList.contains("decreased")) {
        bpReduced = true;
      } else if (apEl.dataset.ap !== undefined && apEl.dataset.apMax !== undefined) {
        bpReduced = Number(apEl.dataset.ap) < Number(apEl.dataset.apMax);
      }
    }
    const id = el.dataset.raidId || `${el.dataset.questId || "raid"}-${index}`;
    return {
      id,
      name,
      hpPercent,
      players: playersInfo ? playersInfo.current : null,
      maxPlayers: playersInfo ? playersInfo.max : null,
      remainingSec,
      bpReduced,
    };
  }

  function roundHalf(value) {
    return Math.round(value * 2) / 2;
  }

  function collectSnapshot() {
    const settings = activeSettings();
    if (!settings.enabled || !isAssistPage() || document.hidden || hasBlockingPopup()) {
      return { active: false, items: [], viewport: null, ruleCounts: {}, totalMatched: 0 };
    }

    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const dpr = window.devicePixelRatio || 1;
    const items = [];
    const ruleCounts = {};
    let totalMatched = 0;

    const cards = document.querySelectorAll(".btn-multi-raid");
    const entries = [];
    for (let i = 0; i < cards.length; i++) {
      const el = cards[i];
      if (el.closest('[id*="unclaimed"], [class*="unclaimed"]')) continue;
      if (!el.querySelector(".prt-raid-gauge-inner")) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      entries.push({ rect, raid: readRaidCard(el, i) });
    }

    const baseByBoss = M.buildBossDurationMap(entries.map((e) => e.raid));
    const scoredEntries = [];
    for (const { rect, raid } of entries) {
      const rule = M.findFirstMatchingRule(raid.name, settings.rules);
      if (!rule) continue;
      const scored = M.scoreRaid(raid, rule, baseByBoss, {
        bpMode: settings.bpMode,
        congestion: settings.congestion,
        bias: settings.bias,
      });
      if (!scored) continue;

      totalMatched++;
      if (rule.id) {
        ruleCounts[rule.id] = (ruleCounts[rule.id] || 0) + 1;
      }
      scoredEntries.push({
        rect,
        raid,
        ruleId: rule.id || "",
        score: scored.score,
        color: scored.color,
      });
    }

    const ranked = M.assignTopRanks(scoredEntries, 2);
    for (const { rect, raid, ruleId, score, color, rank } of ranked) {
      if (rect.bottom <= 0 || rect.top >= vh || rect.right <= 0 || rect.left >= vw) continue;

      items.push({
        id: raid.id,
        ruleId,
        color,
        score,
        rank,
        left: roundHalf(rect.left),
        top: roundHalf(rect.top),
        width: roundHalf(rect.width),
        height: roundHalf(rect.height),
      });
    }

    return {
      active: true,
      items,
      viewport: { width: vw, height: vh, dpr },
      ruleCounts,
      totalMatched,
    };
  }

  function ensurePort() {
    if (port) return port;
    try {
      const next = chrome.runtime.connect({ name: "highraid-page" });
      next.onDisconnect.addListener(() => {
        if (port === next) port = null;
        remoteConfig = null;
        lastPayloadKey = "";
        if (isAssistPage() && !document.hidden) {
          scheduleReconnect();
        }
      });
      next.onMessage.addListener((msg) => {
        if (msg?.type === "resync") {
          lastPayloadKey = "";
          scheduleSync();
        } else if (msg?.type === "configUpdate") {
          remoteConfig = msg.config || null;
          lastPayloadKey = "";
          updateWatchers();
        }
      });
      port = next;
    } catch {
      port = null;
    }
    return port;
  }

  function scheduleReconnect() {
    if (reconnectTimer !== null) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (isAssistPage() && !document.hidden) {
        ensurePort();
        lastPayloadKey = "";
        scheduleSync();
      }
    }, 1000);
  }

  function sendSnapshot() {
    const snap = collectSnapshot();
    const key = JSON.stringify(snap);
    if (key === lastPayloadKey) return;
    lastPayloadKey = key;

    const p = ensurePort();
    if (!p) return;
    try {
      p.postMessage({ type: "frame", ...snap });
    } catch {
      port = null;
      lastPayloadKey = "";
    }
  }

  function scheduleSync() {
    if (rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      sendSnapshot();
    });
  }

  function updateWatchers() {
    const settings = activeSettings();
    const shouldWatch = settings.enabled && isAssistPage() && !document.hidden;
    if (shouldWatch) {
      if (!observer && document.body) {
        observer = new MutationObserver(scheduleSync);
        observer.observe(document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ["class", "style"],
        });
      }
      if (tickTimer === null) {
        tickTimer = setInterval(scheduleSync, 500);
      }
    } else {
      if (observer) {
        observer.disconnect();
        observer = null;
      }
      if (tickTimer !== null) {
        clearInterval(tickTimer);
        tickTimer = null;
      }
    }
    scheduleSync();
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    let changed = false;
    for (const key of ["enabled", "bpMode", "congestion", "bias", "rules"]) {
      if (changes[key]) {
        localSettings[key] = changes[key].newValue;
        changed = true;
      }
    }
    if (changed && !remoteConfig) {
      lastPayloadKey = "";
      updateWatchers();
    }
  });

  window.addEventListener("scroll", scheduleSync, { passive: true, capture: true });
  window.addEventListener("resize", scheduleSync, { passive: true });
  window.visualViewport?.addEventListener("scroll", scheduleSync, { passive: true });
  window.visualViewport?.addEventListener("resize", scheduleSync, { passive: true });
  window.addEventListener("hashchange", () => {
    lastPayloadKey = "";
    updateWatchers();
  });
  document.addEventListener("visibilitychange", () => {
    lastPayloadKey = "";
    updateWatchers();
  });
  window.addEventListener("pagehide", () => {
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    if (tickTimer !== null) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    if (port) {
      try {
        port.postMessage({ type: "frame", active: false, items: [], viewport: null, ruleCounts: {}, totalMatched: 0 });
      } catch {
        // Ignore disconnect errors on unload.
      }
    }
  });

  chrome.storage.local.get(M.DEFAULT_SETTINGS).then((stored) => {
    localSettings = { ...M.DEFAULT_SETTINGS, ...stored };
    ensurePort();
    updateWatchers();
  });
})();
