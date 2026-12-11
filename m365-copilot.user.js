// ==UserScript==
// @name         m365-copilot-gpt-deep-thinking
// @description  仅在新对话默认自动切换 Copilot 到「GPT-6.2」，手动切换其他模型或切换到历史对话时不再强制覆盖
// @namespace    https://loongphy.com
// @author       Loongphy
// @license      PolyForm-Noncommercial-1.0.0; https://polyformproject.org/licenses/noncommercial/1.0.0/
// @icon         https://www.google.com/s2/favicons?sz=64&domain=copilot.cloud.microsoft
// @version      1.7.0
// @match        https://copilot.cloud.microsoft/*
// @match        https://copilot.com/*
// @run-at       document-start
// @grant        none
// @noframes
// ==/UserScript==

(function () {
    'use strict';

    const TONE = 'Gpt_62_Chat';
    const TONE_FALLBACK = 'Reasoning';
    const CHUNK = 'rspackChunk_1js_m365_copilot_app';
    const HINT_KEY = 'm365-copilot-store-chunk';
    const HINT_TTL = 48 * 3600 * 1000;
    const POLL_INTERVAL = 800;
    const MENU_INTERACT_TTL = 3000;
    const MENU_ITEM_SEL = '[role^="menuitem"], [role="option"], [role="menu"], [role="listbox"], .fui-MenuPopover, .fui-MenuList, .fui-PopoverSurface';

    const RS = '\x1e';
    let wantTone = TONE;
    let manualOverride = false;
    let autoApplied = false;
    let lastMenuInteractAt = 0;
    let lastAnyInteractAt = 0;
    let lastConvKey = null;

    function patchPayload(text) {
        const records = text.split(RS);
        let changed = false;
        for (let i = 0; i < records.length; i++) {
            const rec = records[i];
            if (!rec || rec[0] !== '{') continue;
            let msg;
            try { msg = JSON.parse(rec); } catch (_) { continue; }
            const a0 = msg && msg.arguments && msg.arguments[0];
            if (msg.target === 'chat' && a0 && typeof a0 === 'object' && 'tone' in a0 && a0.tone !== wantTone) {
                a0.tone = wantTone;
                records[i] = JSON.stringify(msg);
                changed = true;
            }
        }
        return changed ? records.join(RS) : text;
    }

    let req = null;
    let storeApi = null;
    let convApi = null;
    let hinted = false;
    let scannedAt = -1;
    let convScannedAt = -1;

    function prefetchHint() {
        try {
            const h = JSON.parse(localStorage.getItem(HINT_KEY) || 'null');
            if (h && h.chunk != null && Date.now() - (h.ts || 0) < HINT_TTL && req.e) {
                Promise.resolve(req.e(h.chunk)).catch(() => {});
            }
        } catch (_) {}
    }

    function learnHint(modId) {
        try {
            const arr = self[CHUNK];
            for (let i = arr.length - 1; i >= 0; i--) {
                const c = arr[i];
                if (Array.isArray(c) && c[1] && typeof c[1] === 'object' && modId in c[1]) {
                    const h = JSON.stringify({ chunk: c[0][0], ts: Date.now() });
                    if (localStorage.getItem(HINT_KEY) !== h) localStorage.setItem(HINT_KEY, h);
                    return;
                }
            }
        } catch (_) {}
    }

    function getReq() {
        if (req) return req;
        const arr = self[CHUNK];
        if (!arr) return null;
        arr.push([[Symbol()], {}, r => { req = r; }]);
        if (!req) return null;
        if (!hinted) { hinted = true; prefetchHint(); }
        return req;
    }

    function selStore() {
        if (storeApi) return storeApi;
        const r = getReq();
        if (!r || !r.m) return null;
        const n = Object.keys(r.m).length;
        if (n === scannedAt) return null;
        scannedAt = n;
        for (const id in r.m) {
            try {
                const src = r.m[id] && r.m[id].toString();
                if (src && src.includes('createStore') && src.includes('currentEffortLevel')) {
                    const m = r(id);
                    if (!m || typeof m !== 'object') continue;
                    let getState = null;
                    let setState = null;
                    for (const fn of Object.values(m)) {
                        if (typeof fn !== 'function') continue;
                        const fnSrc = fn.toString();
                        if (!getState && fn.length === 0 && fnSrc.includes('getState') && !fnSrc.includes('setState')) {
                            const s = fn();
                            if (s && typeof s === 'object' && 'currentModel' in s) getState = fn;
                        } else if (!setState && fn.length === 1 && fnSrc.includes('setState') && fnSrc.includes('currentModel')) {
                            setState = fn;
                        }
                    }
                    if (getState && setState) {
                        storeApi = { getState, setState };
                        learnHint(id);
                        return storeApi;
                    }
                }
            } catch (_) {}
        }
        return null;
    }

    function convStore() {
        if (convApi) return convApi;
        const r = getReq();
        if (!r || !r.m) return null;
        const n = Object.keys(r.m).length;
        if (n === convScannedAt) return null;
        convScannedAt = n;
        for (const id in r.m) {
            try {
                const src = r.m[id] && r.m[id].toString();
                if (src && src.includes('chatResetSignal') && src.includes('currentConversationId') && src.includes('createStore')) {
                    const m = r(id);
                    if (!m || typeof m !== 'object') continue;
                    for (const v of Object.values(m)) {
                        if (v && typeof v === 'object' && typeof v.getState === 'function') {
                            const st = v.getState();
                            if (st && typeof st === 'object' && 'chatResetSignal' in st && 'currentConversationId' in st) {
                                convApi = v;
                                return convApi;
                            }
                        }
                    }
                }
            } catch (_) {}
        }
        return null;
    }

    function getConvState() {
        const api = convStore();
        if (!api) return null;
        try { return api.getState(); } catch (_) { return null; }
    }

    function hasExistingConvInUrl() {
        const p = location.pathname || '';
        const q = location.search || '';
        return /\/(?:conversation|chats)\/[^/?#]+/i.test(p) ||
            /(?:^|[?&])(?:conversationId|chatId|threadId)=[^&]+/i.test(q);
    }

    function isNewBlankChat(st) {
        if (hasExistingConvInUrl()) return false;
        if (!st) return false;
        if (st.currentConversationId) return false;
        if (st.isChatActive) return false;
        if (st.isLoadingChat || st.isReloadConversationLoading) return false;
        if (st.turnCount > 0) return false;
        if (Array.isArray(st.chatHistory) && st.chatHistory.length > 0) return false;
        if (Array.isArray(st.initialChatHistory) && st.initialChatHistory.length > 0) return false;
        return true;
    }

    function checkConversationSwitch(st) {
        if (!st) return;
        const convId = st.currentConversationId || '';
        const resetSig = st.chatResetSignal || 0;
        const newChatSig = st.newChatSignal || 0;
        if (!lastConvKey) {
            lastConvKey = { convId, resetSig, newChatSig };
            return;
        }
        const switched =
            resetSig !== lastConvKey.resetSig ||
            newChatSig !== lastConvKey.newChatSig ||
            (Boolean(lastConvKey.convId) && convId !== lastConvKey.convId);
        lastConvKey = { convId, resetSig, newChatSig };
        if (switched) {
            manualOverride = false;
            autoApplied = false;
            lastMenuInteractAt = 0;
            lastAnyInteractAt = 0;
        }
    }

    function optionIds(s) {
        const out = [];
        const opts = s && s.resolvedModels && s.resolvedModels.availableModelSelectionOptions;
        for (const o of opts || []) {
            if (o && o.id) out.push(o.id);
            if (Array.isArray(o && o.itemGroup)) {
                for (const x of o.itemGroup) if (x && x.id) out.push(x.id);
            }
        }
        return out;
    }

    function syncTone() {
        const st = getConvState();
        checkConversationSwitch(st);
        if (!isNewBlankChat(st)) return;
        const api = selStore();
        if (!api) return;
        let s;
        try { s = api.getState(); } catch (_) { return; }
        if (!s) return;
        const ids = optionIds(s);
        const want = ids.length && !ids.includes(TONE) && ids.includes(TONE_FALLBACK)
            ? TONE_FALLBACK : TONE;
        wantTone = want;
        const cur = s.currentModel;
        if (manualOverride) {
            if (cur === want) {
                manualOverride = false;
            }
            return;
        }
        if (cur === want) {
            autoApplied = true;
            return;
        }
        const now = Date.now();
        const defaultModel = s.defaultInitialModel || 'Magic';
        const recentlyInteractedMenu = (now - lastMenuInteractAt) < MENU_INTERACT_TTL;
        const recentlyInteractedAny = (now - lastAnyInteractAt) < MENU_INTERACT_TTL;
        const isNonDefaultUserPick = ids.includes(want) && ids.includes(cur) && cur !== defaultModel && recentlyInteractedAny;
        if (autoApplied && (recentlyInteractedMenu || isNonDefaultUserPick)) {
            manualOverride = true;
            return;
        }
        try {
            api.setState({ currentModel: want });
            autoApplied = true;
        } catch (_) {}
    }

    const origSend = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data) {
        if (typeof data === 'string' && data.indexOf('"target":"chat"') !== -1) {
            try {
                syncTone();
                if (!manualOverride && isNewBlankChat(getConvState())) {
                    data = patchPayload(data);
                }
            } catch (_) {}
        }
        return origSend.call(this, data);
    };

    function isMenuTarget(target) {
        const el = target && target.nodeType === 1 ? target : target && target.parentElement;
        return Boolean(el && el.closest && el.closest(MENU_ITEM_SEL));
    }

    function onMenuInteract() {
        lastMenuInteractAt = Date.now();
        setTimeout(syncTone, 60);
        setTimeout(syncTone, 300);
    }

    document.addEventListener('pointerdown', (e) => {
        lastAnyInteractAt = Date.now();
        if (isMenuTarget(e.target)) onMenuInteract();
    }, { capture: true, passive: true });

    document.addEventListener('click', (e) => {
        lastAnyInteractAt = Date.now();
        if (isMenuTarget(e.target)) onMenuInteract();
    }, { capture: true, passive: true });

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
            lastAnyInteractAt = Date.now();
            if (isMenuTarget(e.target)) onMenuInteract();
        }
    }, { capture: true, passive: true });

    setInterval(syncTone, POLL_INTERVAL);
})();
