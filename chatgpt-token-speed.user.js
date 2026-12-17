// ==UserScript==
// @name         ChatGPT Token Speed
// @namespace    https://loongphy.com
// @version      0.2.0
// @description  Shows live token generation speed and displays actual model slug, reply tokens, TPS, and duration at the end of each ChatGPT reply.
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
    // under o200k; everything else ≈ 4 chars/token.
    function estTokens(s) {
        if (!s) return 0;
        let cjk = 0;
        for (let i = 0; i < s.length; i++) {
            const c = s.charCodeAt(i);
            if ((c >= 0x4e00 && c <= 0x9fff) || (c >= 0x3400 && c <= 0x4dbf) ||
                (c >= 0x3040 && c <= 0x30ff) || (c >= 0xac00 && c <= 0xd7af) ||
                (c >= 0x3000 && c <= 0x303f) || (c >= 0xff00 && c <= 0xffef)) cjk++;
        }
        return cjk / 1.5 + (s.length - cjk) / 4;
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
    const fmtTok = n => String(Math.round(n));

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
    const convDefaultModel = new Map(); // convId -> default_model_slug
    const domTokCache = new WeakMap(); // turnEl -> { len, tok, exact }

    let persistTimer = 0;
    function loadCache() {
        try {
            const raw = localStorage.getItem(CACHE_KEY);
            if (!raw) return;
            const obj = JSON.parse(raw);
            if (!obj || typeof obj !== 'object') return;
            for (const [id, v] of Object.entries(obj)) {
                if (!v || typeof v !== 'object') continue;
                statsByMsg.set(id, {
                    msgId: id,
                    reqModel: v.rm || '',
                    resolvedModel: v.am || '',
                    modelSlug: v.ms || '',
                    thinkingEffort: v.ef || '',
                    tokens: typeof v.tok === 'number' ? v.tok : null,
                    tps: typeof v.tps === 'number' ? v.tps : null,
                    dur: typeof v.dur === 'number' ? v.dur : null,
                    ttft: typeof v.ttft === 'number' ? v.ttft : null,
                    totalDur: typeof v.td === 'number' ? v.td : null,
                    exact: !!v.ex,
                    ts: v.ts || 0,
                });
            }
        } catch { /* storage disabled or corrupt */ }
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
                if (typeof v.tps === 'number') row.tps = Number(v.tps.toFixed(2));
                if (typeof v.dur === 'number') row.dur = Number(v.dur.toFixed(2));
                if (typeof v.ttft === 'number') row.ttft = Number(v.ttft.toFixed(2));
                if (typeof v.totalDur === 'number') row.td = Number(v.totalDur.toFixed(2));
                if (v.exact) row.ex = 1;
                out[id] = row;
            }
            localStorage.setItem(CACHE_KEY, JSON.stringify(out));
        } catch { /* quota or disabled */ }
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
            statsByMsg.set(rec.msgId, merged);
            if (rec.turnKey) statsByTurn.set(rec.turnKey, merged);
            schedulePersist();
        } else if (rec.turnKey) {
            statsByTurn.set(rec.turnKey, rec);
        }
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
            if (!m || m.author?.role !== 'assistant' || !m.id) continue;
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
        const ttft = (st.reqStartT && ms.t0 > st.reqStartT)
            ? (ms.t0 - st.reqStartT) / 1000
            : (st.serverTtfvtMs ? st.serverTtfvtMs / 1000 : null);
        const totalDur = (st.reqStartT && endT > st.reqStartT)
            ? (endT - st.reqStartT) / 1000
            : null;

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
            tps,
            dur: dur > 0 ? dur : null,
            ttft,
            totalDur,
        });

        // Update floating badge if this is the active stream on current conv
        if (st === activeStream && st.conv === curConv && badge) {
            st.badgeDone = true;
            const model = formatModelLabel({
                reqModel: st.reqModel,
                resolvedModel: ms.resolvedModel || st.resolvedModel,
                modelSlug: ms.modelSlug || st.modelSlug,
            });
            const parts = [];
            if (model) parts.push(model);
            if (tps !== null) parts.push(`${fmtRate(tps)} tok/s`);
            parts.push(`${fmtTok(counted.n)} tok`);
            if (dur > 0) parts.push(fmtDur(dur));
            badge.style.display = '';
            badge.style.opacity = '.55';
            setBadge(parts.join(' · '), counted.exact);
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
                        if (st.serverTtfvtMs && !existing.ttft) {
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
        if (!orig || orig.__ts) return;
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
                        if (Array.isArray(parsed.messages) && parsed.messages[0]?.id) {
                            reqMeta.userMsgId = parsed.messages[0].id;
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
        if (document.getElementById(STYLE_ID)) { styleInjected = true; return true; }
        const st = document.createElement('style');
        st.id = STYLE_ID;
        st.textContent = `
[${FOOTER_ATTR}] {
    display: inline-flex;
    align-items: center;
    gap: 0;
    margin-inline-start: 6px;
    padding: 1px 7px;
    border-radius: 6px;
    font: 11px/1.6 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-variant-numeric: tabular-nums;
    color: var(--app-color-text-foreground-tertiary, var(--text-tertiary, #7a7a7a));
    background: var(--app-color-background-surface-secondary, var(--main-surface-secondary, rgba(128, 128, 128, 0.08)));
    border: 1px solid var(--app-color-border-light, var(--border-light, rgba(128, 128, 128, 0.14)));
    white-space: nowrap;
    user-select: text;
    cursor: default;
    vertical-align: middle;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
}
[${FOOTER_ATTR}] .cgpt-ts-model {
    color: var(--app-color-text-foreground-secondary, var(--text-secondary, #5d5d5d));
    font-weight: 500;
}
[${FOOTER_ATTR}] .cgpt-ts-sep {
    opacity: 0.45;
}
[${FOOTER_ATTR}] .cgpt-ts-est {
    opacity: 0.55;
    font-size: 9px;
    margin-left: 2px;
    vertical-align: 1px;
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
        const b = document.createElement('div');
        b.dataset.tokenSpeed = '';
        b.style.cssText =
            'position:fixed;top:60px;right:16px;z-index:2147479990;pointer-events:none;' +
            'font:11px/1.6 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;' +
            'font-variant-numeric:tabular-nums;' +
            'padding:2px 9px;border-radius:8px;white-space:nowrap;' +
            'color:var(--app-color-text-foreground-secondary,var(--text-secondary,#5d5d5d));' +
            'background:var(--app-color-background-elevated-primary,var(--main-surface-tertiary,#fff));' +
            'border:1px solid var(--app-color-border-light,var(--border-light,rgba(0,0,0,.08)));' +
            'box-shadow:var(--menu-box-shadow,0 4px 14px rgba(0,0,0,.08));' +
            'display:none;transition:opacity .3s;';
        document.documentElement.appendChild(b);
        return b;
    }

    function setBadge(text, isExact = !!enc) {
        if (!badge) badge = makeBadge();
        badge.textContent = text;
        if (isExact || !text) return;
        const tag = document.createElement('span');
        tag.style.cssText = 'opacity:.5;font-size:9px;margin-left:4px;vertical-align:1px';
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

        // Trigger one-time history metadata fetch when model is unknown on a persisted conv
        if (ctx.convId && !hist && !(live && (live.resolvedModel || live.modelSlug || live.reqModel))) {
            fetchConversationMeta(ctx.convId);
        }

        const reqModel = live?.reqModel || '';
        const resolvedModel = live?.resolvedModel || hist?.resolvedModel || '';
        const modelSlug = live?.modelSlug || hist?.modelSlug || '';
        const defaultModel = hist?.defaultModel ||
            (ctx.convId && convDefaultModel.get(ctx.convId)) || '';
        const thinkingEffort = live?.thinkingEffort || hist?.thinkingEffort || '';

        const modelLabel = formatModelLabel({ reqModel, resolvedModel, modelSlug, defaultModel });

        let tokens = null;
        let exact = !!enc;
        if (live && typeof live.tokens === 'number' && live.tokens > 0) {
            tokens = live.tokens;
            exact = !!live.exact;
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

        const tps = (live && typeof live.tps === 'number' && live.tps > 0) ? live.tps : null;
        const dur = (live && typeof live.dur === 'number' && live.dur > 0) ? live.dur : null;

        if (!modelLabel && tokens === null && tps === null && dur === null) return null;

        const segments = [];
        if (modelLabel) segments.push({ cls: 'cgpt-ts-model', text: modelLabel });
        if (tokens !== null) segments.push({ text: `${fmtTok(tokens)} tok`, est: !exact });
        if (tps !== null) segments.push({ text: `${fmtRate(tps)} tok/s` });
        if (dur !== null) segments.push({ text: fmtDur(dur) });

        // Tooltip with full breakdown
        const tips = [];
        if (reqModel) tips.push(`请求模型: ${reqModel}`);
        if (resolvedModel || modelSlug) tips.push(`实际模型: ${resolvedModel || modelSlug}`);
        else if (defaultModel) tips.push(`会话模型: ${defaultModel}`);
        if (thinkingEffort) tips.push(`思考强度: ${thinkingEffort}`);
        if (tokens !== null) tips.push(`回复 Token: ${fmtTok(tokens)} (${exact ? 'o200k 精确' : '估算'})`);
        if (tps !== null) tips.push(`生成速度: ${fmtRate(tps)} tok/s`);
        if (dur !== null) tips.push(`生成耗时: ${dur.toFixed(2)}s`);
        if (live?.ttft) tips.push(`首字延迟 (TTFT): ${live.ttft.toFixed(2)}s`);
        if (live?.totalDur) tips.push(`总耗时: ${live.totalDur.toFixed(2)}s`);
        if (tps === null && dur === null) {
            tips.push('历史回复未记录流式耗时与 TPS');
        }

        const sig = segments.map(s => `${s.cls || ''}:${s.text}:${s.est ? 1 : 0}`).join('|');
        return { segments, title: tips.join('\n'), sig };
    }

    function renderFooter(ctrl, view) {
        let el = ctrl.querySelector(`:scope > [${FOOTER_ATTR}]`);
        if (!el) {
            el = document.createElement('span');
            el.setAttribute(FOOTER_ATTR, '');
            ctrl.appendChild(el);
        }
        if (el.dataset.tsSig === view.sig && el.title === view.title) return;
        el.dataset.tsSig = view.sig;
        el.title = view.title;
        el.textContent = '';

        view.segments.forEach((seg, idx) => {
            if (idx > 0) {
                const sep = document.createElement('span');
                sep.className = 'cgpt-ts-sep';
                sep.textContent = '\u00a0·\u00a0';
                el.appendChild(sep);
            }
            const sp = document.createElement('span');
            if (seg.cls) sp.className = seg.cls;
            sp.textContent = seg.text;
            if (seg.est) {
                const est = document.createElement('span');
                est.className = 'cgpt-ts-est';
                est.textContent = 'est';
                sp.appendChild(est);
            }
            el.appendChild(sp);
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
        }

        if (!badge) return;
        badge.style.opacity = '.55';
        setBadge(avg
            ? `${fmtRate(avg)} tok/s · ${fmtTok(total)} tok · ${fmtDur(dur)}`
            : '');
        if (!avg) badge.style.display = 'none';
    }

    let lastFooterTick = 0;
    function sample(now) {
        const conv = convOf(location.pathname);
        if (conv !== curConv) {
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
                    badge.style.display = '';
                    badge.style.opacity = idle > IDLE_MS ? '.4' : '1';
                    const model = formatModelLabel({
                        reqModel: st.reqModel,
                        resolvedModel: ms.resolvedModel || st.resolvedModel,
                        modelSlug: ms.modelSlug || st.modelSlug,
                    });
                    const liveText = model
                        ? `${model} · ${fmtRate(ms.lastRate)} tok/s`
                        : `${fmtRate(ms.lastRate)} tok/s`;
                    setBadge(liveText);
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
            badge.style.display = '';
            badgeFor = el;
            badgeHideAt = 0;
            badge.style.opacity = idle > IDLE_MS ? '.4' : '1';
            setBadge(`${fmtRate(dst.lastRate)} tok/s`);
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
