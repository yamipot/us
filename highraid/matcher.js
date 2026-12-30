(() => {
  const DEFAULT_PORT = 17320;
  const DEFAULT_COLOR = "#ff3b30";

  const DEFAULT_CSS = `.hr-box {
  position: absolute;
  box-sizing: border-box;
  border: 3px solid var(--hr-color, #ff3b30);
  border-radius: 6px;
  background: color-mix(in srgb, var(--hr-color, #ff3b30) 14%, transparent);
  box-shadow:
    0 0 0 1px rgba(0, 0, 0, 0.5),
    0 0 14px color-mix(in srgb, var(--hr-color, #ff3b30) 55%, transparent);
  pointer-events: none;
}`;

  const DEFAULT_SETTINGS = {
    enabled: true,
    port: DEFAULT_PORT,
    customCss: "",
    rules: [],
  };

  function normalizeText(value) {
    return String(value ?? "").normalize("NFKC").toLowerCase();
  }

  function parseOptionalNumber(value) {
    if (value === null || value === undefined || value === "") return null;
    const num = Number(value);
    return Number.isFinite(num) ? num : null;
  }

  // Accepts minutes as a plain number (e.g. "15", "1.5") or "MM:SS" / "HH:MM:SS".
  function parseTimeInputToSeconds(value) {
    if (value === null || value === undefined) return null;
    if (typeof value === "number") {
      return Number.isFinite(value) && value >= 0 ? Math.round(value * 60) : null;
    }
    const raw = String(value).trim();
    if (!raw) return null;

    if (raw.includes(":")) {
      const parts = raw.split(":").map((part) => part.trim());
      if (parts.length !== 2 && parts.length !== 3) return null;
      const nums = parts.map((p) => Number(p));
      if (nums.some((n) => !Number.isFinite(n) || n < 0)) return null;
      if (nums.length === 2) {
        return Math.round(nums[0] * 60 + nums[1]);
      }
      return Math.round(nums[0] * 3600 + nums[1] * 60 + nums[2]);
    }

    const mins = Number(raw);
    if (!Number.isFinite(mins) || mins < 0) return null;
    return Math.round(mins * 60);
  }

  function formatSecondsForInput(seconds) {
    if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return "";
    const total = Math.max(0, Math.round(seconds));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h > 0) {
      return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
    }
    if (s === 0) return String(m);
    return `${m}:${String(s).padStart(2, "0")}`;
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

  function inRange(value, min, max) {
    if (min !== null && min !== undefined) {
      if (value === null || value === undefined || value < min) return false;
    }
    if (max !== null && max !== undefined) {
      if (value === null || value === undefined || value > max) return false;
    }
    return true;
  }

  function matchesRule(raid, rule) {
    if (!rule || rule.enabled === false) return false;
    if (!matchesBoss(raid.name, rule.boss)) return false;

    const hpMin = parseOptionalNumber(rule.hpMin);
    const hpMax = parseOptionalNumber(rule.hpMax);
    if (!inRange(raid.hpPercent, hpMin, hpMax)) return false;

    const playersMin = parseOptionalNumber(rule.playersMin);
    const playersMax = parseOptionalNumber(rule.playersMax);
    if (!inRange(raid.players, playersMin, playersMax)) return false;

    const timeMinSec = parseOptionalNumber(rule.timeMinSec);
    const timeMaxSec = parseOptionalNumber(rule.timeMaxSec);
    if (!inRange(raid.remainingSec, timeMinSec, timeMaxSec)) return false;

    if (rule.bpReducedOnly && !raid.bpReduced) return false;

    return true;
  }

  function matchRaid(raid, rules) {
    if (!Array.isArray(rules)) return null;
    for (const rule of rules) {
      if (matchesRule(raid, rule)) return rule;
    }
    return null;
  }

  function normalizeRule(raw, index) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`Rule #${index + 1} must be an object.`);
    }
    const id = typeof raw.id === "string" && raw.id.trim()
      ? raw.id.trim()
      : `rule-${Date.now()}-${index}`;
    const color = typeof raw.color === "string" && raw.color.trim()
      ? raw.color.trim()
      : DEFAULT_COLOR;

    return {
      id,
      enabled: raw.enabled !== false,
      name: typeof raw.name === "string" ? raw.name.trim() : "",
      boss: typeof raw.boss === "string" ? raw.boss.trim() : "",
      hpMin: parseOptionalNumber(raw.hpMin),
      hpMax: parseOptionalNumber(raw.hpMax),
      playersMin: parseOptionalNumber(raw.playersMin),
      playersMax: parseOptionalNumber(raw.playersMax),
      timeMinSec: parseOptionalNumber(raw.timeMinSec),
      timeMaxSec: parseOptionalNumber(raw.timeMaxSec),
      bpReducedOnly: Boolean(raw.bpReducedOnly),
      color,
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
        rules: Array.isArray(state.rules) ? state.rules : [],
      },
      null,
      2
    );
  }

  const api = {
    DEFAULT_PORT,
    DEFAULT_COLOR,
    DEFAULT_CSS,
    DEFAULT_SETTINGS,
    normalizeText,
    parseOptionalNumber,
    parseTimeInputToSeconds,
    formatSecondsForInput,
    parseRaidRemainingTime,
    parsePlayers,
    parseHpPercent,
    matchesBoss,
    matchesRule,
    matchRaid,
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
