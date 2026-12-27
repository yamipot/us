import { ensureAttached, detachCdp } from "./cdp-paste.js";

const multiraidStartUrl = "https://game.granbluefantasy.jp/rest/multiraid/start.json";
const pendingRequests = new Map();

function isMultiraidStart(url) {
    if (!url) return false;
    try {
        const parsed = new URL(url);
        return `${parsed.origin}${parsed.pathname}` === multiraidStartUrl;
    } catch {
        return false;
    }
}

function decodeBody(body, base64Encoded) {
    if (!base64Encoded) return body;
    const bytes = Uint8Array.from(atob(body), (char) => char.charCodeAt(0));
    return new TextDecoder().decode(bytes);
}

function getTabPending(tabId) {
    let requests = pendingRequests.get(tabId);
    if (!requests) {
        requests = new Set();
        pendingRequests.set(tabId, requests);
    }
    return requests;
}

chrome.debugger.onDetach.addListener(({ tabId }) => {
    pendingRequests.delete(tabId);
});

chrome.debugger.onEvent.addListener((source, method, params) => {
    const tabId = source.tabId;
    if (tabId == null) return;

    if (method === "Network.responseReceived") {
        if (params.response?.status === 200 && isMultiraidStart(params.response?.url)) {
            getTabPending(tabId).add(params.requestId);
        }
        return;
    }

    if (method === "Network.loadingFailed") {
        pendingRequests.get(tabId)?.delete(params.requestId);
        return;
    }

    if (method !== "Network.loadingFinished") return;
    const requests = pendingRequests.get(tabId);
    if (!requests?.delete(params.requestId)) return;

    handleMultiraidStart(tabId, params.requestId).catch((error) => {
        console.warn("[GBF Battle ID] Could not read raid start response.", error);
    });
});

async function handleMultiraidStart(tabId, requestId) {
    const { body, base64Encoded } = await chrome.debugger.sendCommand(
        { tabId },
        "Network.getResponseBody",
        { requestId }
    );
    const data = JSON.parse(decodeBody(body, base64Encoded));
    const battleId = typeof data?.twitter?.battle_id === "string" ? data.twitter.battle_id.trim() : "";
    if (!battleId) return;
    await chrome.tabs.sendMessage(tabId, { type: "raidBattleId", battleId }, { frameId: 0 });
}

export async function startWatchingRaid(tabId) {
    await ensureAttached(tabId);
    await chrome.debugger.sendCommand({ tabId }, "Network.enable");
}

export async function stopWatchingRaid(tabId) {
    pendingRequests.delete(tabId);
    try {
        await chrome.debugger.sendCommand({ tabId }, "Network.disable");
    } catch {
        // Ignore if the tab was already detached or closed.
    }
    await detachCdp(tabId);
}
