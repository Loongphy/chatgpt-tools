// ==UserScript==
// @name         ChatGPT Work Usage
// @namespace    https://loongphy.com
// @version      0.2.1
// @icon         https://www.google.com/s2/favicons?sz=64&domain=chatgpt.com
// @description  Shows the Codex (Work mode) 5-hour and weekly usage limits next to the + button of the chatgpt.com composer toolbar. The numbers come from the same API as Settings → Usage, refreshed automatically and on click.
// @author       Loongphy
// @license      PolyForm-Noncommercial-1.0.0; https://polyformproject.org/licenses/noncommercial/1.0.0/
// @match        https://chatgpt.com/*
// @match        https://chat.openai.com/*
// @grant        none
// @run-at       document-start
// @noframes
// @downloadURL  https://github.com/Loongphy/chatgpt-tools/raw/refs/heads/main/chatgpt-work-usage.user.js
// @updateURL    https://github.com/Loongphy/chatgpt-tools/raw/refs/heads/main/chatgpt-work-usage.user.js
// ==/UserScript==

(function () {
  'use strict';

  // Only Work/Codex turns consume this quota; Chat-mode conversations do not.
  // The userscript therefore renders nothing unless the active composer is
  // the Work composer.
  if (window.__cgptWorkUsageLoaded) return;
  window.__cgptWorkUsageLoaded = true;

  const LINE_CLASS = 'cgpt-work-usage';
  const CACHE_PREFIX = 'cgpt-work-usage:v1';
  const USAGE_URL = '/backend-api/wham/usage';
  const SESSION_URL = '/api/auth/session';

  // Data stays fresh for two minutes; while a Work composer is on screen it is
  // re-read every three minutes (and after sends / on focus).
  const FRESH_MS = 2 * 60 * 1000;
  const STALE_MS = 3 * 60 * 1000;
  const FORCE_MIN_INTERVAL_MS = 15 * 1000;
  const FAILURE_COOLDOWN_MS = 60 * 1000;
  const CACHE_MAX_AGE_MS = 6 * 60 * 60 * 1000;
  // Reset times are always shown in Beijing time, regardless of the browser
  // timezone (the ChatGPT usage page follows the OS timezone).
  const TIME_ZONE = 'Asia/Shanghai';

  const WORK_LABEL_RE =
    /(?:^|\b)work with chatgpt\b|使用\s*chatgpt\s*工作|与\s*chatgpt\s*一起工作|chatgpt\s*工作/i;
  const CHAT_LABEL_RE =
    /(?:^|\b)ask chatgpt\b|询问\s*chatgpt|向\s*chatgpt\s*提问|问\s*chatgpt/i;

  const state = {
    model: null, // { at, planType, windows: [{ label, remaining, resetAt, windowSeconds }] }
    at: 0,
    loading: null,
    lastAttempt: 0,
    lastErrorAt: 0,
  };

  let tokenCache = null; // { token, accountId, exp }
  let observer = null;

  // ---------------------------------------------------------------- helpers

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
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
    return document.documentElement.getAttribute('data-theme') !== 'light';
  }

  function mutedColor() {
    return isDarkTheme() ? '#9b9b9b' : '#6b6b6b';
  }

  function windowColor(remaining, base) {
    if (remaining < 5) return isDarkTheme() ? '#f87171' : '#dc2626';
    if (remaining < 20) return isDarkTheme() ? '#e6b450' : '#b45309';
    return base || mutedColor();
  }

  // The pill sits over toolbar controls, so its base text is brighter than the
  // muted line color used in the fallback layout.
  function pillTextColor() {
    return isDarkTheme() ? '#d9d9d9' : '#3d3d3d';
  }

  function capitalize(label) {
    return label ? label.charAt(0).toUpperCase() + label.slice(1) : label;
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

  function formatDateTime(ms) {
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return '';
    try {
      return new Intl.DateTimeFormat('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        timeZone: TIME_ZONE,
      }).format(d);
    } catch {
      return d.toLocaleString('en-US', { timeZone: TIME_ZONE });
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

  function formatShortDate(ms) {
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return '';
    try {
      return new Intl.DateTimeFormat('en-US', {
        month: 'short',
        day: 'numeric',
        timeZone: TIME_ZONE,
      }).format(d);
    } catch {
      return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: TIME_ZONE });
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

  // Mirrors Codex's `get_limits_duration` so a plan change (daily/monthly)
  // still gets a sensible label instead of a hard-coded "5h" / "weekly".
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
      // Older or partial payloads may only expose the relative countdown.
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
    // Never persist the account email / ids returned by the API — only the
    // two percentage windows the badge needs.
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

  function refresh(force) {
    if (state.loading) return state.loading;
    const now = Date.now();
    if (!force) {
      if (state.model && now - state.at < FRESH_MS) return null;
      if (state.lastErrorAt && now - state.lastErrorAt < FAILURE_COOLDOWN_MS) return null;
    } else if (now - state.lastAttempt < FORCE_MIN_INTERVAL_MS) {
      return null;
    }
    state.lastAttempt = now;
    state.loading = (async () => {
      try {
        const model = await fetchUsage();
        state.model = model;
        state.at = model.at;
        state.lastErrorAt = 0;
        writeCache(model);
        syncAll();
      } catch (error) {
        state.lastErrorAt = Date.now();
        // Keep the last known numbers on screen; the tooltip already exposes
        // their age, so a transient failure should not blank the badge.
        if (!state.model) {
          document.querySelectorAll(`.${LINE_CLASS}`).forEach((el) => el.remove());
        }
      } finally {
        state.loading = null;
      }
    })();
    return state.loading;
  }

  // -------------------------------------------------------------- DOM logic

  function isVisible(element) {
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
    // aria-label is localized in some builds; the two-segment layout is not.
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

    // On the home surface the Chat / Work toggle is authoritative. The second
    // segment is Work in every locale.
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

    // In a thread the placeholder is the only stable per-composer signal:
    // Work → "Work with ChatGPT", Chat → "Ask ChatGPT".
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

    // The Work home composer exposes the project / files / plugins rail.
    if (
      form.querySelector(
        '[data-composer-utility-rail], [aria-label="Composer utility bar"]'
      )
    ) {
      return true;
    }
    return false;
  }

  function workForms() {
    const forms = document.querySelectorAll('form[data-composer-placement]');
    const result = [];
    for (const form of forms) {
      if (!isVisible(form)) continue;
      if (isWorkComposer(form)) result.push(form);
    }
    return result;
  }

  // The badge lives in the composer toolbar, right after the "+" (attach)
  // button. Nothing is inserted into the toolbar's flex/grid flow — the badge
  // is absolutely positioned over that empty slot, so a change in the toolbar
  // layout can never break the composer.
  const ANCHOR_GAP = 8;
  const PILL_MIN_WIDTH = 64;
  const PILL_MAX_WIDTH = 480;
  const PLUS_LABEL_RE = /add files|attach|upload|添加文件|添加附件|上传|更多/i;

  function findAttachButton(form) {
    const buttons = [...form.querySelectorAll('button')].filter(isVisible);
    if (!buttons.length) return null;

    // Group the controls by row and only keep the rows below the text box: the
    // toolbar is the first of those rows, the Work utility rail (project /
    // files / plugins) comes after it.
    const editable = composerEditable(form);
    const editableRect = editable ? editable.getBoundingClientRect() : null;
    const floor = editableRect ? editableRect.bottom - 4 : -Infinity;
    const rows = new Map();
    for (const button of buttons) {
      const rect = button.getBoundingClientRect();
      if (rect.top < floor) continue;
      const key = Math.round(rect.top / 6) * 6;
      if (!rows.has(key)) rows.set(key, []);
      rows.get(key).push(button);
    }

    const firstRow = [...rows.entries()].sort((a, b) => a[0] - b[0])[0];
    if (firstRow) {
      const candidates = firstRow[1];
      const labeled = candidates.find((button) =>
        PLUS_LABEL_RE.test((button.getAttribute('aria-label') || '').trim())
      );
      if (labeled) return labeled;
      // aria-label is localized; the attach button is the leftmost control of
      // the toolbar row in every locale.
      return candidates.sort(
        (a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left
      )[0];
    }

    return (
      buttons.find((button) =>
        PLUS_LABEL_RE.test((button.getAttribute('aria-label') || '').trim())
      ) || null
    );
  }

  function positionedHost(element) {
    let node = element.parentElement;
    while (node && node !== document.body && node !== document.documentElement) {
      if (getComputedStyle(node).position !== 'static') return node;
      node = node.parentElement;
    }
    return null;
  }

  function ensurePositioned(element) {
    if (getComputedStyle(element).position === 'static') {
      element.style.position = 'relative';
    }
    return element;
  }

  function anchorIsPlausible(anchor, host) {
    const anchorRect = anchor.getBoundingClientRect();
    const hostRect = host.getBoundingClientRect();
    if (!hostRect.width) return false;
    // The attach button opens the toolbar. A control that already starts in
    // the right half of the composer means the toolbar was not recognized.
    return anchorRect.left - hostRect.left < hostRect.width * 0.4;
  }

  function placementFor(form, anchor, host) {
    const anchorRect = anchor.getBoundingClientRect();
    const hostRect = host.getBoundingClientRect();
    let rightLimit = hostRect.right - 8;
    // Keep clear of the next control on the same row (model picker, mic, …).
    // When that gap is too small the pill overlaps it on purpose — its opaque
    // background + shadow keep the numbers readable on top of the control.
    for (const button of form.querySelectorAll('button')) {
      if (button === anchor || !isVisible(button)) continue;
      const rect = button.getBoundingClientRect();
      if (rect.left < anchorRect.right + 1) continue;
      if (rect.top >= anchorRect.bottom - 6 || rect.bottom <= anchorRect.top + 6) continue;
      rightLimit = Math.min(rightLimit, rect.left - 6);
    }
    const left = anchorRect.right + ANCHOR_GAP - hostRect.left;
    const available = rightLimit - (hostRect.left + left);
    return {
      left,
      centerY: anchorRect.top + anchorRect.height / 2 - hostRect.top,
      maxWidth: Math.max(PILL_MIN_WIDTH, Math.min(available, PILL_MAX_WIDTH)),
    };
  }

  function createBadge() {
    const el = document.createElement('div');
    el.className = LINE_CLASS;
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    el.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      refresh(true);
    });
    return el;
  }

  function applyBadgeStyles(el, mode) {
    const dark = isDarkTheme();
    const key = `${mode}:${dark ? 'd' : 'l'}`;
    if (el.__cgptStyleKey === key) return;
    el.__cgptStyleKey = key;
    el.__cgptSig = '';

    if (mode === 'pill') {
      el.style.cssText = [
        'position:absolute',
        'transform:translateY(-50%)',
        // Above the toolbar buttons, so the pill is never hidden behind them
        // when it has to overlap.
        'z-index:40',
        'box-sizing:border-box',
        'display:block',
        'overflow:hidden',
        'text-overflow:ellipsis',
        'white-space:nowrap',
        'padding:0 9px',
        'height:20px',
        'line-height:20px',
        'border-radius:999px',
        'border:1px solid',
        'font-size:12px',
        'font-variant-numeric:tabular-nums',
        'cursor:pointer',
        'user-select:none',
        'pointer-events:auto',
        'backdrop-filter:blur(6px) saturate(1.3)',
        '-webkit-backdrop-filter:blur(6px) saturate(1.3)',
        // Opaque enough to stay legible over any control underneath.
        `background:${dark ? 'rgba(28,28,30,.86)' : 'rgba(255,255,255,.92)'}`,
        `color:${pillTextColor()}`,
        `border-color:${dark ? 'rgba(255,255,255,.14)' : 'rgba(0,0,0,.10)'}`,
        `box-shadow:${dark ? '0 1px 6px rgba(0,0,0,.45)' : '0 1px 6px rgba(0,0,0,.12)'}`,
      ].join(';');
      return;
    }

    // Fallback used only when the toolbar cannot be found: keep the original
    // right-aligned line above the composer.
    el.style.cssText = [
      'position:static',
      'text-align:right',
      'padding:0 4px 2px',
      'min-height:18px',
      'font-size:12px',
      'line-height:18px',
      'font-variant-numeric:tabular-nums',
      'overflow:hidden',
      'cursor:pointer',
      'user-select:none',
      `color:${mutedColor()}`,
    ].join(';');
  }

  function shortLabel(label) {
    if (label === 'weekly') return '7d';
    if (label === 'daily') return '1d';
    if (label === 'monthly') return '30d';
    if (label === 'annual') return '1y';
    return label;
  }

  // Layouts ordered from richest to most compact. The first one that fits the
  // space next to the "+" is used, so the reset times survive as long as
  // possible and only the numbers remain in the narrowest case.
  const BADGE_VARIANTS = [
    { left: true, reset: 'full' },
    { left: true, reset: 'day' },
    { left: false, reset: 'full' },
    { left: false, reset: 'day' },
    { left: false, reset: 'none' },
    { left: false, reset: 'none', short: true },
  ];

  function renderBadge(el, model, variant, base) {
    // Everything is written from scratch, so the pill and the fallback line can
    // share the same renderer.
    el.textContent = '';
    model.windows.forEach((window, index) => {
      if (index > 0) {
        const separator = document.createElement('span');
        separator.textContent = ' · ';
        separator.style.opacity = '0.55';
        el.appendChild(separator);
      }
      const percent = Math.round(window.remaining);
      const name = variant.short ? shortLabel(window.label) : window.label;
      const amount = document.createElement('span');
      amount.textContent = `${name} ${percent}%${variant.left ? ' left' : ''}`;
      amount.style.color = windowColor(window.remaining, base);
      el.appendChild(amount);
      if (variant.reset !== 'none' && window.resetAt) {
        // The 5h window always resets inside the day, so a clock time is
        // enough. The weekly window gets a short month/day (+ time when it
        // fits).
        const resetText =
          window.label === '5h'
            ? formatTime(window.resetAt)
            : variant.reset === 'day'
            ? formatShortDate(window.resetAt)
            : formatShortDateTime(window.resetAt);
        const reset = document.createElement('span');
        reset.textContent = ` (${resetText})`;
        reset.style.opacity = '0.8';
        el.appendChild(reset);
      }
    });
  }

  function buildTitle(model) {
    const now = Date.now();
    const lines = model.windows.map((window) => {
      let line = `${capitalize(window.label)} limit: ${Math.round(
        window.remaining
      )}% left`;
      if (window.resetAt) {
        const inWindow = window.resetAt - now < 24 * 60 * 60 * 1000;
        const absolute = inWindow
          ? formatTime(window.resetAt)
          : formatDateTime(window.resetAt);
        line += ` · resets ${absolute} (in ${formatRelative(window.resetAt - now)})`;
      }
      return line;
    });
    lines.push(`Updated ${formatTime(model.at)} Beijing time · Click to refresh`);
    return lines.join('\n');
  }

  function updateBadge(el, model, placement, mode) {
    // Tight rows get a smaller font/padding so more of the numbers survives.
    const tight = mode === 'pill' && !!placement && placement.maxWidth < 110;
    if (mode === 'pill' && placement) {
      el.style.left = `${Math.round(placement.left)}px`;
      el.style.top = `${Math.round(placement.centerY)}px`;
      el.style.maxWidth = `${Math.round(placement.maxWidth)}px`;
      el.style.fontSize = tight ? '11px' : '12px';
      el.style.padding = tight ? '0 6px' : '0 9px';
    }
    el.style.color = mode === 'pill' ? pillTextColor() : mutedColor();

    // Re-render only when the numbers, the theme or the available width (in
    // 20px steps) changed — the composer animates while the sidebar moves.
    const widthBucket = placement ? Math.round(placement.maxWidth / 20) : 0;
    const signature = [
      mode,
      tight ? 't' : 'n',
      widthBucket,
      isDarkTheme() ? 'd' : 'l',
      ...model.windows.map(
        (w) => `${w.label}:${Math.round(w.remaining)}:${w.resetAt || 0}`
      ),
    ].join('|');
    if (el.__cgptSig !== signature) {
      el.__cgptSig = signature;
      const base = mode === 'pill' ? pillTextColor() : null;
      let index = 0;
      renderBadge(el, model, BADGE_VARIANTS[index], base);
      // Everything below is a safety net: shrink the layout step by step, and
      // let the CSS ellipsis handle anything that still does not fit.
      while (
        index < BADGE_VARIANTS.length - 1 &&
        el.scrollWidth > el.clientWidth + 1
      ) {
        index += 1;
        renderBadge(el, model, BADGE_VARIANTS[index], base);
      }
    }

    const title = buildTitle(model);
    if (el.title !== title) el.title = title;
  }

  function badgeFor(form) {
    let badge = form.__cgptWorkUsageBadge;
    if (badge && !badge.isConnected) {
      form.__cgptWorkUsageBadge = null;
      badge = null;
    }
    if (!badge) {
      badge = createBadge();
      form.__cgptWorkUsageBadge = badge;
    }
    return badge;
  }

  function mountBadge(badge, host) {
    if (badge.parentElement !== host) host.appendChild(badge);
  }

  function syncAll() {
    const active = workForms();
    const model = state.model;
    const keep = new Set();

    for (const form of active) {
      watchForm(form);
      if (!model) {
        const stale = form.__cgptWorkUsageBadge;
        if (stale) {
          stale.remove();
          form.__cgptWorkUsageBadge = null;
        }
        continue;
      }

      const anchor = findAttachButton(form);
      const host = anchor ? positionedHost(anchor) || ensurePositioned(form) : null;
      if (anchor && host && anchorIsPlausible(anchor, host)) {
        const badge = badgeFor(form);
        mountBadge(badge, host);
        applyBadgeStyles(badge, 'pill');
        updateBadge(badge, model, placementFor(form, anchor, host), 'pill');
        keep.add(badge);
        continue;
      }

      // Unknown composer build: fall back to the line above the composer so the
      // numbers stay available.
      const portal = form.querySelector('[data-above-composer-portal]');
      if (!portal) {
        const stale = form.__cgptWorkUsageBadge;
        if (stale) {
          stale.remove();
          form.__cgptWorkUsageBadge = null;
        }
        continue;
      }
      const badge = badgeFor(form);
      mountBadge(badge, portal);
      applyBadgeStyles(badge, 'flow');
      updateBadge(badge, model, null, 'flow');
      keep.add(badge);
    }

    // The composer node is reused across SPA navigation and mode switches, so
    // a line left over from a Work thread must disappear in Chat mode.
    document.querySelectorAll(`.${LINE_CLASS}`).forEach((el) => {
      if (!keep.has(el)) el.remove();
    });

    if (active.length) refresh(false);
  }

  let syncTimer = 0;
  function scheduleSync() {
    if (syncTimer) return;
    syncTimer = setTimeout(() => {
      syncTimer = 0;
      syncAll();
    }, 150);
  }

  // The badge is anchored to the "+" button, so it has to be re-measured when
  // the composer moves or resizes (sidebar toggle, window resize, …).
  let resizeObserver = null;
  function watchForm(form) {
    if (form.__cgptWorkUsageResize) return;
    if (typeof ResizeObserver !== 'function') return;
    form.__cgptWorkUsageResize = true;
    if (!resizeObserver) resizeObserver = new ResizeObserver(() => scheduleSync());
    resizeObserver.observe(form);
  }

  function start() {
    if (!document.documentElement) {
      setTimeout(start, 50);
      return;
    }
    const cached = readCache();
    if (cached) {
      state.model = cached;
      state.at = cached.at;
    }

    observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        // Ignore our own badge writes.
        const target =
          mutation.target.nodeType === 1
            ? mutation.target
            : mutation.target.parentElement;
        if (target && target.closest && target.closest(`.${LINE_CLASS}`)) continue;
        scheduleSync();
        return;
      }
    });
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        'aria-label',
        'aria-pressed',
        'data-placeholder',
        'data-composer-placement',
        'data-theme',
        'data-theme-account-id',
      ],
    });

    syncAll();

    // Refresh the numbers after a Work turn is submitted.
    document.addEventListener(
      'click',
      (event) => {
        const button =
          event.target && event.target.closest
            ? event.target.closest('button[aria-label]')
            : null;
        if (!button) return;
        const form = button.closest('form[data-composer-placement]');
        if (!form || !isWorkComposer(form)) return;
        if (!/^(send|发送|傳送|送信|보내)$/i.test(button.getAttribute('aria-label'))) {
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
        if (!form || !isWorkComposer(form)) return;
        setTimeout(() => refresh(true), 8000);
      },
      true
    );

    setInterval(() => {
      if (document.hidden) return;
      if (!workForms().length) return;
      if (Date.now() - state.at >= STALE_MS) refresh(false);
    }, 60 * 1000);

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && Date.now() - state.at > 60 * 1000) refresh(false);
    });
    window.addEventListener('focus', () => {
      if (Date.now() - state.at > 60 * 1000) refresh(false);
    });
    window.addEventListener('resize', scheduleSync);
  }

  start();
})();
