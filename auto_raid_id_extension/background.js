import { pasteWithCdp } from "./cdp-paste.js";
import { startWatchingRaid, stopWatchingRaid } from "./cdp-raid-watch.js";

const pasteModes = ["disable", "paste_event", "cdp_ctrl_v"];
const menuScope = {
    contexts: ["all"],
    documentUrlPatterns: ["https://game.granbluefantasy.jp/*"]
};

chrome.runtime.onInstalled.addListener(async () => {
    const settings = await chrome.storage.local.get({
        autoCopy: true,
        watch_raid: true,
        pasteMode: "cdp_ctrl_v"
    });
    await chrome.contextMenus.removeAll();
    chrome.contextMenus.create({
        ...menuScope, id: "copyRaidId", title: "Copy Battle ID"
    });
    chrome.contextMenus.create({
        ...menuScope, id: "copySeparator", type: "separator"
    });
    chrome.contextMenus.create({
        ...menuScope, id: "watch_raid", title: "Debugger Watch Raid",
        type: "checkbox", checked: settings.watch_raid
    });
    chrome.contextMenus.create({
        ...menuScope, id: "autoCopy", title: "Copy on Assist Popup",
        type: "checkbox", checked: settings.autoCopy
    });
    chrome.contextMenus.create({ ...menuScope, id: "autoPaste", title: "Paste Battle ID" });
    for (const mode of pasteModes) {
        chrome.contextMenus.create({
            ...menuScope, id: mode, parentId: "autoPaste", title: mode,
            type: "radio", checked: settings.pasteMode === mode
        });
    }
});

async function copyRaidId(tabId) {
    if (tabId == null) {
        const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        tabId = tab?.id;
    }
    if (tabId == null) return { ok: false, error: "No active tab in last focused window." };
    return await chrome.tabs.sendMessage(tabId, { type: "copyRaidId" }, { frameId: 0 });
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
    if (info.menuItemId === "copyRaidId") {
        copyRaidId(tab?.id).catch((error) => {
            console.warn("[GBF Battle ID] Could not copy the watched raid ID.", error);
        });
    } else if (info.menuItemId === "watch_raid") {
        await chrome.storage.local.set({ watch_raid: info.checked });
    } else if (info.menuItemId === "autoCopy") {
        await chrome.storage.local.set({ autoCopy: info.checked });
    } else if (pasteModes.includes(info.menuItemId)) {
        await chrome.storage.local.set({ pasteMode: info.menuItemId });
    }
});

chrome.runtime.onMessageExternal.addListener((message, _sender, sendResponse) => {
    if (message?.type !== "copyRaidId") return;
    copyRaidId().then(
        (result) => sendResponse(result),
        (error) => sendResponse({ ok: false, error: error.message })
    );
    return true;
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (sender.frameId !== 0 ||
        !sender.url?.startsWith("https://game.granbluefantasy.jp/")) return;

    if (message.type === "cdpCtrlV") {
        pasteWithCdp(sender.tab.id).then(
            () => sendResponse({ ok: true }),
            (error) => sendResponse({ ok: false, error: error.message })
        );
        return true;
    }

    if (message.type === "watchRaid") {
        const action = message.enabled
            ? startWatchingRaid(sender.tab.id)
            : stopWatchingRaid(sender.tab.id);
        action.then(
            () => sendResponse({ ok: true }),
            (error) => sendResponse({ ok: false, error: error.message })
        );
        return true;
    }
});
