// ==UserScript==
// @name         ChatGPT Message Queue
// @namespace    https://loongphy.com
// @version      1.2.0
// @icon         https://www.google.com/s2/favicons?sz=64&domain=chatgpt.com
// @description  Minimalist tucked automatic message queue, steer ("插话"), and keep-reading-position scroll lock controls for ChatGPT (Chat mode only)
// @author       Loongphy
// @license      PolyForm-Noncommercial-1.0.0; https://polyformproject.org/licenses/noncommercial/1.0.0/
// @match        https://chatgpt.com/*
// @match        https://chat.openai.com/*
// @grant        GM_registerMenuCommand
// @grant        GM_unregisterMenuCommand
// @grant        unsafeWindow
// @noframes
// @run-at       document-start
// ==/UserScript==

(function() {
    'use strict';

    const LOADED_ATTR = 'data-chatgpt-message-queue-loaded';
    const rootWin = (() => {
        try {
            return typeof unsafeWindow !== 'undefined' && unsafeWindow ? unsafeWindow : window;
        } catch {
            return window;
        }
    })();
    if (rootWin.__chatgptMessageQueueLoaded || document.documentElement?.hasAttribute(LOADED_ATTR)) {
        return;
    }
    rootWin.__chatgptMessageQueueLoaded = true;
    if (document.documentElement) {
        document.documentElement.setAttribute(LOADED_ATTR, 'true');
    }

    const QUEUE_STORAGE_KEY = 'chatgpt-message-queue-enabled';
    const DEFAULT_QUEUE_ENABLED = true;
    const KEEP_SCROLL_STORAGE_KEY = 'chatgpt-message-queue-keep-scroll';
    const DEFAULT_KEEP_SCROLL_ENABLED = true;
    const QUEUE_HOST_ID = 'chatgpt-message-queue';
    const QUEUE_STYLE_ID = 'chatgpt-message-queue-style';
    const QUEUE_SEND_BTN_ATTR = 'data-chatgpt-queue-send';
    const QUEUE_SEND_BTN_CLASS = 'chatgpt-queue-send-btn';
    const QUEUE_STOP_HIDDEN_CLASS = 'chatgpt-queue-stop-hidden';
    const CHAT_SCROLLER_SEL = '.thread-scroll-container, [data-app-action-timeline-scroll]';
    const SCROLL_BOTTOM_BTN_SEL = 'button[aria-label*="Scroll to bottom" i], button[aria-label*="滚动到底部"], button[class*="scroll-to-bottom"]';
    const TOC_NAV_SEL = '#cgpt-always-toc, button[data-toc-item-index]';
    const QUEUE_MUTATION_QUIET_MS = 1200;
    const QUEUE_MANUAL_SEND_GRACE_MS = 1500;
    const QUEUE_RETRY_DELAY_MS = 2500;
    const SEND_ARM_MS = 15000;

    const NON_CHAT_PATH_RE = /^\/(?:codex|work|tasks|images|library|plugins|gpts|apps|settings|admin|auth)\b/i;
    const SEND_LABEL_RE = /\bsend\b|submit|发送|傳送|送信|보내/i;
    const STOP_BTN_RE = /\bstop\b|stop streaming|stop generating|停止|中止|중지/i;
    const VOICE_BTN_RE = /voice|dictat|record|mic|语音|听写/i;

    const COMPOSER_POPUP_SEL = [
        '[data-mention-list-scroll-area]',
        '[role="listbox"]',
        '[role="menu"]',
        '[data-radix-popper-content-wrapper] [role="listbox"]',
        '[data-radix-popper-content-wrapper] [role="menu"]',
    ].join(', ');

    const styleEls = {};
    function ensureStyle(id, css) {
        let el = styleEls[id] || document.getElementById(id);
        if (!css) {
            if (el) {
                el.remove();
                delete styleEls[id];
            }
            return null;
        }
        if (!el) {
            el = document.createElement('style');
            el.id = id;
            styleEls[id] = el;
        }
        el.textContent = css;
        const parent = document.head || document.documentElement;
        if (parent && el.parentNode !== parent) {
            parent.appendChild(el);
        }
        return el;
    }

    function readPref(key, fallback) {
        try {
            const raw = localStorage.getItem(key);
            if (raw === null) return fallback;
            return raw === 'true' || raw === '1';
        } catch {
            return fallback;
        }
    }

    function writePref(key, value) {
        try {
            localStorage.setItem(key, value ? 'true' : 'false');
        } catch {
            /* ignore persistence errors */
        }
    }

    const menuIds = [];
    function resetMenus() {
        if (typeof GM_unregisterMenuCommand === 'function') {
            while (menuIds.length) GM_unregisterMenuCommand(menuIds.pop());
        }
    }
    function refreshMenu() {
        resetMenus();
        if (typeof GM_registerMenuCommand !== 'function') return;
        menuIds.push(GM_registerMenuCommand(`消息自动排队：${queueState.enabled ? '开' : '关'}`, () => {
            queueState.enabled = !queueState.enabled;
            writePref(QUEUE_STORAGE_KEY, queueState.enabled);
            applyQueueState();
            refreshMenu();
        }));
        menuIds.push(GM_registerMenuCommand(`发送时保持阅读位置：${keepScrollState.enabled ? '开' : '关'}`, () => {
            keepScrollState.enabled = !keepScrollState.enabled;
            writePref(KEEP_SCROLL_STORAGE_KEY, keepScrollState.enabled);
            if (!keepScrollState.enabled) releaseKeepScrollLock();
            refreshMenu();
        }));
    }

    function createSvgIcon(viewBox, pathDefs, size = 16) {
        const svgNS = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(svgNS, 'svg');
        svg.setAttribute('viewBox', viewBox);
        svg.setAttribute('width', String(size));
        svg.setAttribute('height', String(size));
        svg.setAttribute('aria-hidden', 'true');
        for (const def of pathDefs) {
            const path = document.createElementNS(svgNS, 'path');
            path.setAttribute('d', def);
            svg.appendChild(path);
        }
        return svg;
    }

    function sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    const QUEUE_STYLES = `
        #${QUEUE_HOST_ID}, .${QUEUE_SEND_BTN_CLASS} {
            --cmq-bg: #ffffff;
            --cmq-surface-hover: rgba(13, 13, 13, .05);
            --cmq-border: rgba(13, 13, 13, .11);
            --cmq-fg: #0d0d0d;
            --cmq-icon: rgba(13, 13, 13, .45);
            --cmq-action: rgba(13, 13, 13, .55);
            --cmq-accent: #0b57d0;
            --cmq-danger: #c5221f;
            --cmq-danger-bg: rgba(197, 34, 31, .10);
            --cmq-badge-bg: rgba(13, 13, 13, .07);
            --cmq-send-bg: #0d0d0d;
            --cmq-send-fg: #ffffff;
            color-scheme: light;
        }
        html[data-theme="dark"] #${QUEUE_HOST_ID},
        html.dark #${QUEUE_HOST_ID},
        html[data-theme="dark"] .${QUEUE_SEND_BTN_CLASS},
        html.dark .${QUEUE_SEND_BTN_CLASS} {
            --cmq-bg: #141414;
            --cmq-surface-hover: rgba(255, 255, 255, .06);
            --cmq-border: rgba(255, 255, 255, .10);
            --cmq-fg: #ededed;
            --cmq-icon: rgba(237, 237, 237, .48);
            --cmq-action: rgba(237, 237, 237, .58);
            --cmq-accent: #8ab4f8;
            --cmq-danger: #f28b82;
            --cmq-danger-bg: rgba(242, 139, 130, .14);
            --cmq-badge-bg: rgba(255, 255, 255, .08);
            --cmq-send-bg: #ffffff;
            --cmq-send-fg: #0d0d0d;
            color-scheme: dark;
        }
        @media (prefers-color-scheme: dark) {
            html:not([data-theme="light"]):not(.light) #${QUEUE_HOST_ID},
            html:not([data-theme="light"]):not(.light) .${QUEUE_SEND_BTN_CLASS} {
                --cmq-bg: #141414;
                --cmq-surface-hover: rgba(255, 255, 255, .06);
                --cmq-border: rgba(255, 255, 255, .10);
                --cmq-fg: #ededed;
                --cmq-icon: rgba(237, 237, 237, .48);
                --cmq-action: rgba(237, 237, 237, .58);
                --cmq-accent: #8ab4f8;
                --cmq-danger: #f28b82;
                --cmq-danger-bg: rgba(242, 139, 130, .14);
            --cmq-badge-bg: rgba(255, 255, 255, .08);
                --cmq-send-bg: #ffffff;
                --cmq-send-fg: #0d0d0d;
                color-scheme: dark;
            }
        }
        #${QUEUE_HOST_ID} {
            position: relative;
            z-index: 1;
            width: calc(100% - 56px);
            max-width: 100%;
            box-sizing: border-box;
            margin: 0 auto -14px;
            padding: 4px 10px 18px;
            border: 1px solid var(--cmq-border);
            border-bottom: 0;
            border-radius: 14px 14px 0 0;
            background: var(--cmq-bg);
            color: var(--cmq-fg);
            font-family: inherit;
            font-size: 13.5px;
        }
        #${QUEUE_HOST_ID} + form {
            position: relative;
            z-index: 2;
        }
        @media (max-width: 640px) {
            #${QUEUE_HOST_ID} {
                width: calc(100% - 24px);
            }
        }
        #${QUEUE_HOST_ID} .chatgpt-queue-list {
            display: flex;
            flex-direction: column;
            gap: 2px;
            max-height: 152px;
            overflow-y: auto;
            scrollbar-width: thin;
        }
        #${QUEUE_HOST_ID} .chatgpt-queue-item {
            display: flex;
            align-items: center;
            gap: 10px;
            min-height: 32px;
            padding: 3px 4px 3px 6px;
            border-radius: 8px;
            background: transparent;
            box-sizing: border-box;
        }
        #${QUEUE_HOST_ID} .chatgpt-queue-item:hover {
            background: var(--cmq-surface-hover);
        }
        #${QUEUE_HOST_ID} .chatgpt-queue-lead {
            flex: 0 0 auto;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            width: 15px;
            height: 15px;
            color: var(--cmq-icon);
        }
        #${QUEUE_HOST_ID} .chatgpt-queue-lead svg,
        #${QUEUE_HOST_ID} .chatgpt-queue-steer svg,
        #${QUEUE_HOST_ID} .chatgpt-queue-icon-btn svg {
            display: block;
            fill: none;
            stroke: currentColor;
            stroke-width: 1.7;
            stroke-linecap: round;
            stroke-linejoin: round;
        }
        #${QUEUE_HOST_ID} .chatgpt-queue-lead svg {
            width: 15px;
            height: 15px;
        }
        #${QUEUE_HOST_ID} .chatgpt-queue-quote-badge {
            flex: 0 0 auto;
            display: inline-flex;
            align-items: center;
            gap: 4px;
            height: 20px;
            padding: 0 7px;
            border-radius: 999px;
            background: var(--cmq-badge-bg);
            color: var(--cmq-action);
            font-size: 11px;
            line-height: 1;
            white-space: nowrap;
        }
        #${QUEUE_HOST_ID} .chatgpt-queue-quote-badge svg {
            width: 11px;
            height: 11px;
            display: block;
            fill: currentColor;
        }
        #${QUEUE_HOST_ID} .chatgpt-queue-body {
            flex: 1 1 auto;
            min-width: 0;
            display: flex;
            align-items: center;
            gap: 6px;
        }
        #${QUEUE_HOST_ID} .chatgpt-queue-text {
            flex: 1 1 auto;
            min-width: 0;
            overflow: hidden;
            color: var(--cmq-fg);
            text-align: left;
            font-size: 13.5px;
            line-height: 1.4;
            white-space: nowrap;
            text-overflow: ellipsis;
        }
        #${QUEUE_HOST_ID} .chatgpt-queue-actions {
            flex: 0 0 auto;
            display: flex;
            align-items: center;
            gap: 4px;
        }
        #${QUEUE_HOST_ID} .chatgpt-queue-steer {
            display: inline-flex;
            align-items: center;
            gap: 4px;
            height: 26px;
            padding: 0 6px;
            border: 0;
            border-radius: 6px;
            background: transparent;
            color: var(--cmq-action);
            cursor: pointer;
            font: inherit;
            font-size: 13px;
            font-weight: 400;
            line-height: 1;
            white-space: nowrap;
        }
        #${QUEUE_HOST_ID} .chatgpt-queue-steer svg {
            width: 14px;
            height: 14px;
        }
        #${QUEUE_HOST_ID} .chatgpt-queue-steer:hover:not(:disabled) {
            background: var(--cmq-surface-hover);
            color: var(--cmq-fg);
        }
        #${QUEUE_HOST_ID} .chatgpt-queue-steer:disabled {
            cursor: default;
            opacity: .38;
        }
        #${QUEUE_HOST_ID} .chatgpt-queue-icon-btn {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            width: 26px;
            height: 26px;
            padding: 0;
            border: 0;
            border-radius: 6px;
            background: transparent;
            color: var(--cmq-action);
            cursor: pointer;
        }
        #${QUEUE_HOST_ID} .chatgpt-queue-icon-btn svg {
            width: 14px;
            height: 14px;
        }
        #${QUEUE_HOST_ID} .chatgpt-queue-edit:hover {
            background: var(--cmq-surface-hover);
            color: var(--cmq-fg);
        }
        #${QUEUE_HOST_ID} .chatgpt-queue-delete:hover {
            background: var(--cmq-danger-bg);
            color: var(--cmq-danger);
        }
        #${QUEUE_HOST_ID} button:focus-visible {
            outline: 2px solid var(--cmq-accent);
            outline-offset: 1px;
        }
        .${QUEUE_STOP_HIDDEN_CLASS} {
            display: none !important;
        }
        .${QUEUE_SEND_BTN_CLASS} {
            position: relative;
            flex: 0 0 auto;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            width: 36px;
            height: 36px;
            padding: 0;
            margin: 0;
            border: 0;
            border-radius: 9999px;
            background-color: var(--cmq-send-bg);
            color: var(--cmq-send-fg);
            cursor: pointer;
            box-sizing: border-box;
            -webkit-tap-highlight-color: transparent;
        }
        .${QUEUE_SEND_BTN_CLASS}:hover {
            opacity: .88;
        }
        .${QUEUE_SEND_BTN_CLASS}:focus-visible {
            outline: 2px solid var(--cmq-accent);
            outline-offset: 2px;
        }
        .${QUEUE_SEND_BTN_CLASS} svg {
            display: block;
            width: 18px;
            height: 18px;
            fill: currentColor;
            pointer-events: none;
        }
    `;

    const queueState = {
        enabled: readPref(QUEUE_STORAGE_KEY, DEFAULT_QUEUE_ENABLED),
        queues: new Map(),
        nextId: 1,
        href: location.href,
        host: null,
        renderSignature: '',
        sendBtn: null,
        sendBtnHiddenSlot: null,
        sendBtnTarget: null,
        sendBtnTimer: 0,
        sendBtnWatchTimer: 0,
        stopSlotObserver: null,
        pumping: false,
        steering: false,
        pumpTimer: 0,
        monitorTimer: 0,
        nextAttemptAt: 0,
        lastResponseMutationAt: 0,
        lastManualSendAt: 0,
        lastSendIntentAt: 0,
        lastSendIntentHref: '',
    };

    const keepScrollState = {
        enabled: readPref(KEEP_SCROLL_STORAGE_KEY, DEFAULT_KEEP_SCROLL_ENABLED),
        active: false,
        scroller: null,
        lockedTop: 0,
        anchorKey: null,
        anchorOffset: 0,
        convKey: '',
        startedAt: 0,
        minHoldUntil: 0,
        settleTimer: 0,
        lastSuppressAt: 0,
        internalWrite: false,
    };

    const nativeScrollRefs = {
        scrollTopDesc: null,
    };

    function getChatScroller() {
        const root = getActivePageRoot();
        const candidates = root.querySelectorAll(CHAT_SCROLLER_SEL);
        for (const el of candidates) {
            if (isActiveElement(el)) return el;
        }
        const fallback = document.querySelectorAll(CHAT_SCROLLER_SEL);
        for (const el of fallback) {
            if (isActiveElement(el)) return el;
        }
        return null;
    }

    function setScrollerTopRaw(scroller, top) {
        if (!scroller) return;
        keepScrollState.internalWrite = true;
        try {
            if (nativeScrollRefs.scrollTopDesc && typeof nativeScrollRefs.scrollTopDesc.set === 'function') {
                nativeScrollRefs.scrollTopDesc.set.call(scroller, top);
            } else {
                scroller.scrollTop = top;
            }
        } finally {
            keepScrollState.internalWrite = false;
        }
    }

    function holdChatGptViewport(scroller) {
        try {
            if (!scroller) return false;
            const inner = scroller.querySelector('.relative.shrink-0') || scroller.querySelector('[data-turn-key]');
            if (inner) {
                const fk = Object.keys(inner).find(k => k.startsWith('__reactFiber$'));
                let f = fk && inner[fk];
                for (let i = 0; i < 25 && f; i++, f = f.return) {
                    const sc = f.memoizedProps && f.memoizedProps.scrollController;
                    if (sc && typeof sc.holdViewport === 'function') {
                        sc.holdViewport();
                        return true;
                    }
                }
            }
            const root = scroller.querySelector('[data-chatgpt-conversation-selection-target]') || scroller;
            const rfk = Object.keys(root).find(k => k.startsWith('__reactFiber$'));
            if (!rfk || !root[rfk]) return false;
            const stack = [root[rfk]];
            let visited = 0;
            while (stack.length && visited < 300) {
                const cur = stack.pop();
                visited++;
                if (!cur) continue;
                const sc = cur.memoizedProps && cur.memoizedProps.scrollController;
                if (sc && typeof sc.holdViewport === 'function') {
                    sc.holdViewport();
                    return true;
                }
                if (cur.sibling) stack.push(cur.sibling);
                if (cur.child) stack.push(cur.child);
            }
        } catch {
            /* best-effort React scrollController hold */
        }
        return false;
    }

    function shouldBlockScrollerWrite(el) {
        if (!keepScrollState.enabled || !keepScrollState.active || !el) return false;
        if (el === keepScrollState.scroller) return true;
        return !!(el.matches && el.matches(CHAT_SCROLLER_SEL) && isActiveElement(el));
    }

    function notifySuppressedScroll(scroller) {
        const now = performance.now();
        if (now - keepScrollState.lastSuppressAt >= 120) {
            keepScrollState.lastSuppressAt = now;
            holdChatGptViewport(scroller || keepScrollState.scroller);
        }
    }

    function patchKeepScrollMethods(win) {
        try {
            const proto = win && win.Element && win.Element.prototype;
            if (!proto || proto.__cgptKeepScrollPatched) return;

            const nativeScrollTo = proto.scrollTo;
            const nativeScroll = proto.scroll;
            const nativeScrollBy = proto.scrollBy;
            const nativeScrollIntoView = proto.scrollIntoView;
            const nativeScrollTopDesc = Object.getOwnPropertyDescriptor(proto, 'scrollTop');

            if (!nativeScrollRefs.scrollTopDesc && nativeScrollTopDesc) {
                nativeScrollRefs.scrollTopDesc = nativeScrollTopDesc;
            }

            Object.defineProperty(proto, '__cgptKeepScrollPatched', {
                value: true,
                configurable: true,
            });

            const wrapScrollerFn = (nativeFn) => function(...args) {
                if (!keepScrollState.internalWrite && shouldBlockScrollerWrite(this)) {
                    notifySuppressedScroll(this);
                    return;
                }
                return nativeFn.apply(this, args);
            };

            if (typeof nativeScrollTo === 'function') {
                Object.defineProperty(proto, 'scrollTo', {
                    configurable: true,
                    writable: true,
                    value: wrapScrollerFn(nativeScrollTo),
                });
            }
            if (typeof nativeScroll === 'function') {
                Object.defineProperty(proto, 'scroll', {
                    configurable: true,
                    writable: true,
                    value: wrapScrollerFn(nativeScroll),
                });
            }
            if (typeof nativeScrollBy === 'function') {
                Object.defineProperty(proto, 'scrollBy', {
                    configurable: true,
                    writable: true,
                    value: wrapScrollerFn(nativeScrollBy),
                });
            }
            if (typeof nativeScrollIntoView === 'function') {
                Object.defineProperty(proto, 'scrollIntoView', {
                    configurable: true,
                    writable: true,
                    value: function(...args) {
                        if (keepScrollState.enabled
                            && keepScrollState.active
                            && keepScrollState.scroller
                            && this
                            && keepScrollState.scroller.contains(this)) {
                            notifySuppressedScroll(keepScrollState.scroller);
                            return;
                        }
                        return nativeScrollIntoView.apply(this, args);
                    },
                });
            }
            if (nativeScrollTopDesc && typeof nativeScrollTopDesc.get === 'function' && typeof nativeScrollTopDesc.set === 'function') {
                Object.defineProperty(proto, 'scrollTop', {
                    configurable: true,
                    enumerable: nativeScrollTopDesc.enumerable,
                    get: nativeScrollTopDesc.get,
                    set: function(value) {
                        if (!keepScrollState.internalWrite && shouldBlockScrollerWrite(this)) {
                            notifySuppressedScroll(this);
                            return;
                        }
                        return nativeScrollTopDesc.set.call(this, value);
                    },
                });
            }
        } catch {
            /* best-effort page scroll hook */
        }
    }

    function installKeepScrollPatches() {
        patchKeepScrollMethods(window);
        try {
            if (typeof unsafeWindow !== 'undefined' && unsafeWindow && unsafeWindow !== window) {
                patchKeepScrollMethods(unsafeWindow);
            }
        } catch {
            /* unsafeWindow may be unavailable in some sandboxes */
        }
    }

    function releaseKeepScrollLock() {
        if (keepScrollState.settleTimer) {
            clearInterval(keepScrollState.settleTimer);
            keepScrollState.settleTimer = 0;
        }
        keepScrollState.active = false;
        keepScrollState.scroller = null;
        keepScrollState.anchorKey = null;
        keepScrollState.anchorOffset = 0;
    }

    function armKeepScrollOnSend() {
        if (!keepScrollState.enabled) return;
        const scroller = getChatScroller();
        if (!scroller) return;
        if (!(getUserMessages().length > 0 || scroller.scrollHeight > scroller.clientHeight + 4)) return;

        const now = performance.now();
        keepScrollState.active = true;
        keepScrollState.scroller = scroller;
        keepScrollState.lockedTop = scroller.scrollTop;
        keepScrollState.convKey = currentConversationKey();
        keepScrollState.startedAt = now;
        keepScrollState.minHoldUntil = now + 4000;
        keepScrollState.lastSuppressAt = 0;

        let anchorKey = null;
        let anchorOffset = 0;
        const scRect = scroller.getBoundingClientRect();
        const turns = scroller.querySelectorAll('[data-turn-key]');
        for (const t of turns) {
            const rect = t.getBoundingClientRect();
            if (rect.bottom > scRect.top) {
                anchorKey = t.getAttribute('data-turn-key');
                anchorOffset = rect.top - scRect.top;
                break;
            }
        }
        keepScrollState.anchorKey = anchorKey;
        keepScrollState.anchorOffset = anchorOffset;

        holdChatGptViewport(scroller);
        setTimeout(() => {
            if (keepScrollState.active && keepScrollState.scroller) {
                holdChatGptViewport(keepScrollState.scroller);
            }
        }, 80);

        if (!keepScrollState.settleTimer) {
            keepScrollState.settleTimer = setInterval(() => {
                if (!keepScrollState.active) {
                    releaseKeepScrollLock();
                    return;
                }
                const curKey = currentConversationKey();
                if (curKey !== keepScrollState.convKey
                    && !(keepScrollState.convKey === '/' && /^(?:c|g\/[^/]+\/c)\//.test(curKey))) {
                    releaseKeepScrollLock();
                    return;
                }
                if (performance.now() >= keepScrollState.minHoldUntil && !isChatGptGenerating()) {
                    releaseKeepScrollLock();
                }
            }, 400);
        }
    }

    function isEditableElement(target) {
        return !!(target && target.closest && target.closest('input, textarea, [contenteditable="true"], .ProseMirror'));
    }

    function installKeepScrollReleaseListeners() {
        const isInLockedScroller = (target) => {
            const sc = keepScrollState.scroller;
            if (!sc || !target) return false;
            return target === sc || (target.nodeType === Node.ELEMENT_NODE && sc.contains(target));
        };

        document.addEventListener('wheel', (event) => {
            if (keepScrollState.active && isInLockedScroller(event.target)) {
                releaseKeepScrollLock();
            }
        }, { capture: true, passive: true });

        ['touchstart', 'touchmove'].forEach((ev) => {
            document.addEventListener(ev, (event) => {
                if (keepScrollState.active && isInLockedScroller(event.target)) {
                    releaseKeepScrollLock();
                }
            }, { capture: true, passive: true });
        });

        document.addEventListener('pointerdown', (event) => {
            if (!keepScrollState.active) return;
            const target = event.target;
            if (target && target.closest && target.closest(`${SCROLL_BOTTOM_BTN_SEL}, ${TOC_NAV_SEL}`)) {
                releaseKeepScrollLock();
                return;
            }
            const sc = keepScrollState.scroller;
            if (sc && target === sc) {
                const rect = sc.getBoundingClientRect();
                const scrollbarWidth = sc.offsetWidth - sc.clientWidth;
                if (scrollbarWidth > 0 && event.clientX >= rect.right - scrollbarWidth - 2) {
                    releaseKeepScrollLock();
                }
            }
        }, true);

        document.addEventListener('click', (event) => {
            if (!keepScrollState.active) return;
            const target = event.target;
            if (target && target.closest && target.closest(`${SCROLL_BOTTOM_BTN_SEL}, ${TOC_NAV_SEL}`)) {
                releaseKeepScrollLock();
            }
        }, true);

        document.addEventListener('keydown', (event) => {
            if (!keepScrollState.active || isEditableElement(event.target)) return;
            if (['PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'Home', 'End', ' '].includes(event.key)) {
                releaseKeepScrollLock();
            }
        }, true);

        document.addEventListener('scroll', (event) => {
            if (!keepScrollState.active || !keepScrollState.scroller || keepScrollState.internalWrite) return;
            if (event.target === keepScrollState.scroller) {
                if (Math.abs(keepScrollState.scroller.scrollTop - keepScrollState.lockedTop) > 2) {
                    setScrollerTopRaw(keepScrollState.scroller, keepScrollState.lockedTop);
                    notifySuppressedScroll(keepScrollState.scroller);
                }
            }
        }, { capture: true, passive: true });
    }

    function isActiveElement(el) {
        if (!el || !el.isConnected) return false;
        if (el.closest('[data-app-shell-active-page="false"]')) return false;
        if (typeof el.checkVisibility === 'function' && !el.checkVisibility()) return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
    }

    function getActivePageRoot() {
        const pages = document.querySelectorAll('[data-app-shell-active-page="true"]');
        for (const page of pages) {
            if (isActiveElement(page)) return page;
        }
        return document;
    }

    function getComposerEditor() {
        const selectors = [
            'form[data-chatgpt-composer] .ProseMirror[data-composer-markdown]',
            'form[data-chatgpt-composer] #prompt-textarea',
            '.ProseMirror[data-composer-markdown]',
            '#prompt-textarea',
        ];
        for (const selector of selectors) {
            const matches = document.querySelectorAll(selector);
            for (const el of matches) {
                if (isActiveElement(el)) return el;
            }
        }
        return null;
    }

    function getComposerForm(editor = getComposerEditor()) {
        if (!editor) return null;
        return editor.closest('form');
    }

    function isChatModeActive(editor = getComposerEditor()) {
        if (NON_CHAT_PATH_RE.test(location.pathname || '/')) return false;

        const toggleSelectors = [
            '[aria-label="Composer mode"]',
            'div[class*="home-mode-toggle"]',
        ];
        for (const sel of toggleSelectors) {
            const toggles = document.querySelectorAll(sel);
            for (const toggle of toggles) {
                if (!isActiveElement(toggle)) continue;
                const btns = Array.from(toggle.querySelectorAll('button[aria-pressed]'));
                const workBtn = btns.find(b => /^work$/i.test((b.innerText || '').trim()));
                const chatBtn = btns.find(b => /^chat$/i.test((b.innerText || '').trim()));
                if (workBtn && workBtn.getAttribute('aria-pressed') === 'true') return false;
                if (chatBtn && chatBtn.getAttribute('aria-pressed') === 'false') return false;
            }
        }

        if (!editor) return false;
        const ariaLabel = editor.getAttribute('aria-label') || '';
        if (/work with/i.test(ariaLabel)) return false;

        const form = getComposerForm(editor);
        if (form) {
            if (form.hasAttribute('data-chatgpt-composer')) return true;
            if (form.hasAttribute('data-thread-find-composer')) return false;
        }
        return true;
    }

    function isComposerEditorTarget(target, editor = getComposerEditor()) {
        if (!target || !editor) return false;
        if (target === editor) return true;
        if (target.nodeType === Node.ELEMENT_NODE && editor.contains(target)) return true;
        if (target.nodeType === Node.TEXT_NODE && target.parentElement && editor.contains(target.parentElement)) return true;
        return false;
    }

    function isComposerPopupOpen(editor = getComposerEditor()) {
        if (editor) {
            if (editor.getAttribute('aria-expanded') === 'true') return true;
            for (const attr of ['aria-owns', 'aria-controls', 'aria-activedescendant']) {
                const raw = editor.getAttribute(attr);
                if (!raw) continue;
                for (const id of raw.trim().split(/\s+/)) {
                    if (!id) continue;
                    const popup = document.getElementById(id);
                    if (popup && isActiveElement(popup)) return true;
                }
            }
        }
        const popups = document.querySelectorAll(COMPOSER_POPUP_SEL);
        for (const popup of popups) {
            if (isActiveElement(popup)) return true;
        }
        return false;
    }

    function normalizePromptText(text) {
        return (text || '')
            .replace(/\r\n?/g, '\n')
            .replace(/[\u200b\ufeff]/g, '')
            .trim();
    }

    function getComposerText(editor = getComposerEditor()) {
        if (!editor) return '';
        if ('value' in editor) return normalizePromptText(editor.value);
        return normalizePromptText(editor.innerText || editor.textContent || '');
    }

    function emitEditorInput(editor, text) {
        try {
            editor.dispatchEvent(new InputEvent('input', {
                bubbles: true,
                cancelable: true,
                inputType: text ? 'insertText' : 'deleteContentBackward',
                data: text,
            }));
        } catch {
            editor.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
        }
        editor.dispatchEvent(new Event('change', { bubbles: true }));
    }

    function writeProseMirrorText(editor, text) {
        editor.textContent = '';
        const lines = text ? text.split('\n') : [''];
        for (const line of lines) {
            const p = document.createElement('p');
            if (line) {
                p.appendChild(document.createTextNode(line));
            } else {
                const br = document.createElement('br');
                br.className = 'ProseMirror-trailingBreak';
                p.appendChild(br);
            }
            editor.appendChild(p);
        }
    }

    function setComposerText(editor, text) {
        if (!editor) return false;
        if ('value' in editor) {
            const proto = editor.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            if (setter) setter.call(editor, text);
            else editor.value = text;
            if ('selectionStart' in editor) editor.selectionStart = editor.selectionEnd = editor.value.length;
            emitEditorInput(editor, text);
            return true;
        }

        editor.focus({ preventScroll: true });
        const selection = window.getSelection();
        let inserted = false;
        if (selection && editor.isContentEditable) {
            const range = document.createRange();
            range.selectNodeContents(editor);
            selection.removeAllRanges();
            selection.addRange(range);
            try {
                document.execCommand('delete', false);
                inserted = text ? document.execCommand('insertText', false, text) : true;
            } catch {
                inserted = false;
            }
        }
        if (!inserted || getComposerText(editor) !== normalizePromptText(text)) {
            writeProseMirrorText(editor, text);
            emitEditorInput(editor, text);
        }
        return true;
    }

    function clearComposer(editor = getComposerEditor()) {
        if (!editor) return;
        setComposerText(editor, '');
    }

    function composerHasAttachments(editor = getComposerEditor()) {
        const form = getComposerForm(editor);
        if (!form) return false;
        const nodes = form.querySelectorAll(
            '[data-testid*="attachment" i], [data-testid*="file-tile" i], [data-testid*="uploaded-file" i]'
        );
        for (const node of nodes) {
            if (isActiveElement(node)) return true;
        }
        const imgs = form.querySelectorAll('img');
        for (const img of imgs) {
            if (!isActiveElement(img)) continue;
            const src = img.getAttribute('src') || '';
            if (src.startsWith('blob:') || src.startsWith('data:')) return true;
        }
        return false;
    }

    // ChatGPT native selection quotes ("Ask ChatGPT" on a text selection) live in
    // the composer as "Selection" attachment tiles, outside the editor text.
    // Queueing must take those tiles with the draft (like Gemini's quote tray):
    // otherwise the tile stays in the composer and attaches to whichever
    // message happens to send next, instead of following the queued message.
    const QUOTE_ICON_PATHS = [
        'M8 8.475c.288 0 .525.238.525.525A.53.53 0 0 1 8 9.525H6A.53.53 0 0 1 5.475 9c0-.287.238-.525.525-.525zM10 5.813c.288 0 .525.237.525.525a.53.53 0 0 1-.525.525H6a.53.53 0 0 1-.525-.525c0-.288.238-.525.525-.525z',
    ];

    function getSelectionQuoteTiles(form) {
        if (!form) return [];
        const tiles = [];
        const buttons = form.querySelectorAll('button[aria-label^="Remove selected text" i]');
        for (const btn of buttons) {
            const tile = btn.closest('span');
            if (!tile || !tile.isConnected) continue;
            const rect = tile.getBoundingClientRect();
            if (!rect.width || !rect.height) continue;
            const preview = tile.querySelector('[class*="line-clamp"]');
            let text = preview ? normalizePromptText(preview.textContent) : '';
            if (!text) {
                const span = Array.from(tile.querySelectorAll('span'))
                    .find(s => s.textContent.trim() && s.textContent.trim() !== 'Selection');
                text = span ? normalizePromptText(span.textContent) : '';
            }
            tiles.push({ btn, tile, text });
        }
        return tiles;
    }

    function takeComposerSelectionQuotesSync(editor = getComposerEditor()) {
        const form = getComposerForm(editor);
        if (!form) return [];
        const tiles = getSelectionQuoteTiles(form);
        const quotes = [];
        for (const tile of tiles) {
            if (tile.text && !quotes.some(q => q.text === tile.text)) quotes.push({ text: tile.text });
            try { tile.btn.click(); } catch { /* best effort */ }
        }
        return quotes;
    }

    async function takeComposerSelectionQuotes(editor = getComposerEditor()) {
        const form = getComposerForm(editor);
        if (!form) return [];
        const quotes = [];
        for (let guard = 0; guard < 16; guard++) {
            const tiles = getSelectionQuoteTiles(form);
            if (!tiles.length) break;
            const tile = tiles[0];
            if (tile.text && !quotes.some(q => q.text === tile.text)) quotes.push({ text: tile.text });
            try { tile.btn.click(); } catch { break; }
            const before = tiles.length;
            const removed = await waitUntil(() => getSelectionQuoteTiles(form).length < before, 700, 30);
            if (!removed) break;
        }
        return quotes;
    }

    function formatQuotedBlock(text) {
        return text.split('\n').map(line => (line ? '> ' + line : '>')).join('\n');
    }

    function composePromptWithQuotes(userText, quotes) {
        const cleanUser = normalizePromptText(userText);
        if (!quotes || !quotes.length) return cleanUser;
        const blocks = quotes.filter(q => q && q.text).map(q => formatQuotedBlock(q.text));
        if (!blocks.length) return cleanUser;
        if (cleanUser) blocks.push(cleanUser);
        return blocks.join('\n\n');
    }

    function hasComposerPayload(editor = getComposerEditor()) {
        return !!(getComposerText(editor) || composerHasAttachments(editor));
    }

    function controlText(el) {
        return [
            el.getAttribute('aria-label'),
            el.getAttribute('title'),
            el.getAttribute('data-testid'),
            el.getAttribute('data-test-id'),
            el.textContent,
        ].filter(Boolean).join(' ');
    }

    function isControlDisabled(el) {
        return !!(el.disabled || (el.getAttribute('aria-disabled') || '').toLowerCase() === 'true');
    }

    function isStopControl(el) {
        if (!el) return false;
        const testid = el.getAttribute('data-testid') || '';
        if (/stop/i.test(testid)) return true;
        const label = [
            el.getAttribute('aria-label'),
            el.getAttribute('title'),
            el.textContent,
        ].filter(Boolean).join(' ');
        if (VOICE_BTN_RE.test(label)) return false;
        return STOP_BTN_RE.test(label);
    }

    function isSendControl(el) {
        if (!el) return false;
        if (el.closest(`[${QUEUE_SEND_BTN_ATTR}]`)) return false;
        if (isStopControl(el)) return false;
        const testid = el.getAttribute('data-testid') || '';
        if (/send/i.test(testid)) return true;
        const label = controlText(el);
        if (VOICE_BTN_RE.test(label)) return false;
        if (SEND_LABEL_RE.test(label)) return true;
        return el.tagName === 'BUTTON' && el.type === 'submit';
    }

    function getSendButton(editor = getComposerEditor()) {
        const form = getComposerForm(editor);
        if (!form) return null;
        const buttons = Array.from(form.querySelectorAll('button, [role="button"]'))
            .filter(el => isActiveElement(el) && isSendControl(el));
        return buttons.find(el => !isControlDisabled(el)) || buttons[0] || null;
    }

    function isStopCandidateVisible(el) {
        if (isActiveElement(el)) return true;
        if (!el || !el.isConnected || el.closest('[data-app-shell-active-page="false"]')) return false;
        const hiddenSlot = el.closest(`.${QUEUE_STOP_HIDDEN_CLASS}`);
        if (!hiddenSlot) return false;
        return !hiddenSlot.closest('[data-app-shell-active-page="false"]');
    }

    function getStopButton(editor = getComposerEditor()) {
        const form = getComposerForm(editor);
        if (!form) return null;
        const buttons = Array.from(form.querySelectorAll('button, [role="button"]'))
            .filter(el => isStopCandidateVisible(el) && !el.closest(`[${QUEUE_SEND_BTN_ATTR}]`) && isStopControl(el));
        return buttons.find(el => el.tagName === 'BUTTON') || buttons[0] || null;
    }

    function hasVisibleStreamingIndicator() {
        const root = getActivePageRoot();
        const nodes = root.querySelectorAll(
            '[data-streaming-response-status]:not([data-streaming-response-status="complete"]):not([data-streaming-response-status="done"]):not([data-streaming-response-status="idle"]):not([data-streaming-response-status="cancelled"]),'
            + '[data-talvt-turn-state]:not([data-talvt-turn-state="complete"]):not([data-talvt-turn-state="cancelled"]),'
            + '.result-streaming'
        );
        for (const node of nodes) {
            if (isActiveElement(node)) return true;
        }
        return false;
    }

    function isChatGptGenerating(editor = getComposerEditor()) {
        const now = performance.now();
        if (getStopButton(editor)) return true;
        if (hasVisibleStreamingIndicator()) return true;
        if (now - queueState.lastResponseMutationAt < QUEUE_MUTATION_QUIET_MS) return true;
        if (now - queueState.lastManualSendAt < QUEUE_MANUAL_SEND_GRACE_MS) return true;
        return false;
    }

    function getUserMessages() {
        const root = getActivePageRoot();
        const nodes = root.querySelectorAll('[data-user-message-bubble], [data-message-author-role="user"], [data-chatgpt-search-unit-key$=":user"]');
        return Array.from(nodes).filter(isActiveElement);
    }

    function normalizeConvKey(href = location.href) {
        try {
            const u = new URL(href, location.origin);
            const m = u.pathname.match(/^\/((?:g\/[^/]+\/)?c\/[^/?#]+)/);
            if (m) return m[1];
            return u.pathname || '/';
        } catch {
            return '/';
        }
    }

    function currentConversationKey() {
        return normalizeConvKey(location.href);
    }

    function isExpectedSendNavigation(fromHref, toHref) {
        const fromKey = normalizeConvKey(fromHref);
        const toKey = normalizeConvKey(toHref);
        return fromKey === toKey || (fromKey === '/' && /^c\/|^g\/[^/]+\/c\//.test(toKey));
    }

    function getCurrentQueueItems(create = false) {
        const key = currentConversationKey();
        let items = queueState.queues.get(key);
        if (!items && create) {
            items = [];
            queueState.queues.set(key, items);
        }
        return items || [];
    }

    function hasAnyQueuedItems() {
        for (const items of queueState.queues.values()) {
            if (items.length) return true;
        }
        return false;
    }

    function syncQueueRoute() {
        if (queueState.href === location.href) return;
        const fromHref = queueState.href;
        const toHref = location.href;
        queueState.href = toHref;
        const recentSendIntent = performance.now() - queueState.lastSendIntentAt < SEND_ARM_MS
            && isExpectedSendNavigation(queueState.lastSendIntentHref || fromHref, toHref);
        const fromKey = normalizeConvKey(fromHref);
        const toKey = normalizeConvKey(toHref);
        if (recentSendIntent && fromKey !== toKey) {
            const moving = queueState.queues.get(fromKey);
            if (moving && moving.length) {
                const existing = queueState.queues.get(toKey) || [];
                queueState.queues.set(toKey, existing.concat(moving));
                queueState.queues.delete(fromKey);
            }
        } else if (fromKey !== toKey) {
            releaseKeepScrollLock();
        }
        renderQueue();
        syncQueueSendButton();
        scheduleQueuePump(100);
    }

    function removeQueueHost() {
        if (queueState.host) {
            queueState.host.remove();
            queueState.host = null;
        }
        queueState.renderSignature = '';
    }

    function ensureQueueHost(editor = getComposerEditor()) {
        const form = getComposerForm(editor);
        const parent = form && form.parentElement;
        if (!form || !parent) return null;
        if (!queueState.host) {
            queueState.host = document.createElement('div');
            queueState.host.id = QUEUE_HOST_ID;
            queueState.host.contentEditable = 'false';
        }
        if (queueState.host.parentElement !== parent || queueState.host.nextSibling !== form) {
            parent.insertBefore(queueState.host, form);
        }
        return queueState.host;
    }

    function createQueueSendButton() {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = QUEUE_SEND_BTN_CLASS;
        btn.setAttribute(QUEUE_SEND_BTN_ATTR, 'true');
        btn.setAttribute('aria-label', '加入发送队列');
        btn.title = '加入发送队列（回答结束后自动发送）';
        btn.appendChild(createSvgIcon('0 0 24 24', [
            'M11 20V7.825l-5.6 5.6L4 12l8-8 8 8-1.4 1.425-5.6-5.6V20h-2Z',
        ], 18));
        btn.addEventListener('pointerdown', (event) => {
            event.stopPropagation();
        });
        btn.addEventListener('mousedown', (event) => {
            event.preventDefault();
            event.stopPropagation();
        });
        btn.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation();
            if (shouldQueueComposerInput()) enqueueComposerDraft();
            syncQueueSendButton();
        });
        return btn;
    }

    function removeQueueSendButton() {
        if (queueState.stopSlotObserver) {
            queueState.stopSlotObserver.disconnect();
            queueState.stopSlotObserver = null;
        }
        if (queueState.sendBtnWatchTimer) {
            clearInterval(queueState.sendBtnWatchTimer);
            queueState.sendBtnWatchTimer = 0;
        }
        if (queueState.sendBtn && queueState.sendBtn.parentElement) {
            queueState.sendBtn.remove();
        }
        if (queueState.sendBtnHiddenSlot) {
            queueState.sendBtnHiddenSlot.classList.remove(QUEUE_STOP_HIDDEN_CLASS);
            queueState.sendBtnHiddenSlot = null;
        }
        document.querySelectorAll(`.${QUEUE_STOP_HIDDEN_CLASS}`).forEach((el) => {
            el.classList.remove(QUEUE_STOP_HIDDEN_CLASS);
        });
        queueState.sendBtnTarget = null;
    }

    function syncQueueSendButton() {
        const editor = getComposerEditor();
        if (!queueState.enabled || queueState.pumping || queueState.steering || !isChatModeActive(editor)) {
            removeQueueSendButton();
            return;
        }
        const stopBtn = getStopButton(editor);
        if (!stopBtn || getSendButton(editor)) {
            removeQueueSendButton();
            return;
        }
        if (!editor || !getComposerText(editor) || composerHasAttachments(editor)) {
            removeQueueSendButton();
            return;
        }
        const stopSlot = stopBtn;
        const wrapper = stopSlot.parentElement;
        if (!wrapper) {
            removeQueueSendButton();
            return;
        }
        document.querySelectorAll(`[${QUEUE_SEND_BTN_ATTR}]`).forEach((el) => {
            if (el !== queueState.sendBtn) el.remove();
        });
        if (queueState.sendBtn
            && queueState.sendBtn.isConnected
            && queueState.sendBtn.parentElement === wrapper
            && queueState.sendBtn.previousElementSibling === stopSlot
            && queueState.sendBtnTarget === stopBtn
            && stopSlot.classList.contains(QUEUE_STOP_HIDDEN_CLASS)
            && queueState.stopSlotObserver
            && queueState.sendBtnWatchTimer) {
            return;
        }
        if (queueState.sendBtnHiddenSlot && queueState.sendBtnHiddenSlot !== stopSlot) {
            queueState.sendBtnHiddenSlot.classList.remove(QUEUE_STOP_HIDDEN_CLASS);
        }
        if (!queueState.sendBtn) queueState.sendBtn = createQueueSendButton();
        const rect = stopSlot.classList.contains(QUEUE_STOP_HIDDEN_CLASS) ? null : stopBtn.getBoundingClientRect();
        const size = rect && rect.width > 8 && rect.height > 8 ? Math.round(Math.max(rect.width, rect.height)) : 36;
        queueState.sendBtn.style.width = `${size}px`;
        queueState.sendBtn.style.height = `${size}px`;
        stopSlot.classList.add(QUEUE_STOP_HIDDEN_CLASS);
        wrapper.insertBefore(queueState.sendBtn, stopSlot.nextSibling);
        queueState.sendBtnHiddenSlot = stopSlot;
        queueState.sendBtnTarget = stopBtn;

        if (queueState.stopSlotObserver) queueState.stopSlotObserver.disconnect();
        queueState.stopSlotObserver = new MutationObserver(() => syncQueueSendButton());
        queueState.stopSlotObserver.observe(stopSlot, {
            attributes: true,
            attributeFilter: ['class', 'aria-label', 'aria-disabled', 'disabled', 'style'],
        });
        queueState.stopSlotObserver.observe(wrapper, { childList: true });

        if (!queueState.sendBtnWatchTimer) {
            queueState.sendBtnWatchTimer = setInterval(() => syncQueueSendButton(), 200);
        }
    }

    function scheduleQueueSendButtonSync(delay = 50) {
        if (queueState.sendBtnTimer) return;
        queueState.sendBtnTimer = setTimeout(() => {
            queueState.sendBtnTimer = 0;
            syncQueueSendButton();
        }, delay);
    }

    function deleteQueueItem(id) {
        const items = getCurrentQueueItems(false);
        const index = items.findIndex(item => item.id === id);
        if (index >= 0) items.splice(index, 1);
        renderQueue();
    }

    function editQueueItem(id) {
        const items = getCurrentQueueItems(false);
        const index = items.findIndex(item => item.id === id);
        if (index < 0) return;
        const editor = getComposerEditor();
        if (!editor || !isChatModeActive(editor)) return;

        const [item] = items.splice(index, 1);
        const currentText = getComposerText(editor);
        const hasAttachments = composerHasAttachments(editor);
        let itemQuotes = (item.quotes || []).slice();
        if (currentText && !hasAttachments) {
            items.splice(index, 0, {
                id: queueState.nextId++,
                text: currentText,
                quotes: takeComposerSelectionQuotesSync(editor),
            });
        } else if (!hasAttachments) {
            // No draft text to swap into the queue: fold any selection tiles
            // currently in the composer into the restored text instead of
            // leaving them behind to attach to a later send.
            for (const q of takeComposerSelectionQuotesSync(editor)) {
                if (!itemQuotes.some(existing => existing.text === q.text)) itemQuotes.push(q);
            }
        }

        setComposerText(editor, composePromptWithQuotes(item.text || '', itemQuotes));
        editor.focus({ preventScroll: true });
        renderQueue();
        syncQueueSendButton();
    }

    function renderQueue() {
        const items = getCurrentQueueItems(false);
        if (!queueState.enabled || !items.length) {
            removeQueueHost();
            return;
        }
        const editor = getComposerEditor();
        if (!isChatModeActive(editor)) {
            removeQueueHost();
            return;
        }
        const host = ensureQueueHost(editor);
        if (!host) return;
        const signature = JSON.stringify([
            currentConversationKey(),
            items.map(item => [item.id, item.text, item.quotes ? item.quotes.map(q => q.text) : []]),
            queueState.steering,
            queueState.pumping,
        ]);
        if (signature === queueState.renderSignature && host.childElementCount) return;
        queueState.renderSignature = signature;
        host.textContent = '';

        const list = document.createElement('div');
        list.className = 'chatgpt-queue-list';
        items.forEach((item) => {
            const row = document.createElement('div');
            row.className = 'chatgpt-queue-item';

            const lead = document.createElement('span');
            lead.className = 'chatgpt-queue-lead';
            lead.appendChild(createSvgIcon('0 0 24 24', [
                'M4 5v7a2 2 0 0 0 2 2h12',
                'M14 10l4 4-4 4',
            ], 15));
            row.appendChild(lead);

            const body = document.createElement('div');
            body.className = 'chatgpt-queue-body';

            const quoteCount = item.quotes ? item.quotes.length : 0;
            if (quoteCount > 0) {
                const badge = document.createElement('span');
                badge.className = 'chatgpt-queue-quote-badge';
                badge.appendChild(createSvgIcon('0 0 16 16', QUOTE_ICON_PATHS, 11));
                const badgeText = document.createElement('span');
                badgeText.textContent = quoteCount === 1 ? '引用' : '引用 ×' + quoteCount;
                badge.appendChild(badgeText);
                body.appendChild(badge);
            }

            const text = document.createElement('div');
            text.className = 'chatgpt-queue-text';
            text.textContent = item.text;
            text.title = quoteCount > 0 ? '[包含 ' + quoteCount + ' 段引用]\n' + item.text : item.text;
            body.appendChild(text);
            row.appendChild(body);

            const actions = document.createElement('div');
            actions.className = 'chatgpt-queue-actions';

            const steer = document.createElement('button');
            steer.type = 'button';
            steer.className = 'chatgpt-queue-steer';
            steer.appendChild(createSvgIcon('0 0 24 24', [
                'M19 6v6a2 2 0 0 1-2 2H6',
                'M10 10l-4 4 4 4',
            ], 14));
            const steerText = document.createElement('span');
            steerText.textContent = '插话';
            steer.appendChild(steerText);
            steer.title = '停止当前输出并立即发送';
            steer.setAttribute('aria-label', '停止当前输出并立即发送');
            steer.disabled = queueState.steering || queueState.pumping;
            steer.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                steerQueueItem(item.id);
            });
            actions.appendChild(steer);

            const edit = document.createElement('button');
            edit.type = 'button';
            edit.className = 'chatgpt-queue-icon-btn chatgpt-queue-edit';
            edit.appendChild(createSvgIcon('0 0 24 24', [
                'M12 20h9',
                'M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z',
            ], 14));
            edit.title = '放回输入框编辑';
            edit.setAttribute('aria-label', '放回输入框编辑');
            edit.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                editQueueItem(item.id);
            });
            actions.appendChild(edit);

            const del = document.createElement('button');
            del.type = 'button';
            del.className = 'chatgpt-queue-icon-btn chatgpt-queue-delete';
            del.appendChild(createSvgIcon('0 0 24 24', [
                'M3 6h18',
                'M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2',
                'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6',
                'M10 11v6',
                'M14 11v6',
            ], 14));
            del.title = '移除';
            del.setAttribute('aria-label', '移除');
            del.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                deleteQueueItem(item.id);
            });
            actions.appendChild(del);

            row.appendChild(actions);
            list.appendChild(row);
        });
        host.appendChild(list);
    }

    function shouldQueueComposerInput() {
        if (!queueState.enabled) return false;
        const editor = getComposerEditor();
        if (!editor || !isChatModeActive(editor) || !hasComposerPayload(editor) || composerHasAttachments(editor)) return false;
        return getCurrentQueueItems(false).length > 0 || isChatGptGenerating(editor);
    }

    function enqueueComposerDraft() {
        const editor = getComposerEditor();
        const text = getComposerText(editor);
        if (!editor || !isChatModeActive(editor) || !text || composerHasAttachments(editor)) return false;
        const items = getCurrentQueueItems(true);
        // Selection quote tiles live outside the editor text; take them with
        // the draft so they leave the composer and follow this queue item.
        // The editor text is cleared synchronously (tiles are unaffected by
        // that), the item is appended once the tiles are actually removed.
        const takingQuotes = takeComposerSelectionQuotes(editor);
        clearComposer(editor);
        takingQuotes.then((quotes) => {
            items.push({ id: queueState.nextId++, text, quotes });
            renderQueue();
            syncQueueSendButton();
            ensureQueueMonitor();
            scheduleQueuePump(0);
        });
        return true;
    }

    async function waitUntil(check, timeoutMs, intervalMs = 100) {
        const deadline = performance.now() + timeoutMs;
        while (performance.now() <= deadline) {
            try {
                if (check()) return true;
            } catch {
                /* retry until timeout */
            }
            await sleep(intervalMs);
        }
        return false;
    }

    function dispatchEnterKey(editor) {
        const init = {
            bubbles: true,
            cancelable: true,
            key: 'Enter',
            code: 'Enter',
            keyCode: 13,
            which: 13,
        };
        editor.dispatchEvent(new KeyboardEvent('keydown', init));
        editor.dispatchEvent(new KeyboardEvent('keypress', init));
        editor.dispatchEvent(new KeyboardEvent('keyup', init));
    }

    function restoreDraftAfterQueuedSend(editor, draft, sentText = '') {
        if (!draft) return;
        let attempts = 0;
        const restore = () => {
            attempts += 1;
            const target = editor && isActiveElement(editor) ? editor : getComposerEditor();
            if (!target || !isChatModeActive(target)) return;
            const current = getComposerText(target);
            if (!current) {
                setComposerText(target, draft);
                return;
            }
            if (sentText && current === normalizePromptText(sentText) && attempts < 12) {
                setTimeout(restore, 140);
            }
        };
        setTimeout(restore, 160);
    }

    async function attemptSendPrompt(editor, text, startHref, beforeSend) {
        if (!editor || !isActiveElement(editor)) {
            editor = getComposerEditor() || editor;
        }
        if (!editor || !isChatModeActive(editor)) throw new Error('Chat composer unavailable');

        const baselineMessages = getUserMessages().length;
        setComposerText(editor, text);
        const populated = getComposerText(editor) === normalizePromptText(text);
        const sendReady = await waitUntil(() => {
            const button = getSendButton(editor);
            return button && !isControlDisabled(button);
        }, 1600, 100);

        if (location.href !== startHref && !isExpectedSendNavigation(startHref, location.href)) {
            throw new Error('conversation changed before prompt send');
        }
        if (!isChatModeActive(editor)) throw new Error('left chat mode before prompt send');
        if (beforeSend && !beforeSend()) return 'cancelled';

        armKeepScrollOnSend();
        if (sendReady) {
            getSendButton(editor).click();
        } else {
            dispatchEnterKey(editor);
            const form = getComposerForm(editor);
            if (form && typeof form.requestSubmit === 'function') form.requestSubmit();
        }

        const sendStarted = () => {
            if (getUserMessages().length > baselineMessages) return true;
            const currentEditor = editor && isActiveElement(editor) ? editor : getComposerEditor();
            if (populated && currentEditor && !getComposerText(currentEditor)) return true;
            return !!(getStopButton(currentEditor) || hasVisibleStreamingIndicator());
        };

        let started = await waitUntil(sendStarted, sendReady ? 1400 : 3600, 100);
        if (!started && sendReady) {
            const currentEditor = editor && isActiveElement(editor) ? editor : getComposerEditor();
            if (currentEditor && getComposerText(currentEditor) === normalizePromptText(text)) {
                dispatchEnterKey(currentEditor);
                started = await waitUntil(sendStarted, 2400, 100);
            }
        }
        if (!started) throw new Error('prompt did not start');
        return 'started';
    }

    async function pumpQueue() {
        if (queueState.pumping || queueState.steering || !queueState.enabled) return;
        syncQueueRoute();
        const items = getCurrentQueueItems(false);
        const editor = getComposerEditor();
        if (!items.length || !editor || !isChatModeActive(editor) || performance.now() < queueState.nextAttemptAt) return;
        if (isChatGptGenerating(editor)) {
            renderQueue();
            return;
        }

        const item = items[0];
        if (!item) return;
        queueState.pumping = true;
        renderQueue();
        syncQueueSendButton();

        const startHref = location.href;
        const savedDraft = getComposerText(editor);
        // Any selection tiles currently in the composer belong to the user's
        // next draft, not to this queued item: take them now (a send would
        // otherwise consume them) and fold them back into the restored draft.
        const savedQuotes = composerHasAttachments(editor) ? [] : await takeComposerSelectionQuotes(editor);
        const savedComposedDraft = composePromptWithQuotes(savedDraft, savedQuotes);
        const composedText = composePromptWithQuotes(item.text, item.quotes);
        const normalizedText = normalizePromptText(composedText);
        try {
            const result = await attemptSendPrompt(editor, composedText, startHref, () => items[0] === item);
            if (result === 'cancelled') {
                if (getComposerText(editor) === normalizedText) {
                    setComposerText(editor, savedComposedDraft === normalizedText ? '' : savedComposedDraft);
                }
                return;
            }
            const index = items.indexOf(item);
            if (index >= 0) items.splice(index, 1);
            queueState.nextAttemptAt = 0;
            restoreDraftAfterQueuedSend(editor, savedComposedDraft === normalizedText ? '' : savedComposedDraft, composedText);
        } catch {
            queueState.nextAttemptAt = performance.now() + QUEUE_RETRY_DELAY_MS;
            try {
                if (getComposerText(editor) === normalizedText) {
                    setComposerText(editor, savedComposedDraft === normalizedText ? '' : savedComposedDraft);
                }
            } catch {
                /* best-effort editor restore */
            }
        } finally {
            queueState.pumping = false;
            renderQueue();
            syncQueueSendButton();
            if (getCurrentQueueItems(false).length) scheduleQueuePump(500);
        }
    }

    async function stopCurrentGeneration() {
        const stopButton = getStopButton();
        if (!stopButton) return waitUntil(() => !isChatGptGenerating(), 3000, 120);
        stopButton.click();
        return waitUntil(() => !isChatGptGenerating(), 8000, 120);
    }

    async function steerPromptText(text, sourceItem = null) {
        const editor = getComposerEditor();
        if (!editor || !isChatModeActive(editor) || !text || queueState.steering || queueState.pumping || !queueState.enabled) return false;
        const items = getCurrentQueueItems(false);
        if (sourceItem && !items.includes(sourceItem)) return false;

        queueState.steering = true;
        renderQueue();
        syncQueueSendButton();
        const startHref = location.href;
        const savedDraft = getComposerText(editor);
        let savedComposedDraft = savedDraft;
        const normalizedText = normalizePromptText(text);
        try {
            armKeepScrollOnSend();
            if (isChatGptGenerating(editor)) {
                const stopped = await stopCurrentGeneration();
                if (!stopped) throw new Error('current generation did not stop');
            }
            if (location.href !== startHref && !isExpectedSendNavigation(startHref, location.href)) {
                throw new Error('conversation changed before steer send');
            }
            // Selection tiles in the composer belong to the current draft, not
            // to the steered item: take them so this send does not consume
            // them, and fold them back into the restored draft below.
            const savedQuotes = composerHasAttachments(editor) ? [] : await takeComposerSelectionQuotes(editor);
            savedComposedDraft = composePromptWithQuotes(savedDraft, savedQuotes);
            const result = await attemptSendPrompt(editor, text, startHref, () => !sourceItem || items.includes(sourceItem));
            if (result !== 'started') {
                if (getComposerText(editor) === normalizedText) {
                    setComposerText(editor, savedComposedDraft === normalizedText ? '' : savedComposedDraft);
                }
                return false;
            }
            if (sourceItem) {
                const index = items.indexOf(sourceItem);
                if (index >= 0) items.splice(index, 1);
                restoreDraftAfterQueuedSend(editor, savedComposedDraft === normalizedText ? '' : savedComposedDraft, text);
            }
            queueState.nextAttemptAt = 0;
            return true;
        } catch {
            try {
                if (!getComposerText(editor) || getComposerText(editor) === normalizedText) {
                    setComposerText(editor, sourceItem ? savedComposedDraft : (savedComposedDraft || text));
                }
            } catch {
                /* best-effort editor restore */
            }
            return false;
        } finally {
            queueState.steering = false;
            renderQueue();
            syncQueueSendButton();
            if (getCurrentQueueItems(false).length) scheduleQueuePump(500);
        }
    }

    function steerQueueItem(id) {
        const item = getCurrentQueueItems(false).find(entry => entry.id === id);
        if (item) steerPromptText(composePromptWithQuotes(item.text, item.quotes), item);
    }

    function shouldSteerComposerInput() {
        if (!queueState.enabled || queueState.steering || queueState.pumping) return false;
        const editor = getComposerEditor();
        if (!editor || !isChatModeActive(editor) || !hasComposerPayload(editor) || composerHasAttachments(editor)) return false;
        return isChatGptGenerating(editor);
    }

    function steerComposerDraft() {
        const editor = getComposerEditor();
        const text = getComposerText(editor);
        if (!editor || !isChatModeActive(editor) || !text) return false;
        const quotes = takeComposerSelectionQuotesSync(editor);
        const composed = composePromptWithQuotes(text, quotes);
        clearComposer(editor);
        Promise.resolve(steerPromptText(composed, null)).then((started) => {
            if (!started) {
                const target = isActiveElement(editor) ? editor : getComposerEditor();
                if (target && !getComposerText(target)) setComposerText(target, composed);
            }
        });
        return true;
    }

    function scheduleQueuePump(delay = 250) {
        if (queueState.pumpTimer) clearTimeout(queueState.pumpTimer);
        queueState.pumpTimer = setTimeout(() => {
            queueState.pumpTimer = 0;
            pumpQueue();
        }, delay);
    }

    function ensureQueueMonitor() {
        if (queueState.monitorTimer) return;
        queueState.monitorTimer = setInterval(() => {
            syncQueueRoute();
            if (!hasAnyQueuedItems()) {
                clearInterval(queueState.monitorTimer);
                queueState.monitorTimer = 0;
                return;
            }
            renderQueue();
            syncQueueSendButton();
            scheduleQueuePump(0);
        }, 800);
    }

    function notePotentialUserSend(isTrusted = true) {
        queueState.lastSendIntentAt = performance.now();
        queueState.lastSendIntentHref = location.href;
        if (isTrusted) queueState.lastManualSendAt = queueState.lastSendIntentAt;
    }

    function installSendDetection() {
        document.addEventListener('keydown', (event) => {
            if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.defaultPrevented || event.keyCode === 229) return;
            const editor = getComposerEditor();
            if (!isChatModeActive(editor)) return;
            if (!isComposerEditorTarget(event.target, editor)) return;
            if (isComposerPopupOpen(editor)) return;

            const plainEnter = !event.ctrlKey && !event.metaKey && !event.altKey;
            const steerEnter = (event.ctrlKey || event.metaKey) && !event.altKey;
            if (steerEnter && event.isTrusted && shouldSteerComposerInput() && steerComposerDraft()) {
                event.preventDefault();
                event.stopImmediatePropagation();
                event.stopPropagation();
                return;
            }
            if (plainEnter && event.isTrusted && shouldQueueComposerInput() && enqueueComposerDraft()) {
                event.preventDefault();
                event.stopImmediatePropagation();
                event.stopPropagation();
                return;
            }
            if (!plainEnter || !hasComposerPayload(editor)) return;
            armKeepScrollOnSend();
            notePotentialUserSend(event.isTrusted);
        }, true);

        document.addEventListener('click', (event) => {
            const target = event.target;
            if (!target || !target.closest) return;
            if (target.closest(`#${QUEUE_HOST_ID}, [${QUEUE_SEND_BTN_ATTR}]`)) return;
            const editor = getComposerEditor();
            if (!isChatModeActive(editor)) return;
            const form = getComposerForm(editor);
            if (!form || !form.contains(target)) return;
            const button = target.closest('button, [role="button"]');
            if (!button || !isSendControl(button)) return;
            if (event.isTrusted && shouldQueueComposerInput() && enqueueComposerDraft()) {
                event.preventDefault();
                event.stopImmediatePropagation();
                event.stopPropagation();
                return;
            }
            if (!hasComposerPayload(editor)) return;
            armKeepScrollOnSend();
            notePotentialUserSend(event.isTrusted);
        }, true);

        document.addEventListener('submit', (event) => {
            const form = event.target;
            if (!form || form.tagName !== 'FORM') return;
            const editor = getComposerEditor();
            if (!isChatModeActive(editor)) return;
            if (!form.hasAttribute('data-chatgpt-composer') && form !== getComposerForm(editor)) return;
            armKeepScrollOnSend();
            notePotentialUserSend(event.isTrusted);
        }, true);

        const onEditorChange = (event) => {
            if (!queueState.enabled || !isComposerEditorTarget(event.target)) return;
            syncQueueSendButton();
        };
        document.addEventListener('input', onEditorChange, true);
        document.addEventListener('compositionend', onEditorChange, true);
        document.addEventListener('keyup', onEditorChange, true);
        document.addEventListener('paste', () => {
            if (queueState.enabled) scheduleQueueSendButtonSync(20);
        }, true);
        document.addEventListener('cut', () => {
            if (queueState.enabled) scheduleQueueSendButtonSync(20);
        }, true);
    }

    function applyQueueState() {
        ensureStyle(QUEUE_STYLE_ID, queueState.enabled ? QUEUE_STYLES : '');
        renderQueue();
        if (queueState.enabled) {
            syncQueueSendButton();
            if (hasAnyQueuedItems()) ensureQueueMonitor();
        } else {
            if (queueState.monitorTimer) clearInterval(queueState.monitorTimer);
            if (queueState.pumpTimer) clearTimeout(queueState.pumpTimer);
            if (queueState.sendBtnTimer) clearTimeout(queueState.sendBtnTimer);
            queueState.monitorTimer = 0;
            queueState.pumpTimer = 0;
            queueState.sendBtnTimer = 0;
            removeQueueSendButton();
        }
    }

    function mutationTouchesResponse(mutations) {
        for (const m of mutations) {
            const target = m.target;
            const el = target && (target.nodeType === Node.ELEMENT_NODE ? target : target.parentElement);
            if (!el || el.closest('[data-app-shell-active-page="false"]')) continue;
            if (el.closest(`#${QUEUE_HOST_ID}, [${QUEUE_SEND_BTN_ATTR}]`)) continue;
            if (el.closest('[data-message-author-role="assistant"], [data-chatgpt-assistant-response], [data-streaming-response-status], [data-chatgpt-search-unit-key$=":assistant"], .result-streaming')) {
                return true;
            }
            for (const added of m.addedNodes) {
                if (added.nodeType !== Node.ELEMENT_NODE) continue;
                if (added.matches?.('[data-message-author-role="assistant"], [data-chatgpt-assistant-response], [data-streaming-response-status], [data-chatgpt-search-unit-key$=":assistant"]')
                    || added.querySelector?.('[data-message-author-role="assistant"], [data-chatgpt-assistant-response], [data-streaming-response-status], [data-chatgpt-search-unit-key$=":assistant"]')) {
                    return true;
                }
            }
        }
        return false;
    }

    let observerStarted = false;
    let routeHooksInstalled = false;
    function installRouteHooks() {
        if (routeHooksInstalled) return;
        routeHooksInstalled = true;
        const onNav = () => setTimeout(() => {
            syncQueueRoute();
            renderQueue();
            syncQueueSendButton();
        }, 0);
        for (const method of ['pushState', 'replaceState']) {
            const orig = history[method];
            if (typeof orig !== 'function' || orig.__cgptQueueWrapped) continue;
            const wrapped = function(...args) {
                const ret = orig.apply(this, args);
                onNav();
                return ret;
            };
            wrapped.__cgptQueueWrapped = true;
            history[method] = wrapped;
        }
        window.addEventListener('popstate', onNav);
        if (window.navigation && typeof window.navigation.addEventListener === 'function') {
            window.navigation.addEventListener('navigate', onNav);
        }
    }

    function startObserver() {
        if (observerStarted || !document.body) return;
        observerStarted = true;
        const observer = new MutationObserver((mutations) => {
            syncQueueRoute();
            const trackResponse = hasAnyQueuedItems() || keepScrollState.active || queueState.pumping || queueState.steering || !!queueState.sendBtn;
            if (trackResponse && mutationTouchesResponse(mutations)) {
                queueState.lastResponseMutationAt = performance.now();
            }
            renderQueue();
            scheduleQueueSendButtonSync(40);
            if (getCurrentQueueItems(false).length) scheduleQueuePump(250);
        });
        observer.observe(document.body, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['aria-pressed', 'data-app-shell-active-page', 'data-streaming-response-status', 'data-talvt-turn-state'],
        });
    }

    function init() {
        if (document.documentElement) {
            document.documentElement.setAttribute(LOADED_ATTR, 'true');
        }
        installKeepScrollPatches();
        installKeepScrollReleaseListeners();
        installSendDetection();
        installRouteHooks();
        applyQueueState();
        refreshMenu();
        startObserver();
    }

    installKeepScrollPatches();

    if (document.body) {
        init();
    } else {
        document.addEventListener('DOMContentLoaded', init, { once: true });
    }
})();
