const attachingTabs = new Map();
let sessionQueue = Promise.resolve();

function updateAttachedTabs(mutate) {
    sessionQueue = sessionQueue.then(async () => {
        const { cdpAttachedTabs = [] } = await chrome.storage.session.get("cdpAttachedTabs");
        const next = mutate(cdpAttachedTabs);
        if (next) await chrome.storage.session.set({ cdpAttachedTabs: next });
    });
    return sessionQueue;
}

function addAttachedTab(tabId) {
    return updateAttachedTabs((tabs) => (tabs.includes(tabId) ? null : [...tabs, tabId]));
}

function removeAttachedTab(tabId) {
    return updateAttachedTabs((tabs) => (tabs.includes(tabId) ? tabs.filter((id) => id !== tabId) : null));
}

async function isAlreadyAttached(tabId) {
    await sessionQueue;
    const { cdpAttachedTabs = [] } = await chrome.storage.session.get("cdpAttachedTabs");
    if (!cdpAttachedTabs.includes(tabId)) return false;
    const targets = await chrome.debugger.getTargets();
    const stillAttached = targets.some((target) => target.tabId === tabId && target.attached);
    if (!stillAttached) await removeAttachedTab(tabId);
    return stillAttached;
}

chrome.debugger.onDetach.addListener(({ tabId }) => {
    attachingTabs.delete(tabId);
    removeAttachedTab(tabId);
});

export async function ensureAttached(tabId) {
    let pending = attachingTabs.get(tabId);
    if (!pending) {
        pending = (async () => {
            if (await isAlreadyAttached(tabId)) return;
            await chrome.debugger.attach({ tabId }, "1.3");
            await addAttachedTab(tabId);
        })().finally(() => {
            attachingTabs.delete(tabId);
        });
        attachingTabs.set(tabId, pending);
    }
    await pending;
}

export async function detachCdp(tabId) {
    await removeAttachedTab(tabId);
    try {
        await chrome.debugger.detach({ tabId });
    } catch {
        // Ignore if the tab was already detached or closed.
    }
}

export async function pasteWithCdp(tabId) {
    const target = { tabId };
    await ensureAttached(tabId);
    const keys = [
        ["rawKeyDown", "Control", "ControlLeft", 17, 2],
        ["rawKeyDown", "v", "KeyV", 86, 2],
        ["keyUp", "v", "KeyV", 86, 2],
        ["keyUp", "Control", "ControlLeft", 17, 0]
    ];
    for (const [type, key, code, windowsVirtualKeyCode, modifiers] of keys) {
        await chrome.debugger.sendCommand(target, "Input.dispatchKeyEvent", {
            type, key, code, windowsVirtualKeyCode, modifiers
        });
    }
}
