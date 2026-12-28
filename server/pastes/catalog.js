'use strict';

/**
 * Catalog — the site's view over recent PUBLIC pastes.
 *
 * The store knows newest/oldest, a text search and a per-user filter; it does not sort by views or
 * filter by language. This keeps the latest window of public pastes in memory for a short while
 * and answers trending, related, language counts and the views/language browse modes from it.
 * Everything here is read anonymously, so nothing unlisted or private can ever appear on a shared page.
 *
 * The window is kept only LOCAL_TTL_MS — long enough that one page's latest/trending/languages
 * share a single query.
 *
 * Text pastes and images (screenshots) each have their own window too (recentOf): a run of screenshots
 * filled the shared latest 200, and "most viewed", the language list and related pastes then showed no
 * text paste at all ("0 pastes in the latest 200" beside 59 on the newest page).
 */
const source = require('./source');
const alike = require('./alike');
const crypto = require('crypto');

const WINDOW = 200;             // page cap for one window query
const LOCAL_TTL_MS = 2000;
const PER_PAGE = 24;

// One cached window per (type, from): type 'paste' | 'screenshot' | null (both), from 'people' | 'streams' | 'all'.
const _windows = new Map();     // key → { at, promise, pastes }
// Where a paste comes from: people (written or imported by someone) or streams (OpenVibe.AI's moment pastes from Live).
const FROM = { people: 'people', streams: 'ai', all: undefined };

function _textOnlyPublic(rows) {
    return (rows || []).filter((p) => p && p.slug && (p.visibility === 'public' || p.visibility == null));
}
// A profile picture is a public paste when its owner leaves "public" on (Live's avatar upload), but it is not
// something they shared: the home's latest and most viewed leave them out (three of the four latest were avatars,
// 2026-10-24). The paste lists and the person's own page still show them.
function _metaKind(p) {
    const m = p && p.metadata;
    if (!m) return null;
    try { return (typeof m === 'string' ? JSON.parse(m) : m).kind || null; } catch { return null; }
}
const _shared = (rows) => rows.filter((p) => _metaKind(p) !== 'avatar');
// The home's latest and most viewed are the site's front page, read by everyone who arrives: a paste whose title
// carries a slur, strong profanity or a hate topic is left off them (openvibe-sdk/front-page; an anonymous screenshot
// titled with a slur sat in "Most viewed" on 2026-10-24) and the next one shown. The paste keeps its own page.
const { frontPageOk } = require('openvibe-sdk/front-page');
const _front = (rows) => _shared(rows).filter((p) => !String(p.title || '').trim() || frontPageOk(p.title));   // untitled: nothing to judge

/** The latest public pastes of one type and origin (cached). Never throws: an unavailable store yields the stale list or []. */
async function windowOf({ type = null, from = 'all' } = {}) {
    const key = `${type || 'any'}:${from}`;
    const now = Date.now();
    const cur = _windows.get(key) || { at: 0, promise: null, pastes: [] };
    if (cur.promise) return cur.promise;
    if (now - cur.at < LOCAL_TTL_MS) return cur.pastes;
    const query = { limit: WINDOW, offset: 0, ...(type ? { type } : {}), ...(FROM[from] ? { origin: FROM[from] } : {}) };
    cur.promise = source.listPastes(query)
        .then((out) => { _windows.set(key, { at: Date.now(), promise: null, pastes: _textOnlyPublic(out && out.pastes) }); return _windows.get(key).pastes; })
        .catch((err) => { console.warn(`[Catalog] recent pastes (${key}) unavailable:`, err.message); _windows.set(key, { at: Date.now() - LOCAL_TTL_MS + 5000, promise: null, pastes: cur.pastes }); return cur.pastes; });
    _windows.set(key, cur);
    return cur.promise;
}

/** The latest public pastes, every type and origin (cached). Never throws. */
const recent = () => windowOf();
/** The latest public pastes of one type, 'paste' (text) or 'screenshot' (cached like recent()). Never throws. */
const recentOf = (type) => windowOf({ type });

function byViews(a, b) { return (b.views || 0) - (a.views || 0) || (b.likes || 0) - (a.likes || 0) || String(b.created_at).localeCompare(String(a.created_at)); }
function byNewest(a, b) { return String(b.created_at || '').localeCompare(String(a.created_at || '')); }
function contentKey(p) {
    if (p.content_hash && /^[a-f0-9]{64}$/i.test(p.content_hash)) return `content:${p.content_hash.toLowerCase()}`;
    if (p.type === 'screenshot') {
        const ref = String(p.media_ref || p.screenshot_url || '');
        const id = /med_[0-9A-HJKMNP-TV-Z]{26}/.exec(ref);
        return id ? `image:${id[0]}` : null;
    }
    return `text:${crypto.createHash('sha256').update(String(p.content || ''), 'utf8').digest('hex')}`;
}
function consecutiveUnique(rows) {
    const out = [];
    for (const p of rows) {
        const owner = p.owner_subject || p.user_id || p.username;
        const hash = contentKey(p);
        const key = owner && hash ? `${owner}:${hash}` : null;
        const previous = out[out.length - 1];
        if (key && previous && previous._dedupeKey === key) { previous.more_like_it = (previous.more_like_it || 0) + 1; continue; }
        out.push({ ...p, ...(key ? { _dedupeKey: key } : {}) });
    }
    return out.map(({ _dedupeKey, ...p }) => p);
}

const fromOf = (v) => (Object.prototype.hasOwnProperty.call(FROM, v) ? v : 'all');
async function latest(n = 12, { from = 'all' } = {}) { return consecutiveUnique(_front(await windowOf({ from: fromOf(from) })).sort(byNewest)).slice(0, n); }
async function trending(n = 8, { from = 'all' } = {}) { return _front(await windowOf({ from: fromOf(from) })).sort(byViews).slice(0, n); }

/** Pastes in the same language first, then the newest, never the paste itself. */
async function related(paste, n = 6) {
    const rows = (await recentOf(paste.type === 'screenshot' ? 'screenshot' : 'paste')).filter((p) => p.slug !== paste.slug);
    const lang = paste.language && paste.language !== 'text' ? paste.language : null;
    const same = lang ? rows.filter((p) => p.language === lang) : [];
    const rest = rows.filter((p) => !same.includes(p));
    return same.concat(rest).slice(0, n);
}

/** [{ language, count }] over the recent window, most common first. */
async function languages() {
    const counts = new Map();
    const [text, images] = await Promise.all([recentOf('paste'), recentOf('screenshot')]);
    for (const p of [...text, ...images]) {
        const l = p.type === 'screenshot' ? 'image' : (p.language || 'text');
        counts.set(l, (counts.get(l) || 0) + 1);
    }
    return [...counts.entries()].map(([language, count]) => ({ language, count })).sort((a, b) => b.count - a.count || a.language.localeCompare(b.language));
}

// What to list when the address names no type: text pastes (people's default), images for the language "image", and all
// of them from streams (the moment pastes from streams are screenshots with a caption). A link drops `type` only where it
// is this default (render/pages.js pagerHref; community.js mirrors it), so an explicit "Pastes" from streams stays one.
function defaultType(from, lang) {
    return lang === 'image' ? 'images' : from === 'streams' ? 'all' : 'pastes';
}
function normalizeBrowseQuery(query = {}) {
    const q = String(query.q || '').trim().slice(0, 120);
    const sort = query.sort === 'views' ? 'views' : 'new';
    const lang = String(query.lang || '').trim().toLowerCase().replace(/[^a-z0-9+#.-]/g, '').slice(0, 32);
    const page = Math.max(1, Math.min(parseInt(query.page, 10) || 1, 500));
    // Whose: people's pastes (the default), the moment pastes from streams, or both.
    const from = ['people', 'streams', 'all'].includes(query.from) ? query.from : 'people';
    const type = ['all', 'pastes', 'images'].includes(query.type) ? query.type : defaultType(from, lang);
    return { q, sort, lang: type === 'images' && lang === 'image' ? '' : lang, page, type, from };
}
const _ofType = (type) => (p) => (type === 'all' ? true : type === 'images' ? p.type === 'screenshot' : p.type !== 'screenshot');

/**
 * Browse: { q, sort: 'new'|'views', lang, page } → { pastes, total, page, pages, perPage, ... }.
 * Newest with no language filter pages straight through the store (its total is exact); the views
 * sort and the language filter are answered from the recent window.
 */
async function browse(query = {}, ctx = {}, view = {}) {
    const asked = normalizeBrowseQuery(query);
    const { q, sort, lang, type, from } = asked;
    let { page } = asked;
    const origin = FROM[from] ? { origin: FROM[from] } : {};
    let offset = (page - 1) * PER_PAGE;
    let pastes, total, windowed = false, foldable = false, hidden = 0;

    // The window never throws (an unavailable store yields the stale list or []): an empty one is asked of the store
    // itself below, so a store that fails answers an error page, as it did before, never "0 pastes".
    const head = sort === 'new' && !lang && type === 'pastes' && !q && from !== 'streams' && view.fold ? await windowOf({ type: 'paste', from }) : [];
    if (head.length) {
        // The newest, folded (./alike.js), a page of cards at a time: a group is formed over the latest WINDOW (its newest
        // card stands where that paste is, the rest stay behind it on every page), and each page still holds PER_PAGE
        // cards. Past the window the store's own pages follow, never folded, so no paste shows twice or goes missing.
        const folded = alike.fold(head, view);
        const cards = folded.filter((p) => !p.alike_in).length;
        // ?open=<key> with no page named (the link the feed builds from GET /api/v1/activity's alike mark) lands on the page
        // where that group's newest card stands: on page 1 a group whose head is the 31st card would open nothing. A page
        // named in the address is the page given (the list's own "N more like this" links carry theirs).
        if (view.open && (query.page == null || query.page === '')) {
            const at = folded.filter((p) => !p.alike_in).findIndex((p) => p.alike_open);
            if (at >= 0) { page = Math.floor(at / PER_PAGE) + 1; offset = (page - 1) * PER_PAGE; }
        }
        hidden = head.length - cards;
        pastes = alike.firstCards(folded, PER_PAGE, offset);
        total = head.length;
        const shown = pastes.filter((p) => !p.alike_in).length;
        if (head.length >= WINDOW) {
            // The store's pages after the window are read FROM THE WINDOW'S LAST PASTE ON (list order, `before`), never by
            // a place counted from the top: the window is up to LOCAL_TTL_MS old, and a paste saved since (the API create
            // does not reset it) would push the live place by one and show the window's last paste again on page 9.
            const last = head[head.length - 1];
            const out = await source.listPastes({
                limit: Math.max(1, PER_PAGE - shown), offset: Math.max(0, offset - cards), type: 'paste', ...origin,
                before: `${last.pinned ? 1 : 0}:${last.id}:${last.created_at}`,
            }, ctx);
            total = head.length + (Number(out && out.total) || 0);
            if (shown < PER_PAGE) pastes = pastes.concat(_textOnlyPublic(out && out.pastes).map(({ alike: _, ...p }) => p));
        }
        foldable = true;
    } else if (sort === 'new' && !lang && type === 'pastes') {
        const out = await source.listPastes({ limit: PER_PAGE, offset, search: q || undefined, type: 'paste', ...origin }, ctx);
        pastes = _textOnlyPublic(out && out.pastes);
        total = Number(out && out.total) || pastes.length;
        // Not folded: a search, the streams lens (each moment paste from a stream is its own card), or "Show every paste"
        // (foldable: the page offers to stack them again).
        foldable = !q && from !== 'streams';
    } else {
        let rows;
        if (q) {
            const out = await source.listPastes({ limit: WINDOW, offset: 0, search: q, type: 'paste', ...origin }, ctx);
            rows = _textOnlyPublic(out && out.pastes);
        } else if (type === 'all') {
            const [text, images] = await Promise.all([windowOf({ type: 'paste', from }), windowOf({ type: 'screenshot', from })]);
            rows = [...text, ...images];
        } else {
            rows = await windowOf({ type: type === 'images' ? 'screenshot' : 'paste', from });
        }
        rows = rows.filter(_ofType(type));
        if (lang) rows = rows.filter((p) => (p.language || 'text') === lang);
        rows = rows.slice().sort(sort === 'views' ? byViews : byNewest);
        total = rows.length;
        pastes = rows.slice(offset, offset + PER_PAGE);
        windowed = true;
    }
    const pages = Math.max(1, Math.ceil((total - hidden) / PER_PAGE));
    return { pastes, total, page, pages, perPage: PER_PAGE, q, sort, lang, type, from, windowed, windowSize: WINDOW, foldable, folded: hidden > 0 };
}

/** For tests and a hot reload after a write. */
function reset() { _windows.clear(); }

module.exports = { recent, recentOf, latest, trending, related, languages, browse, normalizeBrowseQuery, defaultType, reset, PER_PAGE, WINDOW };
