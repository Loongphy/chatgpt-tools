// ==UserScript==
// @name         ChatGPT Usage
// @namespace    https://loongphy.com
// @version      0.3.2
// @icon         https://www.google.com/s2/favicons?sz=64&domain=chatgpt.com
// @description  Display 5h and weekly usage quota on the ChatGPT composer and model picker.
// @author       Loongphy
// @license      PolyForm-Noncommercial-1.0.0; https://polyformproject.org/licenses/noncommercial/1.0.0/
// @match        https://chatgpt.com/*
// @match        https://chat.openai.com/*
// @grant        none
// @run-at       document-start
// @noframes
// @downloadURL  https://github.com/Loongphy/chatgpt-tools/raw/refs/heads/main/chatgpt-usage.user.js
// @updateURL    https://github.com/Loongphy/chatgpt-tools/raw/refs/heads/main/chatgpt-usage.user.js
// ==/UserScript==

(function () {
  'use strict';

  if (window.__cgptWorkUsageLoaded) return;
  window.__cgptWorkUsageLoaded = true;

  const ONLY_WORK_MODE = false;

  const STYLE_ID = 'cgpt-work-usage-style';
  const EDGE_CLASS = 'cgpt-wu-edge';
  const MENU_CLASS = 'cgpt-wu-menu';
  const ALERT_ATTR = 'data-cgpt-wu-alert';
  const CACHE_PREFIX = 'cgpt-work-usage:v1';
  const USAGE_URL = '/backend-api/wham/usage';
  const SESSION_URL = '/api/auth/session';

  const FRESH_MS = 2 * 60 * 1000;
  const MENU_FRESH_MS = 30 * 1000;
  const STALE_MS = 3 * 60 * 1000;
  const FORCE_MIN_INTERVAL_MS = 10 * 1000;
  const FAILURE_COOLDOWN_MS = 60 * 1000;
  const CACHE_MAX_AGE_MS = 6 * 60 * 60 * 1000;
  const TIME_ZONE = 'Asia/Shanghai';

  const WORK_LABEL_RE =
    /(?:^|\b)work with chatgpt\b|使用\s*chatgpt\s*工作|与\s*chatgpt\s*一起工作|chatgpt\s*工作/i;
  const CHAT_LABEL_RE =
    /(?:^|\b)ask chatgpt\b|询问\s*chatgpt|向\s*chatgpt\s*提问|问\s*chatgpt/i;
  const MODEL_BTN_RE = /select\s+chatgpt\s+model|model|模型/i;

  const state = {
    model: null,
    at: 0,
    loading: null,
    lastAttempt: 0,
    lastErrorAt: 0,
    lastError: '',
  };

  let tokenCache = null;
  let observer = null;
  let resizeObserver = null;

  // ---------------------------------------------------------------- helpers

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function escapeCssId(value) {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
      return CSS.escape(value);
    }
    return String(value).replace(/([^\w-])/g, '\\$1');
  }

  function safeGet(key) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  function safeSet(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {
      /* storage disabled */
    }
  }

  function parseJwt(token) {
    try {
      const part = token.split('.')[1];
      if (!part) return null;
      const base64 = part.replace(/-/g, '+').replace(/_/g, '/');
      const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
      return JSON.parse(atob(padded));
    } catch {
      return null;
    }
  }

  function isDarkTheme() {
    const root = document.documentElement;
    const attr = root.getAttribute('data-theme');
    if (attr === 'light') return false;
    if (attr === 'dark') return true;
    if (root.classList.contains('light')) return false;
    if (root.classList.contains('dark')) return true;
    return !window.matchMedia || window.matchMedia('(prefers-color-scheme: dark)').matches;
  }

  function themeName() {
    return isDarkTheme() ? 'dark' : 'light';
  }

  // 4-tier semantic scale: high (>=60%), mid (30-59%), warn (15-29%), crit (<15%)
  function severityFor(remaining) {
    if (remaining < 15) return 'crit';
    if (remaining < 30) return 'warn';
    if (remaining < 60) return 'mid';
    return 'high';
  }

  function worstSeverity(model) {
    if (!model || !model.windows.length) return 'ok';
    let worst = 'ok';
    for (const w of model.windows) {
      const s = severityFor(w.remaining);
      if (s === 'crit') return 'crit';
      if (s === 'warn') worst = 'warn';
    }
    return worst;
  }

  function capitalize(label) {
    return label ? label.charAt(0).toUpperCase() + label.slice(1) : label;
  }

  function shortLabel(label) {
    if (label === 'weekly') return '7d';
    if (label === 'daily') return '1d';
    if (label === 'monthly') return '30d';
    if (label === 'annual') return '1y';
    return label;
  }

  function formatTime(ms) {
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return '';
    try {
      return new Intl.DateTimeFormat('en-US', {
        hour: 'numeric',
        minute: '2-digit',
        timeZone: TIME_ZONE,
      }).format(d);
    } catch {
      return d.toLocaleTimeString('en-US', { timeZone: TIME_ZONE });
    }
  }

  function formatShortDateTime(ms) {
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return '';
    try {
      return new Intl.DateTimeFormat('en-US', {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        timeZone: TIME_ZONE,
      }).format(d);
    } catch {
      return d.toLocaleString('en-US', { timeZone: TIME_ZONE });
    }
  }

  function formatRelative(ms) {
    let seconds = Math.max(0, Math.round(ms / 1000));
    const days = Math.floor(seconds / 86400);
    seconds -= days * 86400;
    const hours = Math.floor(seconds / 3600);
    seconds -= hours * 3600;
    const minutes = Math.floor(seconds / 60);
    if (days > 0) return `${days}d ${hours}h`;
    if (hours > 0) return `${hours}h ${minutes}m`;
    return `${minutes}m`;
  }

  function labelForWindow(minutes, isSecondary) {
    const approx = (value, expected) =>
      value >= expected * 0.95 && value <= expected * 1.05;
    if (Number.isFinite(minutes)) {
      const m = Math.max(0, minutes);
      if (approx(m, 5 * 60)) return '5h';
      if (approx(m, 24 * 60)) return 'daily';
      if (approx(m, 7 * 24 * 60)) return 'weekly';
      if (approx(m, 30 * 24 * 60)) return 'monthly';
      if (approx(m, 365 * 24 * 60)) return 'annual';
    }
    return isSecondary ? 'weekly' : '5h';
  }

  function normalizeWindow(raw, isSecondary) {
    if (!raw || typeof raw !== 'object') return null;
    const used = Number(raw.used_percent);
    if (!Number.isFinite(used)) return null;
    const windowSeconds = Number(raw.limit_window_seconds);
    const resetSeconds = Number(raw.reset_at);
    const resetAfterSeconds = Number(raw.reset_after_seconds);
    let resetAt = null;
    if (Number.isFinite(resetSeconds) && resetSeconds > 0) {
      resetAt = resetSeconds * 1000;
    } else if (Number.isFinite(resetAfterSeconds) && resetAfterSeconds > 0) {
      resetAt = Date.now() + resetAfterSeconds * 1000;
    }
    return {
      label: labelForWindow(
        Number.isFinite(windowSeconds) && windowSeconds > 0
          ? windowSeconds / 60
          : null,
        isSecondary
      ),
      remaining: clamp(100 - used, 0, 100),
      resetAt,
      windowSeconds: Number.isFinite(windowSeconds) && windowSeconds > 0 ? windowSeconds : null,
    };
  }

  function normalizeUsage(payload) {
    const limit = payload && payload.rate_limit;
    if (!limit || typeof limit !== 'object') return null;
    const windows = [
      normalizeWindow(limit.primary_window, false),
      normalizeWindow(limit.secondary_window, true),
    ].filter(Boolean);
    if (!windows.length) return null;
    return {
      at: Date.now(),
      planType: typeof payload.plan_type === 'string' ? payload.plan_type : '',
      windows,
    };
  }

  // ------------------------------------------------------------------ cache

  function accountIdFromDom() {
    return document.documentElement.getAttribute('data-theme-account-id') || '';
  }

  function cacheKey() {
    const account = accountIdFromDom();
    return account ? `${CACHE_PREFIX}:${account}` : CACHE_PREFIX;
  }

  function readCache() {
    const raw = safeGet(cacheKey());
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.windows) || !parsed.windows.length) return null;
      if (!Number.isFinite(parsed.at) || Date.now() - parsed.at > CACHE_MAX_AGE_MS) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  function writeCache(model) {
    safeSet(
      cacheKey(),
      JSON.stringify({
        at: model.at,
        planType: model.planType || '',
        windows: model.windows.map((w) => ({
          label: w.label,
          remaining: w.remaining,
          resetAt: w.resetAt,
          windowSeconds: w.windowSeconds,
        })),
      })
    );
  }

  // ------------------------------------------------------------------- auth

  async function getToken(force) {
    const now = Date.now();
    if (!force && tokenCache && tokenCache.exp - 60 * 1000 > now) {
      return tokenCache;
    }
    const response = await fetch(SESSION_URL, {
      credentials: 'include',
      cache: 'no-store',
    });
    if (!response.ok) throw new Error(`session ${response.status}`);
    const session = await response.json();
    const token = session && session.accessToken;
    if (!token) throw new Error('session token missing');
    const payload = parseJwt(token) || {};
    const auth = payload['https://api.openai.com/auth'] || {};
    tokenCache = {
      token,
      accountId: auth.chatgpt_account_id || (session.account && session.account.id) || '',
      exp: Number(payload.exp) > 0 ? Number(payload.exp) * 1000 : now + 10 * 60 * 1000,
    };
    return tokenCache;
  }

  async function requestUsage(auth) {
    const headers = { authorization: `Bearer ${auth.token}` };
    if (auth.accountId) headers['chatgpt-account-id'] = auth.accountId;
    return fetch(USAGE_URL, {
      headers,
      credentials: 'include',
      cache: 'no-store',
    });
  }

  async function fetchUsage() {
    let auth = await getToken(false);
    let response = await requestUsage(auth);
    if (response.status === 401) {
      auth = await getToken(true);
      response = await requestUsage(auth);
    }
    if (!response.ok) throw new Error(`usage ${response.status}`);
    const model = normalizeUsage(await response.json());
    if (!model) throw new Error('no rate limits in response');
    return model;
  }

  function refresh(force, freshWindowMs) {
    if (state.loading) return state.loading;
    const now = Date.now();
    const threshold = Number.isFinite(freshWindowMs) ? freshWindowMs : FRESH_MS;
    if (!force) {
      if (state.model && now - state.at < threshold) return null;
      if (state.lastErrorAt && now - state.lastErrorAt < FAILURE_COOLDOWN_MS) return null;
    } else if (now - state.lastAttempt < FORCE_MIN_INTERVAL_MS) {
      return null;
    }
    state.lastAttempt = now;
    state.loading = (async () => {
      syncMenus();
      try {
        const model = await fetchUsage();
        state.model = model;
        state.at = model.at;
        state.lastErrorAt = 0;
        state.lastError = '';
        writeCache(model);
      } catch (error) {
        state.lastErrorAt = Date.now();
        state.lastError = error && error.message ? String(error.message) : 'failed';
      } finally {
        state.loading = null;
        syncAll();
      }
    })();
    return state.loading;
  }

  // ----------------------------------------------------------------- styles

  function ensureStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      /* ---------- 1. Composer Ambient Bottom Edge (Center-Outward & Color-Coded) ---------- */
      .${EDGE_CLASS} {
        position: absolute;
        bottom: 0;
        height: 8px;
        z-index: 25;
        display: flex;
        align-items: flex-end;
        gap: 0;
        pointer-events: auto;
        cursor: pointer;
        user-select: none;
        box-sizing: border-box;
      }
      .${EDGE_CLASS} .cgpt-wu-track {
        position: relative;
        flex: 1 1 0;
        display: flex;
        height: 2px;
        overflow: hidden;
        transition: height 160ms ease, background-color 160ms ease;
      }
      .${EDGE_CLASS}:hover .cgpt-wu-track {
        height: 2.5px;
      }
      /* Left wing (5h): anchored to center origin, extends leftward */
      .${EDGE_CLASS} .cgpt-wu-track[data-dir="left"] {
        justify-content: flex-end;
        border-radius: 999px 0 0 999px;
      }
      /* Right wing (7d): anchored to center origin, extends rightward */
      .${EDGE_CLASS} .cgpt-wu-track[data-dir="right"] {
        justify-content: flex-start;
        border-radius: 0 999px 999px 0;
      }
      /* Single-window fallback: expands symmetrically from center */
      .${EDGE_CLASS} .cgpt-wu-track[data-dir="center"] {
        justify-content: center;
        border-radius: 999px;
      }
      .${EDGE_CLASS}[data-theme="dark"] .cgpt-wu-track {
        background: rgba(255, 255, 255, 0.07);
      }
      .${EDGE_CLASS}[data-theme="light"] .cgpt-wu-track {
        background: rgba(0, 0, 0, 0.07);
      }

      /* Center divider tick between left and right wings */
      .${EDGE_CLASS} .cgpt-wu-origin {
        width: 1px;
        height: 4px;
        flex: 0 0 1px;
        margin: 0 2px;
        border-radius: 1px;
        transition: height 160ms ease, background-color 160ms ease;
      }
      .${EDGE_CLASS}:hover .cgpt-wu-origin {
        height: 5px;
      }
      .${EDGE_CLASS}[data-theme="dark"] .cgpt-wu-origin {
        background: rgba(255, 255, 255, 0.26);
      }
      .${EDGE_CLASS}[data-theme="light"] .cgpt-wu-origin {
        background: rgba(0, 0, 0, 0.24);
      }

      .${EDGE_CLASS} .cgpt-wu-fill {
        height: 100%;
        border-radius: 999px;
        transition: width 320ms cubic-bezier(0.22, 1, 0.36, 1), background-color 200ms ease, box-shadow 200ms ease;
      }
      /* High (>= 60%): Emerald */
      .${EDGE_CLASS}[data-theme="dark"] .cgpt-wu-fill[data-sev="high"] {
        background: rgba(52, 211, 153, 0.65);
      }
      .${EDGE_CLASS}[data-theme="dark"]:hover .cgpt-wu-fill[data-sev="high"] {
        background: rgba(52, 211, 153, 0.92);
      }
      .${EDGE_CLASS}[data-theme="light"] .cgpt-wu-fill[data-sev="high"] {
        background: rgba(16, 185, 129, 0.78);
      }
      .${EDGE_CLASS}[data-theme="light"]:hover .cgpt-wu-fill[data-sev="high"] {
        background: #059669;
      }
      /* Mid (30% - 59%): Sky Blue */
      .${EDGE_CLASS}[data-theme="dark"] .cgpt-wu-fill[data-sev="mid"] {
        background: rgba(56, 189, 248, 0.70);
      }
      .${EDGE_CLASS}[data-theme="dark"]:hover .cgpt-wu-fill[data-sev="mid"] {
        background: rgba(56, 189, 248, 0.95);
      }
      .${EDGE_CLASS}[data-theme="light"] .cgpt-wu-fill[data-sev="mid"] {
        background: rgba(14, 165, 233, 0.80);
      }
      .${EDGE_CLASS}[data-theme="light"]:hover .cgpt-wu-fill[data-sev="mid"] {
        background: #0284c7;
      }
      /* Warn (15% - 29%): Amber */
      .${EDGE_CLASS}[data-theme="dark"] .cgpt-wu-fill[data-sev="warn"] {
        background: rgba(251, 191, 36, 0.86);
        box-shadow: 0 0 6px rgba(251, 191, 36, 0.42);
      }
      .${EDGE_CLASS}[data-theme="light"] .cgpt-wu-fill[data-sev="warn"] {
        background: #d97706;
      }
      /* Crit (< 15%): Coral Red */
      .${EDGE_CLASS}[data-theme="dark"] .cgpt-wu-fill[data-sev="crit"] {
        background: #f87171;
        box-shadow: 0 0 7px rgba(248, 113, 113, 0.55);
      }
      .${EDGE_CLASS}[data-theme="light"] .cgpt-wu-fill[data-sev="crit"] {
        background: #dc2626;
      }

      /* Minimal floating hover readout above the center origin */
      .${EDGE_CLASS} .cgpt-wu-tip {
        position: absolute;
        left: 50%;
        bottom: 9px;
        transform: translate(-50%, 3px);
        opacity: 0;
        pointer-events: none;
        white-space: nowrap;
        font-size: 11px;
        line-height: 16px;
        font-variant-numeric: tabular-nums;
        padding: 2px 8px;
        border-radius: 999px;
        border: 1px solid transparent;
        backdrop-filter: blur(8px);
        -webkit-backdrop-filter: blur(8px);
        transition: opacity 150ms ease, transform 150ms ease;
      }
      .${EDGE_CLASS}:hover .cgpt-wu-tip {
        opacity: 1;
        transform: translate(-50%, 0);
      }
      .${EDGE_CLASS}[data-theme="dark"] .cgpt-wu-tip {
        background: rgba(24, 24, 26, 0.92);
        border-color: rgba(255, 255, 255, 0.14);
        color: #d9d9d9;
        box-shadow: 0 4px 12px rgba(0, 0, 0, 0.45);
      }
      .${EDGE_CLASS}[data-theme="light"] .cgpt-wu-tip {
        background: rgba(255, 255, 255, 0.95);
        border-color: rgba(0, 0, 0, 0.10);
        color: #2b2b2b;
        box-shadow: 0 4px 12px rgba(0, 0, 0, 0.12);
      }
      .${EDGE_CLASS} .cgpt-wu-tip-sep {
        opacity: 0.45;
        margin: 0 5px;
      }
      .${EDGE_CLASS}[data-theme="dark"] .cgpt-wu-tip-val[data-sev="high"] { color: #34d399; }
      .${EDGE_CLASS}[data-theme="light"] .cgpt-wu-tip-val[data-sev="high"] { color: #059669; }
      .${EDGE_CLASS}[data-theme="dark"] .cgpt-wu-tip-val[data-sev="mid"]  { color: #38bdf8; }
      .${EDGE_CLASS}[data-theme="light"] .cgpt-wu-tip-val[data-sev="mid"]  { color: #0284c7; }
      .${EDGE_CLASS}[data-theme="dark"] .cgpt-wu-tip-val[data-sev="warn"] { color: #fbbf24; }
      .${EDGE_CLASS}[data-theme="light"] .cgpt-wu-tip-val[data-sev="warn"] { color: #b45309; }
      .${EDGE_CLASS}[data-theme="dark"] .cgpt-wu-tip-val[data-sev="crit"] { color: #f87171; }
      .${EDGE_CLASS}[data-theme="light"] .cgpt-wu-tip-val[data-sev="crit"] { color: #dc2626; }

      /* Subtle warning dot on model selector button ONLY when quota < 30% */
      button[${ALERT_ATTR}] {
        position: relative;
      }
      button[${ALERT_ATTR}]::after {
        content: "";
        position: absolute;
        top: 6px;
        right: 4px;
        width: 5px;
        height: 5px;
        border-radius: 999px;
        pointer-events: none;
      }
      button[${ALERT_ATTR}="warn"]::after {
        background: #fbbf24;
        box-shadow: 0 0 4px rgba(251, 191, 36, 0.55);
      }
      button[${ALERT_ATTR}="crit"]::after {
        background: #f87171;
        box-shadow: 0 0 5px rgba(248, 113, 113, 0.65);
      }

      /* ---------- 3. Model Dropdown Menu Panel (Full Data) ---------- */
      .${MENU_CLASS} {
        margin: 4px 4px 2px;
        padding: 8px 10px 6px;
        border-top: 1px solid;
        font-size: 12px;
        line-height: 1.35;
        font-variant-numeric: tabular-nums;
        user-select: none;
        box-sizing: border-box;
        min-width: 224px;
      }
      .${MENU_CLASS}[data-theme="dark"] {
        border-top-color: rgba(255, 255, 255, 0.10);
        color: #e5e5e5;
      }
      .${MENU_CLASS}[data-theme="light"] {
        border-top-color: rgba(0, 0, 0, 0.08);
        color: #1f1f1f;
      }
      .${MENU_CLASS} .cgpt-wu-m-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        margin-bottom: 7px;
      }
      .${MENU_CLASS} .cgpt-wu-m-title {
        font-size: 11px;
        font-weight: 600;
        letter-spacing: 0.02em;
        opacity: 0.72;
      }
      .${MENU_CLASS} .cgpt-wu-m-meta {
        display: flex;
        align-items: center;
        gap: 6px;
        font-size: 11px;
        opacity: 0.58;
      }
      .${MENU_CLASS} .cgpt-wu-m-refresh {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 20px;
        height: 20px;
        padding: 0;
        border: 0;
        border-radius: 999px;
        background: transparent;
        color: inherit;
        cursor: pointer;
        opacity: 0.85;
        transition: background-color 140ms ease, opacity 140ms ease;
      }
      .${MENU_CLASS}[data-theme="dark"] .cgpt-wu-m-refresh:hover {
        background: rgba(255, 255, 255, 0.12);
        opacity: 1;
      }
      .${MENU_CLASS}[data-theme="light"] .cgpt-wu-m-refresh:hover {
        background: rgba(0, 0, 0, 0.08);
        opacity: 1;
      }
      .${MENU_CLASS} .cgpt-wu-m-refresh[data-loading="true"] svg {
        animation: cgpt-wu-spin 0.8s linear infinite;
      }
      @keyframes cgpt-wu-spin {
        from { transform: rotate(0deg); }
        to { transform: rotate(360deg); }
      }

      .${MENU_CLASS} .cgpt-wu-m-rows {
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .${MENU_CLASS} .cgpt-wu-m-row {
        display: flex;
        flex-direction: column;
        gap: 4px;
      }
      .${MENU_CLASS} .cgpt-wu-m-row-top {
        display: flex;
        align-items: baseline;
        justify-content: space-between;
        gap: 8px;
      }
      .${MENU_CLASS} .cgpt-wu-m-label {
        font-size: 12px;
        font-weight: 500;
      }
      .${MENU_CLASS} .cgpt-wu-m-pct {
        font-size: 12px;
        font-weight: 600;
      }
      .${MENU_CLASS}[data-theme="dark"] .cgpt-wu-m-pct[data-sev="high"] { color: #34d399; }
      .${MENU_CLASS}[data-theme="light"] .cgpt-wu-m-pct[data-sev="high"] { color: #059669; }
      .${MENU_CLASS}[data-theme="dark"] .cgpt-wu-m-pct[data-sev="mid"]  { color: #38bdf8; }
      .${MENU_CLASS}[data-theme="light"] .cgpt-wu-m-pct[data-sev="mid"]  { color: #0284c7; }
      .${MENU_CLASS}[data-theme="dark"] .cgpt-wu-m-pct[data-sev="warn"] { color: #fbbf24; }
      .${MENU_CLASS}[data-theme="light"] .cgpt-wu-m-pct[data-sev="warn"] { color: #b45309; }
      .${MENU_CLASS}[data-theme="dark"] .cgpt-wu-m-pct[data-sev="crit"] { color: #f87171; }
      .${MENU_CLASS}[data-theme="light"] .cgpt-wu-m-pct[data-sev="crit"] { color: #dc2626; }

      .${MENU_CLASS} .cgpt-wu-m-bar {
        height: 4px;
        border-radius: 999px;
        overflow: hidden;
      }
      .${MENU_CLASS}[data-theme="dark"] .cgpt-wu-m-bar {
        background: rgba(255, 255, 255, 0.11);
      }
      .${MENU_CLASS}[data-theme="light"] .cgpt-wu-m-bar {
        background: rgba(0, 0, 0, 0.09);
      }
      .${MENU_CLASS} .cgpt-wu-m-bar-fill {
        height: 100%;
        border-radius: 999px;
        transition: width 300ms cubic-bezier(0.22, 1, 0.36, 1), background-color 200ms ease;
      }
      .${MENU_CLASS}[data-theme="dark"] .cgpt-wu-m-bar-fill[data-sev="high"] { background: #34d399; }
      .${MENU_CLASS}[data-theme="light"] .cgpt-wu-m-bar-fill[data-sev="high"] { background: #059669; }
      .${MENU_CLASS}[data-theme="dark"] .cgpt-wu-m-bar-fill[data-sev="mid"]  { background: #38bdf8; }
      .${MENU_CLASS}[data-theme="light"] .cgpt-wu-m-bar-fill[data-sev="mid"]  { background: #0284c7; }
      .${MENU_CLASS}[data-theme="dark"] .cgpt-wu-m-bar-fill[data-sev="warn"] { background: #fbbf24; }
      .${MENU_CLASS}[data-theme="light"] .cgpt-wu-m-bar-fill[data-sev="warn"] { background: #d97706; }
      .${MENU_CLASS}[data-theme="dark"] .cgpt-wu-m-bar-fill[data-sev="crit"] { background: #f87171; }
      .${MENU_CLASS}[data-theme="light"] .cgpt-wu-m-bar-fill[data-sev="crit"] { background: #dc2626; }

      .${MENU_CLASS} .cgpt-wu-m-reset {
        font-size: 11px;
        opacity: 0.56;
      }
      .${MENU_CLASS} .cgpt-wu-m-empty {
        font-size: 11px;
        opacity: 0.62;
        padding: 2px 0;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  // -------------------------------------------------------------- DOM logic

  function isVisible(element) {
    if (!element || !element.isConnected) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function composerEditable(form) {
    return form.querySelector(
      '[contenteditable="true"][role="textbox"], [contenteditable="true"], textarea'
    );
  }

  function findModeGroup() {
    const direct = document.querySelector('[role="group"][aria-label="Composer mode"]');
    if (direct) return direct;
    for (const group of document.querySelectorAll('[role="group"]')) {
      const buttons = group.querySelectorAll('button[aria-pressed]');
      if (buttons.length === 2 && group.querySelector('button[class*="col-start-2"]')) {
        return group;
      }
    }
    return null;
  }

  function isWorkComposer(form) {
    if (!form) return false;

    const mergedHost = form.closest('[data-merged-composer-mode]');
    if (mergedHost) {
      const mode = mergedHost.getAttribute('data-merged-composer-mode');
      if (mode === 'work') return true;
      if (mode === 'chat') return false;
    }

    if (form.getAttribute('data-composer-placement') === 'home') {
      const group = findModeGroup();
      if (group) {
        const buttons = [...group.querySelectorAll('button[aria-pressed]')];
        if (buttons.length === 2) {
          const work =
            buttons.find((button) => /col-start-2/.test(button.className)) ||
            buttons[buttons.length - 1];
          return work.getAttribute('aria-pressed') === 'true';
        }
      }
    }

    const editable = composerEditable(form);
    const placeholders = [
      editable && editable.getAttribute('aria-label'),
      editable && editable.getAttribute('data-placeholder'),
      form.querySelector('[data-placeholder]') &&
        form.querySelector('[data-placeholder]').getAttribute('data-placeholder'),
    ].filter(Boolean);
    for (const value of placeholders) {
      const text = String(value).trim();
      if (WORK_LABEL_RE.test(text)) return true;
      if (CHAT_LABEL_RE.test(text)) return false;
    }

    if (
      form.querySelector(
        '[data-composer-utility-rail], [aria-label="Composer utility bar"]'
      )
    ) {
      return true;
    }
    return false;
  }

  function activeForms() {
    const forms = document.querySelectorAll('form[data-composer-placement]');
    const result = [];
    for (const form of forms) {
      if (!isVisible(form)) continue;
      if (!ONLY_WORK_MODE || isWorkComposer(form)) result.push(form);
    }
    return result;
  }

  function findComposerShell(form) {
    const editable = composerEditable(form);
    let node = editable ? editable.parentElement : form.firstElementChild;
    while (node && node !== form) {
      const cs = getComputedStyle(node);
      const radius = parseFloat(cs.borderBottomLeftRadius) || 0;
      const hasBg =
        cs.backgroundColor &&
        cs.backgroundColor !== 'rgba(0, 0, 0, 0)' &&
        cs.backgroundColor !== 'transparent';
      const hasShadow = cs.boxShadow && cs.boxShadow !== 'none';
      const hasBorder = (parseFloat(cs.borderBottomWidth) || 0) > 0;
      if (radius >= 16 && (hasBg || hasShadow || hasBorder)) {
        return node;
      }
      node = node.parentElement;
    }
    return form;
  }

  function findModelButtons(scope) {
    const root = scope || document;
    const seen = new Set();
    const list = [];
    const push = (btn) => {
      if (!btn || seen.has(btn) || !isVisible(btn)) return;
      seen.add(btn);
      list.push(btn);
    };

    root
      .querySelectorAll('button[data-composer-navigation-target="reasoning"]')
      .forEach(push);

    root.querySelectorAll('button[aria-haspopup="menu"]').forEach((btn) => {
      const aria = (btn.getAttribute('aria-label') || '').trim();
      if (MODEL_BTN_RE.test(aria) || btn.querySelector('[data-model-selection-label]')) {
        push(btn);
      }
    });

    return list;
  }

  // --------------------------------------------------- 1. Ambient Edge UI

  function createEdge() {
    const el = document.createElement('div');
    el.className = EDGE_CLASS;
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    el.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      refresh(true);
    });
    return el;
  }

  function renderEdge(el, model, shell) {
    const theme = themeName();
    const cs = getComputedStyle(shell);
    const radius = clamp(Math.round(parseFloat(cs.borderBottomLeftRadius) || 24), 16, 32);
    el.style.left = `${radius}px`;
    el.style.right = `${radius}px`;
    el.setAttribute('data-theme', theme);

    const signature = [
      theme,
      ...model.windows.map((w) => `${w.label}:${Math.round(w.remaining)}`),
    ].join('|');
    if (el.__cgptSig === signature) return;
    el.__cgptSig = signature;

    el.textContent = '';

    const count = model.windows.length;
    model.windows.forEach((w, idx) => {
      if (idx > 0) {
        const origin = document.createElement('div');
        origin.className = 'cgpt-wu-origin';
        el.appendChild(origin);
      }
      const pct = Math.round(w.remaining);
      const sev = severityFor(w.remaining);
      const dir = count === 1 ? 'center' : idx === 0 ? 'left' : 'right';

      const track = document.createElement('div');
      track.className = 'cgpt-wu-track';
      track.setAttribute('data-dir', dir);

      const fill = document.createElement('div');
      fill.className = 'cgpt-wu-fill';
      fill.setAttribute('data-sev', sev);
      fill.style.width = `${pct}%`;

      track.appendChild(fill);
      el.appendChild(track);
    });

    const tip = document.createElement('div');
    tip.className = 'cgpt-wu-tip';
    model.windows.forEach((w, idx) => {
      if (idx > 0) {
        const sep = document.createElement('span');
        sep.className = 'cgpt-wu-tip-sep';
        sep.textContent = '·';
        tip.appendChild(sep);
      }
      const val = document.createElement('span');
      val.className = 'cgpt-wu-tip-val';
      val.setAttribute('data-sev', severityFor(w.remaining));
      val.textContent = `${shortLabel(w.label)} ${Math.round(w.remaining)}%`;
      tip.appendChild(val);
    });
    el.appendChild(tip);
  }

  function syncEdges(forms) {
    const model = state.model;
    const keep = new Set();

    for (const form of forms) {
      watchForm(form);
      if (!model) continue;

      const shell = findComposerShell(form);
      if (!shell) continue;
      if (getComputedStyle(shell).position === 'static') {
        shell.style.position = 'relative';
      }

      let edge = form.__cgptWuEdge;
      if (!edge || !edge.isConnected) {
        edge = createEdge();
        form.__cgptWuEdge = edge;
      }
      if (edge.parentElement !== shell) {
        shell.appendChild(edge);
      }
      renderEdge(edge, model, shell);
      keep.add(edge);
    }

    document.querySelectorAll(`.${EDGE_CLASS}`).forEach((el) => {
      if (!keep.has(el)) el.remove();
    });

    const severity = model ? worstSeverity(model) : 'ok';
    const activeButtons = new Set();
    for (const form of forms) {
      for (const btn of findModelButtons(form)) {
        activeButtons.add(btn);
        if (severity === 'ok') {
          if (btn.hasAttribute(ALERT_ATTR)) btn.removeAttribute(ALERT_ATTR);
        } else if (btn.getAttribute(ALERT_ATTR) !== severity) {
          btn.setAttribute(ALERT_ATTR, severity);
        }
      }
    }
    document.querySelectorAll(`button[${ALERT_ATTR}]`).forEach((btn) => {
      if (!activeButtons.has(btn)) btn.removeAttribute(ALERT_ATTR);
    });
  }

  // ------------------------------------------------ 3. In-Menu Full Panel

  function findOpenModelMenu() {
    const buttons = findModelButtons(document);
    const openBtn = buttons.find(
      (btn) =>
        btn.getAttribute('aria-expanded') === 'true' ||
        btn.getAttribute('data-state') === 'open'
    );
    if (!openBtn) return null;

    if (ONLY_WORK_MODE) {
      const form = openBtn.closest('form[data-composer-placement]');
      if (form && !isWorkComposer(form)) return null;
    }

    const controls = openBtn.getAttribute('aria-controls');
    if (controls) {
      const direct = document.getElementById(controls);
      if (direct && isVisible(direct)) return direct;
    }

    if (openBtn.id) {
      const byLabel = document.querySelector(
        `[role="menu"][aria-labelledby="${escapeCssId(openBtn.id)}"]`
      );
      if (byLabel && isVisible(byLabel)) return byLabel;
    }

    const menus = [...document.querySelectorAll('[role="menu"][data-state="open"]')].filter(
      isVisible
    );
    if (!menus.length) return null;
    if (menus.length === 1) return menus[0];

    const btnRect = openBtn.getBoundingClientRect();
    const bx = btnRect.left + btnRect.width / 2;
    const by = btnRect.top + btnRect.height / 2;
    return menus.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      const da = Math.hypot(ra.left + ra.width / 2 - bx, ra.top + ra.height / 2 - by);
      const db = Math.hypot(rb.left + rb.width / 2 - bx, rb.top + rb.height / 2 - by);
      return da - db;
    })[0];
  }

  function createRefreshIcon() {
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('width', '12');
    svg.setAttribute('height', '12');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2.2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    const p1 = document.createElementNS(svgNS, 'path');
    p1.setAttribute('d', 'M21 12a9 9 0 1 1-2.64-6.36');
    const p2 = document.createElementNS(svgNS, 'path');
    p2.setAttribute('d', 'M21 3v6h-6');
    svg.append(p1, p2);
    return svg;
  }

  function createMenuPanel() {
    const panel = document.createElement('div');
    panel.className = MENU_CLASS;

    const stop = (event) => {
      event.stopPropagation();
    };
    panel.addEventListener('pointerdown', stop);
    panel.addEventListener('mousedown', stop);
    panel.addEventListener('click', stop);

    return panel;
  }

  function renderMenuPanel(panel) {
    const theme = themeName();
    const model = state.model;
    const isLoading = Boolean(state.loading);
    panel.setAttribute('data-theme', theme);

    const sig = [
      theme,
      isLoading ? '1' : '0',
      model ? model.at : 'none',
      state.lastError || '',
      ...(model
        ? model.windows.map((w) => `${w.label}:${Math.round(w.remaining)}:${w.resetAt || 0}`)
        : []),
    ].join('|');
    if (panel.__cgptSig === sig) return;
    panel.__cgptSig = sig;

    panel.textContent = '';

    const head = document.createElement('div');
    head.className = 'cgpt-wu-m-head';

    const title = document.createElement('span');
    title.className = 'cgpt-wu-m-title';
    title.textContent = 'Usage';

    const meta = document.createElement('div');
    meta.className = 'cgpt-wu-m-meta';

    if (model && model.at) {
      const updated = document.createElement('span');
      updated.textContent = formatTime(model.at);
      updated.title = `Updated ${formatTime(model.at)} Beijing time`;
      meta.appendChild(updated);
    }

    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'cgpt-wu-m-refresh';
    refreshBtn.setAttribute('aria-label', 'Refresh usage');
    refreshBtn.title = 'Refresh usage';
    refreshBtn.setAttribute('data-loading', isLoading ? 'true' : 'false');
    refreshBtn.appendChild(createRefreshIcon());
    refreshBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      refresh(true);
    });

    meta.appendChild(refreshBtn);
    head.append(title, meta);
    panel.appendChild(head);

    if (!model) {
      const empty = document.createElement('div');
      empty.className = 'cgpt-wu-m-empty';
      empty.textContent = isLoading
        ? 'Loading quota…'
        : state.lastError
        ? 'Unavailable · click ↻ to retry'
        : 'Click ↻ to load quota';
      panel.appendChild(empty);
      return;
    }

    const rows = document.createElement('div');
    rows.className = 'cgpt-wu-m-rows';
    const now = Date.now();

    for (const w of model.windows) {
      const pct = Math.round(w.remaining);
      const sev = severityFor(w.remaining);

      const row = document.createElement('div');
      row.className = 'cgpt-wu-m-row';

      const top = document.createElement('div');
      top.className = 'cgpt-wu-m-row-top';

      const label = document.createElement('span');
      label.className = 'cgpt-wu-m-label';
      label.textContent = capitalize(w.label);

      const pctEl = document.createElement('span');
      pctEl.className = 'cgpt-wu-m-pct';
      pctEl.setAttribute('data-sev', sev);
      pctEl.textContent = `${pct}% left`;

      top.append(label, pctEl);

      const bar = document.createElement('div');
      bar.className = 'cgpt-wu-m-bar';
      const barFill = document.createElement('div');
      barFill.className = 'cgpt-wu-m-bar-fill';
      barFill.setAttribute('data-sev', sev);
      barFill.style.width = `${pct}%`;
      bar.appendChild(barFill);

      row.append(top, bar);

      if (w.resetAt) {
        const diff = w.resetAt - now;
        const abs =
          diff < 24 * 60 * 60 * 1000
            ? formatTime(w.resetAt)
            : formatShortDateTime(w.resetAt);
        const reset = document.createElement('div');
        reset.className = 'cgpt-wu-m-reset';
        reset.textContent = `Resets ${abs} · in ${formatRelative(diff)}`;
        row.appendChild(reset);
      }

      rows.appendChild(row);
    }

    panel.appendChild(rows);
  }

  function syncMenus() {
    const menu = findOpenModelMenu();
    if (!menu) {
      document.querySelectorAll(`.${MENU_CLASS}`).forEach((el) => el.remove());
      return;
    }

    if (!state.model || Date.now() - state.at >= MENU_FRESH_MS) {
      refresh(false, MENU_FRESH_MS);
    }

    let panel = menu.querySelector(`:scope > .${MENU_CLASS}`);
    if (!panel) {
      panel = createMenuPanel();
      menu.appendChild(panel);
    }
    renderMenuPanel(panel);

    document.querySelectorAll(`.${MENU_CLASS}`).forEach((el) => {
      if (el !== panel) el.remove();
    });
  }

  // ------------------------------------------------------------- lifecycle

  function syncAll() {
    ensureStyles();
    const forms = activeForms();
    syncEdges(forms);
    syncMenus();
    if (forms.length) refresh(false);
  }

  let syncTimer = 0;
  function scheduleSync(delay) {
    const ms = Number.isFinite(delay) ? delay : 120;
    if (syncTimer) {
      if (ms < 50) {
        clearTimeout(syncTimer);
        syncTimer = 0;
      } else {
        return;
      }
    }
    syncTimer = setTimeout(() => {
      syncTimer = 0;
      syncAll();
    }, ms);
  }

  function watchForm(form) {
    if (form.__cgptWorkUsageResize) return;
    if (typeof ResizeObserver !== 'function') return;
    form.__cgptWorkUsageResize = true;
    if (!resizeObserver) resizeObserver = new ResizeObserver(() => scheduleSync(120));
    resizeObserver.observe(form);
  }

  function isOwnMutationTarget(node) {
    const el = node && node.nodeType === 1 ? node : node && node.parentElement;
    if (!el || !el.closest) return false;
    return Boolean(el.closest(`.${EDGE_CLASS}, .${MENU_CLASS}, #${STYLE_ID}`));
  }

  function start() {
    if (!document.documentElement) {
      setTimeout(start, 50);
      return;
    }
    ensureStyles();

    const cached = readCache();
    if (cached) {
      state.model = cached;
      state.at = cached.at;
    }

    observer = new MutationObserver((mutations) => {
      let menuRelevant = false;
      let anyRelevant = false;
      for (const mutation of mutations) {
        if (mutation.type === 'attributes' && mutation.attributeName === ALERT_ATTR) {
          continue;
        }
        if (isOwnMutationTarget(mutation.target)) continue;
        anyRelevant = true;
        if (
          mutation.type === 'attributes' &&
          (mutation.attributeName === 'aria-expanded' ||
            mutation.attributeName === 'data-state' ||
            mutation.attributeName === 'aria-controls')
        ) {
          menuRelevant = true;
        } else if (mutation.type === 'childList') {
          for (const added of mutation.addedNodes) {
            if (
              added.nodeType === 1 &&
              (added.getAttribute('role') === 'menu' ||
                (added.querySelector && added.querySelector('[role="menu"]')))
            ) {
              menuRelevant = true;
              break;
            }
          }
        }
      }
      if (!anyRelevant) return;
      if (menuRelevant) {
        syncMenus();
        scheduleSync(30);
      } else {
        scheduleSync(120);
      }
    });

    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        'aria-label',
        'aria-pressed',
        'aria-expanded',
        'aria-controls',
        'data-state',
        'data-placeholder',
        'data-composer-placement',
        'data-merged-composer-mode',
        'data-theme',
        'data-theme-account-id',
      ],
    });

    syncAll();

    document.addEventListener(
      'click',
      (event) => {
        const button =
          event.target && event.target.closest
            ? event.target.closest('button')
            : null;
        if (!button) return;

        if (
          button.getAttribute('data-composer-navigation-target') === 'reasoning' ||
          (button.getAttribute('aria-haspopup') === 'menu' &&
            MODEL_BTN_RE.test((button.getAttribute('aria-label') || '').trim()))
        ) {
          requestAnimationFrame(syncMenus);
          setTimeout(syncMenus, 60);
          return;
        }

        const form = button.closest('form[data-composer-placement]');
        if (!form || (ONLY_WORK_MODE && !isWorkComposer(form))) return;
        if (!/^(send|发送|傳送|送信|보내)$/i.test(button.getAttribute('aria-label') || '')) {
          return;
        }
        setTimeout(() => refresh(true), 8000);
      },
      true
    );

    document.addEventListener(
      'keydown',
      (event) => {
        if (event.key !== 'Enter' || event.shiftKey) return;
        const editable =
          event.target && event.target.closest
            ? event.target.closest('form[data-composer-placement] [contenteditable="true"]')
            : null;
        if (!editable) return;
        const form = editable.closest('form[data-composer-placement]');
        if (!form || (ONLY_WORK_MODE && !isWorkComposer(form))) return;
        setTimeout(() => refresh(true), 8000);
      },
      true
    );

    setInterval(() => {
      if (document.hidden) return;
      if (!activeForms().length) return;
      if (Date.now() - state.at >= STALE_MS) refresh(false);
    }, 60 * 1000);

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && Date.now() - state.at > 60 * 1000) refresh(false);
    });
    window.addEventListener('focus', () => {
      if (Date.now() - state.at > 60 * 1000) refresh(false);
    });
    window.addEventListener('resize', () => scheduleSync(120));
  }

  start();
})();
