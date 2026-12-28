'use strict';
/**
 * Community's threads and pastes in OpenVibe.Search (roadmap WS-O task 10; Contracts 0.44.0
 * community.index_document.upserted|deleted): one document per public forum thread (a public, open
 * space and an open thread) and per public paste, published through Community's outbox (../events.js)
 * in a transaction with the push record, and a tombstone once it is deleted, made private, unlisted or
 * members-only, or burns after reading (an Around OpenVibe thread also once its feed item stops being
 * public). Search takes them through its '*.index_document.*' subscription.
 *
 *   scan()     every minute: the threads changed since the previous scan (threads.changed_at, stamped by the
 *              database when a thread, its posts, its space or its category change: migrations/0053), the
 *              Around OpenVibe threads Search holds (their item's audience lives in Network), and the
 *              pastes changed or deleted since the previous scan
 *   refresh()  hourly: every thread and every paste, read in id-ordered pages, and a tombstone for any sent
 *              thread or paste that no longer exists
 *
 * One pass runs at a time: a scan or refresh that finds one still running returns at once, and the next
 * scan's window starts where the last finished one ended, so nothing is skipped.
 *
 * A document is sent only when what Search should hold changed (search_doc_pushes keeps a hash and the
 * revision, which grows by one with every document or tombstone). NSFW pastes and crossposts are
 * indexed noindex, as their pages are or should be. Off while the outbox is off (EVENTS_URL unset).
 */
const crypto = require('crypto');
const config = require('../config');
const events = require('../events');
const { aroundThreadPublic } = require('../comments/forum-links');

const SCAN_MS = 60 * 1000;
const REFRESH_MS = 60 * 60 * 1000;
// A scan's window reaches back this far before the previous one ended, for a write whose statement time is earlier
// than its commit (or a database clock a little behind this one); re-reading it costs a hash compare.
const OVERLAP_MS = 2 * 60 * 1000;
const PAGE = 500;
// What pasteDocument, pasteDocId and canonicalSlug read, and no more: a locked paste's text is never loaded.
const PASTE_COLUMNS = `id, slug, public_id, type, title, CASE WHEN locked THEN NULL ELSE content END AS content, language, visibility,
    burn_after_read, deleted_at, locked, is_nsfw, ai_summary, ai_tags, views, likes, origin, created_at, updated_at`;
const SLUG_RE = /^[A-Za-z0-9_-]{1,80}$/;
// A Search document id starts with a letter or digit (search.index-document@1): a paste whose slug starts
// with '-' or '_' is indexed as paste_<row id> instead.
const DOC_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const pasteDocId = (p) => (DOC_ID_RE.test(String(p.slug || '')) ? p.slug : `paste_${p.id}`);

const iso = (v) => {
    if (!v) return null;
    const d = new Date(String(v).includes('T') ? v : `${String(v).replace(' ', 'T')}Z`);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
};
const clean = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
// Enough of Markdown gone for a summary: code fences, images, link targets, emphasis and heading marks.
const plain = (md) => String(md || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^[ \t]*(#{1,6}|>|[-*+]|\d+\.)[ \t]+/gm, '')
    .replace(/[*_~`]+/g, '');
const AUTHORSHIP = { ai: 'ai_generated', imported: 'imported', discord: 'imported' };
// A paste saved without a title is stored as 'Untitled' (pastes/store.js), and Search showed "Untitled" as a result's
// title (a YouTube-downloader search, 2026-10-17). Name it after the first sentence of its AI summary, or its first
// line, at most 90 characters; only a paste with neither stays Untitled.
function pasteTitle(p, shot) {
    const own = clean(p.title, 500);
    if (own && own !== 'Untitled') return own;
    const sentence = clean(p.ai_summary, 400).split(/(?<=[.!?])\s/)[0];
    const line = shot ? '' : clean(String(p.content || '').split('\n').map((l) => l.trim()).find(Boolean), 400);
    const pick = (sentence || line).replace(/[.!?]+$/, '');
    if (!pick) return shot ? 'Screenshot' : 'Untitled';
    return pick.length <= 90 ? pick : `${pick.slice(0, 89).replace(/\s+\S*$/, '')}…`;
}
const hashOf = (doc) => crypto.createHash('sha256').update(JSON.stringify(doc)).digest('hex').slice(0, 32);
const sqlTime = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);

function createSearchDocuments({ db, fetchImpl = globalThis.fetch, pageSize = PAGE }) {
    const stats = { sent: 0, tombstones: 0, unchanged: 0, busy: 0, lastError: null, lastScanAt: null };
    let lastScan = null;
    let busy = false;
    let timers = [];

    // search_doc_pushes is in migrations/0001_initial.sql.
    const enabled = () => !!events.status().enabled;

    /** The document for one thread, `{ deleted: true }` when Search must not hold it. */
    async function threadDocument(threadId) {
        const t = await db.prepare(`SELECT t.*, s.slug AS space_slug, s.name AS space_name, s.visibility AS space_visibility,
                                     s.members_only_owner AS space_members_only, c.slug AS category_slug
                              FROM threads t JOIN spaces s ON s.id = t.space_id LEFT JOIN categories c ON c.id = t.category_id
                              WHERE t.id = ?`).get(threadId);
        if (!t || t.deleted_at || t.space_visibility !== 'public' || t.space_members_only || t.members_only_owner
            || /^(live|pics):/.test(t.external_key || '')) return { deleted: true };
        // An Around OpenVibe thread is held only while Network still lists its feed item as public.
        if (!await aroundThreadPublic(t.space_slug, t.external_key, fetchImpl)) return { deleted: true };
        const posts = await db.prepare('SELECT body_markdown, is_opening FROM posts WHERE thread_id = ? AND deleted_at IS NULL ORDER BY is_opening DESC, id ASC').all(t.id);
        const opening = posts.find((p) => p.is_opening);
        const facets = { space: t.space_slug, kind: t.kind || 'discussion', replies: Number(t.reply_count) || 0, score: Number(t.score) || 0 };
        if (t.status) facets.status = String(t.status).slice(0, 200);
        if (t.category_slug) facets.category = t.category_slug;
        if (t.crosspost_of) facets.crosspost = true;
        const doc = {
            owner: 'community', type: 'thread', id: String(t.id), deleted: false, visibility: 'public',
            canonical_url: `${config.baseUrl}/forum/${encodeURIComponent(t.space_slug)}/${encodeURIComponent(t.slug)}`,
            title: clean(t.title, 500) || 'Thread',
            summary: clean(plain(opening && opening.body_markdown), 300) || `A thread in ${t.space_name} on OpenVibe.Community.`,
            body: posts.map((p) => clean(plain(p.body_markdown), 8000)).filter(Boolean).join('\n').slice(0, 40000),
            facets, authorship: AUTHORSHIP[t.origin] || 'human', publication_state: 'published',
            published_at: iso(t.created_at), updated_at: iso(t.last_activity_at || t.created_at),
            indexability: t.crosspost_of ? { decision: 'noindex', reasons: ['crosspost'] } : { decision: 'index' },
        };
        if (!doc.body) delete doc.body;
        if (!doc.updated_at) delete doc.updated_at;
        return doc;
    }

    /** The document for one paste (by row), `{ deleted: true }` when Search must not hold it. */
    function pasteDocument(p) {
        // A locked paste is never in Search: its text is not ours, and it can never be public (Locker design 2026-11-06).
        if (!p || p.deleted_at || p.locked || p.visibility !== 'public' || Number(p.burn_after_read)) return { deleted: true };
        let tags = [];
        try { tags = (JSON.parse(p.ai_tags || '[]') || []).filter((x) => typeof x === 'string').map((x) => x.slice(0, 200)).slice(0, 50); } catch { /* none */ }
        const shot = p.type === 'screenshot';
        const facets = { kind: shot ? 'screenshot' : 'paste', views: Number(p.views) || 0, likes: Number(p.likes) || 0 };
        if (!shot && p.language) facets.syntax = String(p.language).slice(0, 200);
        if (tags.length) facets.tags = tags;
        const doc = {
            owner: 'community', type: 'paste', id: pasteDocId(p), deleted: false, visibility: 'public',
            canonical_url: `${config.baseUrl}/p/${encodeURIComponent(require('../pastes/url').canonicalSlug(p))}`,
            title: pasteTitle(p, shot),
            summary: clean(p.ai_summary, 4000) || clean(shot ? '' : p.content, 300) || `A ${shot ? 'screenshot' : 'paste'} on OpenVibe.Community.`,
            body: shot ? clean(p.ai_summary, 8000) : String(p.content || '').slice(0, 40000),
            facets, authorship: AUTHORSHIP[p.origin] || 'human', publication_state: 'published',
            published_at: iso(p.created_at), updated_at: iso(p.updated_at || p.created_at),
            indexability: Number(p.is_nsfw) ? { decision: 'noindex', reasons: ['sensitive'] } : { decision: 'index' },
        };
        if (!doc.body) delete doc.body;
        return doc;
    }

    /** Send one document or tombstone when it changed. → 'sent' | 'tombstone' | 'unchanged' | 'skipped' */
    async function send(type, id, doc) {
        if (!enabled()) return 'skipped';
        const prev = await db.prepare('SELECT hash, revision, deleted FROM search_doc_pushes WHERE type = ? AND id = ?').get(type, id);
        if (doc.deleted && (!prev || prev.deleted)) { stats.unchanged++; return 'unchanged'; }   // never sent, or already gone
        const hash = doc.deleted ? 'deleted' : hashOf(doc);
        if (prev && prev.hash === hash) { stats.unchanged++; return 'unchanged'; }
        const revision = (prev ? prev.revision : 0) + 1;
        await db.tx(async () => {
            if (doc.deleted) await events.record('community.index_document.deleted', { type, id, revision }, { type, id, revision });
            else await events.record('community.index_document.upserted', { type, id, revision }, { ...doc, revision });
            await db.prepare(`INSERT INTO search_doc_pushes (type, id, hash, revision, deleted, pushed_at) VALUES (?, ?, ?, ?, ?, ov_now())
                        ON CONFLICT(type, id) DO UPDATE SET hash = excluded.hash, revision = excluded.revision, deleted = excluded.deleted, pushed_at = excluded.pushed_at`)
                .run(type, id, hash, revision, doc.deleted ? 1 : 0);
        });
        if (doc.deleted) { stats.tombstones++; return 'tombstone'; }
        stats.sent++;
        return 'sent';
    }

    const publishThread = async (threadId) => await send('thread', String(threadId), await threadDocument(threadId));
    async function publishPaste(row) {
        if (!row || !SLUG_RE.test(String(row.slug || ''))) return 'skipped';
        return await send('paste', pasteDocId(row), pasteDocument(row));
    }
    /** Drop a paste from Search now (its audience changed, or it was deleted): a tombstone, not the next scan. */
    async function removePaste(slug) {
        if (!enabled()) return 'off';
        return await send('paste', pasteDocId({ slug: String(slug) }), { deleted: true });
    }
    const guard = async (fn) => { try { await fn(); } catch (err) { stats.lastError = err.message; } };

    /** Run one pass at a time; a pass that finds another running returns null. */
    async function exclusive(fn) {
        if (busy) { stats.busy++; return null; }
        busy = true;
        try { return await fn(); } finally { busy = false; }
    }

    /** Every row of a table in id-ordered pages, `pageSize` at a time. */
    async function eachPage(sql, fn) {
        let last = 0;
        for (;;) {
            const rows = await db.prepare(`${sql} WHERE id > ? ORDER BY id LIMIT ${Number(pageSize)}`).all(last);
            for (const r of rows) await fn(r);
            if (rows.length < pageSize) return;
            last = rows[rows.length - 1].id;
        }
    }

    /**
     * Each document of `type` Search holds that the pass did not see: its row is read again now (it may have been
     * made after the pass went by it) and sent as it is, a tombstone when it is gone.
     */
    async function sweep(type, seen) {
        for (const r of await db.prepare('SELECT id FROM search_doc_pushes WHERE type = ? AND deleted = 0').all(type)) {
            if (seen.has(r.id)) continue;
            if (type === 'thread') { await guard(async () => await publishThread(r.id)); continue; }
            // An id Search could never accept (sent before paste_<id> existed): nothing to remove there.
            if (!DOC_ID_RE.test(r.id)) { await db.prepare("DELETE FROM search_doc_pushes WHERE type = 'paste' AND id = ?").run(r.id); continue; }
            await guard(async () => {
                const byId = /^paste_(\d+)$/.exec(r.id);
                const row = await db.prepare(`SELECT ${PASTE_COLUMNS} FROM pastes WHERE ${byId ? 'id' : 'slug'} = ?`).get(byId ? Number(byId[1]) : r.id);
                if (row && pasteDocId(row) === r.id && SLUG_RE.test(String(row.slug || ''))) await publishPaste(row);
                else await send('paste', r.id, { deleted: true });
            });
        }
    }

    async function scan({ now = Date.now() } = {}) {
        if (!enabled()) return 0;
        return await exclusive(async () => {
            const from = sqlTime(lastScan === null ? now - 10 * 60 * 1000 : Math.min(lastScan, now) - OVERLAP_MS);
            // Up to the end of this second: a row stamped later in it is read again by the next scan's reach back.
            const to = sqlTime(now + 1000);
            const threads = await db.prepare(`SELECT id FROM threads WHERE changed_at >= @from AND changed_at < @to
                UNION SELECT t.id FROM threads t JOIN spaces s ON s.id = t.space_id
                    JOIN search_doc_pushes d ON d.type = 'thread' AND d.id = CAST(t.id AS text) AND d.deleted = 0
                    WHERE s.slug = 'around'`).all({ from, to });
            for (const t of threads) await guard(async () => await publishThread(t.id));
            const pastes = await db.prepare(`SELECT ${PASTE_COLUMNS} FROM pastes WHERE (updated_at >= @from AND updated_at < @to) OR (deleted_at >= @from AND deleted_at < @to) OR (created_at >= @from AND created_at < @to)`).all({ from, to });
            for (const p of pastes) await guard(async () => await publishPaste(p));
            lastScan = now;
            stats.lastScanAt = new Date(now).toISOString();
            return threads.length + pastes.length;
        });
    }

    async function refresh() {
        if (!enabled()) return 0;
        return await exclusive(async () => {
            let n = 0;
            const threads = new Set();
            await eachPage('SELECT id FROM threads', async (t) => { n++; threads.add(String(t.id)); await guard(async () => await publishThread(t.id)); });
            await sweep('thread', threads);
            const pastes = new Set();
            await eachPage(`SELECT ${PASTE_COLUMNS} FROM pastes`, async (p) => { n++; pastes.add(pasteDocId(p)); await guard(async () => await publishPaste(p)); });
            await sweep('paste', pastes);
            return n;
        });
    }

    function start() {
        if (timers.length || !enabled() || process.env.COMMUNITY_SEARCH_DOCUMENTS === 'off') return false;
        const every = (ms, fn, first) => {
            const t0 = setTimeout(async () => await guard(fn), first); if (t0.unref) t0.unref();
            const t = setInterval(async () => await guard(fn), ms); if (t.unref) t.unref();
            timers.push(t0, t);
        };
        every(SCAN_MS, async () => await scan(), 45 * 1000);
        every(REFRESH_MS, async () => await refresh(), 2 * 60 * 1000);
        return true;
    }
    function stop() { for (const t of timers) { clearTimeout(t); clearInterval(t); } timers = []; }

    return { threadDocument, pasteDocument, publishThread, publishPaste, removePaste, scan, refresh, start, stop, stats: () => ({ ...stats }) };
}

module.exports = { createSearchDocuments };
