'use strict';
const { isAchievementRef } = require('./achievement-refs');

// A forum post is a view of a comment. The comment remains the source of its text,
// author, order and deletion state; the mapped post gives the forum its usual URLs.
const forumStore = require('../forum/store');
// An 18+ paste's board thread is never public either, however public the paste itself is.
const PUBLIC_PASTE = "p.deleted_at IS NULL AND p.visibility = 'public' AND p.burn_after_read = 0 AND p.is_nsfw = 0";
const BOARDS = { 'live/vod': 'videos', 'live/clip': 'clips', 'pics/picture': 'pictures' };

async function publicExternalItem(ref, fetchImpl = globalThis.fetch) {
    const board = BOARDS[`${ref.ref_service || ref.service}/${ref.ref_type || ref.type}`];
    const id = String(ref.ref_id || ref.id || '');
    if (!board || (board !== 'pictures' && !/^\d{1,15}$/.test(id)) || (board === 'pictures' && !/^pic_[0-9A-HJKMNP-TV-Z]{26}$/.test(id))) return null;
    const endpoint = board === 'pictures' ? `https://openvibe.pics/api/v1/pictures/${encodeURIComponent(id)}`
        : `https://openvibe.live/api/${board === 'videos' ? 'vods' : 'clips'}/${encodeURIComponent(id)}`;
    try {
        const response = await fetchImpl(endpoint, { redirect: 'error', signal: AbortSignal.timeout(3000), headers: { Accept: 'application/json' } });
        if (!response.ok) return null;
        const data = await response.json();
        const item = board === 'videos' ? data.vod : board === 'clips' ? data.clip : data;
        if (!item || String(item.id) !== id || (board === 'pictures' ? item.listed !== true || item.state !== 'active'
            : !(item.visibility === 'public' || (!item.visibility && !!item.is_public)))) return null;
        const rawImage = item.thumbnail_url || item.url || null;
        let image = null;
        if (rawImage) {
            try { const u = new URL(rawImage); if (u.protocol === 'https:' && ['openvibe.media', 'openvibe.live', 'openvibe.pics'].includes(u.hostname)) image = u.href; } catch { /* no image */ }
        }
        const url = board === 'pictures' ? `https://openvibe.pics/i/${encodeURIComponent(item.slug || id)}`
            : `https://openvibe.video/${board === 'videos' ? 'v' : 'c'}/${id}`;
        return { board, id, title: String(item.title || item.alt || ref.ref_label || ref.label || (board === 'pictures' ? 'Picture' : board === 'videos' ? 'Video' : 'Clip')).slice(0, 200),
            maker: String(item.username || item.creator_username || data.streamer?.username || '').slice(0, 80), image, url };
    } catch { return null; }
}

// ── Around OpenVibe (12-11) ──────────────────────────────────────────────────────────────────────────────────────
// Every other public feed item (a blog post, a news story, a stream, a deal, a game …): Network says what it is and
// whether it is public (GET /api/v1/feed/items/ref, the same card the feed shows). Its thread is titled the way old
// forums tagged a topic: "[News] The river is open again". Answers are kept a minute.
const NETWORK = () => String(process.env.OV_NETWORK_INTERNAL_URL || 'http://127.0.0.1:4000').replace(/\/+$/, '');
const feedSeen = new Map();   // key → { at, item }
const AROUND_PICTURE = /^https:\/\/([a-z0-9-]+\.)*openvibe\.[a-z]+\//i;

/** The board of a comment thread: an item board, or Around OpenVibe for any other outside item. */
function boardOf(thread) {
    const service = thread.ref_service || thread.service;
    const type = thread.ref_type || thread.type;
    return BOARDS[`${service}/${type}`] || (service && service !== 'community' ? 'around' : null);
}

/**
 * Network's word on one public feed item: { state: 'public', item } when it answered with this very item, 'refused' when
 * it answered that there is no such public item (404/410, or a card for another item), 'unavailable' when it could not
 * be asked (a timeout, an error status, an unreadable answer). An achievement's card must name the ref it was asked
 * about (Network's card id is f:<service>:<type>:<id>), so a card for another item never stands in for it.
 */
async function feedItemState(ref, fetchImpl = globalThis.fetch, { fresh = false } = {}) {
    const service = String(ref.ref_service || ref.service || ''), type = String(ref.ref_type || ref.type || ''), id = String(ref.ref_id || ref.id || '');
    if (!/^[a-z][a-z0-9-]{0,39}$/.test(service) || !/^[a-z][a-z0-9_-]{0,39}$/.test(type) || !id || id.length > 300) return { state: 'refused', item: null };
    const key = `${service}:${type}:${id}`;
    const seen = feedSeen.get(key);
    // A profile picture and an achievement are read fresh each time: either can be withdrawn at any moment.
    const achievement = isAchievementRef({ service, type });
    const livePicture = (service === 'network' && type === 'avatar') || achievement;
    // An outbound relay must ask again even while a page may reuse the previous minute.
    if (!fresh && !livePicture && seen && Date.now() - seen.at < 60000) return { state: seen.state, item: seen.item };
    let item = null, state = 'unavailable';
    try {
        const q = new URLSearchParams({ service, type, id });
        const response = await fetchImpl(`${NETWORK()}/api/v1/feed/items/ref?${q}`, { redirect: 'error', signal: AbortSignal.timeout(3000), headers: { Accept: 'application/json' } });
        if (response.status === 404 || response.status === 410) state = 'refused';
        else if (response.ok) {
            const data = await response.json();
            const it = data && data.item;
            state = 'refused';
            if (it && it.title && /^https:\/\//.test(String(it.url || '')) && (!achievement || String(it.id || '') === `f:${key}`)) {
                const site = String(it.site_name || it.site || '').replace(/[\[\]]/g, '').slice(0, 40);
                const title = String(it.title).replace(/\s+/g, ' ').trim().slice(0, 180);
                item = { board: 'around', id, title: site ? `[${site}] ${title}` : title, maker: String(it.by || '').slice(0, 80),
                    image: AROUND_PICTURE.test(String(it.picture || '')) ? String(it.picture) : null, url: String(it.url),
                    card_id: it.id ? String(it.id) : null,
                    subject: it.subject || null, at: it.at || null, kind: it.kind || null, site_name: it.site_name || null, achievements: Array.isArray(it.achievements) ? it.achievements : [] };
                state = 'public';
            }
        }
    } catch { item = null; state = 'unavailable'; }
    if (!fresh && !livePicture) feedSeen.set(key, { at: Date.now(), item, state });
    if (feedSeen.size > 2000) feedSeen.delete(feedSeen.keys().next().value);
    return { state, item };
}

/** The item while Network lists it as public, else null (refused and unavailable alike: a failed lookup hides). */
async function publicFeedItem(ref, fetchImpl = globalThis.fetch) {
    return (await feedItemState(ref, fetchImpl)).item;
}

/**
 * Whether a change to an achievement's discussion may be announced publicly now (community.achievement.changed): the
 * thread is not hidden and Network, asked again right now, still lists the achievement as public. Anything else, a
 * lookup that failed included, announces nothing; the change itself (an author's Undo, an edit) still happens.
 */
async function achievementPublicNow(thread, fetchImpl = globalThis.fetch) {
    if (!thread || !isAchievementRef(thread) || thread.visibility === 'hidden') return false;
    return (await feedItemState(thread, fetchImpl)).state === 'public';
}

/**
 * Whether a forum thread may still be shown: an Around OpenVibe thread only while Network still lists its item as
 * public (publicFeedItem, kept a minute; a failed lookup hides it); every other thread, and an around thread without
 * an item key, is not this check's to decide. Used by the thread page, the board, the board index's last post and
 * newest topic, the sitemap and feeds, the menu card and the Search documents alike.
 */
async function aroundThreadPublic(spaceSlug, externalKey, fetchImpl = globalThis.fetch, options) {
    return await aroundThreadState(spaceSlug, externalKey, fetchImpl, options) === 'public';
}

/**
 * aroundThreadPublic's answer with its reason: 'public' (also every thread this check does not decide), 'refused' when
 * Network answered that the item is not public, 'unavailable' when it could not be asked. Either of the last two hides
 * the thread; Search's scan asks again for an unavailable one at its next minute (search/documents.js).
 */
async function aroundThreadState(spaceSlug, externalKey, fetchImpl = globalThis.fetch, options) {
    if (spaceSlug !== 'around' || !externalKey) return 'public';
    const [service, type, ...rest] = String(externalKey).split(':');
    const { state, item } = await feedItemState({ service, type, id: rest.join(':') }, fetchImpl, options);
    return state === 'public' && item ? 'public' : state === 'unavailable' ? 'unavailable' : 'refused';
}

/**
 * Whether a forum post may still be shown for the item its thread is about, as the forum's own post gate asks it
 * (forum/service.js postFor): a Live VOD/clip or Pics picture thread while that product lists the item as public, an
 * Around OpenVibe thread while Network's feed does (aroundThreadPublic); a post that is not there is not public. Every
 * other thread is not this check's to decide. A failed lookup hides. The comment threads opened on a post ask it
 * (comments/service.js checkCommunityRef and add), so a post the forum calls missing is missing there too.
 */
async function postItemPublic(db, postId, fetchImpl = globalThis.fetch) {
    if (!/^\d{1,15}$/.test(String(postId))) return false;
    const row = await db.prepare(`SELECT t.external_key, s.slug AS space_slug FROM posts p JOIN threads t ON t.id = p.thread_id
        JOIN spaces s ON s.id = t.space_id WHERE p.id = ?`).get(Number(postId));
    if (!row) return false;
    const key = row.external_key ? String(row.external_key) : '';
    if (/^(live:(vod|clip)|pics:picture):/.test(key)) {
        const [service, type, ...rest] = key.split(':');
        if (!await publicExternalItem({ service, type, id: rest.join(':') }, fetchImpl)) return false;
    }
    return await aroundThreadPublic(row.space_slug, key, fetchImpl);
}

/**
 * The paste a first comment may open a public board thread for, locked until the comment's transaction ends
 * (comments/store.js insertComment). An 18+, visibility or delete edit writes the paste row, so it either commits
 * first (the locked read then re-checks the row and finds it not public: no thread) or waits for the comment to
 * commit, and its hide (hidePasteThread, followPaste, sharing.js) then finds the committed thread and hides it.
 */
async function eligiblePaste(db, thread) {
    if (thread.ref_service !== 'community' || thread.ref_type !== 'paste') return null;
    return await db.prepare(`SELECT p.slug, p.title, p.type, p.owner_subject FROM pastes p WHERE p.slug = ? AND ${PUBLIC_PASTE} FOR UPDATE`)
        .get(thread.ref_id) || null;
}

async function ensureForumThread(db, thread, external = null) {
    // An already mapped discussion keeps its comments in step while the item is
    // private; the forum read gate decides whether that view is public today.
    if (thread.forum_thread_id) return thread.forum_thread_id;
    const paste = await eligiblePaste(db, thread);
    if (!paste && !external) return null;
    const board = paste ? 'pastes' : external.board;
    const space = await db.prepare('SELECT id FROM spaces WHERE slug = ?').get(board);
    if (!space) return null;
    const key = `${thread.ref_service}:${thread.ref_type}:${thread.ref_id}`;
    const title = paste ? String(paste.title || (paste.type === 'screenshot' ? 'Screenshot' : 'Untitled paste')).slice(0, 200) : external.title;
    const slug = `item-${thread.id}`;
    const threadKey = await forumStore.uniqueThreadId(db);
    const info = await db.prepare(`INSERT INTO threads (space_id, slug, title, author_subject, origin, external_key, thread_id)
        VALUES (?, ?, ?, ?, 'system', ?, ?) ON CONFLICT (space_id, external_key) WHERE external_key IS NOT NULL DO NOTHING RETURNING id`)
        .run(space.id, slug, title, paste ? paste.owner_subject : null, key, threadKey);
    const row = await db.prepare('SELECT id FROM threads WHERE space_id = ? AND external_key = ?').get(space.id, key);
    if (info.changes) {
        const link = paste ? `/p/${encodeURIComponent(paste.slug)}` : external.url;
        const image = paste ? (paste.type === 'screenshot' ? `\n\n![${title.replace(/[\[\]]/g, '')}](${link}/screenshot)` : '')
            : external.image ? `\n\n![${title.replace(/[\[\]]/g, '')}](${external.image})` : '';
        const maker = !paste && external.maker ? `\n\nShared by ${external.maker.replace(/[\[\]]/g, '')}` : '';
        await db.prepare("INSERT INTO posts (thread_id, origin, is_opening, body_markdown) VALUES (?, 'system', 1, ?)")
            .run(row.id, `[${title.replace(/[\[\]]/g, '')}](${link})${image}${maker}`);
    }
    await db.prepare('UPDATE comment_threads SET forum_thread_id = ? WHERE id = ?').run(row.id, thread.id);
    return row.id;
}

async function syncComment(db, comment, external = null) {
    const thread = await db.prepare('SELECT * FROM comment_threads WHERE id = ?').get(comment.thread_id);
    if (!thread) return;
    const forumId = await ensureForumThread(db, thread, external);
    if (!forumId) return;
    const existing = await db.prepare('SELECT id FROM posts WHERE comment_id = ?').get(comment.id);
    if (existing) return existing.id;
    const info = await db.prepare(`INSERT INTO posts (thread_id, author_subject, origin, body_markdown, created_at, updated_at, deleted_at, comment_id, via_name, via_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (comment_id) WHERE comment_id IS NOT NULL DO NOTHING RETURNING id`)
        .run(forumId, comment.author_subject, comment.origin, comment.message, comment.created_at, comment.updated_at, comment.deleted_at, comment.id, comment.via_name || null, comment.via_by || null);
    const post = info.changes ? { id: info.lastInsertRowid } : await db.prepare('SELECT id FROM posts WHERE comment_id = ?').get(comment.id);
    await db.prepare('UPDATE comments SET forum_post_id = ? WHERE id = ?').run(post.id, comment.id);
    await db.prepare(`UPDATE threads SET reply_count = (SELECT COUNT(*) FROM posts WHERE thread_id = ? AND is_opening = 0 AND deleted_at IS NULL),
        last_activity_at = (SELECT COALESCE(MAX(created_at), threads.created_at) FROM posts WHERE thread_id = ? AND deleted_at IS NULL) WHERE id = ?`)
        .run(forumId, forumId, forumId);
    return post.id;
}

async function updatePost(db, comment) {
    if (!comment.forum_post_id) return;
    await db.prepare('UPDATE posts SET body_markdown = ?, updated_at = ?, deleted_at = ? WHERE id = ?')
        .run(comment.message, comment.updated_at, comment.deleted_at, comment.forum_post_id);
    const post = await db.prepare('SELECT thread_id FROM posts WHERE id = ?').get(comment.forum_post_id);
    if (post) await db.prepare('UPDATE threads SET reply_count = (SELECT COUNT(*) FROM posts WHERE thread_id = ? AND is_opening = 0 AND deleted_at IS NULL) WHERE id = ?')
        .run(post.thread_id, post.thread_id);
}

/**
 * A paste's Pastes board thread follows the paste; a thread its author or a moderator deleted stays deleted.
 * The caller's `visible` is ANDed with the paste as it stands now, so no caller can show the thread of a
 * paste that is deleted, not public, burn-after-read or 18+.
 */
async function hidePasteThread(db, slug, visible) {
    await db.prepare(`UPDATE threads SET deleted_at = CASE WHEN deleted_by_person THEN deleted_at
            WHEN ? AND EXISTS (SELECT 1 FROM pastes p WHERE p.slug = ? AND ${PUBLIC_PASTE}) THEN NULL ELSE ov_now() END
        WHERE external_key = ? AND space_id = (SELECT id FROM spaces WHERE slug = 'pastes')`)
        .run(visible ? 1 : 0, slug, `community:paste:${slug}`);
}

/** The Pastes board thread follows the paste as it is when this runs: shown only while it is live, public and not 18+. */
async function followPaste(db, slug) {
    await db.prepare(`UPDATE threads SET deleted_at = CASE WHEN deleted_by_person THEN deleted_at
            WHEN EXISTS (SELECT 1 FROM pastes p WHERE p.slug = ? AND ${PUBLIC_PASTE}) THEN NULL ELSE ov_now() END
        WHERE external_key = ? AND space_id = (SELECT id FROM spaces WHERE slug = 'pastes')`)
        .run(slug, `community:paste:${slug}`);
}

module.exports = { BOARDS, boardOf, publicExternalItem, publicFeedItem, feedItemState, achievementPublicNow, aroundThreadPublic, aroundThreadState, postItemPublic, ensureForumThread, syncComment, updatePost, hidePasteThread, followPaste };
