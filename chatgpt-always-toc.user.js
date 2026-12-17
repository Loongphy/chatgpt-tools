// ==UserScript==
// @name         ChatGPT Always-On Conversation TOC
// @namespace    https://loongphy.com
// @version      1.2.4
// @description  Always show ChatGPT's right-edge conversation TOC (tick rail; hover expands the full prompt outline, click to jump) — removes the native limit of only showing it after N prompts. Yields to the native TOC on long threads and follows dark/light themes.
// @author       Loongphy
// @license      PolyForm-Noncommercial-1.0.0; https://polyformproject.org/licenses/noncommercial/1.0.0/
// @icon64       https://www.google.com/s2/favicons?sz=64&domain=chatgpt.com
// @match        https://chatgpt.com/*
// @grant        none
// @noframes
// @run-at       document-idle
// @downloadURL  https://github.com/Loongphy/chatgpt-tools/raw/refs/heads/main/chatgpt-always-toc.user.js
// @updateURL    https://github.com/Loongphy/chatgpt-tools/raw/refs/heads/main/chatgpt-always-toc.user.js
// ==/UserScript==
//
// 原生 TOC（右侧竖排刻度 + 悬停展开完整提问列表）只有在提问数达到一定阈值的长对话里才会渲染，
// 且挂载时机不稳定。本脚本自建一个外观一致、常驻的 TOC：
//   - 数据源（当前 AppShell 前端）：优先从会话根 [data-chatgpt-conversation-selection-target]
//     的 React Fiber 虚拟化列表读取完整 rows（包含被虚拟化卸载的 turn）及虚拟化器 API；
//     未命中时回退到 DOM [data-turn-key] 扫描。
//   - 滚动容器 .thread-scroll-container（data-app-action-timeline-scroll）。
//   - 长对话里若原生 TOC（button[data-toc-item-index]）挂载则自动让位，卸载后自动接管。
//   - 点击刻度/列表项优先走虚拟化器原生的 scrollToKey 跳转，并在挂载高度稳定后校准一次。
//   - 滚动时优先利用 getEntryGeometry 零布局读取同步高亮（rAF 节流），避免触发布局抖动。
//
// 变更：
//   1.2.4 修复点击第 3/4 条后跳转位置漂移或被弹回底部：新版虚拟化列表在
//         scrollToKey 后会把视口外 turn 折叠为最小高度、再逐步测量展开，
//         原实现在 rAF×2 + 500ms 最多校准两次，容易在布局尚未展开完成时
//         提前放弃或撞到临时最大滚动位置。现改为持续观察约 3.5s（用户
//         主动滚动即中止），只要目标未对齐且上一调用已结束就重新 scrollToKey，
//         直到布局稳定后目标停在顶部。
//   1.2.3 修复点击第 3 条及之后 TOC 无法跳转：新版虚拟化列表把 scrollToKey /
//         getEntryGeometry / getRowElement 作为 api prop 传给列表组件，
//         原实现只在 props.rows 所在 Fiber 的 hooks 里找旧版 useMemo API，
//         取不到时退化为 DOM [data-turn-key] 查找；而视口外 turn 已被虚拟化卸载，
//         导致跳转静默失败。现优先从任意后代 Fiber 的 api prop 提取，
//         并保留旧版 hooks 提取作为兼容回退。
//   1.2.2 修复页面完整加载后 TOC 数量变少与滚动/跳转卡顿：
//         - 完整内容加载后虚拟化器会卸载视口外 turn，仅查 DOM [data-turn-key] 会丢失条目；
//           改为从 React Fiber 虚拟化列表读取完整 rows 与提示文本（兼容 local-chatgpt: 乐观 cid），
//           DOM 挂载后自动用干净气泡文本就地升级。
//         - 滚动高亮改用虚拟化器 getEntryGeometry + 缓存节点数组实现零 getBoundingClientRect()
//           同步与 O(1) 属性切换，并取消 scroll 期间的 MutationObserver 扫描与 checkVisibility 强排。
//         - 点击 TOC 跳转改用虚拟化器原生 scrollToKey({ align: 'top' })，避免直接写 scrollTop
//           导致虚拟化高度塌缩与 1.5-3s 级联重挂载卡顿。
//   1.2.1 修复切换对话后 TOC 残留旧会话列表：AppShell 使用 React <Activity mode="hidden">
//         把旧会话保留在 [data-app-shell-active-page="false"] 隐藏子树中，原
//         document.querySelector(ROOT_SEL/SCROLL_SEL/NATIVE_SELECTOR) 会命中隐藏节点。
//         改为仅选取可见且处于活跃页的会话根、按根元素定位滚动容器与原生 TOC，并监听
//         active-page/selection-target 属性变化与 Navigation API 路由切换。
//   1.2.0 新版设计系统换肤：--main-surface-*/--text-*/--border-* 变量被移除，
//         改用 --app-color-* 语义 token（自动跟随明/暗主题）；
//         修复切到“新对话”(/) 后 TOC 残留 —— 前端把上一段会话完整留在
//         DOM 里当背景，现要求 URL 必须落在会话页才渲染；
//         scheduleScan 防抖改节流 —— 持续 mutation 洪峰下纯防抖会让 scan
//         永远排不上（表现为 TOC 迟来或状态滞留）；
//         --header-height 变量移除，scroll container 自身已避开 titlebar，
//         跳转偏移改为 0 + SCROLL_EXTRA。
//   1.1.0 适配 AppShell 新 DOM：thread root/turn/user-unit/scroll container
//         选择器全部更换；一容器一提问，不再需要奇偶位推断。
//   1.0.x 基于 convSearchResultHighlightRoot + data-turn-id-container 的旧实现。

(function () {
  'use strict';

  if (window.__cgptAlwaysTocLoaded) return;
  window.__cgptAlwaysTocLoaded = true;

  /* ---------------------------------------------------------------- 配置 */

  var MIN_PROMPTS = 1;          // 用户提问少于该数量时不显示
  var ROOT_SEL = '[data-chatgpt-conversation-selection-target], [data-thread-find-target="conversation"]';
  var TURN_SEL = '[data-turn-key]';
  var USER_UNIT_SEL = '[data-chatgpt-search-unit-key$=":user"], [data-content-search-unit-key$=":user"]';
  var USER_TEXT_SEL = '[data-user-message-bubble] .whitespace-pre-wrap, [data-search-result-target]';
  var SCROLL_SEL = '.thread-scroll-container, [data-app-action-timeline-scroll]';
  var NATIVE_SELECTOR = 'button[data-toc-item-index]';
  var SCROLL_EXTRA = 16;        // 跳转时在 header 之外额外留白
  var HOST_ID = 'cgpt-always-toc';

  /* ---------------------------------------------------------------- 状态 */

  var cid = null;               // 当前会话 id，切换时重置缓存
  var activeRoot = null;        // 当前活跃会话根节点，切换时重置缓存
  var textById = new Map();     // turnKey -> DOM 气泡提问文本（最干净，优先使用）
  var fiberTextById = new Map();// turnKey -> Fiber 数据源文本（未挂载时的兜底）
  var rail = null;              // 自建 TOC 根节点
  var scrollRoot = null;
  var activeVirtApi = null;     // 虚拟化器 API（scrollToKey / getEntryGeometry / getRowElement）
  var virtDepMapCache = new WeakMap();
  var lastPrompts = [];         // 最近一次 scan 的提问列表，滚动高亮复用
  var lastKey = '';             // 上次渲染的 结构+文本 指纹，避免无谓重建
  var lastRenderedTids = [];    // 上次渲染的 tid 顺序（结构不变时就地更新文本）
  var tickEls = [];             // 缓存的刻度按钮节点，O(1) 切换高亮
  var itemEls = [];             // 缓存的列表按钮节点，O(1) 切换高亮
  var lastActiveIdx = -1;       // 上次高亮下标
  var scanTimer = 0;
  var lastScrollAt = 0;         // 最近一次滚动时间，滚动中推迟 scan 避免抢主线程

  /* ---------------------------------------------------------------- 样式 */

  // 颜色 token：新版 --app-color-* 在前，旧版 --text-*/--main-surface-*/--border-*
  // 在中，最后是定值兜底。三级文字 hover/active 逐级提亮，panel 用 elevated
  // 表面 + 原生菜单阴影，明/暗主题由站点变量自动切换。
  var FG = 'var(--app-color-text-foreground,var(--text-primary,#0d0d0d))';
  var FG2 = 'var(--app-color-text-foreground-secondary,var(--text-secondary,#5d5d5d))';
  var FG3 = 'var(--app-color-text-foreground-tertiary,var(--text-tertiary,#8f8f8f))';
  var css = [
    '#' + HOST_ID + '{position:fixed;inset-inline-end:16px;top:50%;transform:translateY(-50%);' +
      'z-index:20;font-family:inherit;}',
    '#' + HOST_ID + ' .cgpt-toc-wrap{position:relative;}',
    '#' + HOST_ID + ' .cgpt-toc-ticks{display:flex;flex-direction:column;align-items:center;gap:8px;' +
      'padding:4px 0;width:36px;max-height:min(50vh,500px);overflow:hidden;box-sizing:border-box;}',
    '#' + HOST_ID + ' .cgpt-toc-tick{display:block;width:18px;height:2px;padding:0;border:0;' +
      'border-radius:9999px;cursor:pointer;flex-shrink:0;background:color-mix(in srgb,' +
      FG3 + ' 60%,transparent);transition:background .15s ease;}',
    '#' + HOST_ID + ' .cgpt-toc-tick:hover{background:' + FG2 + ';}',
    '#' + HOST_ID + ' .cgpt-toc-tick[data-active]{background:' + FG + ';}',
    '#' + HOST_ID + ' .cgpt-toc-panel{position:absolute;inset-inline-end:0;top:50%;' +
      'transform:translate(4px,-50%);opacity:0;pointer-events:none;z-index:50;' +
      'min-width:240px;width:max-content;max-width:340px;box-sizing:border-box;' +
      'padding:6px 0;border-radius:16px;border:1px solid ' +
      'var(--app-color-border-light,var(--border-light,rgba(0,0,0,.05)));' +
      'background:var(--app-color-background-elevated-primary,var(--main-surface-primary,#fff));' +
      'box-shadow:var(--menu-box-shadow,0 10px 30px rgba(0,0,0,.12),0 2px 8px rgba(0,0,0,.06));' +
      'transition:opacity .16s cubic-bezier(.33,1,.68,1),' +
      'transform .16s cubic-bezier(.33,1,.68,1);}',
    '#' + HOST_ID + ' .cgpt-toc-wrap:hover .cgpt-toc-panel{opacity:1;transform:translate(0,-50%);' +
      'pointer-events:auto;}',
    '#' + HOST_ID + ' .cgpt-toc-list{list-style:none;margin:0;padding:0;overflow-y:auto;' +
      'max-height:min(50vh,500px);scrollbar-width:thin;}',
    '#' + HOST_ID + ' .cgpt-toc-item{display:block;box-sizing:border-box;margin:0 4px;' +
      'width:calc(100% - 8px);padding:7px 10px;border:0;border-radius:10px;background:none;' +
      'cursor:pointer;text-align:start;font:inherit;font-size:14px;line-height:1.45;' +
      'color:' + FG + ';}',
    '#' + HOST_ID + ' .cgpt-toc-item:hover{background:color-mix(in srgb,' +
      FG + ' 6%,transparent);}',
    '#' + HOST_ID + ' .cgpt-toc-item[data-active]{font-weight:600;background:color-mix(in srgb,' +
      FG + ' 5%,transparent);}',
    '#' + HOST_ID + ' .cgpt-toc-item span{display:block;overflow:hidden;text-overflow:ellipsis;' +
      'white-space:nowrap;}',
    '#' + HOST_ID + ' .cgpt-toc-tick:focus-visible,#' + HOST_ID + ' .cgpt-toc-item:focus-visible' +
      '{outline:2px solid ' + FG3 + ';outline-offset:1px;}'
  ];

  function injectStyle() {
    var tag = document.getElementById(HOST_ID + '-style');
    if (!tag) {
      tag = document.createElement('style');
      tag.id = HOST_ID + '-style';
    }
    tag.textContent = css.join('\n');
    var parent = document.head || document.documentElement;
    if (parent && tag.parentNode !== parent) {
      parent.appendChild(tag);
    }
  }

  /* ---------------------------------------------------------------- 工具 */

  // 新对话首条消息提交后、服务端确认前，URL 先是乐观的
  // /c/local-chatgpt%3A<uuid>（根元素 target 为 local-chatgpt:<uuid>），
  // 真实会话 id 随后才替换上来。
  function getConversationId() {
    var m = location.pathname.match(/^\/(?:c|share\/c|g\/[a-z0-9-]+\/c)\/(local-chatgpt(?:%3A|:)[0-9a-f-]{16,}|[0-9a-f-]{16,})/i);
    if (!m) return null;
    try { return decodeURIComponent(m[1]); } catch (e) { return m[1].replace(/%3A/i, ':'); }
  }

  function isLocalCid(v) {
    return !!v && v.indexOf('local-chatgpt:') === 0;
  }

  // 同一会话的乐观 id 与真实 id 互换不算切换会话
  function isSameConvCidChange(a, b) {
    return (isLocalCid(a) && !!b && !isLocalCid(b)) || (isLocalCid(b) && !!a && !isLocalCid(a));
  }

  var UUID_RE = /^[0-9a-f-]{16,}$/i;

  function isActiveEl(el) {
    if (!el || !el.isConnected) return false;
    if (el.closest('[data-app-shell-active-page="false"]')) return false;
    if (typeof el.checkVisibility === 'function' && !el.checkVisibility()) return false;
    var r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function isActiveRootReusable(curCid) {
    if (!activeRoot || !activeRoot.isConnected) return false;
    if (activeRoot.closest('[data-app-shell-active-page="false"]')) return false;
    if (curCid && !/^\/share\//.test(location.pathname)) {
      var target = activeRoot.getAttribute('data-chatgpt-conversation-selection-target');
      if (target && UUID_RE.test(target) && !isLocalCid(curCid) && target !== curCid) return false;
    }
    return true;
  }

  function getThreadRoot(curCid) {
    var targetCid = curCid !== undefined ? curCid : getConversationId();
    var checkUuid = !!(targetCid && !/^\/share\//.test(location.pathname));
    var roots = document.querySelectorAll(ROOT_SEL);
    var activePageFallback = null;
    var visibleFallback = null;
    for (var i = 0; i < roots.length; i++) {
      var r = roots[i];
      if (!isActiveEl(r)) continue;
      var target = r.getAttribute('data-chatgpt-conversation-selection-target');
      if (checkUuid && target && UUID_RE.test(target) && !isLocalCid(targetCid) && target !== targetCid) continue;
      if (targetCid && target === targetCid) return r;
      if (!activePageFallback && r.closest('[data-app-shell-active-page="true"]')) {
        activePageFallback = r;
      }
      if (!visibleFallback) visibleFallback = r;
    }
    return activePageFallback || visibleFallback;
  }

  function findScrollRoot(root) {
    root = root || getThreadRoot();
    if (!root) return null;
    var el = root.closest(SCROLL_SEL);
    if (el) return el;
    el = root.parentElement;
    while (el && el !== document.body) {
      if (el.scrollHeight > el.clientHeight + 50) {
        var oy = getComputedStyle(el).overflowY;
        if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') return el;
      }
      el = el.parentElement;
    }
    return null;
  }

  function hasVisibleNativeToc() {
    if (!document.querySelector(NATIVE_SELECTOR)) return false;
    var btns = document.querySelectorAll(NATIVE_SELECTOR);
    for (var i = 0; i < btns.length; i++) {
      if (isActiveEl(btns[i])) return true;
    }
    return false;
  }

  function isPhantom(tid) {
    return !tid || tid.indexOf('client-created-') === 0;
  }

  function headerHeight() {
    var v = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--header-height')) ||
          parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--app-shell-titlebar-height'));
    // 新版 AppShell：scroll container 本身已位于 titlebar 之下，无需额外补偿
    return isFinite(v) && v > 0 ? v : 0;
  }

  function getTurnEl(tid, root) {
    root = root || getThreadRoot();
    if (!root) return null;
    return root.querySelector('[data-turn-key="' + tid + '"]');
  }

  // 一个 turn 容器 = 一对问答；用户提问即容器内的 ":user" 单元
  function userUnitOf(turnEl) {
    return turnEl.querySelector(USER_UNIT_SEL);
  }

  function getVirtDepMap(virtType) {
    if (typeof virtType !== 'function') return null;
    var cached = virtDepMapCache.get(virtType);
    if (cached !== undefined) return cached;
    var map = null;
    try {
      var src = virtType.toString();
      var objM = src.match(/\{([^{}]*scrollToKey[^{}]*getEntryGeometry[^{}]*|[^{}]*getEntryGeometry[^{}]*scrollToKey[^{}]*)\}/);
      if (objM) {
        var idx = src.indexOf(objM[0]);
        var after = src.slice(idx + objM[0].length, idx + objM[0].length + 180);
        var arrM = after.match(/[=,]\s*\[([\w$,\s]+)\]/);
        if (arrM) {
          var depNames = arrM[1].split(',').map(function (s) { return s.trim(); });
          var pairs = objM[1].split(',');
          map = {};
          for (var i = 0; i < pairs.length; i++) {
            var kv = pairs[i].split(':');
            if (kv.length !== 2) continue;
            var k = kv[0].trim();
            var v = kv[1].trim();
            var di = depNames.indexOf(v);
            if (di >= 0) map[k] = di;
          }
        }
      }
    } catch (e) {
      map = null;
    }
    virtDepMapCache.set(virtType, map);
    return map;
  }

  function extractFiberApi(virtFiber) {
    if (!virtFiber) return null;
    var depMap = getVirtDepMap(virtFiber.type);
    if (!depMap) return null;
    var ms = virtFiber.memoizedState;
    while (ms) {
      var v = ms.memoizedState;
      if (v && typeof v === 'object' && typeof v.create === 'function' && Array.isArray(v.deps)) {
        var cs = v.create.toString();
        if (cs.indexOf('scrollToKey') >= 0 && cs.indexOf('getEntryGeometry') >= 0) {
          return {
            scrollToKey: depMap.scrollToKey != null ? v.deps[depMap.scrollToKey] : null,
            getEntryGeometry: depMap.getEntryGeometry != null ? v.deps[depMap.getEntryGeometry] : null,
            getRowElement: depMap.getRowElement != null ? v.deps[depMap.getRowElement] : null
          };
        }
      }
      ms = ms.next;
    }
    return null;
  }

  function apiFromProps(p) {
    var a = p && p.api;
    if (!a || typeof a.scrollToKey !== 'function' || typeof a.getEntryGeometry !== 'function') return null;
    return {
      scrollToKey: a.scrollToKey,
      getEntryGeometry: a.getEntryGeometry,
      getRowElement: typeof a.getRowElement === 'function' ? a.getRowElement : null
    };
  }

  function getVirtualizerState(root) {
    if (!root) return null;
    var fk = null;
    var keys = Object.keys(root);
    for (var i = 0; i < keys.length; i++) {
      if (keys[i].indexOf('__reactFiber$') === 0) { fk = keys[i]; break; }
    }
    if (!fk || !root[fk]) return null;
    var stack = [root[fk]];
    var visited = 0;
    var virtFiber = null;
    var fyFiber = null;
    var propApi = null;
    while (stack.length && visited < 600) {
      var cur = stack.pop();
      visited++;
      if (!cur) continue;
      var p = cur.memoizedProps;
      if (!propApi) propApi = apiFromProps(p);
      if (!virtFiber && cur.memoizedState && p && Array.isArray(p.rows) && typeof p.getRowKey === 'function') {
        virtFiber = cur;
      }
      if (!fyFiber && p && Array.isArray(p.entries) && p.readingPosition) {
        fyFiber = cur;
      }
      if (virtFiber && (propApi || fyFiber)) break;
      if (cur.sibling) stack.push(cur.sibling);
      if (cur.child) stack.push(cur.child);
    }
    var rows = virtFiber ? virtFiber.memoizedProps.rows : (fyFiber ? fyFiber.memoizedProps.entries : null);
    var getRowKey = virtFiber ? virtFiber.memoizedProps.getRowKey : null;
    var api = propApi || (virtFiber ? extractFiberApi(virtFiber) : null);
    return rows ? { rows: rows, getRowKey: getRowKey, api: api } : null;
  }

  function cleanPromptText(raw) {
    if (!raw) return '';
    var text = String(raw);
    if (text.indexOf('# Selected text:') === 0) {
      var parts = text.split(/\n{2,}/);
      if (parts.length >= 3) {
        var tail = parts[parts.length - 1].trim();
        if (tail && tail.indexOf('## Selection ') !== 0) text = tail;
      } else {
        text = text.replace(/^#\s*Selected text:\s*/gm, '').replace(/^##\s*Selection \d+\s*/gm, '');
      }
    }
    text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, function (_, label, url) {
      return label === url ? url : label;
    });
    return text.replace(/\s+/g, ' ').trim().slice(0, 500);
  }

  function extractPromptFromFiberRow(row) {
    var items = row && row.turn && row.turn.items;
    if (!Array.isArray(items)) return '';
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (it && it.type === 'user-message') {
        var raw = it.message || it.initialEditMessage || '';
        var cleaned = cleanPromptText(raw);
        if (cleaned) return cleaned;
      }
    }
    return '';
  }

  function readMountedUserText(turnEl) {
    if (!turnEl) return '';
    var unit = userUnitOf(turnEl);
    if (!unit) return '';
    var node = unit.querySelector(USER_TEXT_SEL);
    var text = (node ? node.textContent : unit.textContent) || '';
    text = text.replace(/\s+/g, ' ').trim();
    return text ? text.slice(0, 500) : '';
  }

  /* ---------------------------------------------------------------- 扫描 */

  function resetConvState() {
    activeRoot = null;
    textById = new Map();
    fiberTextById = new Map();
    scrollRoot = null;
    activeVirtApi = null;
    removeRail();
  }

  function scan() {
    var curCid = getConversationId();
    if (curCid !== cid) {
      var sameConv = isSameConvCidChange(cid, curCid);
      cid = curCid;
      if (!sameConv) resetConvState();
    }

    // 首页/新对话页（/）会把上一段会话保留在 DOM 里当背景预览，
    // 其 turn 仍可被扫到 —— 只有 URL 落在真实会话页时才渲染 TOC。
    if (!curCid) { removeRail(); return; }

    var root = isActiveRootReusable(curCid) ? activeRoot : getThreadRoot(curCid);
    if (!root) {
      activeRoot = null;
      scrollRoot = null;
      activeVirtApi = null;
      removeRail();
      return;
    }

    if (root !== activeRoot) {
      activeRoot = root;
      textById = new Map();
      fiberTextById = new Map();
      scrollRoot = null;
      activeVirtApi = null;
    }

    // 原生 TOC 已挂载时让位
    if (hasVisibleNativeToc()) { removeRail(); return; }

    if (!scrollRoot || !scrollRoot.isConnected || !scrollRoot.contains(root)) {
      scrollRoot = findScrollRoot(root);
    }

    var mountedById = new Map();
    var turns = root.querySelectorAll(TURN_SEL);
    for (var i = 0; i < turns.length; i++) {
      var t = turns[i];
      var mTid = t.getAttribute('data-turn-key');
      if (mTid) mountedById.set(mTid, t);
    }

    var virtState = getVirtualizerState(root);
    if (virtState && virtState.api) activeVirtApi = virtState.api;

    var prompts = [];
    if (virtState && virtState.rows && virtState.rows.length) {
      var rows = virtState.rows;
      for (var rIdx = 0; rIdx < rows.length; rIdx++) {
        var row = rows[rIdx];
        var tid = (virtState.getRowKey ? virtState.getRowKey(row) : null) || (row && (row.rowKey || row.turnKey));
        if (isPhantom(tid)) continue;

        var mountedEl = (activeVirtApi && activeVirtApi.getRowElement && activeVirtApi.getRowElement(tid)) ||
          mountedById.get(tid) || null;
        if (mountedEl && !textById.has(tid)) {
          var domText = readMountedUserText(mountedEl);
          if (domText) textById.set(tid, domText);
        }
        if (!textById.has(tid) && !fiberTextById.has(tid)) {
          var fiberText = extractPromptFromFiberRow(row);
          if (fiberText) fiberTextById.set(tid, fiberText);
        }
        prompts.push({
          tid: tid,
          el: mountedEl,
          text: textById.get(tid) || fiberTextById.get(tid) || 'Prompt ' + (prompts.length + 1)
        });
      }
    }

    // 回退路径：若 Fiber rows 不可用，则退回 DOM [data-turn-key] 扫描
    if (!prompts.length) {
      for (var ti = 0; ti < turns.length; ti++) {
        var turnEl = turns[ti];
        var tTid = turnEl.getAttribute('data-turn-key');
        if (isPhantom(tTid)) continue;
        if (!textById.has(tTid)) {
          var tText = readMountedUserText(turnEl);
          if (tText) textById.set(tTid, tText);
        }
        prompts.push({ tid: tTid, el: turnEl, text: textById.get(tTid) || 'Prompt ' + (prompts.length + 1) });
      }
    }

    lastPrompts = prompts;

    if (prompts.length < MIN_PROMPTS) { removeRail(); return; }
    render(prompts);
    syncActive();
  }

  /* ---------------------------------------------------------------- 渲染 */

  function render(prompts) {
    var key = prompts.map(function (p) { return p.tid + '|' + p.text; }).join('\n');
    if (rail && rail.isConnected && key === lastKey) return; // 结构与文本都没变
    lastKey = key;

    // 结构未变、仅文本就地升级（如虚拟化 turn 挂载后拿到干净气泡文本）：不整栏重建
    var sameStructure = rail && rail.isConnected &&
      prompts.length === lastRenderedTids.length &&
      prompts.every(function (p, k) { return p.tid === lastRenderedTids[k]; });
    if (sameStructure) {
      for (var u = 0; u < prompts.length; u++) {
        var pUp = prompts[u];
        var tickUp = tickEls[u];
        if (tickUp && tickUp.getAttribute('aria-label') !== pUp.text) {
          tickUp.setAttribute('aria-label', pUp.text);
          tickUp.title = pUp.text;
        }
        var itemUp = itemEls[u];
        var spanUp = itemUp && itemUp.firstElementChild;
        if (spanUp && spanUp.textContent !== pUp.text) spanUp.textContent = pUp.text;
      }
      return;
    }

    lastRenderedTids = prompts.map(function (p) { return p.tid; });
    lastActiveIdx = -1;
    tickEls = [];
    itemEls = [];

    if (!rail || !rail.isConnected) {
      injectStyle();
      rail = document.createElement('div');
      rail.id = HOST_ID;
      document.body.appendChild(rail);
    }
    rail.textContent = '';

    var wrap = document.createElement('div');
    wrap.className = 'cgpt-toc-wrap';

    var ticks = document.createElement('div');
    ticks.className = 'cgpt-toc-ticks';

    var panel = document.createElement('div');
    panel.className = 'cgpt-toc-panel';
    panel.setAttribute('aria-hidden', 'true');

    var list = document.createElement('ul');
    list.className = 'cgpt-toc-list';

    prompts.forEach(function (p, k) {
      var tick = document.createElement('button');
      tick.type = 'button';
      tick.className = 'cgpt-toc-tick';
      tick.setAttribute('aria-label', p.text);
      tick.title = p.text;
      tick.setAttribute('data-idx', k);
      tick.addEventListener('click', function () { jumpTo(p.tid, k); });
      ticks.appendChild(tick);
      tickEls.push(tick);

      var li = document.createElement('li');
      var item = document.createElement('button');
      item.type = 'button';
      item.className = 'cgpt-toc-item';
      item.setAttribute('data-idx', k);
      var span = document.createElement('span');
      span.textContent = p.text; // textContent，杜绝提问内容注入
      item.appendChild(span);
      item.addEventListener('click', function () { jumpTo(p.tid, k); });
      li.appendChild(item);
      list.appendChild(li);
      itemEls.push(item);
    });

    wrap.appendChild(ticks);
    panel.appendChild(list);
    wrap.appendChild(panel);
    rail.appendChild(wrap);
  }

  function removeRail() {
    lastKey = '';
    lastPrompts = [];
    lastRenderedTids = [];
    tickEls = [];
    itemEls = [];
    lastActiveIdx = -1;
    if (rail && rail.isConnected) rail.remove();
  }

  /* ---------------------------------------------------------- 高亮与跳转 */

  function applyActiveIdx(activeIdx) {
    if (activeIdx === lastActiveIdx) return;
    if (lastActiveIdx >= 0) {
      if (tickEls[lastActiveIdx]) tickEls[lastActiveIdx].removeAttribute('data-active');
      if (itemEls[lastActiveIdx]) itemEls[lastActiveIdx].removeAttribute('data-active');
    }
    lastActiveIdx = activeIdx;
    if (activeIdx >= 0) {
      if (tickEls[activeIdx]) tickEls[activeIdx].setAttribute('data-active', '');
      if (itemEls[activeIdx]) itemEls[activeIdx].setAttribute('data-active', '');
    }

    var activeItem = activeIdx >= 0 ? itemEls[activeIdx] : null;
    if (activeItem) {
      var list = activeItem.parentElement && activeItem.parentElement.parentElement;
      if (list) {
        var top = activeItem.offsetTop;
        var h = activeItem.offsetHeight || 34;
        if (top < list.scrollTop || top + h > list.scrollTop + list.clientHeight) {
          list.scrollTop = Math.max(0, top - list.clientHeight / 2);
        }
      }
    }
  }

  function syncActive() {
    if (!rail || !rail.isConnected || !lastPrompts.length) return;
    var root = (activeRoot && activeRoot.isConnected) ? activeRoot : null;
    if (!root) return;
    if (!scrollRoot || !scrollRoot.isConnected || !scrollRoot.contains(root)) {
      scrollRoot = findScrollRoot(root);
    }

    var activeIdx = 0;
    if (activeVirtApi && typeof activeVirtApi.getEntryGeometry === 'function' && scrollRoot) {
      // 零 DOM 布局读取路径：直接读虚拟化器缓存的 topOffsetsPx
      var scLine = scrollRoot.scrollTop + scrollRoot.clientHeight * 0.35;
      for (var i = 0; i < lastPrompts.length; i++) {
        var geom = activeVirtApi.getEntryGeometry(lastPrompts[i].tid);
        if (geom && geom.startPx <= scLine) activeIdx = i;
      }
    } else {
      var want = new Map();
      for (var j = 0; j < lastPrompts.length; j++) want.set(lastPrompts[j].tid, j);
      var viewportLine = (scrollRoot ? scrollRoot.getBoundingClientRect().top : 0) +
        (scrollRoot ? scrollRoot.clientHeight : innerHeight) * 0.35;
      root.querySelectorAll(TURN_SEL).forEach(function (n) {
        var k = want.get(n.getAttribute('data-turn-key'));
        if (k == null) return;
        if (n.getBoundingClientRect().top <= viewportLine) activeIdx = k;
      });
    }

    applyActiveIdx(activeIdx);
  }

  var jumpSeq = 0;
  var userScrolled = false;
  var alignTimer = 0;

  function jumpTo(tid, idx) {
    if (typeof idx === 'number' && idx >= 0) applyActiveIdx(idx);
    var root = isActiveRootReusable(cid) ? activeRoot : getThreadRoot(cid);
    if (!root) return;
    if (!scrollRoot || !scrollRoot.isConnected || !scrollRoot.contains(root)) {
      scrollRoot = findScrollRoot(root);
    }
    if (!scrollRoot) return;

    var seq = ++jumpSeq;
    userScrolled = false;
    if (alignTimer) { clearTimeout(alignTimer); alignTimer = 0; }

    var virtState = getVirtualizerState(root);
    var virtApi = (virtState && virtState.api) || activeVirtApi;
    if (virtApi) activeVirtApi = virtApi;

    var getTargetEl = function (el) { return (el && userUnitOf(el)) || el; };
    var wantOffset = headerHeight() + SCROLL_EXTRA;

    if (virtApi && typeof virtApi.scrollToKey === 'function') {
      var inFlight = false;
      var lastCallAt = 0;
      var deadline = performance.now() + 3500;

      var runScrollToKey = function () {
        if (inFlight) return;
        inFlight = true;
        lastCallAt = performance.now();
        var p;
        try {
          p = virtApi.scrollToKey(tid, getTargetEl, {
            align: 'top',
            viewportOffsetPx: wantOffset
          });
        } catch (e) {
          p = null;
        }
        Promise.resolve(p).catch(function () {}).then(function () {
          inFlight = false;
        });
      };

      var checkOffset = function () {
        var curRoot = isActiveRootReusable(cid) ? activeRoot : getThreadRoot(cid);
        if (!curRoot || !scrollRoot || !scrollRoot.isConnected) return false;
        var el = (virtApi.getRowElement && virtApi.getRowElement(tid)) || getTurnEl(tid, curRoot);
        if (!el) return false;
        var target = getTargetEl(el);
        var relTop = target.getBoundingClientRect().top - scrollRoot.getBoundingClientRect().top;
        return Math.abs(relTop - wantOffset) <= 40;
      };

      // 新版虚拟化列表在 scrollToKey 后会先折叠视口外 turn 再逐步测量展开，
      // 中途滚动高度会反复变化（目标位置短暂对齐后又漂移/被弹回底部）。
      // 持续观察布局稳定窗口，未对齐就重新调用，用户主动滚动则立即中止。
      var tick = function () {
        alignTimer = 0;
        if (seq !== jumpSeq || userScrolled || !scrollRoot || !scrollRoot.isConnected) return;
        var now = performance.now();
        if (!checkOffset() && !inFlight && now - lastCallAt > 200) {
          runScrollToKey();
        }
        if (now < deadline) {
          alignTimer = setTimeout(tick, 150);
        }
      };

      runScrollToKey();
      alignTimer = setTimeout(tick, 150);
      return;
    }

    var elFallback = getTurnEl(tid, root);
    if (!elFallback) return;
    scrollRoot.scrollTop = targetY(elFallback);
  }

  function targetY(el) {
    return Math.max(0, el.getBoundingClientRect().top - scrollRoot.getBoundingClientRect().top +
      scrollRoot.scrollTop - (headerHeight() + SCROLL_EXTRA));
  }

  /* ---------------------------------------------------------------- 调度 */

  // 节流式防抖：新前端持续产生 DOM mutation（骨架屏/状态动画），纯防抖的
  // timer 会被不断重置、scan 永远排不上。若用户正在滚动，则顺延至滚动停稳后再扫，
  // 避免向上滚动期间触发布局强排或重建 DOM。
  function scheduleScan() {
    if (scanTimer) return;
    scanTimer = setTimeout(function () {
      scanTimer = 0;
      if (performance.now() - lastScrollAt < 200) {
        scheduleScan();
        return;
      }
      scan();
    }, 200);
  }

  function onUrlChange() {
    var next = getConversationId();
    if (next === cid) return;
    var sameConv = isSameConvCidChange(cid, next);
    cid = next;
    if (!sameConv) resetConvState();
    scheduleScan();
  }

  function init() {
    cid = getConversationId();
    injectStyle();

    // SPA 路由：pushState/replaceState/popstate/Navigation API
    ['pushState', 'replaceState'].forEach(function (fn) {
      var orig = history[fn];
      history[fn] = function () {
        var r = orig.apply(this, arguments);
        setTimeout(onUrlChange, 0);
        return r;
      };
    });
    addEventListener('popstate', onUrlChange);
    if (window.navigation && typeof window.navigation.addEventListener === 'function') {
      window.navigation.addEventListener('currententrychange', onUrlChange);
    }

    // DOM 变化（O(1) 入队，绝不在 observer 回调里做 querySelector）
    new MutationObserver(function () { scheduleScan(); }).observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-app-shell-active-page', 'data-chatgpt-conversation-selection-target']
    });

    // 用户主动滚动输入 → 立即放弃进行中的跳转校准
    ['wheel', 'touchstart'].forEach(function (ev) {
      addEventListener(ev, function () { userScrolled = true; }, { capture: true, passive: true });
    });
    addEventListener('keydown', function (e) {
      var k = e.key;
      if (k === 'ArrowUp' || k === 'ArrowDown' || k === 'PageUp' || k === 'PageDown' ||
          k === 'Home' || k === 'End' || k === ' ') userScrolled = true;
    }, { capture: true });

    // 滚动 → 只做轻量高亮同步（rAF 节流）
    var ticking = false;
    addEventListener('scroll', function () {
      lastScrollAt = performance.now();
      if (ticking || !rail || !rail.isConnected) return;
      ticking = true;
      requestAnimationFrame(function () {
        ticking = false;
        syncActive();
      });
    }, { capture: true, passive: true });

    scheduleScan();
  }

  // document-start 注入时 documentElement 可能尚不存在，等它可用再 init
  if (document.documentElement) init();
  else addEventListener('DOMContentLoaded', init, { once: true });
})();
