(() => {
  const M = globalThis.HighRaidMatcher;

  const els = {
    statusPill: document.getElementById("status-pill"),
    statusText: document.getElementById("status-text"),
    globalEnabled: document.getElementById("global-enabled"),
    bpModeGroup: document.getElementById("bp-mode-group"),
    congestionGroup: document.getElementById("congestion-group"),
    biasGroup: document.getElementById("bias-group"),
    editJsonBtn: document.getElementById("edit-json-btn"),
    addRuleBtn: document.getElementById("add-rule-btn"),
    rulesList: document.getElementById("rules-list"),
    emptyState: document.getElementById("empty-state"),
    ruleForm: document.getElementById("rule-form"),
    formHeading: document.getElementById("form-heading"),
    cancelRuleBtn: document.getElementById("cancel-rule-btn"),
    rName: document.getElementById("r-name"),
    rBoss: document.getElementById("r-boss"),
    rSpeed: document.getElementById("r-speed"),
    rCongestion: document.getElementById("r-congestion"),
    rHpNeeded: document.getElementById("r-hp-needed"),
    rLockHp: document.getElementById("r-lock-hp"),
    rBlueChest: document.getElementById("r-blue-chest"),
    rCarry: document.getElementById("r-carry"),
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

  function capitalize(str) {
    return str ? str[0].toUpperCase() + str.slice(1) : "";
  }

  function buildRuleTags(rule) {
    const tags = [];
    tags.push(rule.boss && rule.boss.trim() ? `Boss: ${rule.boss.trim()}` : "All Bosses");
    tags.push(`Speed: ${capitalize(rule.mySpeed || "medium")}`);
    if (rule.congestion && rule.congestion !== "global") {
      tags.push(`Congest: ${capitalize(rule.congestion)}`);
    }
    if (rule.needBlueChest === false) {
      tags.push("No Blue");
    } else if (rule.hpNeeded != null && rule.hpNeeded > 0) {
      tags.push(`Line ${rule.hpNeeded}%`);
    }
    if (rule.lockHp != null && rule.lockHp > 0) tags.push(`Lock ${rule.lockHp}%`);
    tags.push(rule.canCarry ? "Carry" : "No Carry");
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

  function closeAllEditors() {
    editingRuleId = null;
    els.ruleForm.hidden = true;
    els.jsonPanel.hidden = true;
    els.jsonError.textContent = "";
    els.jsonError.hidden = true;
  }

  function syncSegmented(container, attrName, activeValue) {
    for (const btn of container.querySelectorAll(`[data-${attrName}]`)) {
      const value = btn.getAttribute(`data-${attrName}`);
      const active = value === activeValue;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-checked", String(active));
    }
  }

  function syncSettingsInputs() {
    els.globalEnabled.checked = state.enabled !== false;
    els.sPort.value = String(state.port || M.DEFAULT_PORT);
    els.sCss.value = state.customCss || M.DEFAULT_CSS;
    syncSegmented(els.bpModeGroup, "bp-mode", state.bpMode || "prefer");
    syncSegmented(els.congestionGroup, "congestion", state.congestion || "medium");
    syncSegmented(els.biasGroup, "bias", state.bias || "balanced");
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

      const name = document.createElement("span");
      name.className = "rule-name";
      name.textContent = ruleDisplayName(rule, index);

      const count = Number(liveCounts[rule.id]) || 0;
      const badge = document.createElement("span");
      badge.className = `match-badge${count > 0 ? " has-matches" : ""}`;
      badge.dataset.ruleCount = rule.id;
      badge.textContent = String(count);

      header.append(name, badge);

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
        void saveState({ rules: next }).then(() => {
          renderRules();
          setTimeout(refreshStatus, 200);
        });
      });
      const slider = document.createElement("span");
      slider.className = "slider";
      toggleLabel.append(toggleInput, slider);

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
        void saveState({ rules: next }).then(() => {
          renderRules();
          setTimeout(refreshStatus, 200);
        });
      });

      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "icon-btn";
      editBtn.title = "Edit";
      editBtn.textContent = "✎";
      editBtn.addEventListener("click", () => openRuleForm(rule));

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "icon-btn danger";
      delBtn.title = "Delete";
      delBtn.textContent = "×";
      delBtn.addEventListener("click", () => {
        const next = rules.filter((r) => r.id !== rule.id);
        if (editingRuleId === rule.id) closeAllEditors();
        void saveState({ rules: next }).then(() => {
          renderRules();
          setTimeout(refreshStatus, 200);
        });
      });

      actions.append(toggleLabel, upBtn, editBtn, delBtn);
      item.append(main, actions);
      els.rulesList.appendChild(item);
    });
  }

  function openRuleForm(rule = null) {
    closeAllEditors();
    editingRuleId = rule ? rule.id : null;
    els.formHeading.textContent = rule ? "Edit Rule" : "New Rule";
    els.rName.value = rule?.name ?? "";
    els.rBoss.value = rule?.boss ?? "";
    els.rSpeed.value = rule?.mySpeed || "medium";
    els.rCongestion.value = rule?.congestion || "global";
    els.rHpNeeded.value = rule?.hpNeeded ?? "";
    els.rLockHp.value = rule?.lockHp ?? "";
    els.rBlueChest.checked = rule ? rule.needBlueChest !== false : true;
    els.rHpNeeded.disabled = !els.rBlueChest.checked;
    els.rCarry.checked = Boolean(rule?.canCarry);
    els.ruleForm.hidden = false;
    els.rName.focus();
  }

  function openJsonPanel() {
    closeAllEditors();
    els.jsonInput.value = M.serializeConfigJson(state);
    els.jsonPanel.hidden = false;
    els.jsonInput.focus();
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

  function bindSegmented(container, attrName, stateKey) {
    container.addEventListener("click", (event) => {
      const btn = event.target.closest(`[data-${attrName}]`);
      const value = btn?.getAttribute(`data-${attrName}`);
      if (!value || state[stateKey] === value) return;
      void saveState({ [stateKey]: value }).then(() => {
        syncSettingsInputs();
        setTimeout(refreshStatus, 200);
      });
    });
  }

  els.globalEnabled.addEventListener("change", () => {
    void saveState({ enabled: els.globalEnabled.checked }).then(refreshStatus);
  });

  bindSegmented(els.bpModeGroup, "bp-mode", "bpMode");
  bindSegmented(els.congestionGroup, "congestion", "congestion");
  bindSegmented(els.biasGroup, "bias", "bias");

  els.statusPill.addEventListener("click", () => {
    renderStatus({ status: "connecting", port: state.port });
    chrome.runtime.sendMessage({ type: "reconnect" }).then(() => {
      setTimeout(refreshStatus, 250);
    }).catch(refreshStatus);
  });

  els.addRuleBtn.addEventListener("click", () => openRuleForm(null));
  els.cancelRuleBtn.addEventListener("click", closeAllEditors);

  els.rBlueChest.addEventListener("change", () => {
    els.rHpNeeded.disabled = !els.rBlueChest.checked;
  });

  els.editJsonBtn.addEventListener("click", () => {
    if (els.jsonPanel.hidden) openJsonPanel();
    else closeAllEditors();
  });
  els.cancelJsonBtn.addEventListener("click", closeAllEditors);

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
        closeAllEditors();
        setTimeout(refreshStatus, 250);
      });
    } catch (err) {
      els.jsonError.textContent = err.message;
      els.jsonError.hidden = false;
    }
  });

  els.ruleForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const rule = {
      id: editingRuleId || (crypto.randomUUID ? crypto.randomUUID() : `rule-${Date.now()}`),
      enabled: editingRuleId
        ? (state.rules.find((r) => r.id === editingRuleId)?.enabled ?? true)
        : true,
      name: els.rName.value.trim(),
      boss: els.rBoss.value.trim(),
      mySpeed: els.rSpeed.value,
      congestion: els.rCongestion.value,
      needBlueChest: els.rBlueChest.checked,
      hpNeeded: M.parseOptionalNumber(els.rHpNeeded.value),
      lockHp: M.parseOptionalNumber(els.rLockHp.value),
      canCarry: els.rCarry.checked,
    };

    const existing = Array.isArray(state.rules) ? state.rules : [];
    const next = editingRuleId
      ? existing.map((r) => (r.id === editingRuleId ? rule : r))
      : [...existing, rule];

    void saveState({ rules: next }).then(() => {
      closeAllEditors();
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
