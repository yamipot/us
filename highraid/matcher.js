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

  // Relative DPS pace of the user compared to an average active player in the room.
  const MY_POWER = { slow: 0.7, medium: 1.0, fast: 1.45 };

  // High congestion = slow-melting/stalling raids; low congestion = fast-melting raids.
  // satKeep: fraction of DPS already-at-line players keep dealing after reaching line.
  const CONGESTION_COMP = {
    low: { satKeep: 0.55, incFrac: 0.25, incCap: 2.0 },
    medium: { satKeep: 0.35, incFrac: 0.1, incCap: 0.8 },
    high: { satKeep: 0.2, incFrac: 0, incCap: 0 },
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

  // Exact E[max(0, threshold - X)] for X ~ Gamma(k=2, mean=meanDealt),
  // modeling staggered join times / partial damage progress across existing players.
  function expectedShortfall(threshold, meanDealt) {
    if (threshold <= 0) return 0;
    if (meanDealt <= 0) return threshold;
    const a = (2 * threshold) / meanDealt;
    if (a > 40) return Math.max(0, threshold - meanDealt);
    const ea = Math.exp(-a);
    const pUnder = 1 - (1 + a) * ea;
    const truncMean = meanDealt * (1 - (1 + a + 0.5 * a * a) * ea);
    return Math.max(0, threshold * pUnder - truncMean);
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

    const mySpeed = VALID_SPEEDS.has(rule.mySpeed) ? rule.mySpeed : "medium";
    const congestion = resolveCongestion(rule.congestion, globals.congestion);
    const bias = VALID_BIASES.has(globals.bias) ? globals.bias : "balanced";
    const needBlueChest = rule.needBlueChest !== false;
    const canCarry = Boolean(rule.canCarry);
    const lockHpRaw = parseOptionalNumber(rule.lockHp);
    const lockHp = lockHpRaw !== null && lockHpRaw > 0 ? Math.min(99, lockHpRaw) : 0;
    const hpNeededRaw = parseOptionalNumber(rule.hpNeeded);
    const hpNeeded = hpNeededRaw !== null && hpNeededRaw > 0 ? Math.min(100, hpNeededRaw) : null;

    const compCfg = CONGESTION_COMP[congestion];
    const myPower = MY_POWER[mySpeed];
    const maxPlayers = raid.maxPlayers != null && raid.maxPlayers > 0 ? raid.maxPlayers : 6;
    const players = raid.players != null ? Math.max(0, raid.players) : 1;
    const hpPercent = raid.hpPercent != null ? Math.max(0, Math.min(100, raid.hpPercent)) : 50;
    const usableHp = Math.max(0, hpPercent - lockHp);
    const dealtHp = Math.max(0, 100 - hpPercent);

    // 1. Freshness & stall risk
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
      if (bias === "antiStall" && hpPercent > 75 && players <= 1) {
        stallMultiplier = 0.85;
      }
    } else {
      freshScore = 0.2 + 0.8 * Math.pow(freshness, 0.75);
      const stallFreshThreshold = bias === "antiStall" || congestion === "high" ? 0.55 : 0.45;
      const stallHpThreshold = bias === "antiStall" ? 30 : 40;
      if (freshness < stallFreshThreshold && hpPercent > stallHpThreshold) {
        const floorMult = bias === "antiStall" ? 0.2 : 0.28;
        stallMultiplier = Math.max(floorMult, freshness / stallFreshThreshold);
      }
    }
    if (raid.remainingSec != null && raid.remainingSec < 120 && hpPercent > 20) {
      stallMultiplier *= 0.25;
    }

    // 2. Clear speed & teammate momentum score (0..1)
    const progressScore = 1 - 0.58 * (hpPercent / 100);
    const occ = players / maxPlayers;
    let teamScore;
    if (congestion === "low") {
      teamScore = 0.78 + 0.22 * Math.min(1, occ * 2);
    } else if (congestion === "medium") {
      teamScore = canCarry
        ? 0.74 + 0.26 * Math.min(1, occ * 2)
        : 0.45 + 0.55 * Math.min(1, players / Math.max(2, maxPlayers * 0.45));
    } else if (canCarry) {
      teamScore = 0.68 + 0.32 * Math.min(1, occ * 2);
    } else {
      teamScore = 0.22 + 0.78 * Math.min(1, players / Math.max(2.5, maxPlayers * 0.5));
      if (players <= 1 && hpPercent >= 80) teamScore *= 0.62;
    }

    const wProg = congestion === "high" ? 0.4 : congestion === "medium" ? 0.36 : 0.28;
    const wTeam = congestion === "high" ? 0.34 : congestion === "medium" ? 0.32 : 0.24;
    const wFresh = 1 - wProg - wTeam;
    const clearScore = Math.max(
      0.04,
      Math.min(1, (wProg * progressScore + wTeam * teamScore + wFresh * freshScore) * stallMultiplier)
    );

    // 3. Smooth goal-attainment probability (no hard HP cutoff)
    let pGoal;
    let alpha;
    if (!needBlueChest) {
      const entryScale = congestion === "low" ? 8 : congestion === "medium" ? 4 : 1.5;
      pGoal = usableHp <= 0 ? 0 : (usableHp * usableHp) / (usableHp * usableHp + entryScale * entryScale);
      alpha = bias === "honors" ? 0.55 : bias === "antiStall" ? 0.35 : 0.45;
    } else {
      const targetLine = hpNeeded !== null
        ? hpNeeded
        : Math.max(8, Math.min(22, 110 / maxPlayers));

      // Time (in avg-player HP units) for you to reach targetLine
      const myTime = targetLine / myPower;
      const meanDealt = players > 0 ? dealtHp / players : 0;

      // Existing players follow Gamma(2, mean=meanDealt): push at 1.0 until line, then satKeep
      const expMinRT =
        expectedShortfall(targetLine, meanDealt) -
        expectedShortfall(targetLine - myTime, meanDealt);
      const expOtherDamage = compCfg.satKeep * myTime + (1 - compCfg.satKeep) * expMinRT;

      const openSlots = Math.max(0, maxPlayers - players - 1);
      const incomingOthers = Math.min(openSlots * compCfg.incFrac, compCfg.incCap);
      const expIncomingDamage = incomingOthers * Math.min(targetLine, myTime * 0.65);

      const totalHpNeeded = targetLine + players * expOtherDamage + expIncomingDamage;
      const r = usableHp / Math.max(1, totalHpNeeded);
      const rk = r <= 0 ? 0 : Math.pow(r, 4.2);
      pGoal = rk / (rk + 1);

      alpha = bias === "honors" ? 0.82 : bias === "antiStall" ? 0.58 : 0.7;
    }

    const utility = pGoal <= 0 ? 0 : Math.pow(pGoal, alpha) * Math.pow(clearScore, 1 - alpha);

    let rawScore;
    if (bpMode === "prefer") {
      const bonus = congestion === "high" ? 12 : 10;
      rawScore = utility * (100 - bonus) + (raid.bpReduced ? bonus * Math.pow(pGoal, 0.5) : 0);
    } else {
      rawScore = utility * 100;
    }

    const score = Math.max(0, Math.min(100, Math.round(rawScore)));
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
