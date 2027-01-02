'use strict';

/**
 * Comment store — pure SQL over comment_threads / comments (server/db.js). No HTTP, identity or
 * policy: service.js decides who may do what. Votes live in server/votes.js.
 *
 * A thread belongs to one foreign entity (EntityRef service/type/id) and is created on first
 * resolve. Comments nest one level: a reply's parent is always a top-level comment. Deletes are
 * soft (message scrubbed); a deleted top-level comment that still has replies stays as a
 * tombstone so the replies keep their context.
 */
const { newThreadAccessId } = require('../db');
const forumLinks = require('./forum-links');

async function getThread(db, id) {
    return await db.prepare('SELECT * FROM comment_threads WHERE id = ?').get(id) || null;
}

/** A thread by the unguessable handle browsers use (server/db.js: access_id). */
async function getThreadByAccessId(db, accessId) {
    return await db.prepare('SELECT * FROM comment_threads WHERE access_id = ?').get(String(accessId)) || null;
}

async function getThreadByRef(db, ref) {
    return await db.prepare('SELECT * FROM comment_threads WHERE ref_service = ? AND ref_type = ? AND ref_id = ?')
        .get(ref.service, ref.type, String(ref.id)) || null;
}

/** Many threads by their stored ref, in one query (12-16: a feed page reads all its likes at once). */
async function threadsByRefs(db, refs) {
    if (!refs || !refs.length) return [];
    const where = refs.map(() => '(ref_service = ? AND ref_type = ? AND ref_id = ?)').join(' OR ');
    const params = [];
    for (const ref of refs) params.push(ref.service, ref.type, String(ref.id));
    return await db.prepare(`SELECT * FROM comment_threads WHERE ${where}`).all(...params);
}

/** One section's counts and one person's value on many threads, in one query. → Map threadId → { up, down, mine } */
async function sectionReactionCountsByThreads(db, threadIds, sectionId, subject) {
    const ids = [...new Set((threadIds || []).map(Number).filter(Number.isSafeInteger))];
    if (!ids.length) return new Map();
    const rows = await db.prepare(`SELECT thread_id,
                                       COUNT(*) FILTER (WHERE value = 1) AS up,
                                       COUNT(*) FILTER (WHERE value = -1) AS down,
                                       MAX(CASE WHEN subject_id = ? THEN value END) AS mine
                                FROM thread_section_reactions
                                WHERE section_id = ? AND thread_id IN (${ids.map(() => '?').join(',')})
                                GROUP BY thread_id`).all(String(subject || ''), sectionId, ...ids);
    const out = new Map();
    for (const r of rows) out.set(Number(r.thread_id), { up: Number(r.up) || 0, down: Number(r.down) || 0, mine: Number(r.mine) || 0 });
    return out;
}

/**
 * The thread of a Community post that is also a paste (plan §AB.36): the post and the paste it made are
 * one conversation, so the post's own ref finds the paste's thread. Null when the post has no public paste.
 */
async function aliasThreadForRef(db, ref) {
    if (!ref || ref.service !== 'community' || ref.type !== 'post' || !/^\d{1,15}$/.test(String(ref.id))) return null;
    const slug = await db.prepare(`SELECT p.slug FROM post_pastes pp JOIN pastes p ON p.id = pp.paste_id
        WHERE pp.post_id = ? AND p.deleted_at IS NULL AND p.visibility = 'public' AND p.burn_after_read = 0`).get(Number(ref.id));
    if (!slug) return null;
    return await getThreadByRef(db, { service: 'community', type: 'paste', id: slug.slug });
}

/** The thread of a ref: its own, or the one it shares with the paste it became (aliasThreadForRef). */
async function threadForRef(db, ref) {
    return await getThreadByRef(db, ref) || await aliasThreadForRef(db, ref);
}

/**
 * Get-or-create the thread of an entity. Idempotent and race-safe: the UNIQUE(service, type, id)
 * constraint decides, INSERT … ON CONFLICT DO NOTHING never fails, and the row is read back.
 * A label (from a service) refreshes the cached one. → { thread, created }
 */
async function resolveThread(db, ref, { label = null, createdBy = null } = {}) {
    return await db.tx(async () => {
        const info = await db.prepare(`INSERT INTO comment_threads (ref_service, ref_type, ref_id, ref_label, created_by, access_id) VALUES (?, ?, ?, ?, ?, ?)
                                 ON CONFLICT(ref_service, ref_type, ref_id) DO NOTHING RETURNING id`)
            .run(ref.service, ref.type, String(ref.id), label, createdBy, newThreadAccessId());
        if (!info.changes && label) {
            await db.prepare('UPDATE comment_threads SET ref_label = ?, updated_at = ov_now() WHERE ref_service = ? AND ref_type = ? AND ref_id = ? AND COALESCE(ref_label, \'\') <> ?')
                .run(label, ref.service, ref.type, String(ref.id), label);
        }
        return { thread: await getThreadByRef(db, ref), created: info.changes > 0 };
    });
}

async function setThreadVisibility(db, id, visibility) {
    await db.prepare('UPDATE comment_threads SET visibility = ?, updated_at = ov_now() WHERE id = ?').run(visibility, id);
    return await getThread(db, id);
}

async function getComment(db, id) {
    const row = await db.prepare('SELECT * FROM comments WHERE id = ?').get(id) || null;
    if (row) row.attachments = await listAttachments(db, [row.id]).then((m) => m.get(row.id) || []);
    return row;
}

async function replyTargets(db, ids) {
    const unique = [...new Set((ids || []).map(Number).filter(Number.isSafeInteger))];
    if (!unique.length) return new Map();
    const rows = await db.prepare(`SELECT id, author_subject, anon_name, origin, deleted_at FROM comments WHERE id IN (${unique.map(() => '?').join(',')})`).all(...unique);
    return new Map(rows.map((row) => [row.id, row]));
}

/** References staged by the owning service, grouped by comment id. */
async function listAttachments(db, commentIds) {
    const out = new Map();
    const ids = [...new Set((commentIds || []).map(Number).filter(Number.isSafeInteger))];
    for (const id of ids) out.set(id, []);
    if (!ids.length) return out;
    const rows = await db.prepare(`SELECT * FROM comment_attachments WHERE comment_id IN (${ids.map(() => '?').join(',')}) ORDER BY comment_id, created_at, media_id`).all(...ids);
    for (const row of rows) if (out.has(row.comment_id)) out.get(row.comment_id).push(row);
    return out;
}

async function createAttachment(db, row) {
    await db.prepare(`INSERT INTO comment_attachments (media_id, ref_service, ref_type, ref_id, owner_subject, filename, mime, size_bytes, visibility,
                      kind, url, poster, playback_url, playback_mime, playback_ready, duration_s, width, height)
                      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(row.media_id, row.ref_service, row.ref_type, row.ref_id, row.owner_subject, row.filename, row.mime, row.size_bytes, row.visibility,
            row.kind || null, row.url || null, row.poster || null, row.playback_url || null, row.playback_mime || null,
            row.playback_ready ? 1 : 0, row.duration_s != null ? Number(row.duration_s) : null,
            row.width != null ? Number(row.width) : null, row.height != null ? Number(row.height) : null);
    return await db.prepare('SELECT * FROM comment_attachments WHERE media_id = ?').get(row.media_id);
}

async function stagedAttachments(db, ids, subject, ref) {
    if (!ids.length) return [];
    const rows = await db.prepare(`SELECT * FROM comment_attachments WHERE media_id IN (${ids.map(() => '?').join(',')})
        AND comment_id IS NULL AND owner_subject = ? AND ref_service = ? AND ref_type = ? AND ref_id = ?`).all(...ids, subject, ref.service, ref.type, String(ref.id));
    return rows.length === ids.length ? rows : null;
}

/**
 * Is the thread's item known to be public? Only Community's own can be checked: a public paste that is
 * not deleted, does not burn and is not 18+ (it has no public discussion: comments/forum-links.js), or a live post in a public space outside members-only. Anything else (a
 * Live VOD or clip may be private; only Live knows) is not, so its comment events stay internal.
 */
async function refIsPublic(db, t) {
    if (!t || t.ref_service !== 'community') return false;
    if (t.ref_type === 'paste') {
        return !!await db.prepare("SELECT 1 FROM pastes WHERE slug = ? AND deleted_at IS NULL AND visibility = 'public' AND burn_after_read = 0 AND is_nsfw = 0").get(String(t.ref_id));
    }
    if (t.ref_type === 'post' && /^\d{1,15}$/.test(String(t.ref_id))) {
        return !!await db.prepare(`SELECT 1 FROM posts p JOIN threads th ON th.id = p.thread_id JOIN spaces s ON s.id = th.space_id
                             WHERE p.id = ? AND p.deleted_at IS NULL AND th.deleted_at IS NULL AND s.visibility = 'public'
                               AND s.members_only_owner IS NULL AND th.members_only_owner IS NULL`).get(Number(t.ref_id));
    }
    return false;
}

/**
 * Insert a comment and keep the thread's and parent's counters in step. `ref_public` is the caller's fresh word that the
 * thread's item is public (comments/service.js add asks forumLinks.postItemPublic for a forum post): a comment on a
 * forum post is announced publicly only when the caller said so, as the post follows an item only the caller can ask
 * about; for other threads only an explicit `false` withholds it.
 */
async function insertComment(db, { thread_id, parent_id = null, reply_to_id = null, author_subject = null, anon_name = null, origin = 'user', message, attachment_ids = [], forum_item = null, ref_public = null, via_name = null, via_by = null }) {
    return await db.tx(async () => {
        const thread = await getThread(db, thread_id);
        const staged = await stagedAttachments(db, attachment_ids, author_subject, thread && { service: thread.ref_service, type: thread.ref_type, id: thread.ref_id });
        if (!staged) { const err = new Error('Use attachments uploaded for this item'); err.status = 400; err.code = 'comment.attachment_invalid'; throw err; }
        const info = await db.prepare('INSERT INTO comments (thread_id, parent_id, reply_to_id, author_subject, anon_name, origin, message, via_name, via_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id')
            .run(thread_id, parent_id, reply_to_id, author_subject, anon_name, origin, message, via_name, via_by);
        for (const row of staged) {
            const claimed = await db.prepare('UPDATE comment_attachments SET comment_id = ? WHERE media_id = ? AND comment_id IS NULL').run(info.lastInsertRowid, row.media_id);
            if (!claimed.changes) { const err = new Error('This attachment was already used'); err.status = 400; err.code = 'comment.attachment_invalid'; throw err; }
        }
        await db.prepare('UPDATE comment_threads SET comment_count = comment_count + 1, updated_at = ov_now() WHERE id = ?').run(thread_id);
        if (parent_id) await db.prepare('UPDATE comments SET reply_count = reply_count + 1 WHERE id = ?').run(parent_id);
        const comment = await getComment(db, info.lastInsertRowid);
        await forumLinks.syncComment(db, comment, forum_item);
        const cthread = await db.prepare('SELECT * FROM comment_threads WHERE id = ?').get(thread_id);
        const callerSaid = cthread && cthread.ref_service === 'community' && cthread.ref_type === 'post' ? ref_public === true : ref_public !== false;
        if (cthread) await require('../events').commentCreated(comment, cthread, { itemPublic: callerSaid && await refIsPublic(db, cthread) });   // community.comment.created; ref_public: the caller's item check
        // forum_item is Network's answer just now (comments/service.js add): announced only while the item is public.
        if (cthread) await require('../events').achievementChanged(cthread, { itemPublic: !!forum_item });
        return comment;
    });
}

/**
 * The author's new text; edited_at records that it changed. → the row. `itemPublic` (here and in the deletes and the
 * Undo) is the caller's fresh answer that an achievement is still public; without it no public refresh is queued.
 */
async function editComment(db, id, message, { itemPublic = false } = {}) {
    return db.tx(async () => {
        await db.prepare('UPDATE comments SET message = ?, edited_at = ov_now(), updated_at = ov_now() WHERE id = ? AND deleted_at IS NULL').run(message, id);
        const comment = await getComment(db, id);
        if (comment) {
            await forumLinks.updatePost(db, comment);
            await require('../events').achievementChanged(await getThread(db, comment.thread_id), { itemPublic });
        }
        return comment;
    });
}

/** The thread's and the parent's counts, from the rows (after a delete or a restore). */
async function recount(db, c) {
    await db.prepare('UPDATE comment_threads SET comment_count = (SELECT COUNT(*) FROM comments WHERE thread_id = ? AND deleted_at IS NULL), updated_at = ov_now() WHERE id = ?').run(c.thread_id, c.thread_id);
    if (c.parent_id) await db.prepare('UPDATE comments SET reply_count = (SELECT COUNT(*) FROM comments WHERE parent_id = ? AND deleted_at IS NULL) WHERE id = ?').run(c.parent_id, c.parent_id);
}

/**
 * The author's delete, undoable until purgeAfter (comments/undo.js): hidden at once like any delete (the API shows no
 * words, author or pictures for a deleted comment), the words and attachments kept until the sweep clears them.
 * → changes
 */
async function hideCommentForUndo(db, id, deletedBy, purgeAfter, { itemPublic = false } = {}) {
    return await db.tx(async () => {
        const c = await getComment(db, id);
        if (!c || c.deleted_at) return 0;
        await db.prepare('UPDATE comments SET deleted_at = ov_now(), deleted_by = ?, purge_after = ?, updated_at = ov_now() WHERE id = ?').run(deletedBy, purgeAfter, id);
        await forumLinks.updatePost(db, await getComment(db, id));
        await recount(db, c);
        await require('../events').achievementChanged(await getThread(db, c.thread_id), { itemPublic });
        return 1;
    });
}

/** A comment its author deleted, still inside its undo window at `nowStamp`: the row, or null. */
async function getUndoableComment(db, id, nowStamp) {
    const row = await db.prepare('SELECT * FROM comments WHERE id = ? AND deleted_at IS NOT NULL AND purge_after IS NOT NULL AND purge_after > ?').get(id, nowStamp);
    return row || null;
}

/** Bring a hidden comment back (its undo). → the row, or null when the window closed meanwhile */
async function unhideComment(db, id, { itemPublic = false } = {}) {
    return await db.tx(async () => {
        const n = (await db.prepare('UPDATE comments SET deleted_at = NULL, deleted_by = NULL, purge_after = NULL, updated_at = ov_now() WHERE id = ? AND deleted_at IS NOT NULL AND purge_after IS NOT NULL').run(id)).changes;
        if (!n) return null;
        const c = await getComment(db, id);
        await forumLinks.updatePost(db, c);
        await recount(db, c);
        await require('../events').achievementChanged(await getThread(db, c.thread_id), { itemPublic });
        return c;
    });
}

/** Soft delete; counters recomputed from the rows. → changes */
async function softDeleteComment(db, id, deletedBy = null, { itemPublic = false } = {}) {
    return await db.tx(async () => {
        const c = await getComment(db, id);
        if (!c || c.deleted_at) return 0;
        await db.prepare("UPDATE comments SET deleted_at = ov_now(), deleted_by = ?, message = '', purge_after = NULL, updated_at = ov_now() WHERE id = ?").run(deletedBy, id);
        await forumLinks.updatePost(db, await getComment(db, id));
        await db.prepare('DELETE FROM comment_attachments WHERE comment_id = ?').run(id);
        if (c.forum_post_id) await db.prepare('DELETE FROM attachments WHERE post_id = ?').run(c.forum_post_id);
        await db.prepare('UPDATE comment_threads SET comment_count = (SELECT COUNT(*) FROM comments WHERE thread_id = ? AND deleted_at IS NULL), updated_at = ov_now() WHERE id = ?').run(c.thread_id, c.thread_id);
        if (c.parent_id) await db.prepare('UPDATE comments SET reply_count = (SELECT COUNT(*) FROM comments WHERE parent_id = ? AND deleted_at IS NULL) WHERE id = ?').run(c.parent_id, c.parent_id);
        await require('../events').achievementChanged(await getThread(db, c.thread_id), { itemPublic });
        return 1;
    });
}

/**
 * One page of a thread's top-level comments with up to `replyLimit` replies each.
 *   sort 'old' (default): oldest first, cursor = the last id seen (next page: id > after)
 *   sort 'new': newest first (next page: id < after)
 *   sort 'top': score descending, then newest first (cursor: score:id)
 * Deleted top-level comments appear only while they still have replies (tombstones).
 * → { rows, hasMore } — each row carries .replies (oldest first) and .reply_count
 */
async function listTopLevel(db, threadId, { after = null, sort = 'old', limit = 30, replyLimit = 20 } = {}) {
    const newest = sort === 'new';
    const top = sort === 'top';
    const params = [threadId];
    let cursor = '';
    if (after != null) {
        cursor = top ? 'AND (score < ? OR (score = ? AND id < ?))' : newest ? 'AND id < ?' : 'AND id > ?';
        params.push(...(top ? [after.score, after.score, after.id] : [after]));
    }
    const rows = await db.prepare(`SELECT * FROM comments WHERE thread_id = ? AND parent_id IS NULL AND (deleted_at IS NULL OR reply_count > 0) ${cursor}
                             ORDER BY ${top ? 'score DESC, id DESC' : `id ${newest ? 'DESC' : 'ASC'}`} LIMIT ?`).all(...params, limit + 1);
    const hasMore = rows.length > limit;
    if (hasMore) rows.pop();
    const replies = db.prepare('SELECT * FROM comments WHERE parent_id = ? AND deleted_at IS NULL ORDER BY id ASC LIMIT ?');
    for (const r of rows) r.replies = await replies.all(r.id, replyLimit);
    const all = rows.concat(rows.flatMap((r) => r.replies || []));
    const attachments = await listAttachments(db, all.map((r) => r.id));
    for (const row of all) row.attachments = attachments.get(row.id) || [];
    return { rows, hasMore };
}

/** Replies of one comment after a cursor (for comments with more replies than the first page shows). */
async function listReplies(db, parentId, { after = null, limit = 50 } = {}) {
    const rows = await db.prepare(`SELECT * FROM comments WHERE parent_id = ? AND deleted_at IS NULL ${after != null ? 'AND id > ?' : ''} ORDER BY id ASC LIMIT ?`)
        .all(...(after != null ? [parentId, after] : [parentId]), limit + 1);
    const hasMore = rows.length > limit;
    if (hasMore) rows.pop();
    const attachments = await listAttachments(db, rows.map((r) => r.id));
    for (const row of rows) row.attachments = attachments.get(row.id) || [];
    return { rows, hasMore };
}

/**
 * Top-level comments newest first by offset, each with all its replies (oldest first); deleted ones left
 * out, with their replies. The paste API's list (pastes/service.js keeps its old response shape).
 */
async function listNewest(db, threadId, { limit = 50, offset = 0 } = {}) {
    const top = await db.prepare('SELECT * FROM comments WHERE thread_id = ? AND parent_id IS NULL AND deleted_at IS NULL ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?').all(threadId, limit, offset);
    const replies = db.prepare('SELECT * FROM comments WHERE parent_id = ? AND deleted_at IS NULL ORDER BY id ASC');
    for (const c of top) { c.replies = await replies.all(c.id); c.reply_count = c.replies.length; }
    const all = top.concat(top.flatMap((r) => r.replies || []));
    const attachments = await listAttachments(db, all.map((r) => r.id));
    for (const row of all) row.attachments = attachments.get(row.id) || [];
    return top;
}

module.exports = { getThread, getThreadByAccessId, getThreadByRef, threadsByRefs, sectionReactionCountsByThreads, aliasThreadForRef, threadForRef, resolveThread, setThreadVisibility, getComment, replyTargets, listAttachments, createAttachment, stagedAttachments, insertComment, editComment, softDeleteComment, hideCommentForUndo, getUndoableComment, unhideComment, listTopLevel, listReplies, listNewest };
