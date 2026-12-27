(() => {
    const settings = { autoCopy: true, watch_raid: true, pasteMode: "cdp_ctrl_v" };
    let copied = null;
    let raidBattleId = null;

    function syncWatchRaid() {
        chrome.runtime.sendMessage({ type: "watchRaid", enabled: settings.watch_raid })
            .then((response) => {
                if (response && !response.ok) {
                    console.warn("[GBF Battle ID] Could not update raid watch.", response.error);
                }
            })
            .catch((error) => {
                console.warn("[GBF Battle ID] Could not update raid watch.", error);
            });
    }

    // Register before async storage load so early raid start events are not missed.
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
        if (message.type === "raidBattleId" && settings.watch_raid) {
            raidBattleId = message.battleId;
            return;
        }
        if (message.type === "copyRaidId") {
            if (!raidBattleId) {
                console.warn("[GBF Battle ID] No raid battle ID captured in this tab.");
                sendResponse({ ok: false, error: "No raid battle ID captured in this tab." });
                return;
            }
            navigator.clipboard.writeText(raidBattleId).then(
                () => sendResponse({ ok: true }),
                (error) => {
                    console.warn("[GBF Battle ID] Could not copy the raid battle ID.", error);
                    sendResponse({ ok: false, error: error.message });
                }
            );
            return true;
        }
    });

    function copyRescueId() {
        if (!settings.autoCopy) return;
        const node = document.querySelector(".pop-start-assist.pop-show .prt-battle-id");
        if (!node) { copied = null; return; }
        const id = node.textContent.trim();
        if (id && node !== copied) {
            copied = node;
            navigator.clipboard.writeText(id).catch((error) => {
                console.warn("[GBF Battle ID] Could not copy the rescue ID.", error);
            });
        }
    }

    chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== "local") return;
        if (changes.autoCopy) {
            settings.autoCopy = changes.autoCopy.newValue !== false;
            copied = null;
            copyRescueId();
        }
        if (changes.watch_raid) {
            settings.watch_raid = changes.watch_raid.newValue !== false;
            syncWatchRaid();
        }
        if (changes.pasteMode) {
            settings.pasteMode = changes.pasteMode.newValue ?? "cdp_ctrl_v";
        }
    });

    chrome.storage.local.get(settings).then((stored) => {
        Object.assign(settings, stored);
        if (settings.watch_raid) syncWatchRaid();

        new MutationObserver(copyRescueId).observe(document, {
            childList: true, subtree: true, attributes: true, attributeFilter: ["class"]
        });
        copyRescueId();
    });

    document.addEventListener("focusin", (event) => {
        const mode = settings.pasteMode;
        const input = event.target;
        if (mode === "disable" || !input.matches(".prt-input-form .frm-battle-key") || input.value) return;
        setTimeout(async () => {
            try {
                if (!input.isConnected || document.activeElement !== input || input.value) return;
                const id = (await navigator.clipboard.readText()).trim();
                if (!/^[a-z0-9]{8}$/i.test(id)) return;
                // Clipboard access is asynchronous; preserve any typing or navigation since focus.
                if (!input.isConnected || document.activeElement !== input || input.value) return;
                if (mode === "cdp_ctrl_v") {
                    const response = await chrome.runtime.sendMessage({ type: "cdpCtrlV" });
                    if (!response.ok) throw new Error(response.error);
                } else if (mode === "paste_event" && !document.execCommand("paste")) {
                    console.warn("[GBF Battle ID] The browser rejected the paste command.");
                }
            } catch (error) {
                console.warn("[GBF Battle ID] Could not paste the battle ID.", error);
            }
        }, 100 + Math.floor(Math.random() * 201));
    });
})();
