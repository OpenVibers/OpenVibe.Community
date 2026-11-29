'use strict';
/**
 * Undo a comment's delete (the owner, 2026-11-12: "a short undo time period on deletion, and undo right on it", plan
 * §U.2; pastes have had it since 0038, ./pastes/undo.js is the model).
 *
 * The author's delete hides a comment everywhere at once (deleted_at; the API already shows a deleted comment with no
 * words, author or pictures) and keeps its words and pictures for UNDO_MS (purge_after); POST
 * /api/v1/comments/:id/restore brings it back until then. This sweep, once a minute, clears what passed its time the
 * way every other delete clears at once: the words go, the attachment rows go, and Community's own Media objects are
 * deleted.
 */
const UNDO_MS = 2 * 60 * 1000;

/** The text form of a time that ov_now() writes ('YYYY-MM-DD HH:MM:SS', UTC), so the two compare as text. */
const stamp = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);

async function purgeDue(db, { media = null, now = Date.now(), limit = 100, log = console } = {}) {
    const forumLinks = require('./forum-links');
    const rows = await db.prepare(`SELECT id FROM comments WHERE purge_after IS NOT NULL AND purge_after <= ? AND deleted_at IS NOT NULL
        ORDER BY purge_after LIMIT ?`).all(stamp(now), limit);
    let purged = 0;
    for (const r of rows) {
        const media_ids = [];
        const done = await db.tx(async () => {
            const n = (await db.prepare(`UPDATE comments SET message = '', purge_after = NULL, updated_at = ov_now()
                WHERE id = ? AND deleted_at IS NOT NULL AND purge_after IS NOT NULL`).run(r.id)).changes;
            if (!n) return false;
            for (const a of await db.prepare('SELECT media_id FROM comment_attachments WHERE comment_id = ?').all(r.id)) media_ids.push(a.media_id);
            await db.prepare('DELETE FROM comment_attachments WHERE comment_id = ?').run(r.id);
            const c = await db.prepare('SELECT * FROM comments WHERE id = ?').get(r.id);
            if (c && c.forum_post_id) await db.prepare('DELETE FROM attachments WHERE post_id = ?').run(c.forum_post_id);
            if (c) await forumLinks.updatePost(db, c);
            return true;
        });
        if (!done) continue;
        purged++;
        // Only Community's own Media objects are retired here (a composer attachment, att_…, is Media's to keep or not).
        for (const id of media_ids) {
            if (!/^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(id || '')) || !media || typeof media.deleteObject !== 'function') continue;
            try { await media.deleteObject(id); } catch (err) { log.warn('[Comments] picture cleanup after the undo window failed:', err.message); }
        }
    }
    // Forum replies their author deleted (0041): the words go once the window passes, as every other delete clears.
    const due = await db.prepare(`SELECT id FROM posts WHERE purge_after IS NOT NULL AND purge_after <= ? AND deleted_at IS NOT NULL
        ORDER BY purge_after LIMIT ?`).all(stamp(now), limit);
    for (const r of due) {
        const n = (await db.prepare(`UPDATE posts SET body_markdown = '', purge_after = NULL, updated_at = ov_now()
            WHERE id = ? AND deleted_at IS NOT NULL AND purge_after IS NOT NULL`).run(r.id)).changes;
        if (n) purged++;
    }
    return { purged };
}

function start({ db, media, intervalMs = 60_000, log = console } = {}) {
    let busy = false;
    const run = async () => {
        if (busy) return;
        busy = true;
        try { await purgeDue(db, { media, log }); } catch (err) { log.warn('[Comments] undo sweep failed:', err.message); } finally { busy = false; }
    };
    const timer = setInterval(run, Math.max(15_000, Number(intervalMs) || 60_000));
    if (timer.unref) timer.unref();
    return timer;
}

module.exports = { UNDO_MS, stamp, purgeDue, start };
