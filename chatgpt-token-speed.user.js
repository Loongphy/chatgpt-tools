// ==UserScript==
// @name         ChatGPT Token Speed
// @namespace    https://loongphy.com
// @version      0.3.0
// @description  Shows live token generation speed (with first-token latency) and per-reply stats (model, input/output tokens, TTFT, TPS, duration), plus a cumulative per-conversation token counter; full breakdowns open on hover.
// @author       Loongphy
// @match        https://chatgpt.com/*
// @match        https://chat.openai.com/*
// @grant        none
// @run-at       document-start
// @noframes
// @license      PolyForm-Noncommercial-1.0.0; https://polyformproject.org/licenses/noncommercial/1.0.0/
// ==/UserScript==

(function () {
    'use strict';

    if (window.__cgptTokenSpeedLoaded) return;
    window.__cgptTokenSpeedLoaded = true;

    // Assistant answer node. Current AppShell renders the streaming answer as
    // assistant-message markdown before the role-attributed search unit is
    // committed; reasoning summaries share the same markdown attribute but are
    // marked tertiary, so exclude them. Keep the older role/search selectors
    // for older deploys and as a fallback after the DOM shape changes again.
    const SEL = '[data-markdown-text-style="assistant-message"]:not([data-markdown-text-tone]),' +
        '[data-message-author-role="assistant"],' +
        '[data-chatgpt-search-unit-key$=":assistant"],' +
        '[data-content-search-unit-key$=":assistant"]';
    const STREAM_SEL = '[data-streaming-response-status]';
    const CTRL_SEL = '.turn-action-controls';
    const USER_CTX_SEL = '[data-content-search-unit-key$=":user"],' +
        '[data-chatgpt-search-unit-key$=":user"],' +
        '[data-message-author-role="user"]';
    const TURN_SEL = '[data-turn-key],[data-testid^="conversation-turn-"],article';

    const STYLE_ID = 'cgpt-token-speed-style';
    const FOOTER_ATTR = 'data-token-speed-footer';
    const CACHE_KEY = 'cgpt-token-speed:stats:v1';
    const CACHE_MAX = 400;
    const USER_TOK_KEY = 'cgpt-token-speed:user-tok:v1';
    const USER_TOK_MAX = 600;
    const TOTALS_KEY = 'cgpt-token-speed:conv-totals:v1';
    const TOTALS_MAX = 200;

    const SAMPLE_MS = 150;   // sampling cadence for token counting
    const WINDOW_MS = 1500;  // rolling window for the live tok/s figure
    const IDLE_MS = 900;     // no text growth for this long → stream finished
    const MIN_SPAN_MS = 600; // first→latest growth must span this to arm DOM HUD
    const MIN_GROWTH = 3;    // …and at least this many distinct growth samples
    const SPIKE_RATE = 600;  // implied tok/s above this = replayed/bulk content
    const SPIKE_TOK = 800;   // …and only if the jump itself is huge
    const BULK_CHARS = 4000; // single mutation adding this much text = replay dump

    // Exact o200k tokenization via ChatGPT's own lazily-imported chunks —
    // its dev-mode "token-count" component ships a pure-JS Tiktoken plus the
    // 2.3MB o200k ranks table. Chunk filenames are content-hashed per deploy;
    // if they 404 we silently fall back to the char heuristic below.
    let enc = null;
    (async () => {
        try {
            const tk = await import('/cdn/assets/c5df50f9-flin8pehdicnuwv3.js');
            tk.i?.(); tk.t?.();
            const rm = await import('/cdn/assets/d8c9beb7-da0d9u648pjr8t8f.js');
            rm.t?.();
            enc = new tk.n.Tiktoken(rm.n || rm.r?.default || rm.default);
            upgradeTokenCounts();
            scheduleSync();
        } catch { /* hash rotated or offline → heuristic stays */ }
    })();

    // Fallback estimate: CJK ideographs/kana/hangul ≈ 1.5 chars per token
    // under o200k; everything else ≈ 4.8 chars/token (measured English prose
    // averages ≈5.0 chars/token on o200k; 4.0 overestimated by ~26%).
    function estTokens(s) {
        if (!s) return 0;
        let cjk = 0;
        for (let i = 0; i < s.length; i++) {
            const c = s.charCodeAt(i);
            if ((c >= 0x4e00 && c <= 0x9fff) || (c >= 0x3400 && c <= 0x4dbf) ||
                (c >= 0x3040 && c <= 0x30ff) || (c >= 0xac00 && c <= 0xd7af) ||
                (c >= 0x3000 && c <= 0x303f) || (c >= 0xff00 && c <= 0xffef)) cjk++;
        }
        return cjk / 1.5 + (s.length - cjk) / 4.8;
    }

    let lastEncodeMs = 0, nextEncodeAt = 0;
    function countTokens(s, now) {
        if (!enc) return estTokens(s);
        if (now < nextEncodeAt) return null;
        const t0 = performance.now();
        const n = enc.encode(s).length;
        lastEncodeMs = performance.now() - t0;
        nextEncodeAt = now + Math.max(0, lastEncodeMs * 3 - SAMPLE_MS);
        return n;
    }

    function countExactOrEst(s) {
        if (!s) return { n: 0, exact: !!enc };
        if (enc && s.length < 120000) {
            try { return { n: enc.encode(s).length, exact: true }; } catch {}
        }
        return { n: estTokens(s), exact: false };
    }

    function countNow(s) {
        if (enc && s.length < 60000) return enc.encode(s).length;
        return estTokens(s);
    }

    const normConv = id => {
        if (!id) return null;
        try { return decodeURIComponent(id); } catch { return id; }
    };
    const convOf = p => normConv((p.match(/^\/c\/([^/?#]+)/) || [])[1]);
    let curConv = convOf(location.pathname);

    const fmtRate = n => n >= 100 ? String(Math.round(n)) : n.toFixed(1);
    const fmtDur = s => s >= 100 ? `${Math.round(s)}s` : `${s.toFixed(1)}s`;
    // Compact token counts with 1000-based K/M/B units (max B), matching
    // pi-mono's footer formatter (one decimal below 10 units, rounded above).
    function fmtTok(n) {
        if (!Number.isFinite(n)) return '0';
        const neg = n < 0;
        const v = Math.abs(Math.round(n));
        if (v < 1000) return (neg ? '-' : '') + String(v);
        const units = [['K', 1e3], ['M', 1e6], ['B', 1e9]];
        for (let i = 0; i < units.length; i++) {
            const [suffix, base] = units[i];
            const next = base * 1000;
            if (v < next || i === units.length - 1) {
                const x = v / base;
                let out = x < 10
                    ? x.toFixed(1).replace(/\.0$/, '')
                    : String(Math.round(x));
                if (i < units.length - 1 && Number(out) >= 1000) {
                    const [nextSuffix, nextBase] = units[i + 1];
                    const nx = v / nextBase;
                    out = nx < 10
                        ? nx.toFixed(1).replace(/\.0$/, '')
                        : String(Math.round(nx));
                    return (neg ? '-' : '') + out + nextSuffix;
                }
                return (neg ? '-' : '') + out + suffix;
            }
        }
        return (neg ? '-' : '') + String(v);
    }

    function formatModelLabel(rec) {
        if (!rec) return '';
        const req = rec.reqModel || '';
        const act = rec.resolvedModel || rec.modelSlug || rec.defaultModel || '';
        if (req && act && req !== act) return `${req} → ${act}`;
        return act || req || '';
    }

    // ================= Persistent per-message stats cache =================
    // Stores live-measured stats (model, tokens, tps, dur, ttft) keyed by
    // assistant messageId so virtualized scrolling and page reloads keep them.
    const statsByMsg = new Map();     // msgId -> live/cached record
    const statsByTurn = new Map();    // userMsgId (data-turn-key) -> live record
    const historyByMsg = new Map();   // msgId -> history metadata from conversation API
    const historyByTurn = new Map();  // userMsgId -> history metadata
    const userTokByMsg = new Map();   // userMsgId -> { tok, exact } (client-counted)
    const convDefaultModel = new Map(); // convId -> default_model_slug
    const domTokCache = new WeakMap(); // turnEl -> { len, tok, exact }

    // ================= Per-conversation cumulative totals =================
    // convId -> { out, outExact, inTok, turns:Set<assistantMsgId>, models:Map(slug->tok), ts }
    // Output tokens accumulate across model switches: counts are o200k text
    // tokens (the site's own tokenizer) and thus model-independent; per-model
    // breakdown is kept alongside for the hover tooltip.
    const convTotals = new Map();

    let persistTimer = 0;
    function loadCache() {
        try {
            const raw = localStorage.getItem(CACHE_KEY);
            if (raw) {
                const obj = JSON.parse(raw);
                if (obj && typeof obj === 'object') {
                    for (const [id, v] of Object.entries(obj)) {
                        if (!v || typeof v !== 'object') continue;
                        statsByMsg.set(id, {
                            msgId: id,
                            reqModel: v.rm || '',
                            resolvedModel: v.am || '',
                            modelSlug: v.ms || '',
                            thinkingEffort: v.ef || '',
                            tokens: typeof v.tok === 'number' ? v.tok : null,
                            userTok: typeof v.ut === 'number' ? v.ut : null,
                            userExact: !!v.ux,
                            tps: typeof v.tps === 'number' ? v.tps : null,
                            dur: typeof v.dur === 'number' ? v.dur : null,
                            ttft: typeof v.ttft === 'number' ? v.ttft : null,
                            totalDur: typeof v.td === 'number' ? v.td : null,
                            exact: !!v.ex,
                            ts: v.ts || 0,
                        });
                    }
                }
            }
        } catch { /* storage disabled or corrupt */ }
        try {
            const raw = localStorage.getItem(USER_TOK_KEY);
            if (raw) {
                const obj = JSON.parse(raw);
                if (obj && typeof obj === 'object') {
                    for (const [id, v] of Object.entries(obj)) {
                        if (v && typeof v.tok === 'number') {
                            userTokByMsg.set(id, { tok: v.tok, exact: !!v.ex, ts: v.ts || 0 });
                        }
                    }
                }
            }
        } catch { /* ignore */ }
        try {
            const raw = localStorage.getItem(TOTALS_KEY);
            if (raw) {
                const obj = JSON.parse(raw);
                if (obj && typeof obj === 'object') {
                    for (const [cid, v] of Object.entries(obj)) {
                        if (!v || typeof v !== 'object') continue;
                        convTotals.set(cid, {
                            out: typeof v.out === 'number' ? v.out : 0,
                            outExact: !!v.ex,
                            inTok: typeof v.in === 'number' ? v.in : 0,
                            turns: new Set(Array.isArray(v.t) ? v.t : []),
                            models: new Map(Object.entries(v.m || {})),
                            ts: v.ts || 0,
                        });
                    }
                }
            }
        } catch { /* ignore */ }
    }

    function saveCacheNow() {
        persistTimer = 0;
        try {
            const entries = Array.from(statsByMsg.entries())
                .filter(([, v]) => v && (v.tps !== null || v.dur !== null || v.reqModel))
                .sort((a, b) => (b[1].ts || 0) - (a[1].ts || 0))
                .slice(0, CACHE_MAX);
            const out = Object.create(null);
            for (const [id, v] of entries) {
                const row = { ts: v.ts || Date.now() };
                if (v.reqModel) row.rm = v.reqModel;
                if (v.resolvedModel) row.am = v.resolvedModel;
                if (v.modelSlug) row.ms = v.modelSlug;
                if (v.thinkingEffort) row.ef = v.thinkingEffort;
                if (typeof v.tokens === 'number') row.tok = Math.round(v.tokens);
                if (typeof v.userTok === 'number') row.ut = Math.round(v.userTok);
                if (v.userExact) row.ux = 1;
                if (typeof v.tps === 'number') row.tps = Number(v.tps.toFixed(2));
                if (typeof v.dur === 'number') row.dur = Number(v.dur.toFixed(2));
                if (typeof v.ttft === 'number') row.ttft = Number(v.ttft.toFixed(2));
                if (typeof v.totalDur === 'number') row.td = Number(v.totalDur.toFixed(2));
                if (v.exact) row.ex = 1;
                out[id] = row;
            }
            localStorage.setItem(CACHE_KEY, JSON.stringify(out));
        } catch { /* quota or disabled */ }
        try {
            const entries = Array.from(userTokByMsg.entries())
                .sort((a, b) => (b[1].ts || 0) - (a[1].ts || 0))
                .slice(0, USER_TOK_MAX);
            const out = Object.create(null);
            for (const [id, v] of entries) {
                out[id] = { tok: Math.round(v.tok), ex: v.exact ? 1 : 0, ts: v.ts || 0 };
            }
            localStorage.setItem(USER_TOK_KEY, JSON.stringify(out));
        } catch { /* ignore */ }
        try {
            const entries = Array.from(convTotals.entries())
                .filter(([, v]) => v && (v.out > 0 || v.inTok > 0))
                .sort((a, b) => (b[1].ts || 0) - (a[1].ts || 0))
                .slice(0, TOTALS_MAX);
            const out = Object.create(null);
            for (const [cid, v] of entries) {
                const models = Object.create(null);
                for (const [slug, tok] of v.models) {
                    if (slug && tok > 0) models[slug] = Math.round(tok);
                }
                out[cid] = {
                    out: Math.round(v.out), ex: v.outExact ? 1 : 0,
                    in: Math.round(v.inTok), t: Array.from(v.turns).slice(-60),
                    m: models, ts: v.ts || 0,
                };
            }
            localStorage.setItem(TOTALS_KEY, JSON.stringify(out));
        } catch { /* ignore */ }
    }

    function schedulePersist() {
        if (persistTimer) return;
        persistTimer = setTimeout(saveCacheNow, 400);
    }

    function recordLiveStats(rec) {
        if (!rec) return;
        rec.ts = Date.now();
        if (rec.msgId) {
            const prev = statsByMsg.get(rec.msgId);
            const merged = Object.assign({}, prev, rec);
            // Keep non-empty model fields when updating
            if (prev?.reqModel && !rec.reqModel) merged.reqModel = prev.reqModel;
            if (prev?.resolvedModel && !rec.resolvedModel) merged.resolvedModel = prev.resolvedModel;
            if (prev?.modelSlug && !rec.modelSlug) merged.modelSlug = prev.modelSlug;
            if (prev?.thinkingEffort && !rec.thinkingEffort) merged.thinkingEffort = prev.thinkingEffort;
            if (typeof prev?.userTok === 'number' && rec.userTok == null) {
                merged.userTok = prev.userTok;
                merged.userExact = prev.userExact;
            }
            statsByMsg.set(rec.msgId, merged);
            if (rec.turnKey) statsByTurn.set(rec.turnKey, merged);
            schedulePersist();
        } else if (rec.turnKey) {
            statsByTurn.set(rec.turnKey, rec);
        }
        scheduleSync();
    }

    // ================= User message token counting =================
    function recordUserTok(userMsgId, text) {
        if (!userMsgId || !text) return;
        const c = countExactOrEst(text);
        const prev = userTokByMsg.get(userMsgId);
        if (prev && prev.exact && !c.exact) return;
        userTokByMsg.set(userMsgId, { tok: c.n, exact: c.exact, ts: Date.now() });
        schedulePersist();
    }

    // ================= Conversation cumulative totals =================
    function totalsFor(convId) {
        const cid = normConv(convId);
        if (!cid || cid.startsWith('local-') || cid.startsWith('WEB:')) return null;
        let t = convTotals.get(cid);
        if (!t) {
            t = { out: 0, outExact: true, inTok: 0, turns: new Set(), models: new Map(), ts: 0 };
            convTotals.set(cid, t);
        }
        return t;
    }

    function addTotals(convId, asstMsgId, userMsgId, tokens, exact, modelSlug) {
        if (!(typeof tokens === 'number') || tokens <= 0) return;
        const t = totalsFor(convId);
        if (!t) return;
        if (asstMsgId) {
            if (t.turns.has(asstMsgId)) return; // already counted
            t.turns.add(asstMsgId);
        }
        t.out += tokens;
        if (!exact) t.outExact = false;
        if (modelSlug) t.models.set(modelSlug, (t.models.get(modelSlug) || 0) + tokens);
        t.ts = Date.now();
        if (userMsgId) {
            const u = userTokByMsg.get(userMsgId);
            if (u && u.tok > 0) t.inTok += u.tok;
        }
        schedulePersist();
        scheduleSync();
    }

    // Migrate totals recorded under an optimistic local conversation key to
    // the real conversation id once the URL/SSE reveals it.
    function migrateTotals(fromId, toId) {
        const from = normConv(fromId);
        const to = normConv(toId);
        if (!from || !to || from === to) return;
        const src = convTotals.get(from);
        if (!src) return;
        const dst = totalsFor(to);
        if (!dst) return;
        for (const id of src.turns) dst.turns.add(id);
        dst.out += src.out;
        if (!src.outExact) dst.outExact = false;
        dst.inTok += src.inTok;
        for (const [slug, tok] of src.models) {
            dst.models.set(slug, (dst.models.get(slug) || 0) + tok);
        }
        if (src.ts > dst.ts) dst.ts = src.ts;
        convTotals.delete(from);
        schedulePersist();
        scheduleSync();
    }

    function upgradeTokenCounts() {
        if (!enc) return;
        for (const rec of statsByMsg.values()) {
            if (!rec.exact && rec.rawText) {
                const c = countExactOrEst(rec.rawText);
                rec.tokens = c.n;
                rec.exact = c.exact;
                if (rec.dur && rec.dur >= 0.05) rec.tps = rec.tokens / rec.dur;
                schedulePersist();
            }
        }
        for (const rec of historyByMsg.values()) {
            if (!rec.exact && rec.rawText) {
                const c = countExactOrEst(rec.rawText);
                rec.tokens = c.n;
                rec.exact = c.exact;
            }
        }
    }

    loadCache();

    // ================= Conversation history ingestion =================
    let nativeFetch = window.fetch;
    let capturedAuth = '';
    const fetchedConvs = new Set();
    const fetchingConvs = new Set();

    function extractAuthFromFetchArgs(args) {
        try {
            const init = args[1];
            const h = init?.headers || (args[0] && typeof args[0] === 'object' ? args[0].headers : null);
            if (!h) return;
            let auth = '';
            if (typeof Headers !== 'undefined' && h instanceof Headers) {
                auth = h.get('authorization') || '';
            } else if (Array.isArray(h)) {
                const pair = h.find(([k]) => String(k).toLowerCase() === 'authorization');
                if (pair) auth = String(pair[1] || '');
            } else if (typeof h === 'object') {
                for (const k of Object.keys(h)) {
                    if (k.toLowerCase() === 'authorization') { auth = String(h[k] || ''); break; }
                }
            }
            if (auth && auth.startsWith('Bearer ')) capturedAuth = auth;
        } catch {}
    }

    function ingestConversationData(convId, data) {
        if (!data || typeof data !== 'object') return;
        const cid = normConv(data.conversation_id || convId);
        const defModel = data.default_model_slug || '';
        if (cid && defModel) convDefaultModel.set(cid, defModel);

        // Normalize both legacy { mapping: { id: { parent, message } } } from
        // /backend-api/conversation/<id> and AppShell { messages: [message, ...] }
        // from /backend-api/conversations/<id>?num_turns=...
        const entries = [];
        if (data.mapping && typeof data.mapping === 'object') {
            const mapping = data.mapping;
            const findUserAncestor = nodeId => {
                let cur = mapping[nodeId];
                let guard = 0;
                while (cur && guard++ < 60) {
                    const m = cur.message;
                    if (m && m.author?.role === 'user' && m.id) return m.id;
                    cur = cur.parent ? mapping[cur.parent] : null;
                }
                return '';
            };
            for (const [nodeId, node] of Object.entries(mapping)) {
                if (node?.message) entries.push({ m: node.message, turnKey: findUserAncestor(nodeId) });
            }
        } else if (Array.isArray(data.messages)) {
            const byId = new Map();
            for (const raw of data.messages) {
                const m = raw?.message || raw;
                if (m && m.id) byId.set(m.id, m);
            }
            const findUserAncestor = m => {
                let cur = m;
                let guard = 0;
                while (cur && guard++ < 60) {
                    if (cur.author?.role === 'user' && cur.id) return cur.id;
                    const pid = cur.parent || cur.metadata?.parent_id;
                    cur = pid ? byId.get(pid) : null;
                }
                return '';
            };
            let lastUserId = '';
            for (const raw of data.messages) {
                const m = raw?.message || raw;
                if (!m) continue;
                if (m.author?.role === 'user' && m.id) {
                    lastUserId = m.id;
                    continue;
                }
                entries.push({ m, turnKey: findUserAncestor(m) || lastUserId });
            }
        } else {
            return;
        }

        let updated = false;
        for (const { m, turnKey } of entries) {
            if (!m || !m.author?.role || !m.id) continue;

            // User messages: count prompt tokens client-side (server never
            // reports them). Live captures (SSE body / input_message frame)
            // take precedence over the history copy.
            if (m.author.role === 'user') {
                const parts = Array.isArray(m.content?.parts)
                    ? m.content.parts.filter(p => typeof p === 'string').join('\n')
                    : '';
                if (parts && !userTokByMsg.has(m.id)) recordUserTok(m.id, parts);
                continue;
            }
            if (m.author.role !== 'assistant') continue;
            const ct = m.content?.content_type || '';
            const parts = Array.isArray(m.content?.parts)
                ? m.content.parts.filter(p => typeof p === 'string').join('')
                : '';
            const isAnswer = ct === 'text' && m.channel !== 'analysis' &&
                (m.channel === 'final' || m.end_turn === true || parts.length > 0);
            if (!isAnswer) continue;

            const md = m.metadata || {};
            const resolvedModel = md.resolved_model_slug || '';
            const modelSlug = md.model_slug || '';
            const defaultModel = md.default_model_slug || defModel || '';
            const thinkingEffort = md.thinking_effort || '';

            const prev = historyByMsg.get(m.id);
            const rawText = parts || prev?.rawText || '';
            let tokens = prev?.tokens ?? null;
            let exact = prev?.exact ?? false;
            if (rawText && (tokens === null || (enc && !exact))) {
                const c = countExactOrEst(rawText);
                tokens = c.n;
                exact = c.exact;
            }

            const rec = {
                msgId: m.id,
                turnKey,
                convId: cid,
                resolvedModel,
                modelSlug,
                defaultModel,
                thinkingEffort,
                rawText,
                tokens,
                exact,
                channel: m.channel || '',
                endTurn: m.end_turn === true,
            };
            historyByMsg.set(m.id, rec);

            // Feed the conversation cumulative totals (history backfill covers
            // turns that streamed before the userscript was installed).
            if (tokens > 0) addTotals(cid, m.id, turnKey || '', tokens, exact,
                resolvedModel || modelSlug);

            // Prefer final/end_turn messages for turnKey lookup
            if (turnKey) {
                const existingTurn = historyByTurn.get(turnKey);
                if (!existingTurn || rec.endTurn || rec.channel === 'final' ||
                    (!existingTurn.endTurn && existingTurn.channel !== 'final')) {
                    historyByTurn.set(turnKey, rec);
                }
            }

            // Backfill resolved model onto any cached live stat if missing
            const live = statsByMsg.get(m.id);
            if (live) {
                let changed = false;
                if (resolvedModel && !live.resolvedModel) { live.resolvedModel = resolvedModel; changed = true; }
                if (modelSlug && !live.modelSlug) { live.modelSlug = modelSlug; changed = true; }
                if (thinkingEffort && !live.thinkingEffort) { live.thinkingEffort = thinkingEffort; changed = true; }
                if (changed) schedulePersist();
            }
            updated = true;
        }
        if (updated) scheduleSync();
    }

    async function ensureAuthHeader() {
        if (capturedAuth) return capturedAuth;
        try {
            const r = await nativeFetch.call(window, '/api/auth/session', { credentials: 'include' });
            if (r.ok) {
                const s = await r.json();
                if (s?.accessToken) {
                    capturedAuth = `Bearer ${s.accessToken}`;
                    return capturedAuth;
                }
            }
        } catch {}
        return '';
    }

    async function fetchConversationMeta(convId) {
        const cid = normConv(convId);
        if (!cid || cid.startsWith('local-') || cid.startsWith('WEB:')) return;
        if (fetchedConvs.has(cid) || fetchingConvs.has(cid)) return;
        fetchingConvs.add(cid);
        try {
            const auth = await ensureAuthHeader();
            const headers = auth ? { Authorization: auth } : {};
            const r = await nativeFetch.call(window, `/backend-api/conversation/${encodeURIComponent(cid)}`, {
                credentials: 'include',
                headers,
            });
            fetchedConvs.add(cid);
            if (r.ok) {
                const data = await r.json();
                ingestConversationData(cid, data);
            }
        } catch {
            // Do not permanently block retry on transient network error
        } finally {
            fetchingConvs.delete(cid);
        }
    }

    // ================= API stream interception (primary) =================
    // Hooks window.fetch, tees /backend-api/f/conversation SSE streams and
    // passively ingests GET /backend-api/conversation/<id> responses.
    // Tracks per-message stats accurately (including initial parts on message
    // creation, model slug, thinking effort, exact final o200k token count,
    // generation duration and TPS).
    let activeStream = null; // most recent SSE stream for floating live badge

    function createStreamState(meta) {
        return {
            conv: normConv(meta.convId) || convOf(location.pathname),
            convOk: !!meta.convId,
            reqModel: meta.reqModel || '',
            reqEffort: meta.reqEffort || '',
            userMsgId: meta.userMsgId || '',
            userText: meta.userText || '',
            reqStartT: meta.reqStartT || performance.now(),
            resolvedModel: '',
            modelSlug: '',
            thinkingEffort: meta.reqEffort || '',
            serverTtfvtMs: null,
            curMsg: null,       // currently open assistant text message
            finalMsg: null,     // best candidate final answer message
            msgs: new Map(),    // msgId -> per-message stream state
            ended: false,
            finalized: false,
            badgeDone: false,
        };
    }

    function createMsgState(id, channel) {
        return {
            id: id || '',
            channel: channel || '',
            parts: Object.create(null),
            samples: [],   // [t, cumTokens]
            growth: 0,
            total: 0,
            bulk: 0,
            t0: 0,
            lastT: 0,
            finishT: 0,
            lastRate: 0,
            settled: false,
            armed: false,
            open: true,
            ended: false,
            endTurn: false,
            modelSlug: '',
            resolvedModel: '',
            thinkingEffort: '',
        };
    }

    function msgFullText(ms) {
        const keys = Object.keys(ms.parts).sort((a, b) => Number(a) - Number(b));
        let out = '';
        for (const k of keys) out += ms.parts[k] || '';
        return out;
    }

    function msgDelta(ms, text, t) {
        if (!text) return;
        const n = enc ? enc.encode(text).length : estTokens(text);
        if (!ms.t0) ms.t0 = t;
        ms.total += n;
        ms.lastT = t;
        ms.growth++;
        if (!ms.settled) {
            if (t - ms.t0 < 600 && ms.total > 1200) {
                ms.bulk = ms.total - n;
                ms.samples.length = 0;
                ms.t0 = t;
            } else if (t - ms.t0 >= 600) {
                ms.settled = true;
            }
        }
        ms.samples.push([t, ms.total - ms.bulk]);
    }

    function applyMetaObj(st, ms, md) {
        if (!md || typeof md !== 'object') return;
        if (typeof md.resolved_model_slug === 'string' && md.resolved_model_slug) {
            st.resolvedModel = md.resolved_model_slug;
            if (ms) ms.resolvedModel = md.resolved_model_slug;
        }
        if (typeof md.model_slug === 'string' && md.model_slug) {
            st.modelSlug = md.model_slug;
            if (ms) ms.modelSlug = md.model_slug;
        }
        if (typeof md.thinking_effort === 'string' && md.thinking_effort) {
            st.thinkingEffort = md.thinking_effort;
            if (ms) ms.thinkingEffort = md.thinking_effort;
        }
        if (typeof md.server_ttfvt_ms === 'number') {
            st.serverTtfvtMs = md.server_ttfvt_ms;
        }
    }

    function pickFinalMsg(st) {
        if (st.finalMsg && msgFullText(st.finalMsg).length > 0) return st.finalMsg;
        // Pick the last assistant text message with actual content, preferring final/endTurn
        let best = null;
        for (const ms of st.msgs.values()) {
            const len = msgFullText(ms).length;
            if (!len) continue;
            if (!best) { best = ms; continue; }
            const msRank = (ms.channel === 'final' ? 2 : 0) + (ms.endTurn ? 1 : 0);
            const bestRank = (best.channel === 'final' ? 2 : 0) + (best.endTurn ? 1 : 0);
            if (msRank >= bestRank) best = ms;
        }
        return best;
    }

    function finalizeStream(st) {
        if (st.finalized) return;
        const ms = pickFinalMsg(st);
        if (!ms) {
            if (st.ended) st.finalized = true;
            return;
        }
        st.finalized = true;
        const fullText = msgFullText(ms);
        const counted = countExactOrEst(fullText);
        // If resume/replay skipped a bulk prefix, keep live delta count for TPS
        const measuredTok = ms.bulk > 0 ? Math.max(0, ms.total - ms.bulk) : counted.n;
        const endT = ms.lastT || ms.finishT || performance.now();
        let dur = ms.t0 ? (endT - ms.t0) / 1000 : 0;
        if (dur < 0.05 && ms.finishT > ms.t0) {
            dur = (ms.finishT - ms.t0) / 1000;
        }
        const tps = (dur >= 0.05 && measuredTok > 0) ? (measuredTok / dur) : null;
        // Prefer the server-reported first-visible-token latency when it has
        // already arrived (server_ste_metadata precedes stream completion);
        // the client-measured value (request start → first delta) is the
        // fallback and the live-badge source.
        const ttft = (st.serverTtfvtMs && st.serverTtfvtMs > 0)
            ? st.serverTtfvtMs / 1000
            : ((st.reqStartT && ms.t0 > st.reqStartT)
                ? (ms.t0 - st.reqStartT) / 1000
                : null);
        const totalDur = (st.reqStartT && endT > st.reqStartT)
            ? (endT - st.reqStartT) / 1000
            : null;

        // Prompt tokens for this turn: prefer the live request body text.
        if (st.userText && st.userMsgId && !userTokByMsg.has(st.userMsgId)) {
            recordUserTok(st.userMsgId, st.userText);
        }
        const userRec = st.userMsgId ? userTokByMsg.get(st.userMsgId) : null;

        recordLiveStats({
            msgId: ms.id || '',
            turnKey: st.userMsgId || '',
            convId: st.conv || '',
            reqModel: st.reqModel || '',
            resolvedModel: ms.resolvedModel || st.resolvedModel || '',
            modelSlug: ms.modelSlug || st.modelSlug || '',
            thinkingEffort: ms.thinkingEffort || st.thinkingEffort || st.reqEffort || '',
            rawText: fullText,
            tokens: counted.n,
            exact: counted.exact,
            userTok: userRec ? userRec.tok : null,
            userExact: userRec ? userRec.exact : false,
            tps,
            dur: dur > 0 ? dur : null,
            ttft,
            totalDur,
        });

        // Accumulate the conversation-wide output/input totals.
        if (counted.n > 0) {
            addTotals(st.conv, ms.id || null, st.userMsgId || '', counted.n,
                counted.exact, ms.resolvedModel || st.resolvedModel || ms.modelSlug || st.modelSlug || '');
        }

        // Update floating badge if this is the active stream on current conv
        if (st === activeStream && st.conv === curConv && badge) {
            st.badgeDone = true;
            const parts = [];
            if (ttft !== null) parts.push(`ttft ${fmtDur(ttft)}`);
            if (tps !== null) parts.push(`${fmtRate(tps)} tok/s`);
            parts.push(fmtTok(counted.n));
            badge.style.display = 'inline-flex';
            badge.style.opacity = '.55';
            setBadge(parts, counted.exact);
        }
    }

    function apiEvent(st, ev, t) {
        if (typeof ev === 'string') {
            if (st.curMsg && st.curMsg.open && ev !== 'v1') {
                st.curMsg.parts[''] = (st.curMsg.parts[''] || '') + ev;
                msgDelta(st.curMsg, ev, t);
            }
            return;
        }
        if (!ev || typeof ev !== 'object') return;

        // Server echo of the outbound prompt: capture the user message id and
        // text even when the fetch body wasn't parseable (e.g. resume).
        if (ev.type === 'input_message' && ev.input_message && typeof ev.input_message === 'object') {
            const im = ev.input_message;
            if (im.id) {
                if (!st.userMsgId) st.userMsgId = im.id;
                const parts = Array.isArray(im.content?.parts)
                    ? im.content.parts.filter(p => typeof p === 'string').join('\n').trim()
                    : '';
                if (parts) {
                    if (!st.userText) st.userText = parts;
                    if (!userTokByMsg.has(im.id)) recordUserTok(im.id, parts);
                }
            }
        }

        // End-of-stream conversation metadata: record the conversation's
        // default model and (usually empty) server-side limit info.
        if (ev.type === 'conversation_detail_metadata') {
            const cid = normConv(ev.conversation_id || st.conv);
            if (cid && typeof ev.default_model_slug === 'string' && ev.default_model_slug) {
                convDefaultModel.set(cid, ev.default_model_slug);
            }
        }

        const ops = (Array.isArray(ev.v) && (ev.o === 'patch' || !ev.p) &&
            ev.v.some(op => op && typeof op === 'object' &&
                ('p' in op || 'o' in op))) ? ev.v : [ev];

        for (const op of ops) {
            if (!op || typeof op !== 'object') continue;
            const cid = (typeof op.conversation_id === 'string' && op.conversation_id) ||
                (op.p === '/conversation_id' && typeof op.v === 'string' && op.v) ||
                (op.v && typeof op.v === 'object' &&
                 typeof op.v.conversation_id === 'string' && op.v.conversation_id);
            if (cid) { st.conv = normConv(cid); st.convOk = true; }

            if (op.type === 'server_ste_metadata' && op.metadata) {
                applyMetaObj(st, st.finalMsg || st.curMsg, op.metadata);
                if (st.finalized) {
                    // Backfill server_ste_metadata (which arrives right after end_turn)
                    const fm = pickFinalMsg(st);
                    if (fm && fm.id && statsByMsg.has(fm.id)) {
                        const existing = statsByMsg.get(fm.id);
                        if (st.resolvedModel) existing.resolvedModel = st.resolvedModel;
                        if (st.modelSlug) existing.modelSlug = st.modelSlug;
                        if (st.thinkingEffort) existing.thinkingEffort = st.thinkingEffort;
                        if (st.serverTtfvtMs && st.serverTtfvtMs > 0) {
                            // Server-authoritative value — overwrite the
                            // client-measured fallback (matters for resumed
                            // streams where the client clock starts late).
                            existing.ttft = st.serverTtfvtMs / 1000;
                        }
                        schedulePersist();
                        scheduleSync();
                    }
                }
            }

            if (op.type === 'message_marker') {
                if (op.marker === 'last_token' && st.curMsg &&
                    (!op.message_id || st.curMsg.id === op.message_id)) {
                    st.curMsg.lastT = Math.max(st.curMsg.lastT, t);
                    st.curMsg.finishT = t;
                }
            }

            if (op.type === 'message_stream_complete') {
                if (st.curMsg) {
                    st.curMsg.open = false;
                    st.curMsg.ended = true;
                    if (!st.curMsg.finishT) st.curMsg.finishT = t;
                }
                st.ended = true;
            }

            const m = op.v && typeof op.v === 'object' ? op.v.message : null;
            if (m && m.author) {
                if (m.author.role === 'user' && m.id && !st.userMsgId) {
                    st.userMsgId = m.id;
                }
                const role = m.author.role;
                const ctype = (m.content && m.content.content_type) || '';
                const ch = m.channel || '';
                const isAnswerText = role === 'assistant' &&
                    ctype === 'text' && ch !== 'analysis';

                if (isAnswerText) {
                    const id = m.id || `anon-${st.msgs.size}`;
                    let ms = st.msgs.get(id);
                    if (!ms) {
                        ms = createMsgState(id, ch);
                        st.msgs.set(id, ms);
                    }
                    ms.open = true;
                    if (ch) ms.channel = ch;
                    if (m.end_turn === true) ms.endTurn = true;
                    applyMetaObj(st, ms, m.metadata);
                    st.curMsg = ms;
                    if (ch === 'final' || m.end_turn === true || !st.finalMsg ||
                        st.finalMsg.channel === 'commentary') {
                        st.finalMsg = ms;
                    }
                    // Capture initial parts sent in the message-creation frame
                    if (Array.isArray(m.content.parts)) {
                        for (let idx = 0; idx < m.content.parts.length; idx++) {
                            const p = m.content.parts[idx];
                            if (typeof p === 'string' && p.length > 0) {
                                const key = String(idx);
                                const prev = ms.parts[key] || '';
                                if (p !== prev) {
                                    let same = 0;
                                    const max = Math.min(prev.length, p.length);
                                    while (same < max && prev[same] === p[same]) same++;
                                    const delta = p.slice(same);
                                    ms.parts[key] = p;
                                    if (delta) msgDelta(ms, delta, t);
                                }
                            }
                        }
                    }
                } else {
                    if (m.metadata) applyMetaObj(st, null, m.metadata);
                    if (st.curMsg) st.curMsg.open = false;
                    st.curMsg = null;
                }
            }

            // Metadata patch frames during stream
            if (op.p === '/message/metadata' && op.v && typeof op.v === 'object') {
                applyMetaObj(st, st.curMsg || st.finalMsg, op.v);
            } else if (op.p === '/message/metadata/resolved_model_slug' && typeof op.v === 'string') {
                st.resolvedModel = op.v;
                if (st.curMsg) st.curMsg.resolvedModel = op.v;
            } else if (op.p === '/message/metadata/model_slug' && typeof op.v === 'string') {
                st.modelSlug = op.v;
                if (st.curMsg) st.curMsg.modelSlug = op.v;
            } else if (op.p === '/message/metadata/thinking_effort' && typeof op.v === 'string') {
                st.thinkingEffort = op.v;
                if (st.curMsg) st.curMsg.thinkingEffort = op.v;
            }

            if (op.p === '/message/end_turn' && op.v === true && st.curMsg) {
                st.curMsg.endTurn = true;
                st.curMsg.open = false;
                st.curMsg.finishT = t;
                st.finalMsg = st.curMsg;
            }
            if (op.p === '/message/status' && op.v === 'finished_successfully' && st.curMsg) {
                st.curMsg.open = false;
                st.curMsg.finishT = t;
            }

            if (!st.curMsg || !st.curMsg.open || typeof op.v !== 'string') continue;
            const part = op.p && op.p.match(/\/content\/parts\/(\d+)$/);
            if (op.p && !part) continue;
            const key = part ? part[1] : '';
            const prev = st.curMsg.parts[key] || '';
            let delta = '';
            if (!op.o || op.o === 'append') {
                delta = op.v;
                st.curMsg.parts[key] = prev + op.v;
            } else if (op.o === 'replace' || op.o === 'add') {
                let same = 0;
                const max = Math.min(prev.length, op.v.length);
                while (same < max && prev[same] === op.v[same]) same++;
                delta = op.v.slice(same);
                st.curMsg.parts[key] = op.v;
            } else continue;
            if (delta) msgDelta(st.curMsg, delta, t);
        }
    }

    function consumeSSE(stream, meta) {
        const st = createStreamState(meta);
        activeStream = st;
        const rd = stream.getReader();
        const dec = new TextDecoder();
        let buf = '';
        (async () => {
            try {
                for (;;) {
                    const { done, value } = await rd.read();
                    if (done) break;
                    buf += dec.decode(value, { stream: true });
                    let i;
                    while ((i = buf.indexOf('\n\n')) >= 0) {
                        const frame = buf.slice(0, i); buf = buf.slice(i + 2);
                        const t = performance.now();
                        for (const line of frame.split('\n')) {
                            if (!line.startsWith('data:')) continue;
                            const data = line.slice(5).trim();
                            if (data === '[DONE]') { st.ended = true; continue; }
                            try { apiEvent(st, JSON.parse(data), t); } catch {}
                        }
                    }
                }
            } catch {}
            st.ended = true;
            finalizeStream(st);
        })();
    }

    (function hookFetch() {
        const orig = window.fetch;
        if (!orig) return;
        // No "__ts" guard here on purpose: another copy of this script (e.g.
        // a still-installed standalone version) may have wrapped fetch first.
        // Wrapping again is safe — each layer tees its own branch and keeps
        // its own stats — whereas skipping the wrap would leave THIS instance
        // without any stream data.
        nativeFetch = orig;
        const wrapped = function (...args) {
            const url = typeof args[0] === 'string' ? args[0]
                : (args[0] && args[0].url) || '';
            if (url.includes('/backend-api/')) extractAuthFromFetchArgs(args);

            const method = (args[1]?.method ||
                (args[0] && typeof args[0] === 'object' ? args[0].method : '') ||
                'GET').toUpperCase();

            let reqMeta = null;
            if (/\/backend-api\/f\/conversation(?:\/resume)?(?:[?#]|$)/.test(url)) {
                reqMeta = {
                    convId: null,
                    reqModel: '',
                    reqEffort: '',
                    userMsgId: '',
                    reqStartT: performance.now(),
                };
                try {
                    const rb = args[1] && args[1].body;
                    if (typeof rb === 'string' && rb[0] === '{') {
                        const parsed = JSON.parse(rb);
                        reqMeta.convId = parsed.conversation_id || null;
                        reqMeta.reqModel = typeof parsed.model === 'string' ? parsed.model : '';
                        reqMeta.reqEffort = typeof parsed.thinking_effort === 'string' ? parsed.thinking_effort : '';
                        if (Array.isArray(parsed.messages)) {
                            // The outbound prompt body carries the full user
                            // message text — count it with o200k exactly.
                            for (const m of parsed.messages) {
                                if (m?.id && !reqMeta.userMsgId) reqMeta.userMsgId = m.id;
                                const role = m?.author?.role || '';
                                if (role && role !== 'user') continue;
                                const parts = Array.isArray(m?.content?.parts)
                                    ? m.content.parts.filter(p => typeof p === 'string')
                                    : [];
                                const text = parts.join('\n').trim();
                                if (!text) continue;
                                reqMeta.userText = reqMeta.userText
                                    ? `${reqMeta.userText}\n${text}` : text;
                            }
                        }
                    }
                } catch {}
            }

            return orig.apply(this, args).then(res => {
                try {
                    if (reqMeta && res.body) {
                        const [a, b] = res.body.tee();
                        consumeSSE(b, reqMeta);
                        return new Response(a, {
                            status: res.status, statusText: res.statusText,
                            headers: res.headers,
                        });
                    }
                    // Passively capture GET /backend-api/conversation/<id> and
                    // GET /backend-api/conversations/<id>?num_turns=...
                    if (method === 'GET' && res.ok) {
                        const m = url.match(/\/backend-api\/(conversations?)\/([^/?#]+)(?:[?#]|$)/);
                        if (m && !/^(?:init|prepare|gen_title|stream_status|textdocs)$/.test(m[2])) {
                            const isPlural = m[1] === 'conversations';
                            const cid = normConv(m[2]);
                            if (!isPlural) fetchedConvs.add(cid);
                            res.clone().json().then(d => ingestConversationData(cid, d)).catch(() => {});
                        }
                    }
                } catch {}
                return res;
            });
        };
        wrapped.__ts = true;
        wrapped.__orig = orig;
        window.fetch = wrapped;
    })();

    // ================= Styles & Floating Live Badge =================
    let styleInjected = false;
    function ensureStyle() {
        if (styleInjected || !document.head) return styleInjected;
        // Always (re)write our stylesheet content: an element with this id may
        // already exist from an older standalone copy of the script, whose CSS
        // lacks the newer rules (detail panel, data-open, cursor…).
        let st = document.getElementById(STYLE_ID);
        if (!st) {
            st = document.createElement('style');
            st.id = STYLE_ID;
            document.head.appendChild(st);
        }
        st.textContent = `
[${FOOTER_ATTR}] {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    flex: 0 0 auto;
    padding: 0;
    border: 0;
    border-radius: 8px;
    font-family: var(--font-ui-family, ui-sans-serif, -apple-system, system-ui, "Segoe UI", Helvetica, Arial, sans-serif);
    font-size: 12px;
    line-height: 32px;
    height: 32px;
    font-variant-numeric: tabular-nums;
    color: var(--color-text-tertiary, var(--app-color-text-foreground-tertiary, #8f8f8f));
    background: transparent;
    white-space: nowrap;
    user-select: text;
    cursor: pointer;
    vertical-align: middle;
    max-width: none;
    overflow: visible;
    transition: color .12s ease;
}
/* Push the stats to the right when they fit; if flex-wrap moves them to
   their own line, space-between packs that single line to the left. */
.turn-action-controls:has(> [${FOOTER_ATTR}]) {
    justify-content: space-between;
}
[${FOOTER_ATTR}]:hover {
    color: var(--color-text-secondary, var(--app-color-text-foreground-secondary, #5d5d5d));
}
[${FOOTER_ATTR}][data-detail-open] {
    color: var(--color-text-primary, var(--app-color-text-foreground, #0d0d0d));
}
[${FOOTER_ATTR}] .cgpt-ts-model {
    color: inherit;
}
[${FOOTER_ATTR}] .cgpt-ts-est {
    color: var(--color-text-tertiary, var(--app-color-text-foreground-tertiary, #8f8f8f));
    font-size: 10px;
    margin-left: 2px;
    vertical-align: 1px;
}
/* Top-right live stats badge */
[data-token-speed] {
    position: fixed;
    top: 60px;
    right: 16px;
    z-index: 2147479990;
    display: none;
    align-items: baseline;
    gap: 8px;
    pointer-events: none;
    padding: 4px 10px;
    border-radius: var(--menu-item-radius, 12px);
    font-family: var(--font-ui-family, ui-sans-serif, -apple-system, system-ui, "Segoe UI", Helvetica, Arial, sans-serif);
    font-size: 12px;
    line-height: 1.5;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    color: var(--color-text-secondary, var(--app-color-text-foreground-secondary, #5d5d5d));
    background: var(--menu-background-color, var(--app-color-background-elevated-primary, #fff));
    box-shadow: var(--menu-box-shadow, 0 0 0 .5px rgba(0, 0, 0, .1), 0 8px 16px -4px rgba(0, 0, 0, .12));
    backdrop-filter: var(--menu-backdrop-filter, blur(8px));
    -webkit-backdrop-filter: var(--menu-backdrop-filter, blur(8px));
    transition: opacity .3s;
}
[data-token-speed] .cgpt-ts-est {
    color: var(--color-text-tertiary, var(--app-color-text-foreground-tertiary, #8f8f8f));
    font-size: 10px;
}
#cgpt-ts-detail {
    position: fixed;
    z-index: 2147479985;
    display: none;
    box-sizing: border-box;
    min-width: 220px;
    max-width: min(320px, calc(100vw - 16px));
    padding: 8px;
    border-radius: var(--menu-radius, 16px);
    background: var(--menu-background-color, var(--app-color-background-elevated-primary, #fff));
    box-shadow: var(--menu-box-shadow, 0 0 0 .5px rgba(0, 0, 0, .1), 0 8px 16px -4px rgba(0, 0, 0, .12));
    backdrop-filter: var(--menu-backdrop-filter, blur(8px));
    -webkit-backdrop-filter: var(--menu-backdrop-filter, blur(8px));
    font-family: var(--font-ui-family, ui-sans-serif, -apple-system, system-ui, "Segoe UI", Helvetica, Arial, sans-serif);
    font-size: 12px;
    line-height: 1.45;
    font-variant-numeric: tabular-nums;
    color: var(--color-text-primary, var(--app-color-text-foreground, #0d0d0d));
    user-select: text;
    cursor: default;
    overflow: hidden;
}
#cgpt-ts-detail[data-open] { display: block; }
#cgpt-ts-detail .cgpt-ts-d-section,
#cgpt-ts-detail .cgpt-ts-d-row {
    display: flex;
    align-items: center;
    box-sizing: border-box;
    min-height: 26px;
    padding: 3px 8px;
    border-radius: 8px;
}
#cgpt-ts-detail .cgpt-ts-d-section {
    color: var(--color-text-tertiary, var(--app-color-text-foreground-tertiary, #8f8f8f));
    white-space: nowrap;
    font-size: 11px;
}
#cgpt-ts-detail .cgpt-ts-d-row {
    justify-content: space-between;
    gap: 12px;
}
#cgpt-ts-detail .cgpt-ts-d-k {
    display: inline-flex;
    align-items: baseline;
    gap: 4px;
    min-width: 0;
    color: var(--color-text-secondary, var(--app-color-text-foreground-secondary, #5d5d5d));
    white-space: nowrap;
}
#cgpt-ts-detail .cgpt-ts-d-knote {
    color: var(--color-text-tertiary, var(--app-color-text-foreground-tertiary, #8f8f8f));
    font-size: 11px;
}
#cgpt-ts-detail .cgpt-ts-d-v {
    flex: 0 0 auto;
    color: var(--color-text-primary, var(--app-color-text-foreground, #0d0d0d));
    text-align: right;
    white-space: nowrap;
}
#cgpt-ts-detail .cgpt-ts-d-sep {
    height: 1px;
    margin: 6px;
    background: var(--menu-separator-background-color, rgba(128, 128, 128, 0.16));
}
`;
        document.head.appendChild(st);
        styleInjected = true;
        return true;
    }

    const states = new Map(); // assistant el -> DOM fallback tracking state
    const dirty = new Set();  // els touched by the latest mutations
    let badge = null;
    let badgeFor = null;      // element whose stats the floating badge shows
    let badgeHideAt = 0;

    function makeBadge() {
        let b = document.querySelector('[data-token-speed]');
        if (b) {
            b.style.cssText = '';
        } else {
            b = document.createElement('div');
            b.dataset.tokenSpeed = '';
            document.documentElement.appendChild(b);
        }
        return b;
    }

    function setBadge(parts, isExact = !!enc) {
        if (!badge) badge = makeBadge();
        if (!Array.isArray(parts)) parts = parts ? [String(parts)] : [];
        parts = parts.filter(Boolean);
        badge.textContent = '';
        if (!parts.length) return;
        for (const part of parts) {
            const sp = document.createElement('span');
            sp.textContent = part;
            badge.appendChild(sp);
        }
        if (isExact) return;
        const tag = document.createElement('span');
        tag.className = 'cgpt-ts-est';
        tag.textContent = 'est';
        badge.appendChild(tag);
    }

    // ================= Per-turn inline footer in .turn-action-controls =================
    function isAssistantControl(ctrl) {
        if (!ctrl || !ctrl.isConnected) return false;
        if (ctrl.closest('[hidden],[inert]')) return false;
        if (ctrl.closest(USER_CTX_SEL)) return false;
        // User controls only have Copy message / Edit message / Share prompt;
        // assistant controls have Copy / Feedback / Read aloud / More actions
        // or sit directly inside a turn without a user unit wrapper.
        const r = ctrl.getBoundingClientRect();
        if (!r.width && !r.height) return false;
        return true;
    }

    function readFiberIds(ctrl) {
        let messageId = '';
        let convId = '';
        try {
            const fk = Object.keys(ctrl).find(k => k.startsWith('__reactFiber$'));
            let f = fk ? ctrl[fk] : null;
            for (let i = 0; i < 18 && f; i++, f = f.return) {
                const p = f.memoizedProps;
                if (!p || typeof p !== 'object') continue;
                if (!messageId && typeof p.messageId === 'string' && p.messageId) {
                    messageId = p.messageId;
                }
                if (!convId && typeof p.conversationId === 'string' && p.conversationId) {
                    convId = p.conversationId;
                }
                if (!messageId && p.turn?.logicalAnswerMessageId) {
                    messageId = p.turn.logicalAnswerMessageId;
                }
                if (messageId && convId) break;
            }
        } catch {}
        return { messageId, convId: normConv(convId) };
    }

    function resolveControlContext(ctrl) {
        const turnEl = ctrl.closest(TURN_SEL);
        const turnKey = turnEl?.getAttribute('data-turn-key') || '';
        const fiber = readFiberIds(ctrl);

        let messageId = fiber.messageId;
        if (!messageId && turnEl) {
            const unit = turnEl.querySelector('[data-chatgpt-search-unit-key$=":assistant"][data-chatgpt-search-message-ids]');
            const rawIds = unit?.getAttribute('data-chatgpt-search-message-ids') || '';
            if (rawIds) {
                const toks = rawIds.trim().split(/\s+/).filter(Boolean);
                if (toks.length) messageId = toks[toks.length - 1];
            }
        }
        if (!messageId && turnEl) {
            const legacy = turnEl.querySelector('[data-message-author-role="assistant"][data-message-id]');
            if (legacy) messageId = legacy.getAttribute('data-message-id') || '';
        }

        const convEl = ctrl.closest('[data-chatgpt-conversation-selection-target]');
        const convId = normConv(
            convEl?.getAttribute('data-chatgpt-conversation-selection-target') ||
            fiber.convId ||
            convOf(location.pathname)
        );

        return { turnEl, turnKey, messageId, convId };
    }

    function getDomFallbackTokens(turnEl) {
        if (!turnEl) return null;
        const asstEl = turnEl.querySelector(
            '[data-markdown-text-style="assistant-message"]:not([data-markdown-text-tone]),' +
            '[data-message-author-role="assistant"]'
        );
        if (!asstEl) return null;
        const txt = (asstEl.textContent || '').trim();
        if (!txt) return null;
        const cached = domTokCache.get(turnEl);
        if (cached && cached.len === txt.length && (cached.exact || !enc)) {
            return { n: cached.tok, exact: cached.exact };
        }
        const c = countExactOrEst(txt);
        domTokCache.set(turnEl, { len: txt.length, tok: c.n, exact: c.exact });
        return c;
    }

    function buildFooterView(ctx) {
        const live = (ctx.messageId && statsByMsg.get(ctx.messageId)) ||
            (ctx.turnKey && statsByTurn.get(ctx.turnKey)) || null;
        const hist = (ctx.messageId && historyByMsg.get(ctx.messageId)) ||
            (ctx.turnKey && historyByTurn.get(ctx.turnKey)) || null;
        const totals = ctx.convId ? convTotals.get(ctx.convId) : null;

        // Real-time figures while this very turn is still streaming: the
        // action bar can mount before the stream ends, so surface live
        // client-measured values then. The server's server_ttfvt_ms only
        // arrives with the end-of-stream metadata and replaces them after
        // finalize (finalizeStream prefers it; the backfill overwrites).
        let liveEff = live;
        let streamingNow = false;
        if (!live && activeStream && !activeStream.finalized &&
            activeStream.conv === curConv) {
            const ms = pickFinalMsg(activeStream);
            if (ms && ms.growth > 0 &&
                (!ctx.messageId || !ms.id || ms.id === ctx.messageId ||
                 (ctx.turnKey && activeStream.userMsgId === ctx.turnKey))) {
                const s = activeStream;
                const liveTok = ms.total - ms.bulk;
                liveEff = {
                    reqModel: s.reqModel || '',
                    resolvedModel: ms.resolvedModel || s.resolvedModel || '',
                    modelSlug: ms.modelSlug || s.modelSlug || '',
                    thinkingEffort: ms.thinkingEffort || s.thinkingEffort || s.reqEffort || '',
                    tokens: liveTok > 0 ? liveTok : null,
                    exact: !!enc,
                    tps: (ms.lastRate > 0) ? ms.lastRate : null,
                    ttft: (s.reqStartT && ms.t0 && ms.t0 > s.reqStartT)
                        ? (ms.t0 - s.reqStartT) / 1000 : null,
                    dur: null,
                    totalDur: null,
                    turnKey: s.userMsgId || '',
                };
                streamingNow = true;
            }
        }

        // Trigger one-time history metadata fetch when either the model is
        // unknown or this conversation's cumulative totals have not been
        // backfilled yet (deduped per page load inside fetchConversationMeta).
        if (ctx.convId && !hist && (!(liveEff && (liveEff.resolvedModel || liveEff.modelSlug || liveEff.reqModel)) ||
            !totals || totals.turns.size === 0)) {
            fetchConversationMeta(ctx.convId);
        }

        const reqModel = liveEff?.reqModel || '';
        const resolvedModel = liveEff?.resolvedModel || hist?.resolvedModel || '';
        const modelSlug = liveEff?.modelSlug || hist?.modelSlug || '';
        const defaultModel = hist?.defaultModel ||
            (ctx.convId && convDefaultModel.get(ctx.convId)) || '';
        const thinkingEffort = liveEff?.thinkingEffort || hist?.thinkingEffort || '';

        const modelLabel = formatModelLabel({ reqModel, resolvedModel, modelSlug, defaultModel });

        let tokens = null;
        let exact = !!enc;
        if (liveEff && typeof liveEff.tokens === 'number' && liveEff.tokens > 0) {
            tokens = liveEff.tokens;
            exact = !!liveEff.exact;
        } else if (hist && typeof hist.tokens === 'number' && hist.tokens > 0) {
            tokens = hist.tokens;
            exact = !!hist.exact;
        } else {
            const domC = getDomFallbackTokens(ctx.turnEl);
            if (domC && domC.n > 0) {
                tokens = domC.n;
                exact = domC.exact;
            }
        }

        const tps = (liveEff && typeof liveEff.tps === 'number' && liveEff.tps > 0) ? liveEff.tps : null;
        const dur = (liveEff && typeof liveEff.dur === 'number' && liveEff.dur > 0) ? liveEff.dur : null;
        const ttft = (liveEff && typeof liveEff.ttft === 'number' && liveEff.ttft > 0) ? liveEff.ttft : null;

        // User prompt tokens for this turn (client-counted; the server does
        // not report them anywhere). The DOM turn key is not necessarily the
        // user message id, so also try the id recorded on the assistant
        // message's live/history record.
        let userTok = null;
        let userExact = false;
        const candKeys = [];
        if (ctx.turnKey) candKeys.push(ctx.turnKey);
        if (ctx.messageId) {
            candKeys.push(ctx.messageId);
            const lm = statsByMsg.get(ctx.messageId);
            if (lm?.turnKey) candKeys.push(lm.turnKey);
            const hm = historyByMsg.get(ctx.messageId);
            if (hm?.turnKey) candKeys.push(hm.turnKey);
        }
        if (streamingNow && activeStream.userMsgId) {
            candKeys.push(activeStream.userMsgId);
        }
        for (const k of candKeys) {
            const u = userTokByMsg.get(k);
            if (u && u.tok > 0) { userTok = u.tok; userExact = u.exact; break; }
        }
        if (userTok === null && liveEff && typeof liveEff.userTok === 'number' && liveEff.userTok > 0) {
            userTok = liveEff.userTok;
            userExact = !!liveEff.userExact;
        }

        if (!modelLabel && tokens === null && tps === null && dur === null &&
            userTok === null && ttft === null) return null;

        const segments = [];
        if (modelLabel) segments.push({ cls: 'cgpt-ts-model', text: modelLabel });
        if (userTok !== null && userTok > 0) {
            segments.push({ text: `↑${fmtTok(userTok)}`, est: !userExact, tip: '输入 Token' });
        }
        if (tokens !== null) segments.push({ text: `↓${fmtTok(tokens)}`, est: !exact, tip: '输出 Token' });
        // Chronological order: wait for first token → generation rate → total
        // wall time. `total` is the whole request span; the generation-only
        // span (tps denominator) lives in the detail panel.
        if (ttft !== null) segments.push({ text: `ttft ${fmtDur(ttft)}`, tip: '首字延迟 (服务端 server_ttfvt_ms 优先，客户端测量兜底)' });
        if (tps !== null) segments.push({ text: `${fmtRate(tps)} tok/s` });
        if (liveEff?.totalDur) {
            segments.push({ text: `total ${fmtDur(liveEff.totalDur)}`, tip: '总耗时：请求发出 → 回复完成（含首字等待）' });
        } else if (dur !== null) {
            segments.push({ text: fmtDur(dur), tip: '生成耗时：首个 delta → 流式结束（总耗时未记录）' });
        }

        // Structured detail rows for the hover-to-open panel. Only the two
        // duration rows carry notes; everything else stays bare for readability.
        const rows = [];
        const actModel = resolvedModel || modelSlug || '';
        if (reqModel && actModel && reqModel !== actModel) {
            rows.push({ k: '请求模型', v: reqModel });
            rows.push({ k: '实际模型', v: actModel });
        } else if (actModel || reqModel || defaultModel) {
            rows.push({ k: '模型', v: actModel || reqModel || defaultModel || '' });
        }
        if (thinkingEffort) rows.push({ k: '思考强度', v: thinkingEffort });
        rows.push({
            k: '输入 Token',
            v: (userTok !== null && userTok > 0) ? `${fmtTok(userTok)}${userExact ? '' : ' (est)'}` : '',
        });
        rows.push({
            k: '输出 Token',
            v: (tokens !== null) ? `${fmtTok(tokens)}${exact ? '' : ' (est)'}` : '',
        });
        if (tps !== null) rows.push({ k: '生成速度', v: `${fmtRate(tps)} tok/s` });
        if (ttft !== null) rows.push({ k: '首字延迟', v: fmtDur(ttft) });
        if (dur !== null) rows.push({ k: '生成耗时', v: fmtDur(dur), note: '首个 delta → 流式结束' });
        if (liveEff?.totalDur) {
            rows.push({ k: '总耗时', v: `${liveEff.totalDur.toFixed(2)}s`, note: '请求发出 → 回复完成' });
        }
        if (totals) {
            rows.push({ sep: '会话累计' });
            rows.push({ k: '输出累计', v: fmtTok(totals.out) });
            if (totals.inTok > 0) rows.push({ k: '输入累计', v: fmtTok(totals.inTok) });
            rows.push({ k: '回复轮数', v: String(totals.turns.size) });
            // Per-model breakdown only earns its row when the conversation
            // actually switched models — otherwise it just mirrors 输出累计.
            const modelList = Array.from(totals.models.entries()).filter(([, tk]) => tk > 0);
            if (modelList.length > 1) {
                for (const [slug, tk] of modelList) {
                    rows.push({ k: slug, v: fmtTok(tk) });
                }
            }
        }

        const sig = segments.map(s => `${s.cls || ''}:${s.text}:${s.est ? 1 : 0}:${s.tip || ''}`).join('|');
        return { segments, rows, sig };
    }

    function renderFooter(ctrl, view) {
        let el = ctrl.querySelector(`:scope > [${FOOTER_ATTR}]`);
        if (!el) {
            el = document.createElement('span');
            el.setAttribute(FOOTER_ATTR, '');
            ctrl.appendChild(el);
        }
        // Click handling is delegated at the document capture level (see
        // installDetailDismiss) so it works even when the element was created
        // by an older standalone copy of the script with its own handler.
        if (el.dataset.tsSig === view.sig) return;
        el.dataset.tsSig = view.sig;
        el.__tsRows = view.rows;
        el.removeAttribute('title');
        el.textContent = '';

        view.segments.forEach((seg) => {
            const sp = document.createElement('span');
            if (seg.cls) sp.className = seg.cls;
            sp.textContent = seg.text;
            if (seg.tip) sp.title = seg.tip;
            if (seg.est) {
                const est = document.createElement('span');
                est.className = 'cgpt-ts-est';
                est.textContent = 'est';
                sp.appendChild(est);
            }
            el.appendChild(sp);
        });
        // The panel data may have changed even when the inline segments did
        // not (e.g. server_ttfvt_ms backfill) — refresh an open panel.
        if (detailAnchor === el && detailPanel && detailPanel.hasAttribute('data-open')) {
            fillFooterDetail(el);
        }
    }

    // ================= Click-to-expand detail panel =================
    let detailPanel = null;
    let detailAnchor = null;

    function ensureDetailPanel() {
        if (detailPanel && detailPanel.isConnected) return detailPanel;
        detailPanel = document.createElement('div');
        detailPanel.id = 'cgpt-ts-detail';
        detailPanel.setAttribute('role', 'dialog');
        detailPanel.setAttribute('aria-label', '回复统计详情');
        document.documentElement.appendChild(detailPanel);
        return detailPanel;
    }

    function fillFooterDetail(anchor) {
        // Recompute live from this instance's own data instead of trusting
        // the footer element's stored rows — in coexistence the element may
        // have been last rendered by an older standalone copy.
        let rows = null;
        if (anchor) {
            const ctrl = anchor.parentElement;
            const ctx = ctrl ? resolveControlContext(ctrl) : null;
            const view = ctx ? buildFooterView(ctx) : null;
            if (view && view.rows && view.rows.length) rows = view.rows;
        }
        if ((!rows || !rows.length) && anchor && anchor.__tsRows && anchor.__tsRows.length) {
            rows = anchor.__tsRows;
        }
        if (!rows || !rows.length) return false;
        const panel = ensureDetailPanel();
        panel.textContent = '';
        for (const row of rows) {
            if (row.sep) {
                const sep = document.createElement('div');
                sep.className = 'cgpt-ts-d-sep';
                sep.setAttribute('role', 'separator');
                panel.appendChild(sep);
                const section = document.createElement('div');
                section.className = 'cgpt-ts-d-section';
                section.textContent = row.sep;
                panel.appendChild(section);
                continue;
            }
            const line = document.createElement('div');
            line.className = 'cgpt-ts-d-row';
            const k = document.createElement('span');
            k.className = 'cgpt-ts-d-k';
            k.textContent = row.k;
            const v = document.createElement('span');
            v.className = 'cgpt-ts-d-v';
            v.textContent = row.v;
            if (row.note) {
                // Explanation lives beside the label on the left; the right
                // column is reserved for the value only.
                const n = document.createElement('span');
                n.className = 'cgpt-ts-d-knote';
                n.textContent = `（${row.note}）`;
                k.appendChild(n);
            }
            line.append(k);
            if (row.v) line.append(v);
            panel.appendChild(line);
        }
        return true;
    }

    function positionFooterDetail(anchor) {
        if (!detailPanel) return;
        const rect = anchor.getBoundingClientRect();
        detailPanel.style.visibility = 'hidden';
        detailPanel.style.display = '';
        detailPanel.setAttribute('data-open', '');
        const pw = detailPanel.offsetWidth;
        const ph = detailPanel.offsetHeight;
        let left = Math.min(rect.right - pw, window.innerWidth - pw - 12);
        left = Math.max(8, left);
        let top = rect.bottom + 6;
        if (top + ph > window.innerHeight - 8) top = Math.max(8, rect.top - ph - 6);
        detailPanel.style.left = `${Math.round(left)}px`;
        detailPanel.style.top = `${Math.round(top)}px`;
        detailPanel.style.visibility = '';
    }

    function openFooterDetail(anchor) {
        if (!fillFooterDetail(anchor)) return;
        if (detailAnchor && detailAnchor !== anchor) {
            detailAnchor.removeAttribute('data-detail-open');
        }
        detailAnchor = anchor;
        anchor.setAttribute('data-detail-open', '');
        positionFooterDetail(anchor);
    }

    function closeFooterDetail() {
        if (detailAnchor) detailAnchor.removeAttribute('data-detail-open');
        detailAnchor = null;
        if (detailPanel) {
            detailPanel.removeAttribute('data-open');
            detailPanel.style.display = '';
            detailPanel.style.visibility = '';
        }
    }

    function toggleFooterDetail(anchor) {
        if (detailAnchor === anchor) closeFooterDetail();
        else openFooterDetail(anchor);
    }

    function installDetailDismiss() {
        // Capture-phase delegation survives pages that stop propagation at
        // their own listeners. Pointer presses close any open panel; a press
        // on the current anchor is left to the click handler so it toggles.
        let hoverSuppressed = null;
        let hoverOpenTimer = 0;
        let hoverCloseTimer = 0;
        const clearHoverOpen = () => {
            if (hoverOpenTimer) { clearTimeout(hoverOpenTimer); hoverOpenTimer = 0; }
        };
        const clearHoverClose = () => {
            if (hoverCloseTimer) { clearTimeout(hoverCloseTimer); hoverCloseTimer = 0; }
        };
        const onClickCapture = (event) => {
            const t = event.target;
            if (!t || !t.closest) return;
            const anchor = t.closest(`[${FOOTER_ATTR}]`);
            if (anchor) {
                event.preventDefault();
                event.stopImmediatePropagation();
                event.__tsToolkitHandled = true;
                if (detailAnchor === anchor) {
                    closeFooterDetail();
                    // Clicking the hovered footer dismisses the panel; keep it
                    // closed until the pointer leaves and re-enters.
                    hoverSuppressed = anchor;
                } else {
                    hoverSuppressed = null;
                    openFooterDetail(anchor);
                }
                return;
            }
            if (detailPanel && detailPanel.hasAttribute('data-open')) {
                closeFooterDetail();
            }
        };
        window.addEventListener('click', onClickCapture, true);
        document.addEventListener('click', onClickCapture, true);
        const onPressCapture = (event) => {
            if (!detailPanel || !detailPanel.hasAttribute('data-open')) return;
            const t = event.target;
            if (detailAnchor && t && t.closest &&
                t.closest(`[${FOOTER_ATTR}]`) === detailAnchor) return;
            closeFooterDetail();
        };
        window.addEventListener('pointerdown', onPressCapture, true);
        document.addEventListener('pointerdown', onPressCapture, true);
        window.addEventListener('mousedown', onPressCapture, true);
        document.addEventListener('mousedown', onPressCapture, true);
        window.addEventListener('touchstart', onPressCapture, true);
        document.addEventListener('touchstart', onPressCapture, true);

        // Hover shows the detail panel without a click. A short leave delay
        // lets the pointer travel from the footer onto the panel itself.
        const HOVER_OPEN_DELAY = 80;
        const HOVER_CLOSE_DELAY = 160;
        const scheduleHoverClose = (anchor) => {
            clearHoverClose();
            hoverCloseTimer = setTimeout(() => {
                hoverCloseTimer = 0;
                if (detailAnchor !== anchor) return;
                if (anchor && anchor.matches && anchor.matches(':hover')) return;
                if (detailPanel && detailPanel.matches && detailPanel.matches(':hover')) return;
                closeFooterDetail();
            }, HOVER_CLOSE_DELAY);
        };
        const onHoverOver = (event) => {
            const t = event.target;
            if (!t || !t.closest) return;
            if (detailPanel && detailPanel.contains(t)) {
                clearHoverClose();
                return;
            }
            const anchor = t.closest(`[${FOOTER_ATTR}]`);
            if (!anchor) return;
            clearHoverClose();
            if (hoverSuppressed === anchor) return;
            if (detailAnchor === anchor) return;
            clearHoverOpen();
            hoverOpenTimer = setTimeout(() => {
                hoverOpenTimer = 0;
                if (anchor.isConnected && anchor.matches && anchor.matches(':hover')) {
                    openFooterDetail(anchor);
                }
            }, HOVER_OPEN_DELAY);
        };
        const onHoverOut = (event) => {
            const t = event.target;
            if (!t || !t.closest) return;
            const anchor = t.closest(`[${FOOTER_ATTR}]`);
            if (anchor) {
                const to = event.relatedTarget;
                if (to && to.closest && to.closest(`[${FOOTER_ATTR}]`) === anchor) return;
                clearHoverOpen();
                if (hoverSuppressed === anchor) hoverSuppressed = null;
                if (detailAnchor === anchor) scheduleHoverClose(anchor);
                return;
            }
            if (detailPanel && detailPanel.contains(t) && detailAnchor) {
                scheduleHoverClose(detailAnchor);
            }
        };
        document.addEventListener('mouseover', onHoverOver, true);
        document.addEventListener('mouseout', onHoverOut, true);

        window.addEventListener('keydown', (event) => {
            if (event.key === 'Escape' && detailPanel && detailPanel.hasAttribute('data-open')) {
                closeFooterDetail();
            }
        }, true);
        // Scroll re-anchors fixed positioning, so the panel closes there.
        window.addEventListener('scroll', () => {
            if (detailPanel && detailPanel.hasAttribute('data-open')) closeFooterDetail();
        }, { capture: true, passive: true });
        window.addEventListener('resize', () => {
            if (detailPanel && detailPanel.hasAttribute('data-open') && detailAnchor) {
                positionFooterDetail(detailAnchor);
            }
        });
    }

    let syncScheduled = false;
    function scheduleSync() {
        if (syncScheduled) return;
        syncScheduled = true;
        requestAnimationFrame(() => {
            syncScheduled = false;
            syncFooters();
        });
    }

    function syncFooters() {
        if (!document.body) return;
        ensureStyle();
        const ctrls = document.querySelectorAll(CTRL_SEL);
        let activeFooterMounted = false;
        const activeFinalId = activeStream ? (pickFinalMsg(activeStream)?.id || '') : '';

        for (const ctrl of ctrls) {
            if (!isAssistantControl(ctrl)) continue;
            const ctx = resolveControlContext(ctrl);
            const view = buildFooterView(ctx);
            if (!view) continue;
            renderFooter(ctrl, view);
            if (activeFinalId && ctx.messageId === activeFinalId) {
                activeFooterMounted = true;
            }
        }

        // Once the finished reply's inline footer is visible in .turn-action-controls,
        // auto-hide the redundant floating badge shortly after.
        if (activeFooterMounted && activeStream?.finalized && badge && badge.style.display !== 'none') {
            if (!badgeHideAt) badgeHideAt = performance.now() + 2500;
        }
    }

    // ================= DOM fallback streaming measurement =================
    function visibleAssistant(el) {
        if (!el || !el.isConnected || el.closest('[hidden],[inert]')) return false;
        const r = el.getBoundingClientRect();
        return !!(r.width || r.height);
    }

    function lastAssistant() {
        const all = Array.from(document.querySelectorAll(SEL)).filter(visibleAssistant);
        return all.length ? all[all.length - 1] : null;
    }

    function streamLive() {
        return !!document.querySelector(
            '[data-talvt-turn-state="in_progress"],' +
            '[data-stream-active],' +
            '[data-scroll-root][data-stream-active],' +
            '[data-app-action-timeline-scroll][data-stream-active],' +
            'button[data-testid*="stop" i],' +
            'button[aria-label*="stop" i],' +
            'button[aria-label*="停止"],' +
            STREAM_SEL);
    }

    function newState(el) {
        return {
            tokens: countNow(el.textContent || ''),
            samples: [],
            growth: 0,
            t0: 0,
            base: 0,
            lastT: 0,
            lastGrowth: 0,
            lastRate: 0,
            armed: false,
            finalized: false,
        };
    }

    function finalizeDomState(el, st) {
        st.finalized = true;
        const hasActiveApi = activeStream && activeStream.conv === curConv &&
            pickFinalMsg(activeStream)?.growth > 0;
        if (hasActiveApi) return;

        const total = st.tokens - st.base;
        const dur = (st.lastGrowth - st.t0) / 1000;
        const avg = dur > 0.3 ? total / dur : 0;

        // Also persist to footer stats if we can identify the message
        const turnEl = el.closest?.(TURN_SEL);
        const ctrl = turnEl?.querySelector(CTRL_SEL);
        if (ctrl && isAssistantControl(ctrl) && avg > 0) {
            const ctx = resolveControlContext(ctrl);
            if (ctx.messageId && !statsByMsg.has(ctx.messageId)) {
                recordLiveStats({
                    msgId: ctx.messageId,
                    turnKey: ctx.turnKey,
                    convId: ctx.convId,
                    tokens: total,
                    exact: !!enc,
                    tps: avg,
                    dur,
                });
            }
            if (ctx.convId && ctx.messageId && total > 0) {
                // addTotals dedupes by assistant message id, so this is safe
                // even when the SSE live path already counted the turn.
                addTotals(ctx.convId, ctx.messageId, ctx.turnKey || '', total,
                    !!enc, '');
            }
        }

        if (!badge) return;
        badge.style.opacity = '.55';
        badge.style.display = avg ? 'inline-flex' : 'none';
        setBadge(avg ? [`${fmtRate(avg)} tok/s`, fmtTok(total)] : []);
    }

    let lastFooterTick = 0;
    function sample(now) {
        const conv = convOf(location.pathname);
        if (conv !== curConv) {
            const prevConv = curConv;
            curConv = conv;
            if (badge) badge.style.display = 'none';
            badgeFor = null;
            badgeHideAt = 0;
            states.clear();
            dirty.clear();
            if (activeStream && !activeStream.convOk && !activeStream.ended &&
                !activeStream.finalized) {
                activeStream.conv = conv;
            }
            // A brand-new conversation starts under an optimistic local id;
            // once the real id lands, merge any totals recorded under it.
            if (conv && prevConv && prevConv.startsWith('local-') &&
                !conv.startsWith('local-')) {
                migrateTotals(prevConv, conv);
            }
            scheduleSync();
        }

        if (badgeHideAt && now >= badgeHideAt) {
            badgeHideAt = 0;
            if (badge && (!activeStream || activeStream.finalized)) {
                badge.style.display = 'none';
            }
        }

        // ---- API path: real server deltas own the floating live badge ----
        const st = activeStream;
        const ms = st ? (st.curMsg || pickFinalMsg(st)) : null;
        if (st && ms && ms.growth > 0 && st.conv === curConv) {
            while (ms.samples.length && now - ms.samples[0][0] > WINDOW_MS) {
                ms.samples.shift();
            }
            const idle = now - ms.lastT;
            if (!ms.armed && ms.growth >= 2 && ms.lastT - ms.t0 >= 200) {
                ms.armed = true;
            }
            const ended = st.ended || (!streamLive() && idle > IDLE_MS);
            if (!st.finalized && ended) {
                finalizeStream(st);
            } else if (ms.armed && !st.finalized) {
                const w = ms.samples;
                const wdt = w.length > 1 ? (w[w.length - 1][0] - w[0][0]) / 1000 : 0;
                if (wdt > 0.25) {
                    ms.lastRate = (w[w.length - 1][1] - w[0][1]) / wdt;
                }
                if (ms.lastRate > 0) {
                    badgeHideAt = 0;
                    if (!badge) badge = makeBadge();
                    badge.style.display = 'inline-flex';
                    badge.style.opacity = idle > IDLE_MS ? '.4' : '1';
                    // Live TTFT is client-measured (request start → first
                    // delta); the server's server_ttfvt_ms arrives with the
                    // end-of-stream metadata and lands in the footer then.
                    // Model name deliberately omitted — the picker already
                    // shows it and the badge stays focused on live numbers.
                    const ttftVal = (st.reqStartT && ms.t0 && ms.t0 > st.reqStartT)
                        ? (ms.t0 - st.reqStartT) / 1000 : null;
                    const parts = [];
                    if (ttftVal !== null) parts.push(`ttft ${fmtDur(ttftVal)}`);
                    parts.push(`${fmtRate(ms.lastRate)} tok/s`);
                    const liveTok = Math.max(0, ms.total - ms.bulk);
                    if (liveTok > 0) parts.push(fmtTok(liveTok));
                    setBadge(parts);
                }
            }
        }

        // Periodic lightweight footer sync (catches virtualized turns & late controls)
        if (now - lastFooterTick >= 600) {
            lastFooterTick = now;
            syncFooters();
        }

        // ---- DOM fallback path (only when SSE wasn't captured) ----
        const target = lastAssistant();
        const streaming = streamLive();
        if (target && !states.has(target)) {
            states.set(target, newState(target));
            dirty.add(target);
        }
        const apiOwnsStream = !!(st && st.conv === curConv && ms && ms.growth > 0);
        for (const [el, dst] of states) {
            const live = el === target && streaming;
            if (!el.isConnected) {
                if (dst.armed && !dst.finalized) {
                    dst.finalized = true;
                    if (!badgeFor || badgeFor === el) { badgeFor = el; finalizeDomState(el, dst); }
                }
                states.delete(el);
                continue;
            }
            const wasDirty = dirty.delete(el);
            if (!wasDirty && (dst.finalized || !dst.armed)) continue;

            const counted = countTokens(el.textContent || '', now);
            const tokens = counted === null ? dst.tokens : counted;

            if (tokens < dst.tokens * 0.7) {
                Object.assign(dst, newState(el));
            }
            const delta = tokens - dst.tokens;
            const elapsed = Math.max(dst.lastT ? now - dst.lastT : SAMPLE_MS, 80);
            dst.lastT = now;
            const wasBulk = dst.bulk;
            if (counted !== null) dst.bulk = false;
            if (delta > 0 && (wasBulk ||
                (delta > SPIKE_TOK && delta / (elapsed / 1000) > SPIKE_RATE))) {
                dst.base += delta;
            } else if (delta > 0.05) {
                if (!dst.growth || dst.finalized) {
                    dst.t0 = now; dst.base = dst.tokens;
                    dst.samples.length = 0;
                    if (dst.finalized) dst.growth = 0;
                    dst.finalized = false;
                }
                dst.samples.push([now, tokens]);
                dst.growth++;
                dst.lastGrowth = now;
            }
            dst.tokens = tokens;

            while (dst.samples.length && now - dst.samples[0][0] > WINDOW_MS) {
                dst.samples.shift();
            }

            const idle = now - dst.lastGrowth;
            if (dst.armed && !dst.finalized && !live && idle > IDLE_MS) {
                dst.finalized = true;
                if (!badgeFor || badgeFor === el) { badgeFor = el; finalizeDomState(el, dst); }
            }
            if (el !== target) continue;
            if (!dst.armed) {
                dst.armed = dst.growth >= MIN_GROWTH &&
                    dst.t0 && dst.lastGrowth - dst.t0 >= MIN_SPAN_MS;
                if (!dst.armed) continue;
            }
            if (apiOwnsStream) continue;

            const win = dst.samples;
            const wdt = win.length > 1 ? (win[win.length - 1][0] - win[0][0]) / 1000 : 0;
            if (wdt > 0.25) {
                dst.lastRate = (win[win.length - 1][1] - win[0][1]) / wdt;
            }
            if (dst.lastRate <= 0) continue;

            if (!badge) badge = makeBadge();
            badge.style.display = 'inline-flex';
            badgeFor = el;
            badgeHideAt = 0;
            badge.style.opacity = idle > IDLE_MS ? '.4' : '1';
            setBadge([`${fmtRate(dst.lastRate)} tok/s`]);
        }
    }

    function host(n) {
        const el = n.nodeType === 1 ? n : n.parentElement;
        if (!el || !el.closest) return null;
        if (el.closest('[data-token-speed]') || el.closest(`[${FOOTER_ATTR}]`)) return null;
        return el.closest(SEL);
    }

    function mutDelta(m) {
        if (m.type === 'characterData') {
            return (m.target.data || '').length - (m.oldValue || '').length;
        }
        let d = 0;
        for (const n of m.addedNodes) d += (n.textContent || '').length;
        for (const n of m.removedNodes) d -= (n.textContent || '').length;
        return d;
    }

    function touch(el, bulk) {
        if (!states.has(el)) states.set(el, newState(el));
        if (bulk) states.get(el).bulk = true;
        dirty.add(el);
    }

    const observer = new MutationObserver(muts => {
        let sawControls = false;
        for (const m of muts) {
            if (m.target.nodeType === 1 && m.target.closest?.(`[${FOOTER_ATTR}]`)) continue;
            const bulk = mutDelta(m) > BULK_CHARS;
            const a = host(m.target);
            if (a) touch(a, bulk);
            for (const n of m.addedNodes) {
                if (n.nodeType !== 1) continue;
                if (n.hasAttribute?.(FOOTER_ATTR)) continue;
                if (!sawControls && (n.matches?.(CTRL_SEL) || n.querySelector?.(CTRL_SEL))) {
                    sawControls = true;
                }
                const b = host(n) || (n.querySelector ? n.querySelector(SEL) : null);
                if (b) touch(b, bulk);
            }
        }
        if (sawControls) scheduleSync();
    });

    let observing = false;
    function startObserver() {
        if (observing || !document.documentElement) return observing;
        ensureStyle();
        installDetailDismiss();
        observer.observe(document.documentElement, {
            childList: true, subtree: true, characterData: true,
            characterDataOldValue: true,
        });
        observing = true;
        scheduleSync();
        return true;
    }

    if (!startObserver()) {
        const boot = new MutationObserver(() => {
            if (startObserver()) boot.disconnect();
        });
        boot.observe(document, { childList: true });
    }

    setInterval(() => sample(performance.now()), SAMPLE_MS);
})();
