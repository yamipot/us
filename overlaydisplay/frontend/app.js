(() => {
  const BLOCKED_TAGS = new Set([
    "script",
    "iframe",
    "object",
    "embed",
    "link",
    "meta",
    "base",
    "style",
    "foreignobject",
  ]);
  const layersRoot = document.getElementById("layers");
  const layers = new Map();
  let lastSnapshot = null;

  function safeTag(tag) {
    const t = typeof tag === "string" ? tag.trim().toLowerCase() : "div";
    if (!/^[a-z][a-z0-9-]*$/.test(t) || BLOCKED_TAGS.has(t)) return "div";
    return t;
  }

  function applyAttrs(el, nextAttrs) {
    const prev = el.__odAttrs || {};
    const next = nextAttrs && typeof nextAttrs === "object" ? nextAttrs : {};
    for (const key of Object.keys(prev)) {
      if (!(key in next)) el.removeAttribute(key);
    }
    const kept = {};
    for (const [rawKey, rawVal] of Object.entries(next)) {
      const key = rawKey.toLowerCase();
      if (key.startsWith("on") || key === "style" || key === "class") continue;
      const val = String(rawVal ?? "");
      if ((key === "href" || key === "src" || key === "xlink:href") && /^\s*javascript:/i.test(val)) {
        continue;
      }
      if (prev[key] !== val) el.setAttribute(key, val);
      kept[key] = val;
    }
    el.__odAttrs = kept;
  }

  function applyStyle(el, nextStyle) {
    const prev = el.__odStyle || {};
    const next = nextStyle && typeof nextStyle === "object" ? nextStyle : {};
    for (const key of Object.keys(prev)) {
      if (!(key in next)) el.style.removeProperty(key);
    }
    const kept = {};
    for (const [key, rawVal] of Object.entries(next)) {
      const val = String(rawVal ?? "");
      if (prev[key] !== val) {
        if (key.startsWith("--") || key.includes("-")) {
          el.style.setProperty(key, val);
        } else {
          el.style[key] = val;
        }
      }
      kept[key] = val;
    }
    el.__odStyle = kept;
  }

  function reconcileChildren(parent, specs) {
    const list = Array.isArray(specs) ? specs : [];
    const keyed = new Map();
    for (const child of Array.from(parent.children)) {
      if (child.__odKey != null) keyed.set(child.__odKey, child);
    }

    const used = new Set();
    let cursor = parent.firstElementChild;

    for (let i = 0; i < list.length; i++) {
      const spec = list[i];
      if (!spec || typeof spec !== "object") continue;
      const tag = safeTag(spec.tag);
      const key = spec.id != null ? `id:${spec.id}` : `idx:${i}:${tag}`;
      let el = keyed.get(key);
      if (!el || el.tagName.toLowerCase() !== tag) {
        el = document.createElement(tag);
        el.__odKey = key;
      }
      used.add(el);

      const className = typeof spec.className === "string" ? spec.className : "";
      if (el.className !== className) el.className = className;
      applyAttrs(el, spec.attrs);
      applyStyle(el, spec.style);

      if (Array.isArray(spec.children) && spec.children.length > 0) {
        reconcileChildren(el, spec.children);
      } else {
        if (el.childElementCount > 0) el.replaceChildren();
        const text = spec.text != null ? String(spec.text) : "";
        if (el.textContent !== text) el.textContent = text;
      }

      if (el !== cursor) {
        parent.insertBefore(el, cursor);
      } else {
        cursor = cursor.nextElementSibling;
      }
    }

    for (const child of Array.from(parent.children)) {
      if (!used.has(child)) child.remove();
    }
  }

  function ensureLayer(layerId) {
    let entry = layers.get(layerId);
    if (entry) return entry;
    const styleEl = document.createElement("style");
    styleEl.dataset.layer = layerId;
    document.head.appendChild(styleEl);

    const rootEl = document.createElement("div");
    rootEl.dataset.layer = layerId;
    rootEl.style.position = "fixed";
    rootEl.style.left = "0";
    rootEl.style.top = "0";
    rootEl.style.transformOrigin = "0 0";
    rootEl.style.pointerEvents = "none";
    layersRoot.appendChild(rootEl);

    entry = { styleEl, rootEl, lastCss: null };
    layers.set(layerId, entry);
    return entry;
  }

  function applyState(snapshot) {
    lastSnapshot = snapshot;
    const activeIds = new Set();
    const list = Array.isArray(snapshot?.layers) ? snapshot.layers : [];
    for (const layer of list) {
      activeIds.add(layer.layerId);
      const entry = ensureLayer(layer.layerId);

      const css = typeof layer.css === "string" ? layer.css : "";
      if (entry.lastCss !== css) {
        entry.styleEl.textContent = css;
        entry.lastCss = css;
      }

      const vp = layer.viewport;
      if (vp && vp.width > 0 && vp.height > 0) {
        const chromeDpr = vp.dpr > 0 ? vp.dpr : 1;
        const overlayDpr = window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
        const scale = chromeDpr / overlayDpr;
        entry.rootEl.style.width = `${vp.width}px`;
        entry.rootEl.style.height = `${vp.height}px`;
        entry.rootEl.style.transform = scale === 1 ? "" : `scale(${scale})`;
      } else {
        entry.rootEl.style.width = "100vw";
        entry.rootEl.style.height = "100vh";
        entry.rootEl.style.transform = "";
      }

      reconcileChildren(entry.rootEl, layer.nodes);
    }

    for (const [id, entry] of layers.entries()) {
      if (!activeIds.has(id)) {
        entry.styleEl.remove();
        entry.rootEl.remove();
        layers.delete(id);
      }
    }
  }

  async function init() {
    window.addEventListener("resize", () => {
      if (lastSnapshot) applyState(lastSnapshot);
    });
    const tauri = window.__TAURI__;
    if (!tauri?.event?.listen || !tauri?.webviewWindow?.getCurrentWebviewWindow) return;
    const label = tauri.webviewWindow.getCurrentWebviewWindow().label;
    await tauri.event.listen(`overlay:state:${label}`, (event) => {
      applyState(event.payload);
    });
    if (tauri.core?.invoke) {
      const initial = await tauri.core.invoke("overlay_ready", { label }).catch(() => null);
      if (initial) applyState(initial);
    }
  }

  void init();
})();
