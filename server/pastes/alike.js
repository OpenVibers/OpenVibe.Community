'use strict';

/**
 * Pastes that are nearly the same (12-28: nine to eleven of the newest twelve on /pastes were one invite-code advert
 * posted again and again). Nothing is deleted, hidden or ranked down: a list shows such a run as ONE card, the newest,
 * with "N more like this" that opens the rest in place. Every paste keeps its page, search entry, feed entry and count.
 *
 * keyOf: a 64-bit simhash over word pairs, kept at save (pastes.alike_key; '' = too short or not a text paste).
 * Numbers, codes (a digit or a mixed case inside a word, a long all-capitals run), links and email addresses are left
 * out, so the same advert with a new code is the same text. Chinese and Japanese have no spaces: each of their
 * characters is a word. No AI call.
 *
 * groups: in one page of a list, public pastes of the last 7 days by signed-out people (one pool) or by one person
 * whose keys are within MAX_DISTANCE bits; a group counts from MIN_GROUP alike on, so two people posting the same short
 * line are never folded (and MIN_WORDS keeps short lines out entirely). OpenVibe.AI's moment pastes from streams
 * (origin 'ai', no owner) are never grouped: each stands as its own card.
 * fold: a list with each group as its newest card, never the viewer's own pastes, unless `open` names it or `every`.
 */
const crypto = require('crypto');

const MIN_WORDS = 12;
const MIN_GROUP = 3;
const MAX_DISTANCE = 6;
const WINDOW_MS = 7 * 86400_000;
const MAX_WORDS = 4000;

// Each starts only where its run of characters starts (the lookbehind): a match tried from every place inside one long
// run took time in the square of its length (512 KB without a space, a signed-out paste, held the server for minutes).
const LINK = /(?<![\p{L}\p{N}+.-])(?:[a-z][a-z0-9+.-]*:\/\/|www\.|mailto:)\S+/giu;
const EMAIL = /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;
const CJK = /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])/gu;

function words(text) {
    const s = String(text || '').normalize('NFKC').replace(LINK, ' ').replace(EMAIL, ' ').replace(CJK, ' $1 ');
    const out = [];
    for (const [w] of s.matchAll(/[\p{L}\p{M}\p{N}_]+/gu)) {
        if (/[\p{N}_]/u.test(w) || /\p{Ll}\p{Lu}/u.test(w) || /^\p{Lu}{6,}$/u.test(w)) continue;
        out.push(w.toLowerCase());
        if (out.length >= MAX_WORDS) break;
    }
    return out;
}

/** The paste's key: 16 hex characters, or '' (too short, locked, or not a text paste). */
function keyOf(p) {
    if (!p || (p.type && p.type !== 'paste') || p.locked) return '';
    const w = words(`${p.title || ''}\n${p.content || ''}`);
    if (w.length < MIN_WORDS) return '';
    const v = new Array(64).fill(0);
    for (let i = 0; i + 1 < w.length; i++) {
        const h = crypto.createHash('md5').update(`${w[i]} ${w[i + 1]}`).digest();
        for (let b = 0; b < 64; b++) v[b] += (h[b >> 3] >> (b & 7)) & 1 ? 1 : -1;
    }
    const bytes = Buffer.alloc(8);
    for (let b = 0; b < 64; b++) if (v[b] > 0) bytes[b >> 3] |= 1 << (b & 7);
    return bytes.toString('hex');
}

function distance(a, b) {
    let d = 0;
    for (let i = 0; i < 16; i += 8) {
        let x = (parseInt(a.slice(i, i + 8), 16) ^ parseInt(b.slice(i, i + 8), 16)) >>> 0;
        while (x) { x &= x - 1; d++; }
    }
    return d;
}

function timeOf(v) {
    const s = String(v || '');
    const t = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s.replace(' ', 'T')}Z`);
    return Number.isFinite(t) ? t : 0;
}
const isAnonymous = (owner) => !owner || String(owner).startsWith('gst_');

/**
 * Stored rows of one page → Map(row.id → { count, key }): count is how many more are alike beside the newest, the
 * same on every member; key names the group (the same for every place that folds it).
 */
function groups(rows, { now = Date.now() } = {}) {
    const open = [];
    for (const r of rows || []) {
        const k = r && r.alike_key;
        if (!k || !/^[0-9a-f]{16}$/.test(k) || r.origin === 'ai' || r.visibility !== 'public' || Number(r.burn_after_read) || r.locked || Number(r.pinned)) continue;
        if (now - timeOf(r.created_at) > WINDOW_MS) continue;
        const who = isAnonymous(r.owner_subject) ? 'anon' : String(r.owner_subject);
        let g = open.find((x) => x.who === who && distance(x.first, k) <= MAX_DISTANCE);
        if (!g) open.push(g = { who, first: k, ids: [] });
        g.ids.push(r.id);
    }
    const out = new Map();
    for (const g of open) {
        if (g.ids.length < MIN_GROUP) continue;
        const key = crypto.createHash('sha256').update(`${g.who}:${g.first}`).digest('hex').slice(0, 16);
        for (const id of g.ids) out.set(id, { count: g.ids.length - 1, key });
    }
    return out;
}

/**
 * Shaped pastes (with `alike`) in time order → the list to show. The newest of a group carries alike_more (how many more)
 * and alike_open; the rest leave the list unless their group is open (then alike_in). The viewer's own pastes always stand alone.
 */
function fold(rows, { viewerSubject = null, open = '', every = false } = {}) {
    if (every) return rows;
    const members = new Map();
    for (const p of rows) {
        if (!p.alike || !p.alike.key || p.origin === 'ai' || (viewerSubject && p.owner_subject === viewerSubject)) continue;
        if (!members.has(p.alike.key)) members.set(p.alike.key, []);
        members.get(p.alike.key).push(p);
    }
    const out = [];
    for (const p of rows) {
        const m = p.alike && members.get(p.alike.key);
        if (!m || m.length < MIN_GROUP || !m.includes(p)) out.push(p);
        else if (m[0] === p) out.push({ ...p, alike_more: m.length - 1, alike_open: open === p.alike.key });
        else if (open === p.alike.key) out.push({ ...p, alike_in: true });   // shown only because its group is open
    }
    return out;
}

/**
 * A folded list → its first `n` cards, the open group's members (all of them, from the whole list) in their places.
 * The rail's cap counts the cards it would show closed; opening a group adds its members, wherever they sit in the
 * window (one advert at the 1st, 31st and 41st place opens all three, in time order), and never pushes another card out.
 */
function firstCards(folded, n) {
    const opened = (p) => !!p.alike_in;
    const head = folded.filter((p) => !opened(p)).slice(0, n);
    const showGroup = head.some((p) => p.alike_open);
    const keep = new Set(head);
    return folded.filter((p) => keep.has(p) || (showGroup && opened(p)));
}

/** The "show every paste" switch: ?every=1|0 sets it (remembered a year), else the cookie. */
const EVERY_COOKIE = 'ov_pastes_every';
function every(req, res, { secure = true } = {}) {
    const q = req.query && req.query.every;
    if (q === '1') { res.cookie(EVERY_COOKIE, '1', { maxAge: 365 * 86400_000, httpOnly: true, sameSite: 'lax', secure, path: '/' }); return true; }
    if (q === '0') { res.clearCookie(EVERY_COOKIE, { path: '/' }); return false; }
    return !!(req.cookies && req.cookies[EVERY_COOKIE] === '1');
}
const openOf = (q) => (/^[0-9a-f]{16}$/.test(String((q && q.open) || '')) ? q.open : '');

// The keys of older pastes, a page at a time (newest first: the last 7 days are what lists fold).
async function backfillBatch(db, limit = 200) {
    const rows = await db.prepare(`SELECT id, type, locked, title, content FROM pastes WHERE alike_key IS NULL
        ORDER BY created_at DESC, id DESC LIMIT ?`).all(Math.max(1, Math.min(1000, Number(limit) || 200)));
    for (const r of rows) await db.prepare('UPDATE pastes SET alike_key = ? WHERE id = ? AND alike_key IS NULL').run(keyOf(r), r.id);
    return rows.length;
}
function start(db, { intervalMs = 20_000, log = console } = {}) {
    let busy = false;
    const run = async () => {
        if (busy) return;
        busy = true;
        try { await backfillBatch(db); } catch (err) { log.warn('[Pastes] alike backfill failed:', err.message); } finally { busy = false; }
    };
    const timer = setInterval(run, Math.max(5_000, intervalMs));
    if (timer.unref) timer.unref();
    setTimeout(run, 1500).unref?.();
    return timer;
}

module.exports = { keyOf, words, distance, groups, fold, firstCards, every, openOf, backfillBatch, start, MIN_WORDS, MIN_GROUP, EVERY_COOKIE };
