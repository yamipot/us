(() => {
  const DEFAULT_PORT = 17320;

  const SCORE_COLOR_STOPS = [
    { score: 0, rgb: [255, 59, 48] },
    { score: 40, rgb: [255, 149, 0] },
    { score: 65, rgb: [255, 204, 0] },
    { score: 85, rgb: [52, 199, 89] },
    { score: 100, rgb: [0, 210, 106] },
  ];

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

  const DEFAULT_SETTINGS = {
    enabled: true,
    unifiedControl: false,
    port: DEFAULT_PORT,
    customCss: "",
    bpMode: "prefer",       // "ignore" | "prefer" | "only"
    congestion: "medium",   // "low" (fast melt) | "medium" | "high" (slow/stalling)
    bias: "balanced",       // "honors" | "balanced" | "antiStall"
    rules: [],
  };

  const VALID_SPEEDS = new Set(["slow", "medium", "fast"]);
  const VALID_CONGESTION = new Set(["low", "medium", "high"]);
  const VALID_RULE_CONGESTION = new Set(["global", "low", "medium", "high"]);
  const VALID_BP_MODES = new Set(["ignore", "prefer", "only"]);
  const VALID_BIASES = new Set(["honors", "balanced", "antiStall"]);

  // High congestion = slow-melting/stalling raids (prefer lower HP & closer to finish).
  // Low congestion = fast-melting raids (need higher HP buffer to hit line before boss dies).
  const HP_PARAMS = {
    fast: {
      high: { floor: 5, ideal: 35, spread: 32 },
      medium: { floor: 10, ideal: 50, spread: 30 },
      low: { floor: 18, ideal: 72, spread: 28 },
    },
    medium: {
      high: { floor: 10, ideal: 48, spread: 30 },
      medium: { floor: 18, ideal: 65, spread: 28 },
      low: { floor: 30, ideal: 82, spread: 24 },
    },
    slow: {
      high: { floor: 18, ideal: 62, spread: 28 },
      medium: { floor: 30, ideal: 78, spread: 24 },
      low: { floor: 45, ideal: 92, spread: 20 },
    },
  };

  const HP_NEEDED_BUFFER = {
    fast: { high: 1.25, medium: 1.5, low: 1.9 },
    medium: { high: 1.45, medium: 1.8, low: 2.3 },
    slow: { high: 1.7, medium: 2.2, low: 2.8 },
  };

  function normalizeText(value) {
    return String(value ?? "").normalize("NFKC").toLowerCase();
  }

  function parseOptionalNumber(value) {
    if (value === null || value === undefined || value === "") return null;
    const num = Number(value);
    return Number.isFinite(num) ? num : null;
  }

  function parseRaidRemainingTime(text) {
    if (!text) return null;
    const match = String(text).trim().match(/^(\d+):(\d{1,2})(?::(\d{1,2}))?$/);
    if (!match) return null;
    if (match[3] !== undefined) {
      return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
    }
    return Number(match[1]) * 60 + Number(match[2]);
  }

  function parsePlayers(text) {
    if (!text) return null;
    const match = String(text).trim().match(/(\d+)\s*\/\s*(\d+)/);
    if (!match) return null;
    return { current: Number(match[1]), max: Number(match[2]) };
  }

  function parseHpPercent(widthText) {
    if (!widthText) return null;
    const match = String(widthText).trim().match(/^(\d+(?:\.\d+)?)%?$/);
    if (!match) return null;
    const num = Number(match[1]);
    return Number.isFinite(num) ? num : null;
  }

  function matchesBoss(raidName, pattern) {
    const rawPattern = String(pattern ?? "").trim();
    if (!rawPattern) return true;

    const regexMatch = rawPattern.match(/^\/(.+)\/([dgimsuvy]*)$/);
    if (regexMatch) {
      try {
        const re = new RegExp(regexMatch[1], regexMatch[2]);
        const raw = String(raidName ?? "");
        return re.test(raw) || re.test(raw.normalize("NFKC"));
      } catch {
        return false;
      }
    }

    return normalizeText(raidName).includes(normalizeText(rawPattern));
  }

  function findFirstMatchingRule(raidName, rules) {
    if (!Array.isArray(rules)) return null;
    for (const rule of rules) {
      if (!rule || rule.enabled === false) continue;
      if (matchesBoss(raidName, rule.boss)) return rule;
    }
    return null;
  }

  function gaussian(value, ideal, spread) {
    const z = (value - ideal) / spread;
    return Math.exp(-0.5 * z * z);
  }

  function snapStandardDuration(maxRemainingSec) {
    if (!Number.isFinite(maxRemainingSec) || maxRemainingSec <= 0) return 1800;
    if (maxRemainingSec <= 1800) return 1800;
    if (maxRemainingSec <= 3600) return 3600;
    if (maxRemainingSec <= 5400) return 5400;
    return maxRemainingSec;
  }

  function buildBossDurationMap(raids) {
    const maxByBoss = new Map();
    for (const raid of raids) {
      if (raid.remainingSec == null || !Number.isFinite(raid.remainingSec)) continue;
      const key = normalizeText(raid.name);
      const prev = maxByBoss.get(key) || 0;
      if (raid.remainingSec > prev) maxByBoss.set(key, raid.remainingSec);
    }
    const baseByBoss = new Map();
    for (const [key, maxRem] of maxByBoss.entries()) {
      baseByBoss.set(key, snapStandardDuration(maxRem));
    }
    return baseByBoss;
  }

  function toHexByte(n) {
    return Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
  }

  function scoreToColor(score) {
    const s = Math.max(0, Math.min(100, Number(score) || 0));
    for (let i = 0; i < SCORE_COLOR_STOPS.length - 1; i++) {
      const a = SCORE_COLOR_STOPS[i];
      const b = SCORE_COLOR_STOPS[i + 1];
      if (s <= b.score) {
        const t = (s - a.score) / (b.score - a.score);
        const r = a.rgb[0] + (b.rgb[0] - a.rgb[0]) * t;
        const g = a.rgb[1] + (b.rgb[1] - a.rgb[1]) * t;
        const bl = a.rgb[2] + (b.rgb[2] - a.rgb[2]) * t;
        return `#${toHexByte(r)}${toHexByte(g)}${toHexByte(bl)}`;
      }
    }
    const last = SCORE_COLOR_STOPS[SCORE_COLOR_STOPS.length - 1].rgb;
    return `#${toHexByte(last[0])}${toHexByte(last[1])}${toHexByte(last[2])}`;
  }

  function resolveCongestion(ruleCongestion, globalCongestion) {
    if (VALID_CONGESTION.has(ruleCongestion)) return ruleCongestion;
    return VALID_CONGESTION.has(globalCongestion) ? globalCongestion : "medium";
  }

  function scoreRaid(raid, rule, baseDurationByBoss, globals = {}) {
    if (!rule || rule.enabled === false) return null;
    if (!matchesBoss(raid.name, rule.boss)) return null;

    const bpMode = VALID_BP_MODES.has(globals.bpMode) ? globals.bpMode : "prefer";
    if (bpMode === "only" && !raid.bpReduced) return null;

    if (raid.players != null && raid.maxPlayers != null && raid.maxPlayers > 0 && raid.players >= raid.maxPlayers) {
      return null;
    }
    if (raid.hpPercent != null && raid.hpPercent <= 0) return null;
    if (raid.remainingSec != null && raid.remainingSec < 120 && (raid.hpPercent == null || raid.hpPercent > 20)) {
      return null;
    }

    const mySpeed = VALID_SPEEDS.has(rule.mySpeed) ? rule.mySpeed : "medium";
    const congestion = resolveCongestion(rule.congestion, globals.congestion);
    const bias = VALID_BIASES.has(globals.bias) ? globals.bias : "balanced";
    const needBlueChest = rule.needBlueChest !== false;
    const canCarry = Boolean(rule.canCarry);
    const lockHpRaw = parseOptionalNumber(rule.lockHp);
    const lockHp = lockHpRaw !== null && lockHpRaw > 0 ? Math.min(99, lockHpRaw) : 0;
    const hpNeededRaw = parseOptionalNumber(rule.hpNeeded);
    const hpNeeded = hpNeededRaw !== null && hpNeededRaw > 0 ? Math.min(100, hpNeededRaw) : null;

    const maxUsable = Math.max(1, 100 - lockHp);
    const usableHp = raid.hpPercent != null ? raid.hpPercent - lockHp : null;

    if (usableHp !== null && usableHp <= 0) return null;

    // Slight bias shifts: honors wants safer HP & less competition; antiStall wants faster clears & active push.
    const hpBiasShift = bias === "honors" ? 10 : bias === "antiStall" ? -10 : 0;
    const bufferBiasDelta = bias === "honors" ? 0.25 : bias === "antiStall" ? -0.15 : 0;
    const occBiasShift = bias === "honors" ? -0.1 : bias === "antiStall" ? 0.12 : 0;

    const hpCfg = HP_PARAMS[mySpeed][congestion];
    let hpScore = 0.5;
    let tightLinePenalty = 1;

    if (!needBlueChest) {
      // Fast-melting (low congestion) needs a slightly higher entry floor so the boss doesn't die during load.
      const entryFloor = congestion === "low" ? 6 : congestion === "medium" ? 3 : 1;
      if (usableHp !== null) {
        if (usableHp < entryFloor) return null;
        const baseIdeal = congestion === "low" ? 18 : 10;
        const idealEntry = Math.max(entryFloor, Math.min(maxUsable, baseIdeal + (bias === "honors" ? 6 : bias === "antiStall" ? -3 : 0)));
        hpScore = usableHp <= idealEntry
          ? 0.8 + 0.2 * ((usableHp - entryFloor) / Math.max(1, idealEntry - entryFloor))
          : 0.45 + 0.55 * (1 - (usableHp - idealEntry) / Math.max(1, maxUsable - idealEntry));
      }
    } else if (hpNeeded !== null) {
      if (usableHp !== null) {
        const minFactor = bias === "honors" ? 0.8 : 0.7;
        if (usableHp < hpNeeded * minFactor) return null;
        const buffer = Math.max(1.1, HP_NEEDED_BUFFER[mySpeed][congestion] + bufferBiasDelta);
        const idealUsable = Math.min(maxUsable, Math.max(hpNeeded, hpNeeded * buffer));
        const spread = Math.max(18, Math.min(35, idealUsable * 0.65));
        hpScore = gaussian(usableHp, idealUsable, spread);
        if (usableHp < hpNeeded) {
          tightLinePenalty = Math.max(0.25, (usableHp - hpNeeded * minFactor) / (hpNeeded * (1 - minFactor)));
        }
      }
    } else if (usableHp !== null) {
      const scaledFloor = Math.min(maxUsable * 0.85, hpCfg.floor + (bias === "honors" ? 5 : 0));
      if (usableHp < scaledFloor) return null;
      const rawIdeal = Math.max(scaledFloor, Math.min(100, hpCfg.ideal + hpBiasShift));
      const idealUsable = Math.min(maxUsable, (rawIdeal / 100) * maxUsable);
      hpScore = gaussian(usableHp, idealUsable, hpCfg.spread);
    }

    let occScore = 0.6;
    if (raid.players != null && raid.maxPlayers != null && raid.maxPlayers > 0) {
      const occ = raid.players / raid.maxPlayers;
      if (congestion === "low") {
        // Fast-melting raids: enter early while uncrowded; penalize nearly-full rooms.
        const idealOcc = Math.max(0.12, Math.min(0.65, 0.25 + occBiasShift));
        occScore = gaussian(occ, idealOcc, 0.32);
        if (occ >= 0.8) occScore *= bias === "honors" ? 0.4 : 0.6;
      } else if (congestion === "medium") {
        const idealOcc = Math.max(0.18, Math.min(0.72, 0.42 + occBiasShift));
        occScore = gaussian(occ, idealOcc, 0.38);
      } else {
        // High congestion (slow/stalling raids): prefer rooms with teammates already pushing.
        const baseIdeal = canCarry ? 0.4 : 0.58;
        const idealOcc = Math.max(0.2, Math.min(0.8, baseIdeal + occBiasShift));
        occScore = gaussian(occ, idealOcc, canCarry ? 0.5 : 0.38);
        if (!canCarry && raid.players <= 1 && (raid.hpPercent == null || raid.hpPercent >= 80)) {
          occScore *= bias === "antiStall" ? 0.3 : 0.45;
        }
      }
    }

    const bossKey = normalizeText(raid.name);
    const baseSec = baseDurationByBoss?.get(bossKey) || snapStandardDuration(raid.remainingSec);
    const freshness = raid.remainingSec != null
      ? Math.max(0, Math.min(1, raid.remainingSec / baseSec))
      : 0.5;

    let freshScore;
    let stallMultiplier = 1;
    if (canCarry) {
      freshScore = raid.remainingSec != null && raid.remainingSec < 300
        ? 0.45
        : 0.75 + 0.25 * freshness;
      if (bias === "antiStall" && raid.hpPercent != null && raid.hpPercent > 75 && raid.players != null && raid.players <= 1) {
        stallMultiplier = 0.82;
      }
    } else {
      freshScore = 0.2 + 0.8 * Math.pow(freshness, 0.75);
      const stallFreshThreshold = bias === "antiStall" || congestion === "high" ? 0.55 : 0.45;
      const stallHpThreshold = bias === "antiStall" ? 30 : 40;
      if (freshness < stallFreshThreshold && (raid.hpPercent == null || raid.hpPercent > stallHpThreshold)) {
        const floorMult = bias === "antiStall" ? 0.15 : 0.22;
        stallMultiplier = Math.max(floorMult, freshness / stallFreshThreshold);
      }
    }

    let wHp;
    let wOcc;
    let wFresh;
    if (!needBlueChest) {
      wHp = 0.35;
      wOcc = 0.35;
      wFresh = 0.3;
    } else if (congestion === "low") {
      wHp = 0.38;
      wOcc = 0.34;
      wFresh = 0.28;
    } else if (congestion === "medium") {
      wHp = 0.44;
      wOcc = 0.28;
      wFresh = 0.28;
    } else if (canCarry) {
      wHp = 0.62;
      wOcc = 0.26;
      wFresh = 0.12;
    } else {
      wHp = 0.5;
      wOcc = 0.26;
      wFresh = 0.24;
    }

    if (bias === "honors") {
      wHp += 0.08;
      wFresh = Math.max(0.08, wFresh - 0.08);
    } else if (bias === "antiStall") {
      wFresh += 0.06;
      wOcc += 0.04;
      wHp = Math.max(0.2, wHp - 0.1);
    }

    const base = wHp * hpScore + wOcc * occScore + wFresh * freshScore;
    let rawScore;
    if (bpMode === "prefer") {
      const bonus = congestion === "high" ? 16 : 12;
      rawScore = base * (100 - bonus) + (raid.bpReduced ? bonus : 0);
    } else {
      rawScore = base * 100;
    }

    const score = Math.max(0, Math.min(100, Math.round(rawScore * stallMultiplier * tightLinePenalty)));
    return { score, color: scoreToColor(score) };
  }

  const STAR_TIER_MINS = [80, 65, 40, 0];

  function assignTopRanks(entries, topN = 2) {
    if (!entries.length) return entries;
    const maxScore = Math.max(...entries.map((e) => e.score));
    const activeTierMin = STAR_TIER_MINS.find((min) => maxScore >= min) ?? 0;
    const order = entries
      .map((entry, idx) => ({ idx, score: entry.score }))
      .filter((entry) => entry.score >= activeTierMin)
      .sort((a, b) => b.score - a.score || a.idx - b.idx);
    const rankByIndex = new Map();
    for (let i = 0; i < Math.min(topN, order.length); i++) {
      rankByIndex.set(order[i].idx, i + 1);
    }
    return entries.map((entry, idx) => ({
      ...entry,
      rank: rankByIndex.get(idx) ?? null,
    }));
  }

  function normalizeRule(raw, index) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`Rule #${index + 1} must be an object.`);
    }
    const id = typeof raw.id === "string" && raw.id.trim()
      ? raw.id.trim()
      : `rule-${Date.now()}-${index}`;
    const mySpeed = VALID_SPEEDS.has(raw.mySpeed) ? raw.mySpeed : "medium";
    const congestion = VALID_RULE_CONGESTION.has(raw.congestion) ? raw.congestion : "global";

    return {
      id,
      enabled: raw.enabled !== false,
      name: typeof raw.name === "string" ? raw.name.trim() : "",
      boss: typeof raw.boss === "string" ? raw.boss.trim() : "",
      mySpeed,
      congestion,
      needBlueChest: raw.needBlueChest !== false,
      hpNeeded: parseOptionalNumber(raw.hpNeeded),
      lockHp: parseOptionalNumber(raw.lockHp),
      canCarry: Boolean(raw.canCarry),
    };
  }

  function parseConfigJson(jsonText) {
    let parsed;
    try {
      parsed = JSON.parse(jsonText);
    } catch (err) {
      throw new Error(`Invalid JSON: ${err.message}`);
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Config must be a JSON object.");
    }
    if (!Array.isArray(parsed.rules)) {
      throw new Error('Config must contain a "rules" array.');
    }

    const out = {
      rules: parsed.rules.map((r, i) => normalizeRule(r, i)),
    };

    if (parsed.bpMode !== undefined) {
      if (!VALID_BP_MODES.has(parsed.bpMode)) {
        throw new Error('"bpMode" must be "ignore", "prefer", or "only".');
      }
      out.bpMode = parsed.bpMode;
    }

    if (parsed.congestion !== undefined) {
      if (!VALID_CONGESTION.has(parsed.congestion)) {
        throw new Error('"congestion" must be "low", "medium", or "high".');
      }
      out.congestion = parsed.congestion;
    }

    if (parsed.bias !== undefined) {
      if (!VALID_BIASES.has(parsed.bias)) {
        throw new Error('"bias" must be "honors", "balanced", or "antiStall".');
      }
      out.bias = parsed.bias;
    }

    if (parsed.port !== undefined) {
      const port = Number(parsed.port);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) {
        throw new Error("Port must be an integer between 1024 and 65535.");
      }
      out.port = port;
    }

    if (parsed.customCss !== undefined) {
      if (typeof parsed.customCss !== "string") {
        throw new Error('"customCss" must be a string.');
      }
      out.customCss = parsed.customCss;
    }

    return out;
  }

  function serializeConfigJson(state) {
    return JSON.stringify(
      {
        port: Number(state.port) || DEFAULT_PORT,
        customCss: typeof state.customCss === "string" ? state.customCss : "",
        bpMode: VALID_BP_MODES.has(state.bpMode) ? state.bpMode : "prefer",
        congestion: VALID_CONGESTION.has(state.congestion) ? state.congestion : "medium",
        bias: VALID_BIASES.has(state.bias) ? state.bias : "balanced",
        rules: Array.isArray(state.rules) ? state.rules : [],
      },
      null,
      2
    );
  }

  const api = {
    DEFAULT_PORT,
    DEFAULT_CSS,
    DEFAULT_SETTINGS,
    normalizeText,
    parseOptionalNumber,
    parseRaidRemainingTime,
    parsePlayers,
    parseHpPercent,
    matchesBoss,
    findFirstMatchingRule,
    buildBossDurationMap,
    scoreToColor,
    scoreRaid,
    assignTopRanks,
    normalizeRule,
    parseConfigJson,
    serializeConfigJson,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    globalThis.HighRaidMatcher = api;
  }
})();
