(() => {
  const emptyEl = document.getElementById("empty");
  const frameEl = document.getElementById("frame");

  let lastHtml = null;
  let pendingConfig = null;
  let frameLoaded = false;

  function postToFrame(message) {
    if (!frameLoaded || !frameEl.contentWindow) return;
    frameEl.contentWindow.postMessage({ source: "overlaydisplay", ...message }, "*");
  }

  function applyControlState(state) {
    if (!state || !state.connected || !state.html) {
      lastHtml = null;
      pendingConfig = null;
      frameLoaded = false;
      frameEl.hidden = true;
      frameEl.removeAttribute("srcdoc");
      emptyEl.hidden = false;
      document.title = "No Control";
      return;
    }

    document.title = state.title ? `${state.title} Control` : "Control";
    pendingConfig = state.config ?? null;
    emptyEl.hidden = true;
    frameEl.hidden = false;

    if (state.html !== lastHtml) {
      lastHtml = state.html;
      frameLoaded = false;
      frameEl.srcdoc = state.html;
    } else if (frameLoaded) {
      postToFrame({ type: "configSync", config: pendingConfig });
    }
  }

  frameEl.addEventListener("load", () => {
    frameLoaded = true;
    postToFrame({ type: "init", config: pendingConfig });
  });

  window.addEventListener("message", (event) => {
    if (event.source !== frameEl.contentWindow) return;
    const data = event.data;
    if (!data || typeof data !== "object") return;

    const tauri = window.__TAURI__;
    if (data.type === "updateConfig" && data.config && typeof data.config === "object") {
      tauri?.core?.invoke("control_update_config", { config: data.config }).catch(() => {});
    } else if (data.type === "copyText" && typeof data.text === "string") {
      navigator.clipboard?.writeText(data.text).catch(() => {});
    }
  });

  async function init() {
    const tauri = window.__TAURI__;
    if (!tauri?.event?.listen || !tauri?.core?.invoke) return;
    await tauri.event.listen("control:state", (event) => {
      applyControlState(event.payload);
    });
    const initial = await tauri.core.invoke("control_ready").catch(() => null);
    applyControlState(initial);
  }

  void init();
})();
