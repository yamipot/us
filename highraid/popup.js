(() => {
  const M = globalThis.HighRaidMatcher;

  const els = {
    statusPill: document.getElementById("status-pill"),
    statusText: document.getElementById("status-text"),
    globalEnabled: document.getElementById("global-enabled"),
    addRuleBtn: document.getElementById("add-rule-btn"),
    editJsonBtn: document.getElementById("edit-json-btn"),
    rulesList: document.getElementById("rules-list"),
    emptyState: document.getElementById("empty-state"),
    ruleForm: document.getElementById("rule-form"),
    formHeading: document.getElementById("form-heading"),
    cancelRuleBtn: document.getElementById("cancel-rule-btn"),
    fName: document.getElementById("f-name"),
    fBoss: document.getElementById("f-boss"),
    fHpMin: document.getElementById("f-hp-min"),
    fHpMax: document.getElementById("f-hp-max"),
    fPlayersMin: document.getElementById("f-players-min"),
    fPlayersMax: document.getElementById("f-players-max"),
    fTimeMin: document.getElementById("f-time-min"),
    fTimeMax: document.getElementById("f-time-max"),
    fBpReduced: document.getElementById("f-bp-reduced"),
    fColor: document.getElementById("f-color"),
    swatches: document.getElementById("color-swatches"),
    jsonPanel: document.getElementById("json-panel"),
    jsonInput: document.getElementById("json-input"),
    jsonError: document.getElementById("json-error"),
    copyJsonBtn: document.getElementById("copy-json-btn"),
    cancelJsonBtn: document.getElementById("cancel-json-btn"),
    saveJsonBtn: document.getElementById("save-json-btn"),
    sPort: document.getElementById("s-port"),
    savePortBtn: document.getElementById("save-port-btn"),
    sCss: document.getElementById("s-css"),
    saveCssBtn: document.getElementById("save-css-btn"),
    resetCssBtn: document.getElementById("reset-css-btn"),
  };

  let state = { ...M.DEFAULT_SETTINGS };
  let editingRuleId = null;
  let liveCounts = {};

  function formatRange(label, min, max, unit = "") {
    if (min == null && max == null) return null;
    if (min != null && max != null) return `${label} ${min}–${max}${unit}`;
    if (min != null) return `${label} ≥${min}${unit}`;
    return `${label} ≤${max}${unit}`;
  }

  function buildRuleTags(rule) {
    const tags = [];
    if (rule.boss && rule.boss.trim()) tags.push(`Boss: ${rule.boss.trim()}`);
    const hp = formatRange("HP", rule.hpMin, rule.hpMax, "%");
    if (hp) tags.push(hp);
    const players = formatRange("Players", rule.playersMin, rule.playersMax);
    if (players) tags.push(players);

    const tMin = rule.timeMinSec != null ? M.formatSecondsForInput(rule.timeMinSec) : null;
    const tMax = rule.timeMaxSec != null ? M.formatSecondsForInput(rule.timeMaxSec) : null;
    const timeUnit = (tMin && !tMin.includes(":")) || (tMax && !tMax.includes(":")) ? "m" : "";
    const time = formatRange("Time", tMin, tMax, timeUnit);
    if (time) tags.push(time);

    if (rule.bpReducedOnly) tags.push("BP-");
    if (!tags.length) tags.push("Any");
    return tags;
  }

  function ruleDisplayName(rule, index) {
    if (rule.name && rule.name.trim()) return rule.name.trim();
    if (rule.boss && rule.boss.trim()) return rule.boss.trim();
    return `Rule ${index + 1}`;
  }

  function saveState(patch) {
    state = { ...state, ...patch };
    return chrome.storage.local.set(patch);
  }

  function syncSettingsInputs() {
    els.globalEnabled.checked = state.enabled !== false;
    els.sPort.value = String(state.port || M.DEFAULT_PORT);
    els.sCss.value = state.customCss || M.DEFAULT_CSS;
  }

  function renderRules() {
    els.rulesList.replaceChildren();
    const rules = Array.isArray(state.rules) ? state.rules : [];
    els.emptyState.hidden = rules.length > 0;

    rules.forEach((rule, index) => {
      const item = document.createElement("div");
      item.className = `rule-item${rule.enabled === false ? " disabled" : ""}`;

      const main = document.createElement("div");
      main.className = "rule-main";

      const header = document.createElement("div");
      header.className = "rule-header";

      const dot = document.createElement("span");
      dot.className = "color-dot";
      dot.style.background = rule.color || M.DEFAULT_COLOR;

      const name = document.createElement("span");
      name.className = "rule-name";
      name.textContent = ruleDisplayName(rule, index);

      const count = Number(liveCounts[rule.id]) || 0;
      const badge = document.createElement("span");
      badge.className = `match-badge${count > 0 ? " has-matches" : ""}`;
      badge.dataset.ruleCount = rule.id;
      badge.textContent = String(count);

      header.append(dot, name, badge);

      const tagsWrap = document.createElement("div");
      tagsWrap.className = "rule-tags";
      for (const text of buildRuleTags(rule)) {
        const tag = document.createElement("span");
        tag.className = "tag";
        tag.textContent = text;
        tagsWrap.appendChild(tag);
      }

      main.append(header, tagsWrap);

      const actions = document.createElement("div");
      actions.className = "rule-actions";

      const toggleLabel = document.createElement("label");
      toggleLabel.className = "switch small";
      toggleLabel.title = "Enable / Disable rule";
      const toggleInput = document.createElement("input");
      toggleInput.type = "checkbox";
      toggleInput.checked = rule.enabled !== false;
      toggleInput.addEventListener("change", () => {
        const next = rules.map((r) => (r.id === rule.id ? { ...r, enabled: toggleInput.checked } : r));
        void saveState({ rules: next }).then(renderRules);
      });
      const slider = document.createElement("span");
      slider.className = "slider";
      toggleLabel.append(toggleInput, slider);

      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "icon-btn";
      editBtn.title = "Edit";
      editBtn.textContent = "✎";
      editBtn.addEventListener("click", () => openForm(rule));

      const upBtn = document.createElement("button");
      upBtn.type = "button";
      upBtn.className = "icon-btn";
      upBtn.title = "Move up";
      upBtn.textContent = "↑";
      upBtn.disabled = index === 0;
      upBtn.addEventListener("click", () => {
        if (index === 0) return;
        const next = [...rules];
        [next[index - 1], next[index]] = [next[index], next[index - 1]];
        void saveState({ rules: next }).then(renderRules);
      });

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "icon-btn danger";
      delBtn.title = "Delete";
      delBtn.textContent = "×";
      delBtn.addEventListener("click", () => {
        const next = rules.filter((r) => r.id !== rule.id);
        if (editingRuleId === rule.id) closeForm();
        void saveState({ rules: next }).then(renderRules);
      });

      actions.append(toggleLabel, upBtn, editBtn, delBtn);
      item.append(main, actions);
      els.rulesList.appendChild(item);
    });
  }

  function openForm(rule = null) {
    closeJsonPanel();
    editingRuleId = rule ? rule.id : null;
    els.formHeading.textContent = rule ? "Edit Rule" : "New Rule";
    els.fName.value = rule?.name ?? "";
    els.fBoss.value = rule?.boss ?? "";
    els.fHpMin.value = rule?.hpMin ?? "";
    els.fHpMax.value = rule?.hpMax ?? "";
    els.fPlayersMin.value = rule?.playersMin ?? "";
    els.fPlayersMax.value = rule?.playersMax ?? "";
    els.fTimeMin.value = rule?.timeMinSec != null ? M.formatSecondsForInput(rule.timeMinSec) : "";
    els.fTimeMax.value = rule?.timeMaxSec != null ? M.formatSecondsForInput(rule.timeMaxSec) : "";
    els.fBpReduced.checked = Boolean(rule?.bpReducedOnly);
    els.fColor.value = rule?.color || M.DEFAULT_COLOR;
    els.ruleForm.hidden = false;
    els.fName.focus();
  }

  function closeForm() {
    editingRuleId = null;
    els.ruleForm.hidden = true;
  }

  function openJsonPanel() {
    closeForm();
    els.jsonInput.value = M.serializeConfigJson(state);
    els.jsonError.textContent = "";
    els.jsonError.hidden = true;
    els.jsonPanel.hidden = false;
    els.jsonInput.focus();
  }

  function closeJsonPanel() {
    els.jsonPanel.hidden = true;
    els.jsonError.textContent = "";
    els.jsonError.hidden = true;
  }

  function updateCountBadges() {
    for (const badge of els.rulesList.querySelectorAll("[data-rule-count]")) {
      const count = Number(liveCounts[badge.dataset.ruleCount]) || 0;
      badge.textContent = String(count);
      badge.classList.toggle("has-matches", count > 0);
    }
  }

  function renderStatus(info) {
    const status = info?.status || "disconnected";
    els.statusPill.className = `status-pill ${status}`;
    if (status === "connected") {
      const suffix = info.assistActive ? ` · ${info.matchedCount}` : "";
      els.statusText.textContent = `Connected${suffix}`;
    } else if (status === "connecting") {
      els.statusText.textContent = "Connecting";
    } else {
      els.statusText.textContent = `Offline :${info?.port || state.port}`;
    }
    if (info && typeof info.ruleCounts === "object") {
      liveCounts = info.ruleCounts;
      updateCountBadges();
    }
  }

  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === "statusUpdate") {
      renderStatus(message);
    }
  });

  function refreshStatus() {
    chrome.runtime.sendMessage({ type: "getStatus" }).then(renderStatus).catch(() => {
      renderStatus({ status: "disconnected", port: state.port });
    });
  }

  els.globalEnabled.addEventListener("change", () => {
    void saveState({ enabled: els.globalEnabled.checked }).then(refreshStatus);
  });

  els.statusPill.addEventListener("click", () => {
    renderStatus({ status: "connecting", port: state.port });
    chrome.runtime.sendMessage({ type: "reconnect" }).then(() => {
      setTimeout(refreshStatus, 250);
    }).catch(refreshStatus);
  });

  els.addRuleBtn.addEventListener("click", () => openForm(null));
  els.cancelRuleBtn.addEventListener("click", closeForm);

  els.editJsonBtn.addEventListener("click", () => {
    if (els.jsonPanel.hidden) openJsonPanel();
    else closeJsonPanel();
  });
  els.cancelJsonBtn.addEventListener("click", closeJsonPanel);

  els.copyJsonBtn.addEventListener("click", () => {
    navigator.clipboard.writeText(els.jsonInput.value).then(() => {
      els.copyJsonBtn.textContent = "Copied";
      setTimeout(() => {
        els.copyJsonBtn.textContent = "Copy";
      }, 1200);
    }).catch(() => {});
  });

  els.saveJsonBtn.addEventListener("click", () => {
    try {
      const patch = M.parseConfigJson(els.jsonInput.value);
      void saveState(patch).then(() => {
        syncSettingsInputs();
        renderRules();
        closeJsonPanel();
        setTimeout(refreshStatus, 250);
      });
    } catch (err) {
      els.jsonError.textContent = err.message;
      els.jsonError.hidden = false;
    }
  });

  els.swatches.addEventListener("click", (event) => {
    const btn = event.target.closest(".swatch");
    if (!btn?.dataset.color) return;
    els.fColor.value = btn.dataset.color;
  });

  els.ruleForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const rule = {
      id: editingRuleId || (crypto.randomUUID ? crypto.randomUUID() : String(Date.now())),
      enabled: editingRuleId
        ? (state.rules.find((r) => r.id === editingRuleId)?.enabled ?? true)
        : true,
      name: els.fName.value.trim(),
      boss: els.fBoss.value.trim(),
      hpMin: M.parseOptionalNumber(els.fHpMin.value),
      hpMax: M.parseOptionalNumber(els.fHpMax.value),
      playersMin: M.parseOptionalNumber(els.fPlayersMin.value),
      playersMax: M.parseOptionalNumber(els.fPlayersMax.value),
      timeMinSec: M.parseTimeInputToSeconds(els.fTimeMin.value),
      timeMaxSec: M.parseTimeInputToSeconds(els.fTimeMax.value),
      bpReducedOnly: els.fBpReduced.checked,
      color: els.fColor.value || M.DEFAULT_COLOR,
    };

    const existing = Array.isArray(state.rules) ? state.rules : [];
    const next = editingRuleId
      ? existing.map((r) => (r.id === editingRuleId ? rule : r))
      : [...existing, rule];

    void saveState({ rules: next }).then(() => {
      closeForm();
      renderRules();
      setTimeout(refreshStatus, 200);
    });
  });

  els.savePortBtn.addEventListener("click", () => {
    const port = Number(els.sPort.value);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return;
    void saveState({ port }).then(() => setTimeout(refreshStatus, 300));
  });

  els.saveCssBtn.addEventListener("click", () => {
    void saveState({ customCss: els.sCss.value });
  });

  els.resetCssBtn.addEventListener("click", () => {
    els.sCss.value = M.DEFAULT_CSS;
    void saveState({ customCss: "" });
  });

  chrome.storage.local.get(M.DEFAULT_SETTINGS).then((stored) => {
    state = { ...M.DEFAULT_SETTINGS, ...stored };
    syncSettingsInputs();
    renderRules();
    refreshStatus();
  });
})();
