'use strict';
const { isAchievementRef } = require('../comments/achievement-refs');

/**
 * Forum rules — spaces, threads and posts on top of store.js. Used by the JSON API (api.js) and
 * the server-rendered pages (render/forum.js) alike, so both enforce exactly the same things.
 *
 * Spaces:  public  — anyone reads; people post
 *          members — signed-in people read and post (every Network account is a member for now)
 *          staff   — discussion moderators only; looks missing to everyone else
 * Writers: a person (browser JWT subject, or a service with community.post.create naming them in
 *          X-OV-Subject), an agent posting for its person (X-OV-Origin: agent, or a delegated person
 *          token — the post is the person's, origin 'agent', labelled "via <agent>"), or AI output
 *          from a service (X-OV-Origin: ai — stored with origin 'ai' and no author, labelled as AI).
 *          Anonymous visitors read; they do not post.
 * Locked threads take no replies or votes except from moderators. Nobody replies in a thread whose
 * author blocked them on the network (identity/blocks.js). Authors edit and delete their
 * own posts; moderators (identity/capabilities.js discussionModerator) any, and pin/lock.
 * A space also has its own moderators (space_moderators, people only): in that space they act as
 * discussion staff do — thread state and status, deletes and edits, settings, categories, members-only,
 * the chat room — and add or remove its moderators. Creating spaces, the board index (groups, a space's
 * place on it), roadmap items and staff spaces stay with discussion staff.
 * Edits keep every revision in post_versions.
 *
 * Side effects of a new thread/post: a Pulse item (public spaces) and a Discord relay delivery per
 * mapping (relay/discord.js; off unless DISCORD_RELAY_ENABLED; while its Events worker runs, it
 * queues creates from community.thread/post.created instead). Edits, deletes and gating queue the
 * matching Discord edit or delete for whatever the relay had sent.
 *
 * Members-only (OpenVibe.VIP): a space or a single thread can be for one creator's VIP members
 * (members_only_owner = the creator's usr_ subject). Reading its threads and posts, starting a
 * thread, replying, voting and editing need an active entitlement, asked of VIP
 * (POST /policies/evaluate with that owner, through vip/index.js's cache); a gated thread in a gated
 * space needs both. The owner and discussion moderators always pass; every doubt (signed out, VIP
 * down, no grant) is a 403 vip.members_only with the reason and a join link. Listings keep a gated
 * thread's title with its members_only flag, never a body; gated things never reach Pulse, the Discord
 * relay, sitemaps or feeds. Moderators gate spaces (for any creator) and threads; a thread's author
 * gates it to their own members.
 *
 * A chat room (OpenVibe.Chat, WS-I task 4): a space's owner (its creator, or the creator whose members'
 * space it is) or discussion staff attach one room to the space; the space page links it. Chat checks
 * that the same person manages the room, with their own token (chat-rooms.js), so services cannot attach
 * (moderator services can detach). Community keeps the link: space_chat_rooms.
 */
const store = require('./store');
const { spacePath, threadPath, RESERVED_SPACE_SLUGS } = require('./paths');
const { canonicalSlug } = require('../pastes/url');
const { screenshotVersionFor } = require('../pastes/screenshot-version');
const events = require('../events');
const { applyVote, myVotes, parseVote } = require('../votes');
const { fail, isoTime } = require('../http/v1');
const { createAuthors } = require('../identity/authors');
const { createPersonLimiter } = require('../limits');
const { discussionModerator } = require('../identity/capabilities');
const { renderMarkdown, markdownToText } = require('../render/markdown');
const { isUserSubject } = require('../vip');
const { sniffImage } = require('../media/sniff-image');
const reactions = require('./reactions');
const moderation = require('./moderation');
const blocks = require('../identity/blocks');
const commentStore = require('../comments/store');
const forumLinks = require('../comments/forum-links');
const STYLES = ['feed', 'forum'];
const SPACE_SLUG = /^[a-z0-9][a-z0-9-]{1,39}$/;

const THREADS_PER_PAGE = 25;
/**
 * What a thread is (spaces.thread_kind decides it for new threads) and the statuses it can have:
 *   discussion  no status
 *   request     a feature request, bug or question (Feedback): open → planned → in_progress → done, or declined; staff set it
 *   roadmap     a roadmap item (the Roadmap space; staff and the roadmap sync start them): planned, in_progress, done, paused
 */
const STATUSES = Object.freeze({
    request: ['open', 'planned', 'in_progress', 'done', 'declined'],
    roadmap: ['planned', 'in_progress', 'done', 'paused'],
});
const FIRST_STATUS = { request: 'open', roadmap: 'planned' };
const CATEGORY_SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;
// Attachments (WS-J task 2): images only, stored in OpenVibe.Media as med_ objects (media/objects.js).
const ATTACH_MAX = 4;
/** Who wrote a picture's description (attachments.alt_source): AI when the composer asked it, or the person. */
const ALT_SOURCES = ['ai', 'person'];
const ATTACH_BYTES = 8 * 1024 * 1024;
const MED_ID = /^med_[0-9A-HJKMNP-TV-Z]{26}$/;
// Pastes on posts: a card with the paste's first lines (or its screenshot). Public and unlisted pastes only.
const PASTE_MAX = 4;
const PASTE_SLUG = /^[A-Za-z0-9_-]{3,80}$/;
/** Paste codes from links (…/p/<code>) or bare codes, in a list or one string. → unique codes */
function parsePasteRefs(input) {
    if (input === undefined || input === null || input === '') return [];
    const parts = (Array.isArray(input) ? input : String(input).split(/[\s,]+/)).map((x) => String(x).trim()).filter(Boolean);
    const out = [];
    for (const x of parts) {
        const m = x.match(/\/p\/([A-Za-z0-9_-]{3,80})(?:[/?#]|$)/);
        const slug = m ? m[1] : x;
        if (!PASTE_SLUG.test(slug)) fail(400, 'pastes.invalid', `"${x.slice(0, 60)}" is not a paste link`);
        if (!out.includes(slug)) out.push(slug);
    }
    return out;
}
const POSTS_PER_PAGE = 50;
const TITLE_MIN = 3, TITLE_MAX = 200;
const BODY_MAX = 40_000;
const THREADS_PER_DAY = 20;

const contentLabels = require('./labels');

function createForumService({ db, network = null, pulse = null, relay = null, vip = null, media = null, chatRooms = null, limits = {}, config = {}, indexnow = null, fetchImpl = globalThis.fetch, follows = null } = {}) {
    let commentService = null;
    let pasteService = null;
    const authors = createAuthors({ db, network });
    const threadLimiter = createPersonLimiter({ cooldownSec: 30, perMinute: 3, noun: 'threads', ...(limits.threads || {}) });
    const postLimiter = createPersonLimiter({ cooldownSec: 10, perMinute: 6, noun: 'posts', ...(limits.posts || {}) });
    const voteLimiter = createPersonLimiter({ cooldownSec: 0, perMinute: 60, duplicate: false, noun: 'votes', ...(limits.votes || {}) });
    const uploadLimiter = createPersonLimiter({ cooldownSec: 0, perMinute: 12, duplicate: false, noun: 'uploads', ...(limits.uploads || {}) });
    const reactLimiter = createPersonLimiter({ cooldownSec: 0, perMinute: 60, duplicate: false, noun: 'ratings', ...(limits.reactions || {}) });
    // Views: one per viewer (person, or address) per thread per 30 minutes; memory only.
    const viewSeen = new Map();
    const threadsPerDay = limits.threadsPerDay != null ? limits.threadsPerDay : THREADS_PER_DAY;
    const hook = async (fn) => { try { await fn(); } catch (err) { console.warn('[Forum] side effect failed:', err.message); } };

    // IndexNow (openvibe-shared/indexnow): a public, indexable space or thread page appearing, changing
    // or going away pings the engines with its path (and the space's, when a thread lands or leaves) and
    // the sitemap. Members-only (gated) spaces and threads are not in the sitemap, so they never ping.
    const site = String(config.baseUrl || '').replace(/\/$/, '');
    const indexableSpace = (s) => !!(s && s.visibility === 'public' && !s.members_only_owner);
    const ping = (urls) => { if (indexnow && indexnow.enabled) indexnow.pingSoon(urls); };
    const pingSpace = (s) => { if (indexableSpace(s)) ping([`${site}${spacePath(s.slug)}`, `${site}/sitemap.xml`]); };
    const pingThread = (space, t, { withSpace = false } = {}) => {
        if (!indexableSpace(space) || !t || t.members_only_owner) return;
        const urls = [`${site}${threadPath(space.slug, t.slug)}`, `${site}/sitemap.xml`];
        if (withSpace) urls.push(`${site}${spacePath(space.slug)}`);
        ping(urls);
    };

    const moderator = (v) => discussionModerator(v);
    const person = (v) => !!(v && v.subject);
    /** Global discussion staff, or a person (signed in themselves) this space lists as its moderator. */
    const moderates = async (v, space) => moderator(v)
        || (!!space && person(v) && v.kind === 'user' && await store.moderatesSpace(db, space.id, v.subject));

    /**
     * One public moderation-log row, in the caller's transaction. The row names the actor's role only
     * (staff, owner, moderator), never their subject; `fields` is moderation.fields(body).
     */
    const logModeration = async (v, space, { thread = null, post = null, action, rule = null, reason = null }) => {
        await store.addModerationLog(db, {
            space_id: space.id, thread_id: thread ? thread.id : null, post_id: post ? post.id : null,
            action, rule, reason, actor_role: moderation.actorRole(v, space, moderator(v)),
        });
    };

    // ── a space's chat room (OpenVibe.Chat) ──────────────────
    const chatRoomRow = async (spaceId) => (spaceId == null ? null : await db.prepare('SELECT * FROM space_chat_rooms WHERE space_id = ?').get(spaceId) || null);
    const shapeChatRoom = (r) => (r ? {
        slug: r.room_slug, name: r.room_name, kind: r.room_kind, visibility: r.room_visibility,
        url: chatRooms ? chatRooms.roomUrl(r.room_slug) : `https://openvibe.chat/r/${encodeURIComponent(r.room_slug)}`,
        attached_at: isoTime(r.attached_at),
    } : null);
    /** The space's owner (its creator, or the creator whose VIP members' space it is) or discussion staff. */
    const canManageChatRoom = async (v, space) => await moderates(v, space) || (person(v) && (space.created_by === v.subject || space.members_only_owner === v.subject));

    // ── access ───────────────────────────────────────────────
    function canRead(v, space) {
        if (space.visibility === 'public') return true;
        if (space.visibility === 'members') return person(v) || moderator(v);
        return moderator(v);
    }

    // ── members-only (OpenVibe.VIP) ──────────────────────────
    /** { owner, join_url } for a gated row, null for an open one. */
    async function membersOnly(owner, projections = null) {
        if (!owner) return null;
        const p = (projections || await authors.projectionsFor([owner])).get(owner);
        const username = p && p.username ? p.username : null;
        return { owner, owner_username: username, join_url: vip ? vip.joinUrl(owner, username) : null };
    }

    /**
     * Throw 403 vip.members_only unless the viewer may use every gated level named: the space and/or
     * the thread. Moderators pass; the owner passes; the rest is VIP's answer (fail closed).
     */
    async function requireMembership(v, space, thread = null) {
        if (await moderates(v, space)) return;
        const gates = [];
        if (space && space.members_only_owner) gates.push({ type: 'space', id: space.slug, owner: space.members_only_owner });
        if (thread && thread.members_only_owner) gates.push({ type: 'thread', id: String(thread.id), owner: thread.members_only_owner });
        for (const g of gates) {
            const subject = person(v) ? v.subject : null;
            const d = vip ? await vip.check({ subject, type: g.type, id: g.id, owner: g.owner })
                : (subject && subject === g.owner ? { allow: true } : { allow: false, reason: 'vip_unavailable' });
            if (d.allow) continue;
            const mo = await membersOnly(g.owner);
            fail(403, 'vip.members_only', `Only members of this creator's OpenVibe.VIP can read and post in this ${g.type}`, {
                reason: d.reason || 'denied', gate: g.type, members_only: mo,
                space: { slug: space.slug, name: space.name, description: space.description || null },
                // A thread's title is shown only for its own gate: inside a members-only space it is not listed, and
                // post ids are sequential (GET /posts/:id/versions would name every thread in the space).
                thread: thread && g.type === 'thread' ? { slug: thread.slug, title: thread.title } : null,
            });
        }
    }

    /** A creator subject a viewer may gate something to: themselves, or anyone for moderators (mod: of the space). */
    function gateOwner(v, requested, fallbackOwner, mod) {
        if (requested === null || requested === false || requested === undefined) return null;
        const owner = requested === true ? fallbackOwner : (typeof requested === 'object' ? requested.owner : requested);
        if (!isUserSubject(owner)) fail(400, 'members_only.invalid_owner', 'members_only.owner must be the creator\'s Network subject (usr_…)');
        if (!mod && !(person(v) && owner === v.subject)) fail(403, 'members_only.not_yours', 'You can only make things members-only for your own VIP members');
        return owner;
    }

    /** The space, or 404 (staff spaces look missing) / 401 (members-only, signed out). */
    async function spaceFor(v, slug) {
        const space = /^[a-z0-9-]{1,40}$/.test(String(slug)) ? await store.getSpace(db, slug) : null;
        if (!space || (space.visibility === 'staff' && !moderator(v))) fail(404, 'space.not_found', 'No such forum');
        if (!canRead(v, space)) fail(401, 'auth.required', 'Sign in to read this forum');
        return space;
    }

    async function threadFor(v, spaceSlug, threadSlug) {
        const space = await spaceFor(v, spaceSlug);
        const thread = await store.getThreadBySlug(db, space.id, threadSlug);
        if (!thread) fail(404, 'thread.not_found', 'No such thread');
        if (!await mappedItemPublic(thread)) fail(404, 'thread.not_found', 'No such thread');
        // An achievement's thread follows Network's answer as it is now: refused is 404, not asked (an error) is 503.
        const achievementRef = achievementOf(space.slug, thread.external_key);
        if (achievementRef) await publicAchievement(achievementRef);
        // Around OpenVibe: the item must still be public in the feed (Network's word, kept a minute).
        else if (!await aroundPublic(thread, space.slug)) fail(404, 'thread.not_found', 'No such thread');
        return { space, thread };
    }

    /** The achievement ref an Around OpenVibe thread is about (its external key), or null. */
    function achievementOf(spaceSlug, externalKey) {
        if (spaceSlug !== 'around' || !externalKey) return null;
        const [service, type, ...rest] = String(externalKey).split(':');
        const ref = { service, type, id: rest.join(':') };
        return isAchievementRef(ref) && ref.id ? ref : null;
    }
    /** The achievement's item while Network lists it as public now; else 404 (refused) or 503 (could not be asked). */
    async function publicAchievement(ref) {
        const { state, item } = await forumLinks.feedItemState(ref, fetchImpl);
        if (state === 'unavailable') fail(503, 'achievement.unavailable', 'This achievement cannot be checked right now. Try again in a moment.');
        if (state !== 'public') fail(404, 'thread.not_found', 'No such thread');
        return item;
    }
    /** May a change to this comment be announced publicly (community.achievement.changed)? Asked right before the write. */
    async function announceComment(commentId) {
        const c = await commentStore.getComment(db, commentId);
        return { itemPublic: !!c && await forumLinks.achievementPublicNow(await commentStore.getThread(db, c.thread_id), fetchImpl) };
    }

    /** An Around OpenVibe thread is shown only while its feed item is public (forum-links.js aroundThreadPublic). */
    const aroundPublic = async (row, spaceSlug) => await forumLinks.aroundThreadPublic(spaceSlug, row.external_key, fetchImpl);

    /**
     * Up to `limit` rows of `read(limit, offset)` (rows with space_slug and external_key) left after the Around
     * OpenVibe check, reading on while rows are dropped (five pages at most), so a list stays full.
     */
    async function keepAroundPublic(read, limit) {
        const out = [];
        for (let offset = 0, page = 0; out.length < limit && page < 5; page++) {
            const rows = await read(limit, offset);
            offset += rows.length;
            const shown = await Promise.all(rows.map((r) => aroundPublic(r, r.space_slug)));
            out.push(...rows.filter((_, i) => shown[i]));
            if (rows.length < limit) break;
        }
        return out.slice(0, limit);
    }

    async function mappedItemPublic(thread) {
        if (!thread || !thread.external_key || !/^(live:(vod|clip)|pics:picture):/.test(thread.external_key)) return true;
        const [service, type, ...rest] = thread.external_key.split(':');
        return !!await forumLinks.publicExternalItem({ service, type, id: rest.join(':') }, fetchImpl);
    }

    /**
     * A post and its thread and space, or 404. `ownWords`: its author's edit or delete of their own reply on an
     * achievement's thread does not wait on Network (withdrawn or unavailable alike), as the comment twin
     * (comments/service.js visibleComment) and the Undo: the comment thread must still not be hidden from them, and
     * the change announces nothing then (announceComment). Reads, ratings and everyone else still follow the item.
     */
    async function postFor(v, postId, { ownWords = false } = {}) {
        const post = /^\d{1,15}$/.test(String(postId)) ? await store.getPost(db, Number(postId)) : null;
        const thread = post ? await store.getThread(db, post.thread_id) : null;
        const space = thread ? await store.getSpaceById(db, thread.space_id) : null;
        if (!post || !thread || !space || post.deleted_at) fail(404, 'post.not_found', 'No such post');
        if (!await mappedItemPublic(thread)) fail(404, 'post.not_found', 'No such post');
        const own = ownWords && post.comment_id && person(v) && post.author_subject === v.subject && achievementOf(space.slug, thread.external_key);
        if (own) {
            const c = await commentStore.getComment(db, post.comment_id);
            const ct = c ? await commentStore.getThread(db, c.thread_id) : null;
            if (!ct || (ct.visibility === 'hidden' && !moderator(v))) fail(404, 'post.not_found', 'No such post');
        }
        // Around OpenVibe: as threadFor, the post follows its feed item (a quote, a rating or the history would show it).
        else if (!await aroundPublic(thread, space.slug)) fail(404, 'post.not_found', 'No such post');
        // A post in a staff space looks exactly like a missing one (not space.not_found, which would confirm it).
        try { await spaceFor(v, space.slug); } catch (err) { if (err.status === 404) fail(404, 'post.not_found', 'No such post'); throw err; }
        return { post, thread, space };
    }

    /** Who a write is attributed to. → { author, origin, key, agentKey?, via? } (keys: the rate-limit buckets) */
    function writer(v) {
        // An agent the person authorized: the post is theirs, labelled with who made it, and counted
        // against both the person and the agent (12-17, M20). A read-only delegated token writes nothing.
        if (v && v.agent) {
            if (v.agent.scope && v.agent.scope !== 'write') fail(403, 'agent.read_only', 'This agent was given read access only');
            return { author: v.subject, origin: 'agent', key: `s:${v.subject}`, agentKey: `a:${v.agent.by}`, via: { name: v.agent.name, by: v.agent.by } };
        }
        if (v && v.kind === 'service' && v.origin === 'ai') return { author: null, origin: 'ai', key: null };
        if (person(v)) return { author: v.subject, origin: 'user', key: `s:${v.subject}` };
        return fail(401, 'auth.required', 'Sign in with your OpenVibe account to post');
    }

    /** Both write buckets of an agent write count: the person's and the agent's own. */
    function checkWrite(limiter, w, text) {
        if (w.key) limiter.check(w.key, text);
        if (w.agentKey) limiter.check(w.agentKey, text);
    }
    function recordWrite(limiter, w, text) {
        if (w.key) limiter.record(w.key, text);
        if (w.agentKey) limiter.record(w.agentKey, text);
    }

    function mayPostIn(v, space) {
        if (space.visibility === 'staff' && !moderator(v)) fail(403, 'space.staff_only', 'Only staff post here');
    }

    const cleanTitle = (t) => String(t == null ? '' : t).replace(/\u0000/g, '').replace(/\s+/g, ' ').trim();
    /** A post's words. Empty only beside a picture or a file (a picture alone is a post, as on any social app, 11-12). */
    function cleanBody(b, { allowEmpty = false } = {}) {
        const body = String(b == null ? '' : b).replace(/\u0000/g, '').replace(/\r\n?/g, '\n').replace(/\s+$/, '');
        if (!body.trim()) { if (allowEmpty) return ''; fail(400, 'post.empty', 'Write something or add a picture'); }
        if (body.length > BODY_MAX) fail(400, 'post.too_long', `Posts are limited to ${BODY_MAX.toLocaleString('en-US')} characters`);
        return body;
    }

    // ── shapes ───────────────────────────────────────────────
    const threadUrl = (space, t) => threadPath(space.slug, t.slug);

    const shapeCategory = (c) => (c ? { slug: c.slug, name: c.name, description: c.description || null, position: c.position, thread_count: c.thread_count != null ? c.thread_count : undefined } : null);

    /**
     * Whose words a crosspost carries besides its crossposter's (the AI training signals): it copies the original's title
     * and quotes its opening, so the original's author, and theirs again when that one was a crosspost too. Read whether
     * the original is deleted or not, since the copy stays. → Map String(thread id) → [subject] for each crosspost given.
     */
    async function crosspostAuthors(threads) {
        const out = new Map();
        const sourceOf = new Map();
        for (const t of threads || []) if (t && t.id != null && t.crosspost_of != null) sourceOf.set(String(t.id), String(t.crosspost_of));
        const roots = [...new Set(sourceOf.values())];
        if (!roots.length) return out;
        const LONGEST = 100;   // a chain only goes back to older threads, so it ends; a longer one is a doubt, and a doubt is a no
        const rows = await db.prepare(`WITH RECURSIVE src(root, author_subject, crosspost_of, depth) AS (
                SELECT id, author_subject, crosspost_of, 1 FROM threads WHERE id IN (${roots.map(() => '?').join(', ')})
                UNION ALL
                SELECT s.root, t.author_subject, t.crosspost_of, s.depth + 1 FROM threads t JOIN src s ON t.id = s.crosspost_of WHERE s.depth < ${LONGEST})
            SELECT root, author_subject, crosspost_of, depth FROM src`).all(...roots);
        const byRoot = new Map();
        for (const r of rows) {
            if (Number(r.depth) >= LONGEST && r.crosspost_of != null) throw new Error('crosspost chain too long to read');
            const list = byRoot.get(String(r.root)) || [];
            if (r.author_subject) list.push(r.author_subject);
            byRoot.set(String(r.root), list);
        }
        for (const [id, root] of sourceOf) out.set(id, byRoot.get(root) || []);
        return out;
    }

    async function shapeThread(t, space, v, projections, votes) {
        const mo = t.members_only_owner || null;
        const p = mo && projections ? projections.get(mo) : null;
        return {
            id: t.id, space: space.slug, slug: t.slug, title: t.title, url: threadUrl(space, t),
            thread: t.thread_id ? { id: t.thread_id, kind: 'forum-thread', owner: { service: 'community', type: 'forum_thread', id: String(t.id) }, views: ['forum'] } : null,
            kind: t.kind || 'discussion', status: t.status || null,
            category: t.category_id ? shapeCategory(await store.getCategoryById(db, t.category_id)) : null,
            members_only: mo ? { owner: mo, owner_username: p && p.username ? p.username : null, join_url: vip ? vip.joinUrl(mo, p && p.username) : null } : null,
            author: authors.author(t.author_subject, t.origin, projections, null, authors.viaOf(t)), origin: t.origin,
            pinned: !!t.pinned, locked: !!t.locked, score: t.score, reply_count: t.reply_count, views: t.views || 0,
            pages: Math.max(Math.ceil(((t.reply_count || 0) + 1) / POSTS_PER_PAGE), 1),
            last_post: t.last_post_id ? { id: t.last_post_id, author: authors.author(t.last_author_subject, t.last_origin, projections || new Map(), null, authors.viaOf({ via_name: t.last_via_name, via_by: t.last_via_by })) } : null,
            crosspost_of: t.crosspost_of || null,
            // L1: what the thread carries; each reader's own choice decides what they see (never a ban).
            content_labels: contentLabels.labelsOf(t.content_labels),
            last_activity_at: isoTime(t.last_activity_at), created_at: isoTime(t.created_at),
            my_vote: (votes && votes.get(t.id)) || 0,
        };
    }

    const shapeAttachment = (a) => ({ media_id: a.media_id, url: a.url, filename: a.filename || null, alt: a.alt || null,
        alt_source: (a.alt && ALT_SOURCES.includes(a.alt_source) && a.alt_source) || null, mime: a.mime, size_bytes: a.size_bytes });
    /** post id → [attachment], in order. */
    async function attachmentsOf(postIds) {
        const out = new Map();
        if (!postIds.length) return out;
        const rows = await db.prepare(`SELECT * FROM attachments WHERE post_id IN (${postIds.map(() => '?').join(', ')}) ORDER BY post_id, position`).all(...postIds);
        for (const r of rows) { if (!out.has(r.post_id)) out.set(r.post_id, []); out.get(r.post_id).push(shapeAttachment(r)); }
        const linked = await db.prepare(`SELECT p.id AS post_id, a.media_id, a.filename, a.mime, a.size_bytes
            FROM posts p JOIN comment_attachments a ON a.comment_id = p.comment_id
            WHERE p.id IN (${postIds.map(() => '?').join(', ')}) ORDER BY p.id, a.created_at, a.media_id`).all(...postIds);
        for (const r of linked) {
            if (!out.has(r.post_id)) out.set(r.post_id, []);
            if (!out.get(r.post_id).some((a) => a.media_id === r.media_id)) out.get(r.post_id).push(shapeAttachment({ ...r, url: `${String(config.mediaUrl || '').replace(/\/$/, '')}/o/${r.media_id}` }));
        }
        return out;
    }

    /** The attachments a write names: the writer's own uploads, not yet on a post, at most ATTACH_MAX. → rows */
    async function claimable(w, ids) {
        if (ids === undefined || ids === null) return [];
        const list = Array.isArray(ids) ? ids.map(String) : [String(ids)];
        if (list.length > ATTACH_MAX) fail(400, 'attachments.too_many', `At most ${ATTACH_MAX} images per post`);
        if (!w.author && list.length) fail(403, 'attachments.person_only', 'Only people attach images');
        const rows = (await Promise.all(list.map(async (id) => (MED_ID.test(id) ? await db.prepare('SELECT * FROM attachments WHERE media_id = ?').get(id) : null))));
        if (rows.some((r) => !r || r.owner_subject !== w.author || r.post_id != null)) fail(400, 'attachments.invalid', 'Attach images you uploaded for this post');
        return rows;
    }
    /**
     * The pictures a post names: [{ media_id, alt }], at most four. The alt text is the composer's (written by the person
     * or by AI when they leave it, 11-12); a picture without one is still posted, its alt left empty. An upload made through
     * /api/v1/spaces/:space/attachments is already an attachments row; a direct Media upload (the SDK's
     * posts.create path) is checked with Media's object API, where the person owns the image, and remembered
     * here with the alt text. `alt_source` says who wrote it ('ai' or 'person', plan 115); kept only beside an alt text,
     * so the forum can mark an AI description as AI's. → rows ready for claimable()
     */
    async function preparePictures(w, list) {
        if (list === undefined || list === null) return [];
        const pictures = Array.isArray(list) ? list : [list];
        if (pictures.length > ATTACH_MAX) fail(400, 'pictures.too_many', `At most ${ATTACH_MAX} images per post`);
        if (!w.author && pictures.length) fail(403, 'attachments.person_only', 'Only people attach images');
        // Who wrote a description is 'ai' or 'person', or not said. Anything else is refused on every route, as
        // POST /api/v1/posts does, and before any picture is touched: read as "not said", an AI description ('AI',
        // 'auto', …) would be shown as the poster's own words (plan 115).
        if (pictures.some((p) => p && p.alt_source != null && !ALT_SOURCES.includes(p.alt_source))) {
            fail(400, 'pictures.invalid', `alt_source is one of ${ALT_SOURCES.join(', ')}`);
        }
        const out = [];
        for (const p of pictures) {
            const mediaId = String((p && p.media_id) || '');
            const alt = String((p && p.alt) == null ? '' : p.alt).replace(/\s+/g, ' ').trim();
            if (!MED_ID.test(mediaId)) fail(400, 'pictures.invalid', 'Every picture needs a Media media_id');
            if (alt.length > 300) fail(400, 'pictures.alt_too_long', 'Alt text is at most 300 characters');
            const altSource = alt && ALT_SOURCES.includes(p && p.alt_source) ? p.alt_source : null;
            let row = await db.prepare('SELECT * FROM attachments WHERE media_id = ?').get(mediaId);
            if (row) {
                if (row.owner_subject !== w.author || row.post_id != null) fail(400, 'pictures.invalid', 'Use pictures you uploaded for this post');
            } else {
                if (!media || !media.configured || typeof media.object !== 'function') fail(503, 'attachments.unavailable', 'Images cannot be attached right now');
                let obj;
                try { obj = await media.object(mediaId); } catch (err) {
                    console.warn('[Forum] picture lookup failed:', err.message);
                    fail(err.status === 404 ? 400 : 502, 'pictures.invalid', 'That picture could not be read from Media');
                }
                if (!obj || !obj.owner || obj.owner.subject !== w.author || obj.lifecycle_status !== 'ready'
                    || !/^image\//i.test(String(obj.mime_type || ''))) {
                    fail(400, 'pictures.invalid', 'Use pictures you uploaded to Media for this post');
                }
                const url = /^https:\/\//.test(String(obj.public_url || '')) ? obj.public_url : `${String(config.mediaUrl || '').replace(/\/$/, '')}/o/${mediaId}`;
                await db.prepare(`INSERT INTO attachments (media_id, owner_subject, filename, mime, size_bytes, url, alt)
                        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(media_id) DO NOTHING`)
                    .run(mediaId, w.author, String((obj.metadata && obj.metadata.filename) || 'image').slice(0, 120), String(obj.mime_type), Number(obj.size_bytes) || 0, url, alt);
                row = await db.prepare('SELECT * FROM attachments WHERE media_id = ?').get(mediaId);
                if (!row || row.owner_subject !== w.author || row.post_id != null) fail(400, 'pictures.invalid', 'Use pictures you uploaded for this post');
            }
            if ((row.alt || '') !== alt || (row.alt_source || null) !== altSource) {
                await db.prepare('UPDATE attachments SET alt = ?, alt_source = ? WHERE media_id = ?').run(alt, altSource, mediaId);
            }
            out.push({ ...row, alt, alt_source: altSource });
        }
        return out;
    }
    async function claimPastes(refs) {
        const slugs = parsePasteRefs(refs);
        if (slugs.length > PASTE_MAX) fail(400, 'pastes.too_many', `At most ${PASTE_MAX} pastes per post`);
        return (await Promise.all(slugs.map(async (slug) => {
            const r = await db.prepare('SELECT id, slug, visibility, burn_after_read, deleted_at FROM pastes WHERE slug = ?').get(slug);
            if (!r || r.deleted_at) fail(404, 'pastes.not_found', `No paste ${slug}`);
            if (r.visibility === 'private' || r.burn_after_read) fail(400, 'pastes.not_shareable', `Paste ${slug} is private or burns after reading: it cannot be attached`);
            return r;
        })));
    }
    async function attachPastes(rows, postId) {
        const ins = db.prepare('INSERT INTO post_pastes (post_id, paste_id, position) VALUES (?, ?, ?) ON CONFLICT DO NOTHING');
        for (const [i, r] of rows.entries()) await ins.run(postId, r.id, i);
    }
    /** post id → [paste card], live shareable pastes only (a paste made private or deleted drops out). */
    async function pastesOf(postIds) {
        const out = new Map();
        if (!postIds.length) return out;
        const rows = await db.prepare(`SELECT pp.post_id, p.slug, p.title, p.language, p.type, p.screenshot_url, p.media_ref, p.visibility, p.is_nsfw, p.content
                                 FROM post_pastes pp JOIN pastes p ON p.id = pp.paste_id
                                 WHERE pp.post_id IN (${postIds.map(() => '?').join(', ')}) AND p.deleted_at IS NULL AND p.visibility != 'private' AND p.burn_after_read = 0
                                 ORDER BY pp.post_id, pp.position`).all(...postIds);
        for (const r of rows) {
            const lines = String(r.content || '').split('\n');
            if (!out.has(r.post_id)) out.set(r.post_id, []);
            // visibility and is_nsfw decide whether the card is counted and shows its views (render/view-attrs.js pasteCounted).
            out.get(r.post_id).push({ ...screenshotVersionFor(r), slug: r.slug, title: r.title, language: r.language || 'text', type: r.type, visibility: r.visibility, is_nsfw: Number(r.is_nsfw) ? 1 : 0,
                url: `/p/${r.slug}`, screenshot_url: r.type === 'screenshot' && r.screenshot_url ? `/p/${encodeURIComponent(r.slug)}/screenshot` : null,
                lines: r.content ? lines.length : 0, excerpt: r.type === 'screenshot' ? null : lines.slice(0, 12).join('\n').slice(0, 1500) });
        }
        return out;
    }

    /**
     * The paste an opening post only links to (an item's own discussion thread opens with "[its title](/p/slug)"), as the
     * same card an attached paste gets (2026-11-14, the owner: "it should actually show the paste as an attachment on the
     * person's post"). Shareable pastes only, at most two, and only where the post has none attached.
     */
    async function linkedPastes(rows, have) {
        const out = new Map();
        const SLUG = /(?:https:\/\/openvibe\.community)?\/p\/([A-Za-z0-9][A-Za-z0-9_-]{2,80})(?=[)\s"'#?]|$)/g;
        for (const p of rows) {
            if (!p || !p.is_opening || (have.get(p.id) || []).length) continue;
            const slugs = [...new Set([...String(p.body_markdown || '').matchAll(SLUG)].map((m) => m[1]))].slice(0, 2);
            for (const slug of slugs) {
                const r = await db.prepare(`SELECT slug, title, language, type, screenshot_url, media_ref, visibility, is_nsfw, content FROM pastes
                    WHERE slug = ? AND deleted_at IS NULL AND visibility != 'private' AND burn_after_read = 0`).get(slug);
                if (!r) continue;
                const lines = String(r.content || '').split('\n');
                if (!out.has(p.id)) out.set(p.id, []);
                out.get(p.id).push({ ...screenshotVersionFor(r), slug: r.slug, title: r.title, language: r.language || 'text', type: r.type, visibility: r.visibility, is_nsfw: Number(r.is_nsfw) ? 1 : 0, url: `/p/${r.slug}`,
                    screenshot_url: r.type === 'screenshot' && r.screenshot_url ? `/p/${encodeURIComponent(r.slug)}/screenshot` : null,
                    lines: r.content ? lines.length : 0, excerpt: r.type === 'screenshot' ? null : lines.slice(0, 12).join('\n').slice(0, 1500), linked: true });
            }
        }
        return out;
    }

    /**
     * A post with pictures also makes one paste (plan §AB.36, the owner: "when you put images in the feed, it
     * should go to paste automatically, which also makes a community forum post … interconnected"): the post's
     * pictures, the post's words as the paste's text, the poster as its owner, public as the post is.
     *
     * The paste opens the post's own forum thread, so the three are one thing: the post's feed item carries
     * the paste's address and the thread's, the paste's page links back to the post, and a comment on the post
     * and a comment on the paste are the same comment (the paste's thread is the post's thread).
     *
     * Idempotent on the post id: the same post again — a retry, a second call — makes nothing new.
     * → { paste, created, url } | null (a post without pictures, or no paste service)
     */
    async function ensurePostPaste(v, { thread, post, spaceSlug }) {
        if (!pasteService || !thread || !post) return null;
        const pictures = await db.prepare(`SELECT media_id, url, mime, alt, alt_source FROM attachments
            WHERE post_id = ? AND mime LIKE 'image/%' ORDER BY position, media_id`).all(post.id);
        if (!pictures.length) return null;
        const made = await db.prepare(`SELECT p.* FROM post_pastes pp JOIN pastes p ON p.id = pp.paste_id
            WHERE pp.post_id = ? ORDER BY pp.position LIMIT 1`).get(post.id);
        if (made) return { paste: made, created: false };
        const space = await store.getSpace(db, String(spaceSlug || ''));
        const audience = space && space.visibility === 'public' && !space.members_only_owner ? 'public' : 'private';
        // Who wrote each description goes with it (plan 115), so the paste's page can say an AI one is AI's.
        const shown = pictures.map((p) => ({ media_id: p.media_id, url: p.url, alt: p.alt || '',
            ...(p.alt && ALT_SOURCES.includes(p.alt_source) ? { alt_source: p.alt_source } : {}) }));
        const source = {
            id: post.id,
            thread_id: thread.id,
            space: space ? space.slug : null,
            slug: thread.slug,
            url: `${site}${threadPath((space && space.slug) || '', thread.slug)}#post-${post.id}`,
        };
        // The paste is named after the post: its words, or the person's own description. Never "Status: …" and
        // never an AI description: a paste is not a status, and an AI guess is not the poster's name for it (plan 115).
        const words = String(post.body_markdown || '').replace(/\s+/g, ' ').trim();
        const firstAlt = shown[0] && shown[0].alt_source !== 'ai' ? String(shown[0].alt || '').trim() : '';
        const title = (words || firstAlt || 'A picture').slice(0, 120);
        const paste = await pasteService.createPostPaste(v, {
            title,
            content: post.body_markdown,
            pictures: shown,
            audience,
            metadata: { pictures: shown, source_post: source },
        });
        await db.prepare('INSERT INTO post_pastes (post_id, paste_id, position) VALUES (?, ?, 0) ON CONFLICT DO NOTHING').run(post.id, paste.id);
        // One place to reply: the paste's comment thread is the post's thread, so a comment on the paste and a
        // reply in the thread are the same conversation.
        const { thread: ct } = await commentStore.resolveThread(db, { service: 'community', type: 'paste', id: paste.slug },
            { label: thread.title, createdBy: post.author_subject || (v.kind === 'service' ? v.service : null) });
        await db.prepare('UPDATE comment_threads SET forum_thread_id = ? WHERE id = ? AND forum_thread_id IS NULL').run(thread.id, ct.id);
        return { paste, created: true, url: `/p/${canonicalSlug(paste)}` };
    }

    async function attach(rows, postId) {
        const set = db.prepare('UPDATE attachments SET post_id = ?, position = ? WHERE media_id = ? AND post_id IS NULL');
        const linked = await db.prepare(`SELECT p.comment_id, ct.ref_service, ct.ref_type, ct.ref_id FROM posts p
            JOIN comments c ON c.id = p.comment_id JOIN comment_threads ct ON ct.id = c.thread_id WHERE p.id = ?`).get(postId);
        for (const [i, r] of rows.entries()) {
            await set.run(postId, i, r.media_id);
            if (linked) await db.prepare(`INSERT INTO comment_attachments
                (media_id, ref_service, ref_type, ref_id, comment_id, owner_subject, filename, mime, size_bytes)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (media_id) DO NOTHING`)
                .run(r.media_id, linked.ref_service, linked.ref_type, linked.ref_id, linked.comment_id, r.owner_subject,
                    r.filename || 'image', r.mime, r.size_bytes);
        }
    }

    function shapePost(p, v, projections, attachments = null, pastes = null, mod = moderator(v)) {
        const deleted = !!p.deleted_at;
        const mine = person(v) && p.author_subject === v.subject;
        return {
            attachments: deleted ? [] : ((attachments && attachments.get(p.id)) || []),
            pastes: deleted ? [] : ((pastes && pastes.get(p.id)) || []),
            id: p.id, thread_id: p.thread_id, is_opening: !!p.is_opening, origin: p.origin,
            author: deleted ? null : authors.author(p.author_subject, p.origin, projections, p.relay_author, authors.viaOf(p)),
            body_markdown: deleted ? null : p.body_markdown,
            body_html: deleted ? null : renderMarkdown(p.body_markdown),
            revision: p.revision, deleted,
            created_at: isoTime(p.created_at), updated_at: isoTime(p.updated_at),
            can_edit: !deleted && (mine || mod),
        };
    }

    async function shapeThreads(rows, spaceOf, v) {
        const projections = await authors.projectionsFor([...rows.map((r) => r.author_subject), ...rows.map((r) => r.members_only_owner), ...rows.map((r) => r.last_author_subject)]);
        const votes = await myVotes(db, 'thread', rows.map((r) => r.id), v && v.subject);
        return (await Promise.all(rows.map(async (r) => await shapeThread(r, spaceOf(r), v, projections, votes))));
    }

    async function shapeSpace(s, mo = null) {
        return {
            slug: s.slug, name: s.name, description: s.description, visibility: s.visibility, url: spacePath(s.slug),
            thread_kind: s.thread_kind || 'discussion', statuses: STATUSES[s.thread_kind] || [],
            style: STYLES.includes(s.style) ? s.style : 'feed', votes: s.votes !== 0, reactions: s.reactions !== 0,
            group: s.group_slug ? { slug: s.group_slug, name: s.group_name } : null,
            parent: s.parent_slug ? { slug: s.parent_slug, name: s.parent_name } : null,
            post_count: s.post_count != null ? s.post_count : undefined,
            members_only: s.members_only_owner ? (mo || { owner: s.members_only_owner, owner_username: null, join_url: vip ? vip.joinUrl(s.members_only_owner) : null }) : null,
            thread_count: s.thread_count != null ? s.thread_count : undefined,
            last_activity_at: s.last_activity_at !== undefined ? isoTime(s.last_activity_at) : undefined,
            chat_room: shapeChatRoom(await chatRoomRow(s.id)),
        };
    }

    /**
     * Newly gated threads leave Pulse at once, and Discord: what the relay had not sent yet is skipped and
     * what it had sent is deleted there (reads and sends re-check as well).
     */
    async function hideGated(threadIds) {
        if (!threadIds.length) return;
        if (pulse) await hook(async () => { for (const id of threadIds) { await pulse.threadGone(id); for (const p of await db.prepare('SELECT id FROM posts WHERE thread_id = ?').all(id)) await pulse.postGone(p.id); } });
        if (relay) await hook(async () => await relay.hideThreads(threadIds, 'made members-only'));
    }

    /**
     * The paste a gated thread's opening post made (plan §AB.36: its pictures and words) becomes its owner's alone,
     * as the thread is now its creator's members': private, with the share row closed (the share audience is the
     * authority, server/sharing.js), so its page, picture and feed item are not public. A paste the post only
     * attached (its own, made elsewhere) keeps its audience. Opening the thread again leaves the paste private: its
     * owner makes it public again from the paste. `where` picks the threads: 't.id = ?' or 't.space_id = ?'.
     */
    async function closeGatedPastes(where, id) {
        const rows = await db.prepare(`SELECT p.id, p.slug, p.metadata, o.id AS post_id FROM post_pastes pp
            JOIN posts o ON o.id = pp.post_id JOIN threads t ON t.id = o.thread_id JOIN pastes p ON p.id = pp.paste_id
            WHERE ${where} AND o.is_opening = 1 AND p.deleted_at IS NULL`).all(id);
        const { HELD_REQUEST } = require('../pastes/review');
        const pasteStore = require('../pastes/store');
        let closed = 0;
        for (const row of rows) {
            let source = null;
            try { source = JSON.parse(row.metadata || 'null'); } catch { source = null; }
            if (!source || !source.source_post || Number(source.source_post.id) !== Number(row.post_id)) continue;
            // Locked, so a share-sheet change beside this one waits and then sees the paste private.
            const cur = await db.prepare('SELECT id FROM pastes WHERE id = ? AND deleted_at IS NULL FOR UPDATE').get(row.id);
            if (!cur) continue;
            await pasteStore.setVisibility(db, row.id, 'private');
            await db.prepare(`UPDATE pastes SET hand_audience = 'private', ${HELD_REQUEST("'private'", "'private'")} WHERE id = ?`).run(row.id);
            await db.prepare("UPDATE shares SET audience = 'private', revision = revision + 1 WHERE service = 'community' AND kind = 'paste' AND resource_id = ?").run(row.slug);
            closed++;
        }
        return closed;
    }

    /**
     * The paste a deleted thread made goes with it (plan §AB.36): the post, the paste and the thread are
     * one thing, so a picture the person took back is not left in the feed as a paste of its own.
     */
    async function removePostPastes(threadId) {
        const rows = await db.prepare(`SELECT p.id, p.slug FROM post_pastes pp JOIN posts o ON o.id = pp.post_id
            JOIN pastes p ON p.id = pp.paste_id
            WHERE o.thread_id = ? AND o.is_opening = 1 AND p.deleted_at IS NULL`).all(threadId);
        for (const row of rows) {
            // The audience as the delete finds it (locked, so a delete or visibility change beside this one waits),
            // read before the update below makes it private.
            const was = await db.prepare('SELECT slug, visibility, burn_after_read FROM pastes WHERE id = ? AND deleted_at IS NULL FOR UPDATE').get(row.id);
            if (!was) continue;
            await db.prepare("UPDATE pastes SET deleted_at = ov_now(), visibility = 'private', updated_at = ov_now() WHERE id = ?").run(row.id);
            // The share row is the authority: a closed paste is nobody's but its owner's.
            await db.prepare("UPDATE shares SET audience = 'private' WHERE service = 'community' AND kind = 'paste' AND resource_id = ?").run(row.slug);
            // Consumers that indexed it drop it: community.paste.deleted, in this transaction, internal unless it was public.
            await require('../events').pasteDeleted(was);
        }
        return rows.length;
    }

    async function removeThread(v, thread, space, body = {}) {
        const mine = person(v) && thread.author_subject === v.subject;
        if (!mine && !await moderates(v, space)) fail(403, 'thread.not_yours', 'Only the author or a moderator deletes a thread');
        const fields = moderation.fields(body);
        await db.tx(async () => {
            await store.softDeleteThread(db, thread.id);
            await removePostPastes(thread.id);
            if (!mine) {
                await events.moderationAction(v, 'thread.deleted', { type: 'thread', id: String(thread.id), owner_subject: thread.author_subject || null });
                await logModeration(v, space, { thread, action: 'delete', ...fields });
            }
        });
        if (pulse) await hook(async () => { await pulse.threadGone(thread.id); for (const p of await db.prepare('SELECT id FROM posts WHERE thread_id = ?').all(thread.id)) await pulse.postGone(p.id); });
        if (relay) await hook(async () => await relay.enqueueDelete(thread.id, null, mine ? 'deleted by its author' : 'deleted by a moderator'));
        pingThread(space, thread, { withSpace: true });
        return { ok: true, id: thread.id, deleted: 'thread' };
    }

    /** crosspostInfo's `to` list → the author of each copy in it, read in the same query (voicesOn). */
    const copyAuthorsOf = new WeakMap();

    /**
     * Where a thread came from and where else it was crossposted, as far as the viewer may see.
     * → { from: { space, title, url } | null, to: [{ space, title, url }], targets: [{ slug, name }] (spaces the viewer may crosspost to) }
     */
    async function crosspostInfo(v, thread) {
        const visible = (sp) => sp && !sp.members_only_owner && canRead(v, sp) && (sp.visibility !== 'staff' || moderator(v));
        let from = null;
        if (thread.crosspost_of) {
            const t = await store.getThread(db, thread.crosspost_of);
            const sp = t ? await store.getSpaceById(db, t.space_id) : null;
            if (t && visible(sp) && !t.members_only_owner) from = { space: sp.name, title: t.title, url: threadPath(sp.slug, t.slug) };
        }
        const listed = (await Promise.all((await db.prepare('SELECT t.slug, t.title, t.author_subject, s.slug AS space_slug FROM threads t JOIN spaces s ON s.id = t.space_id WHERE t.crosspost_of = ? AND t.deleted_at IS NULL ORDER BY t.id').all(thread.id))
            .map(async (r) => ({ r, sp: await store.getSpace(db, r.space_slug) })))).filter(({ sp }) => visible(sp));
        const to = listed.map(({ r, sp }) => ({ space: sp.name, title: r.title, url: threadPath(sp.slug, r.slug) }));
        // Who wrote the copies listed, read with their titles (never sent): voicesOn counts exactly these, even if a copy
        // is deleted before the answer goes out, as its title is still in it.
        copyAuthorsOf.set(to, listed.map(({ r }) => r.author_subject || null));
        const targets = person(v) && !thread.members_only_owner
            ? (await store.listSpaces(db, moderator(v) ? ['public', 'members', 'staff'] : ['public', 'members'])).filter((sp) => sp.id !== thread.space_id && !sp.members_only_owner && (sp.thread_kind !== 'roadmap' || moderator(v)))
                .map((sp) => ({ slug: sp.slug, name: sp.name }))
            : [];
        return { from, to, targets };
    }

    /** Where a space sits on the board index (breadcrumbs). → { group, parent } */
    async function placeOf(space) {
        const g = space.group_id ? await db.prepare('SELECT slug, name FROM space_groups WHERE id = ?').get(space.group_id) : null;
        const p = space.parent_id ? await db.prepare('SELECT slug, name FROM spaces WHERE id = ?').get(space.parent_id) : null;
        return { group: g || null, parent: p || null };
    }

    /** A space's moderators, with who they are. → [{ subject, username, display_name, added_by, added_at }] */
    async function moderatorList(space) {
        const rows = await store.listModerators(db, space.id);
        const projections = await authors.projectionsFor(rows.map((r) => r.subject_id));
        return rows.map((r) => {
            const a = authors.author(r.subject_id, 'user', projections);
            return { subject: r.subject_id, username: a ? a.username : null, display_name: a ? a.display_name : null, added_by: r.added_by || null, added_at: isoTime(r.created_at) };
        });
    }

    /**
     * The person a moderator form or API call names: a Network user subject (usr_…) as it is, or an @username
     * resolved through the Network (identity.subject.resolve). 400 when it is neither, 404 when nobody holds the name.
     */
    async function moderatorSubject(who) {
        const s = String(who || '').trim();
        if (isUserSubject(s)) return s;
        if (!/^@?[A-Za-z0-9_.-]{1,40}$/.test(s)) fail(400, 'moderator.invalid_subject', 'Name the person by their @username');
        let subject = null;
        if (network && network.subjectForUsername) {
            try { subject = await network.subjectForUsername(s); }
            catch { fail(503, 'identity.unavailable', 'Accounts cannot be looked up right now; try again in a minute'); }
        }
        if (!subject) fail(404, 'moderator.unknown_user', `No OpenVibe account is called @${s.replace(/^@/, '')}`);
        return subject;
    }

    /** The space, when the viewer moderates it: 404 (no such space), else 403. */
    async function moderatedSpace(v, slug, what) {
        const space = await spaceFor(v, slug);
        if (!await moderates(v, space)) fail(403, 'capability.denied', `Only this forum's moderators ${what}`);
        return space;
    }

    /** Validated space fields from a settings body (only what was sent). */
    async function spaceFields(body, space) {
        const f = {};
        if (body.name !== undefined) { const n = cleanTitle(body.name); if (n.length < 2 || n.length > 60) fail(400, 'space.invalid_name', 'Forum names are 2 to 60 characters'); f.name = n; }
        if (body.description !== undefined) f.description = body.description == null ? null : cleanTitle(body.description).slice(0, 300) || null;
        if (body.style !== undefined) { if (!STYLES.includes(body.style)) fail(400, 'space.invalid_style', 'style is feed or forum (classic)'); f.style = body.style; }
        for (const k of ['votes', 'reactions']) if (body[k] !== undefined) f[k] = (body[k] === true || body[k] === 1 || body[k] === '1' || body[k] === 'true') ? 1 : 0;
        if (body.position !== undefined) f.position = Number.isInteger(Number(body.position)) ? Number(body.position) : 0;
        if (body.kind !== undefined) { if (!['discussion', 'request', 'roadmap'].includes(body.kind)) fail(400, 'space.invalid_kind', 'kind is discussion, request or roadmap'); f.thread_kind = body.kind; }
        if (body.group !== undefined) {
            const g = body.group ? await db.prepare('SELECT id FROM space_groups WHERE slug = ?').get(String(body.group)) : null;
            if (body.group && !g) fail(404, 'group.not_found', 'No such group on the board index');
            f.group_id = g ? g.id : null;
        }
        if (body.parent !== undefined) {
            const p = body.parent ? await store.getSpace(db, String(body.parent)) : null;
            if (body.parent && !p) fail(404, 'space.not_found', 'No such parent forum');
            if (p && space && (p.id === space.id || p.parent_id === space.id)) fail(400, 'space.invalid_parent', 'A forum cannot sit under itself or its own child');
            if (p && p.parent_id) fail(400, 'space.invalid_parent', 'Child boards go one level deep');
            f.parent_id = p ? p.id : null;
        }
        return f;
    }

    // ═════════════════════════════════════════════════════════
    return {
        setCommentService(service) { commentService = service; },
        /** The paste service: a post with pictures also makes a paste (plan §AB.36). */
        setPasteService(service) { pasteService = service; },
        SORTS: store.SORTS,

        /**
         * A post with pictures also makes one paste and opens the post's thread on it (plan §AB.36).
         * → { paste, created, url } | null (a post without pictures makes no paste)
         */
        ensurePostPaste(v, { thread, post, spaceSlug }) { return ensurePostPaste(v, { thread, post, spaceSlug }); },
        THREADS_PER_PAGE,
        POSTS_PER_PAGE,

        isModerator: moderator,
        /** Whether the viewer moderates this space (global discussion staff, or one of its own moderators). */
        async canModerate(v, slug) {
            if (moderator(v)) return true;
            const space = /^[a-z0-9-]{1,40}$/.test(String(slug)) ? await store.getSpace(db, slug) : null;
            return !!space && await moderates(v, space);
        },

        /** A space's own moderators — whoever can read the space. → { space, moderators } */
        async moderators(v, spaceSlug) {
            const space = await spaceFor(v, spaceSlug);
            await requireMembership(v, space);
            return { space: space.slug, moderators: await moderatorList(space) };
        },

        /**
         * Add a person as one of the space's moderators — its moderators or discussion staff. A Network user
         * subject (usr_…); not someone who blocked the one adding them, or whom they blocked. Idempotent.
         */
        async addModerator(v, spaceSlug, who) {
            const space = await moderatedSpace(v, spaceSlug, 'add moderators');
            const subject = await moderatorSubject(who);
            if (person(v) && v.subject !== subject && (await blocks.hasBlocked(db, subject, v.subject) || await blocks.hasBlocked(db, v.subject, subject))) {
                fail(403, 'community.blocked', 'You cannot add this person as a moderator: one of you blocked the other');
            }
            if (!await store.moderatesSpace(db, space.id, subject)) {
                await db.tx(async () => {
                    await store.addModerator(db, space.id, subject, person(v) ? v.subject : (v && v.service) || null);
                    await events.moderationAction(v, 'space.moderator_added', { type: 'space', id: space.slug }, { details: { subject } });
                });
            }
            return { space: space.slug, moderators: await moderatorList(space) };
        },

        /** Remove one of the space's moderators (themselves included) — its moderators or discussion staff. Idempotent. */
        async removeModerator(v, spaceSlug, who) {
            const space = await moderatedSpace(v, spaceSlug, 'remove moderators');
            const subject = await moderatorSubject(who);
            await db.tx(async () => {
                if (await store.removeModerator(db, space.id, subject)) await events.moderationAction(v, 'space.moderator_removed', { type: 'space', id: space.slug }, { details: { subject } });
            });
            return { space: space.slug, moderators: await moderatorList(space) };
        },
        /** The board index's groups (for the settings and new-space forms). */
        groups: async () => (await store.listGroups(db)).map((g) => ({ slug: g.slug, name: g.name })),

        /** A shareable paste's title (the new-topic form's "Discuss in a space"), or null. */
        async pasteTitle(slug) {
            const r = await db.prepare("SELECT title FROM pastes WHERE slug = ? AND deleted_at IS NULL AND visibility != 'private' AND burn_after_read = 0").get(String(slug));
            return r ? r.title : null;
        },

        /** Whether images can be attached (Media and the service principal are configured). */
        attachmentsEnabled: () => !!(media && media.configured),

        /**
         * The images a refused post named that are still this person's own and on no post (at most four, in order),
         * so the form shown again keeps them. Any other id is left out. → [attachment]
         */
        async keptUploads(v, list) {
            if (!person(v) || !Array.isArray(list)) return [];
            const out = [];
            for (const id of [...new Set(list.map(String))].filter((x) => MED_ID.test(x)).slice(0, ATTACH_MAX)) {
                const r = await db.prepare('SELECT * FROM attachments WHERE media_id = ? AND owner_subject = ? AND post_id IS NULL').get(id, v.subject);
                if (r) out.push(shapeAttachment(r));
            }
            return out;
        },

        /** Spaces this viewer can open, with thread counts (members-only ones carry members_only). */
        async listSpaces(v) {
            const vis = ['public'];
            if (person(v) || moderator(v)) vis.push('members');
            if (moderator(v)) vis.push('staff');
            const rows = await store.listSpaces(db, vis);
            const around = rows.find((r) => r.slug === 'around');
            const last = await store.lastPosts(db, rows.filter((r) => !r.members_only_owner).map((r) => r.id),
                new Map(around ? [[around.id, (l) => aroundPublic(l, 'around')]] : []));
            const projections = await authors.projectionsFor([...rows.map((r) => r.members_only_owner), ...[...last.values()].map((l) => l.author_subject)]);
            const shaped = await Promise.all(rows.map(async (r) => {
                const sp = await shapeSpace(r, await membersOnly(r.members_only_owner, projections));
                if (['videos', 'clips', 'pictures'].includes(r.slug)) {
                    // The database cannot know a remote item's current audience. No stale
                    // count or activity hint may disclose a newly private item here.
                    sp.thread_count = null; sp.post_count = null; sp.last_activity_at = null;
                }
                const l = last.get(r.id);
                sp.last_post = l ? { id: l.post_id, thread: { slug: l.thread_slug, title: l.thread_title, url: threadPath(r.slug, l.thread_slug) }, author: authors.author(l.author_subject, l.origin, projections), created_at: isoTime(l.created_at) } : null;
                return sp;
            }));
            // The board index: groups in order, each with its top-level spaces; child boards under their parent.
            const bySlug = new Map(shaped.map((sp) => [sp.slug, { ...sp, children: [] }]));
            for (const sp of bySlug.values()) if (sp.parent && bySlug.has(sp.parent.slug)) bySlug.get(sp.parent.slug).children.push(sp);
            const top = [...bySlug.values()].filter((sp) => !(sp.parent && bySlug.has(sp.parent.slug)));
            const groups = (await store.listGroups(db)).map((g) => ({ slug: g.slug, name: g.name, description: g.description || null, spaces: top.filter((sp) => sp.group && sp.group.slug === g.slug) }))
                .filter((g) => g.spaces.length);
            const other = top.filter((sp) => !sp.group);
            if (other.length) groups.push({ slug: null, name: 'More forums', description: null, spaces: other });
            return { spaces: shaped, groups };
        },

        /** The board index's groups — moderators create or change one { name, description?, position? }. */
        async putGroup(v, slug, body = {}) {
            if (!moderator(v)) fail(403, 'capability.denied', 'Only moderators manage the board index');
            if (!CATEGORY_SLUG.test(String(slug || ''))) fail(400, 'group.invalid_slug', 'A group slug is 1 to 40 lowercase letters, digits and dashes');
            const name = cleanTitle(body.name);
            if (name.length < 2 || name.length > 60) fail(400, 'group.invalid_name', 'Group names are 2 to 60 characters');
            await db.prepare(`INSERT INTO space_groups (slug, name, description, position) VALUES (?, ?, ?, ?)
                        ON CONFLICT (slug) DO UPDATE SET name = excluded.name, description = excluded.description, position = excluded.position`)
                .run(slug, name, body.description == null ? null : cleanTitle(body.description).slice(0, 200) || null, Number.isInteger(Number(body.position)) ? Number(body.position) : 0);
            return { group: await db.prepare('SELECT slug, name, description, position FROM space_groups WHERE slug = ?').get(slug) };
        },

        /**
         * A space's settings — moderators. { name?, description?, style?: feed|forum, votes?, reactions?, group?: slug|null,
         * parent?: slug|null, position?, kind?: discussion|request|roadmap }
         */
        async updateSpaceSettings(v, spaceSlug, body = {}) {
            const space = await moderatedSpace(v, spaceSlug, 'change it');
            // Where a space sits on the board index (its group, parent board and position) is the board index's: staff.
            if (!moderator(v) && ['group', 'parent', 'position'].some((k) => body[k] !== undefined)) fail(403, 'capability.denied', 'Only moderators of the board index move a forum on it');
            const fields = await spaceFields(body, space);
            const next = await store.updateSpace(db, space.id, fields);
            const row = (await store.listSpaces(db, ['public', 'members', 'staff'])).find((r) => r.id === next.id) || next;
            pingSpace(space);
            pingSpace(row);
            return { space: await shapeSpace(row, await membersOnly(row.members_only_owner)) };
        },

        /** A new space — moderators. { slug, name, description?, style?, votes?, reactions?, group?, parent?, visibility?, kind? } */
        async createSpace(v, body = {}) {
            if (!moderator(v)) fail(403, 'capability.denied', 'Only moderators create forums');
            const slug = String(body.slug || '').trim().toLowerCase();
            if (!SPACE_SLUG.test(slug) || RESERVED_SPACE_SLUGS.has(slug) || slug === 'new-space') fail(400, 'space.invalid_slug', 'A forum address is 2 to 40 lowercase letters, digits and dashes (not new, discuss, feed.xml, search, about or new-space)');
            if (await store.getSpace(db, slug)) fail(409, 'space.slug_taken', 'That address is taken');
            const visibility = ['public', 'members', 'staff'].includes(body.visibility) ? body.visibility : 'public';
            const fields = await spaceFields({ ...body, name: body.name }, null);
            if (!fields.name) fail(400, 'space.invalid_name', 'Name the forum');
            const style = fields.style || 'feed';
            await store.createSpace(db, { slug, visibility, created_by: v.subject || v.service || 'staff', style, votes: fields.votes != null ? fields.votes : (style === 'forum' ? 0 : 1),
                reactions: fields.reactions != null ? fields.reactions : 1, name: fields.name, description: fields.description || null, group_id: fields.group_id || null,
                parent_id: fields.parent_id || null, position: fields.position || 0, thread_kind: fields.thread_kind || 'discussion' });
            const row = (await store.listSpaces(db, ['public', 'members', 'staff'])).find((r) => r.slug === slug);
            pingSpace(row);
            return { space: await shapeSpace(row) };
        },

        async space(v, slug) {
            const s = await spaceFor(v, slug);
            return { space: await shapeSpace(s, await membersOnly(s.members_only_owner)) };
        },

        /**
         * Attach a chat room to the space { room: slug or openvibe.chat link } — the space's owner or staff,
         * signed in themselves (Chat checks they manage the room). Attaching the same room again is a no-op;
         * another room replaces it (Chat is told the space let go of the old one). → { chat_room, created }
         */
        async attachChatRoom(v, spaceSlug, body = {}) {
            const space = await spaceFor(v, spaceSlug);
            if (!person(v) && !moderator(v)) fail(401, 'auth.required', 'Sign in with your OpenVibe account');
            if (!await canManageChatRoom(v, space)) fail(403, 'capability.denied', 'Only the forum\'s owner or staff attach a chat room');
            if (!v || v.kind !== 'user' || !v.token) fail(403, 'chat_room.person_only', 'Attach a chat room while signed in with your own account');
            if (!chatRooms) fail(503, 'chat_room.unavailable', 'Chat rooms cannot be attached right now');
            const slug = chatRooms.parseRoomRef(body.room);
            if (!slug) fail(400, 'chat_room.invalid', 'Name the room by its address (night-owls) or its link (https://openvibe.chat/r/night-owls)');
            const before = await chatRoomRow(space.id);
            const out = await chatRooms.attach({ token: v.token, room: slug, space: space.slug, title: space.name });
            const same = !!before && before.room_slug === out.room.slug;
            await db.prepare(`INSERT INTO space_chat_rooms (space_id, room_id, room_slug, room_name, room_kind, room_visibility, attached_by) VALUES (?, ?, ?, ?, ?, ?, ?)
                        ON CONFLICT (space_id) DO UPDATE SET room_id = excluded.room_id, room_slug = excluded.room_slug, room_name = excluded.room_name,
                            room_kind = excluded.room_kind, room_visibility = excluded.room_visibility,
                            attached_by = CASE WHEN space_chat_rooms.room_slug = excluded.room_slug THEN space_chat_rooms.attached_by ELSE excluded.attached_by END,
                            attached_at = CASE WHEN space_chat_rooms.room_slug = excluded.room_slug THEN space_chat_rooms.attached_at ELSE ov_now() END`)
                .run(space.id, out.room.id, out.room.slug, out.room.name, out.room.kind, out.room.visibility, v.subject || null);
            if (before && !same) await chatRooms.detach({ token: v.token, room: before.room_slug, space: space.slug });
            pingSpace(space);
            return { space: { slug: space.slug, name: space.name, url: spacePath(space.slug) }, chat_room: shapeChatRoom(await chatRoomRow(space.id)), created: !same };
        },

        /** Detach the space's chat room — the space's owner or staff (moderator services too). Idempotent. → { detached, chat } */
        async detachChatRoom(v, spaceSlug) {
            const space = await spaceFor(v, spaceSlug);
            if (!person(v) && !moderator(v)) fail(401, 'auth.required', 'Sign in with your OpenVibe account');
            if (!await canManageChatRoom(v, space)) fail(403, 'capability.denied', 'Only the forum\'s owner or staff detach its chat room');
            const before = await chatRoomRow(space.id);
            if (!before) return { detached: false, chat: null };
            await db.prepare('DELETE FROM space_chat_rooms WHERE space_id = ?').run(space.id);
            // Chat's side of the link goes too when the person may remove it there (best effort: the space no longer shows it either way).
            const chat = chatRooms && v.kind === 'user' && v.token ? await chatRooms.detach({ token: v.token, room: before.room_slug, space: space.slug }) : 'unavailable';
            pingSpace(space);
            return { detached: true, chat };
        },

        /** A page of threads. ?sort=hot|new|top&page=&category=<slug>&status=<status> */
        async listThreads(v, spaceSlug, q = {}) {
            const space = await spaceFor(v, spaceSlug);
            await requireMembership(v, space);
            const forumStyle = space.style === 'forum';
            let sort = store.SORTS.includes(q.sort) ? q.sort : (forumStyle ? 'active' : 'hot');
            if (sort === 'top' && space.votes === 0) sort = forumStyle ? 'active' : 'hot';
            const page = Math.max(parseInt(q.page, 10) || 1, 1);
            const perPage = Math.min(Math.max(parseInt(q.limit, 10) || THREADS_PER_PAGE, 1), 100);
            const category = q.category ? await store.getCategory(db, space.id, q.category) : null;
            if (q.category && !category) fail(404, 'category.not_found', 'No such category in this forum');
            const statuses = STATUSES[space.thread_kind] || [];
            if (q.status && !statuses.includes(q.status)) fail(400, 'thread.invalid_status', statuses.length ? `status is one of ${statuses.join(', ')}` : 'Threads in this forum have no status');
            // ?origin=user leaves agent-made (and AI) threads out; ?origin=agent shows only agent-made ones.
            const origin = q.origin || null;
            if (origin && !['user', 'agent', 'ai'].includes(origin)) fail(400, 'thread.invalid_origin', 'origin is one of user, agent, ai');
            const externalBoard = ['videos', 'clips', 'pictures', 'around'].includes(space.slug);
            const { rows, total: storedTotal } = await store.listThreads(db, space.id, { sort, limit: externalBoard ? 1000 : perPage,
                offset: externalBoard ? 0 : (page - 1) * perPage, now: q.now || new Date(), categoryId: category ? category.id : null, status: q.status || null, origin });
            const visibleRows = externalBoard ? (await Promise.all(rows.map(async (row) => await mappedItemPublic(row) && await aroundPublic(row, space.slug) ? row : null))).filter(Boolean) : rows;
            const total = externalBoard ? visibleRows.length : storedTotal;
            const publicRows = externalBoard ? visibleRows.slice((page - 1) * perPage, page * perPage) : visibleRows;
            const index = await this.listSpaces(v);
            const self = index.spaces.find((x) => x.slug === space.slug) || {};
            const mod = await moderates(v, space);
            return {
                space: { ...await shapeSpace(space, await membersOnly(space.members_only_owner)), group: self.group || null, parent: self.parent || null },
                sort, page, per_page: perPage, total, pages: Math.max(Math.ceil(total / perPage), 1),
                categories: (await store.listCategories(db, space.id)).map(shapeCategory), category: category ? category.slug : null, status: q.status || null, origin,
                viewer: { can_start: space.thread_kind !== 'roadmap' || moderator(v), can_moderate: mod, signed_in: person(v), can_manage_chat_room: await canManageChatRoom(v, space) },
                moderators: mod ? await moderatorList(space) : undefined,
                children: index.spaces.filter((c) => c.parent && c.parent.slug === space.slug),
                groups: moderator(v) ? (await store.listGroups(db)).map((g) => ({ slug: g.slug, name: g.name })) : undefined,
                threads: await shapeThreads(publicRows, () => space, v),
            };
        },

        /**
         * A thread's feed: its newest live posts (opening and replies, 50 at most), under the same
         * visibility as the thread itself. → { space, thread: { id, slug, title, author_subject, crosspost_of }, posts }
         */
        async threadFeed(v, spaceSlug, threadSlug) {
            const { space, thread } = await threadFor(v, spaceSlug, threadSlug);
            await requireMembership(v, space, thread);
            return {
                space: await shapeSpace(space, await membersOnly(space.members_only_owner)),
                // author_subject and crosspost_of: whose title heads every item (the AI training signal); the feed never prints them.
                thread: { id: thread.id, slug: thread.slug, title: thread.title, author_subject: thread.author_subject || null, crosspost_of: thread.crosspost_of || null },
                // Only a public, open thread's feed may sit in a shared cache; any other is the reader's own copy.
                shared: space.visibility === 'public' && !space.members_only_owner && !thread.members_only_owner,
                posts: await store.recentPosts(db, thread.id, 50),
            };
        },

        /**
         * A space's public moderation log: its newest 100 actions with the rule and reason, in role only
         * (never the moderator's identity), public for public spaces and members-only for the rest.
         * → { space, entries: [{ id, action, rule, reason, actor_role, created_at, thread, post_id }] }
         */
        async moderationLog(v, spaceSlug) {
            const space = await spaceFor(v, spaceSlug);
            await requireMembership(v, space);
            const rows = await store.listModerationLog(db, space.id, { limit: 100 });
            return {
                space: await shapeSpace(space, await membersOnly(space.members_only_owner)),
                entries: rows.map((r) => ({
                    id: r.id, action: r.action, rule: r.rule || null, reason: r.reason || null,
                    actor_role: r.actor_role, created_at: isoTime(r.created_at),
                    thread: r.thread_id && !r.thread_deleted_at ? { slug: r.thread_slug, title: r.thread_title, url: threadPath(space.slug, r.thread_slug) } : null,
                    post_id: r.post_id || null,
                })),
            };
        },

        /**
         * Upload an image to attach to a new thread or reply in this space { buffer, originalname } → { attachment }.
         * People only; PNG, JPEG, GIF or WebP by content, at most 8 MB; metadata (EXIF, GPS) stripped; stored in
         * OpenVibe.Media as a public med_ object the person owns. Name it in `attachments` when posting.
         */
        async uploadAttachment(v, spaceSlug, file) {
            if (!media || !media.configured) fail(503, 'attachments.unavailable', 'Images cannot be attached right now');
            const space = await spaceFor(v, spaceSlug);
            if (!person(v)) fail(401, 'auth.required', 'Sign in with your OpenVibe account to attach images');
            if (v.agent && v.agent.scope && v.agent.scope !== 'write') fail(403, 'agent.read_only', 'This agent was given read access only');
            mayPostIn(v, space);
            await requireMembership(v, space);
            if (!file || !Buffer.isBuffer(file.buffer) || !file.buffer.length) fail(400, 'attachments.missing', 'Choose an image');
            if (file.buffer.length > ATTACH_BYTES) fail(413, 'attachments.too_large', 'Images are limited to 8 MB');
            const mime = sniffImage(file.buffer);
            if (!mime) fail(415, 'attachments.unsupported', 'Attach a PNG, JPEG, GIF or WebP image');
            uploadLimiter.check(`s:${v.subject}`);
            if (v.agent) uploadLimiter.check(`a:${v.agent.by}`);
            const buffer = file.buffer;
            const filename = String(file.originalname || 'image').replace(/[^\w.\- ]+/g, '_').slice(0, 120) || 'image';
            let stored;
            try { stored = await media.uploadImage({ buffer, mime, filename, owner: v.subject }); } catch (err) {
                console.warn('[Forum] attachment upload failed:', err.message);
                fail(err.status === 413 || err.status === 415 ? err.status : 502, 'attachments.upload_failed', 'The image could not be stored. Try again.');
            }
            uploadLimiter.record(`s:${v.subject}`);
            if (v.agent) uploadLimiter.record(`a:${v.agent.by}`);
            await db.prepare('INSERT INTO attachments (media_id, owner_subject, filename, mime, size_bytes, url) VALUES (?, ?, ?, ?, ?, ?)')
                .run(stored.id, v.subject, filename, mime, buffer.length, stored.url);
            return { attachment: shapeAttachment({ media_id: stored.id, url: stored.url, filename, mime, size_bytes: buffer.length }) };
        },

        /**
         * Rate a post { reaction: agree|winner|funny|informative|friendly|sympathy|dumb|disgusting|bad_reading|late | null }.
         * One rating per person per post: the same one again takes it back, another replaces it. Not your own post,
         * not in a space with ratings off, not on a locked thread. → { post_id, mine, reactions }
         */
        async react(v, postId, body = {}) {
            if (!person(v)) fail(401, 'auth.required', 'Sign in to rate posts');
            const { post, thread, space } = await postFor(v, postId);
            if (space.reactions === 0) fail(403, 'space.reactions_off', 'Ratings are off in this forum');
            await requireMembership(v, space, thread);
            if (thread.locked && !await moderates(v, space)) fail(403, 'thread.locked', 'This thread is locked');
            if (post.author_subject === v.subject) fail(403, 'reaction.own_post', 'You cannot rate your own post');
            const reaction = body.reaction == null || body.reaction === '' ? null : String(body.reaction);
            if (reaction && !reactions.BY_KEY.has(reaction)) fail(400, 'reaction.invalid', `reaction is one of ${reactions.REACTIONS.map((r) => r.key).join(', ')}`);
            reactLimiter.check(`s:${v.subject}`);
            const mine = await reactions.setReaction(db, post.id, v.subject, reaction);
            reactLimiter.record(`s:${v.subject}`);
            const list = (await reactions.reactionsFor(db, [post.id], v.subject)).get(post.id) || [];
            return { post_id: post.id, mine, reactions: list.map((e) => ({ key: e.key, emoji: e.emoji, label: e.label, count: e.count, mine: e.mine })) };
        },

        /**
         * Crosspost a thread to another space { to: slug } — people. The new thread links back to the original and
         * quotes its opening; both show the link. Not members-only threads; not into roadmap spaces (staff excepted).
         */
        async crosspost(v, spaceSlug, threadSlug, body = {}) {
            const { space, thread } = await threadFor(v, spaceSlug, threadSlug);
            const w = writer(v);
            if (!w.author) fail(403, 'crosspost.person_only', 'Only people crosspost');
            await requireMembership(v, space, thread);
            if (thread.members_only_owner || space.members_only_owner) fail(403, 'crosspost.members_only', 'Members-only threads stay where they are');
            const target = await spaceFor(v, String(body.to || ''));
            if (target.id === space.id) fail(400, 'crosspost.same_space', 'Pick another forum');
            mayPostIn(v, target);
            await requireMembership(v, target);
            const kind = target.thread_kind || 'discussion';
            if (kind === 'roadmap' && !moderator(v)) fail(403, 'space.staff_threads', 'Roadmap items are added by staff');
            if (await store.countThreadsSince(db, w.author, '-1 day') >= threadsPerDay && threadsPerDay > 0) fail(429, 'request.rate_limited', `Daily thread limit reached (${threadsPerDay}/day)`);
            const opening = await db.prepare('SELECT body_markdown FROM posts WHERE thread_id = ? AND is_opening = 1').get(thread.id);
            const excerpt = markdownToText(opening ? opening.body_markdown : '', 400).split('\n').map((l) => `> ${l}`).join('\n');
            const text = `Crossposted from **${space.name}**: [${thread.title.replace(/[[\]]/g, '')}](${threadPath(space.slug, thread.slug)})${excerpt.trim() !== '>' ? `\n\n${excerpt}` : ''}`;
            const { thread: created } = await store.createThread(db, { space_id: target.id, title: thread.title, author_subject: w.author, origin: w.origin, body_markdown: text,
                kind, status: FIRST_STATUS[kind] || null, crosspost_of: thread.id, via_name: w.via && w.via.name, via_by: w.via && w.via.by });
            if (pulse) await hook(async () => await pulse.threadCreated(created, target));
            if (relay) await hook(async () => await relay.enqueueThread(created, target));
            const projections = await authors.projectionsFor([created.author_subject]);
            pingThread(target, created, { withSpace: true });
            return { thread: await shapeThread(created, target, v, projections, null) };
        },

        /** Quote a post into a reply: "**name** wrote:" and the post as a Markdown quote. → { markdown } */
        async quote(v, postId) {
            const { post, thread, space } = await postFor(v, postId);
            await requireMembership(v, space, thread);
            const projections = await authors.projectionsFor([post.author_subject]);
            const a = authors.author(post.author_subject, post.origin, projections, post.relay_author);
            const name = a ? (a.username ? `@${a.username}` : a.display_name || 'Someone') : 'Someone';
            const quoted = String(post.body_markdown || '').split('\n').slice(0, 40).map((l) => `> ${l}`).join('\n');
            return { markdown: `**${name}** wrote:\n${quoted}\n\n` };
        },

        /** A page view of a thread (the forum's Views): once per viewer per 30 minutes. */
        async recordView(threadId, viewerKey) {
            const key = `${threadId}|${viewerKey || '?'}`;
            const now = Date.now();
            const seen = viewSeen.get(key);
            if (seen && now - seen < 30 * 60 * 1000) return false;
            if (viewSeen.size > 50000) viewSeen.clear();
            viewSeen.set(key, now);
            await store.bumpViews(db, threadId);
            return true;
        },

        /** The categories of a space. */
        async categories(v, spaceSlug) {
            const space = await spaceFor(v, spaceSlug);
            return { space: space.slug, categories: (await store.listCategories(db, space.id)).map(shapeCategory) };
        },

        /** Create or change a category { slug, name, description?, position? } — moderators. */
        async putCategory(v, spaceSlug, slug, body = {}) {
            const space = await moderatedSpace(v, spaceSlug, 'manage categories');
            if (!CATEGORY_SLUG.test(String(slug || ''))) fail(400, 'category.invalid_slug', 'A category slug is 1 to 40 lowercase letters, digits and dashes');
            const name = cleanTitle(body.name);
            if (name.length < 2 || name.length > 40) fail(400, 'category.invalid_name', 'Category names are 2 to 40 characters');
            const description = body.description == null ? null : cleanTitle(body.description).slice(0, 200) || null;
            const position = Number.isInteger(Number(body.position)) ? Number(body.position) : 0;
            const category = shapeCategory(await store.upsertCategory(db, space.id, { slug, name, description, position }));
            pingSpace(space);
            return { category };
        },

        /** Delete a category — moderators. Its threads stay, without a category. */
        async deleteCategory(v, spaceSlug, slug) {
            const space = await moderatedSpace(v, spaceSlug, 'manage categories');
            if (!await store.deleteCategory(db, space.id, slug)) fail(404, 'category.not_found', 'No such category in this forum');
            pingSpace(space);
            return { ok: true };
        },

        /** Move a thread to a category { category: slug | null } — its author or a moderator. */
        async setThreadCategory(v, spaceSlug, threadSlug, body = {}) {
            const { space, thread } = await threadFor(v, spaceSlug, threadSlug);
            if (!(person(v) && thread.author_subject === v.subject) && !await moderates(v, space)) fail(403, 'thread.not_yours', 'Only the author or a moderator changes the category');
            await requireMembership(v, space, thread);
            const category = body.category ? await store.getCategory(db, space.id, body.category) : null;
            if (body.category && !category) fail(404, 'category.not_found', 'No such category in this forum');
            const next = await store.setThreadCategory(db, thread.id, category ? category.id : null);
            const projections = await authors.projectionsFor([next.author_subject]);
            pingThread(space, next);
            return { thread: await shapeThread(next, space, v, projections, null) };
        },

        /** A request's or roadmap item's status { status } — moderators. */
        async setThreadStatus(v, spaceSlug, threadSlug, body = {}) {
            const { space, thread } = await threadFor(v, spaceSlug, threadSlug);
            if (!await moderates(v, space)) fail(403, 'capability.denied', 'Only moderators change a status');
            const statuses = STATUSES[thread.kind] || [];
            if (!statuses.includes(body.status)) fail(400, 'thread.invalid_status', statuses.length ? `status is one of ${statuses.join(', ')}` : 'This thread has no status');
            const fields = moderation.fields(body);
            const next = await db.tx(async () => {
                const r = await store.setThreadStatus(db, thread.id, body.status);
                if (r.status !== thread.status) await logModeration(v, space, { thread, action: 'status', ...fields });
                return r;
            });
            const projections = await authors.projectionsFor([next.author_subject]);
            pingThread(space, next);
            return { thread: await shapeThread(next, space, v, projections, null) };
        },

        /**
         * The achievement card over a thread's page, from the page's last lookup (the route asks it after everything
         * else, the AI training answers included; a newer answer that came in during it is applied after, with nothing
         * more awaited): an answer that withdrew the item (404) or could not be had (503) withholds the whole page.
         */
        async achievement(v, spaceSlug, threadSlug) {
            const { thread } = await threadFor(v, spaceSlug, threadSlug);
            const linked = await db.prepare("SELECT ref_service, ref_type, ref_id FROM comment_threads WHERE forum_thread_id = ?").get(thread.id);
            if (!isAchievementRef(linked)) return null;
            const ref = { service: linked.ref_service, type: linked.ref_type, id: linked.ref_id };
            return require('../render/achievement').cardOf(ref, await publicAchievement(ref));
        },

        /** A thread with a page of its posts. ?page= */
        async getThread(v, spaceSlug, threadSlug, q = {}) {
            const { space, thread } = await threadFor(v, spaceSlug, threadSlug);
            await requireMembership(v, space, thread);
            const page = Math.max(parseInt(q.page, 10) || 1, 1);
            const { rows, total } = await store.listPosts(db, thread.id, { limit: POSTS_PER_PAGE, offset: (page - 1) * POSTS_PER_PAGE });
            const projections = await authors.projectionsFor([thread.author_subject, thread.members_only_owner, space.members_only_owner, ...rows.map((p) => p.author_subject)]);
            const votes = await myVotes(db, 'thread', [thread.id], v && v.subject);
            const ids = rows.map((p) => p.id);
            const att = await attachmentsOf(ids);
            const pasted = await pastesOf(ids);
            for (const [id, cards] of await linkedPastes(rows, pasted)) pasted.set(id, cards);
            const rated = space.reactions !== 0 ? await reactions.reactionsFor(db, ids, person(v) ? v.subject : null) : new Map();
            const authorSubjects = rows.map((p) => p.author_subject);
            const stats = await store.authorStats(db, authorSubjects);
            const received = space.reactions !== 0 ? await reactions.receivedBy(db, authorSubjects) : new Map();
            const raterProjections = await authors.projectionsFor([...rated.values()].flatMap((l) => l.flatMap((e) => e.raters)));
            const mod = await moderates(v, space);
            const out = {
                space: { ...await shapeSpace(space, await membersOnly(space.members_only_owner, projections)), ...await placeOf(space) },
                thread: await shapeThread(thread, space, v, projections, votes),
                posts: rows.map((p) => {
                    const sp = shapePost(p, v, projections, att, pasted, mod);
                    const st = p.author_subject ? stats.get(p.author_subject) : null;
                    sp.author_stats = st ? { posts: st.posts, first_post_at: isoTime(st.first_post_at), ratings: received.get(p.author_subject) || [] } : null;
                    sp.reactions = p.deleted_at ? [] : (rated.get(p.id) || []).map((e) => ({ key: e.key, emoji: e.emoji, label: e.label, group: e.group, count: e.count, mine: e.mine,
                        raters: e.raters.map((sub) => { const pr = raterProjections.get(sub); return pr ? (pr.display_name || pr.username) : null; }).filter(Boolean) }));
                    sp.can_react = space.reactions !== 0 && !p.deleted_at && person(v) && p.author_subject !== v.subject && (!thread.locked || mod);
                    return sp;
                }),
                reactions: space.reactions !== 0 ? reactions.REACTIONS : [],
                crosspost: await crosspostInfo(v, thread),
                categories: (await store.listCategories(db, space.id)).map(shapeCategory),
                attachments: { enabled: !!(media && media.configured), max: ATTACH_MAX, max_bytes: ATTACH_BYTES },
                page, per_page: POSTS_PER_PAGE, pages: Math.max(Math.ceil(total / POSTS_PER_PAGE), 1), total,
                viewer: {
                    signed_in: person(v),
                    can_reply: (person(v) || (v && v.origin === 'ai' && v.kind === 'service')) && (!thread.locked || mod) && (space.visibility !== 'staff' || moderator(v)),
                    can_vote: person(v) && !thread.locked && space.votes !== 0,
                    can_moderate: mod,
                    can_delete: mod || (person(v) && thread.author_subject === v.subject),
                    can_gate: mod || (person(v) && thread.author_subject === v.subject),
                    can_label: mod || (person(v) && thread.author_subject === v.subject),
                },
            };
            // The read's last word: an achievement withdrawn (404) or unanswerable (503) meanwhile discards what was read.
            const achievementRef = achievementOf(space.slug, thread.external_key);
            if (achievementRef) await publicAchievement(achievementRef);
            return out;
        },

        /**
         * Whose words stand on a page of a thread (getThread's answer), for the AI training signals: the thread's author
         * (its title is on every page), every post's author that is not deleted, the owner of each paste a post shows,
         * for a crosspost the authors of the thread it copied (its title and quoted opening), and the authors of the
         * copies listed in crosspost.to (their titles stand there; the authors read with them). AI and Discord-relayed words name no Network person.
         */
        async voicesOn(out) {
            const people = new Set();
            const add = (s) => { if (typeof s === 'string' && s) people.add(s); };
            add(out && out.thread && out.thread.author && out.thread.author.subject);
            if (out && out.thread) for (const s of (await crosspostAuthors([out.thread])).get(String(out.thread.id)) || []) add(s);
            const to = out && out.crosspost && out.crosspost.to;
            if (Array.isArray(to) && to.length) {
                // The authors read with these titles (crosspostInfo); not querying again, so a copy deleted since still counts.
                const copiers = copyAuthorsOf.get(to);
                if (!copiers) throw new Error('crosspost copies listed without their authors');
                for (const s of copiers) add(s);
            }
            const slugs = new Set();
            for (const p of (out && out.posts) || []) {
                if (p.deleted) continue;
                add(p.author && p.author.subject);
                for (const c of p.pastes || []) slugs.add(c.slug);
            }
            if (slugs.size) {
                const rows = await db.prepare(`SELECT owner_subject FROM pastes WHERE slug IN (${[...slugs].map(() => '?').join(', ')})`).all(...slugs);
                for (const r of rows) add(r.owner_subject);
            }
            return [...people];
        },

        /** The authors whose words crossposts copied, for the feeds and /llms-full.txt (crosspostAuthors). */
        crosspostAuthors,

        /**
         * New thread { title, body, members_only? } → { thread, post }. members_only: true gates it to
         * the author's own VIP members; { owner } names the creator (moderators, or the author themselves).
         */
        /** Follow a forum or stop (server/forum/follows.js): a signed-in person, a forum they can read. */
        async follow(v, spaceSlug, on) {
            if (!person(v)) fail(401, 'follow.sign_in_required', 'Sign in to follow a forum');
            if (!follows) fail(503, 'follow.unavailable', 'Following forums is not available right now');
            const space = await spaceFor(v, spaceSlug);
            return { space, ...(await follows.set(space.id, v.subject, !!on)) };
        },

        /** { following, followers, signedIn } for a forum's Follow button; null where following is not offered. */
        async followState(v, spaceSlug) {
            if (!follows) return null;
            const space = await spaceFor(v, spaceSlug);
            return { ...(await follows.state(space.id, person(v) ? v.subject : null)), signedIn: person(v) };
        },

        /** The board index's statistics (12-11): public boards only, item boards' remote audiences left out. */
        async indexStats() {
            const HIDDEN = "('videos', 'clips', 'pictures')";
            const row = await db.prepare(`SELECT
                (SELECT COUNT(*) FROM threads t JOIN spaces s ON s.id = t.space_id
                   WHERE t.deleted_at IS NULL AND t.members_only_owner IS NULL AND s.visibility = 'public' AND s.members_only_owner IS NULL AND s.slug NOT IN ${HIDDEN}) AS topics,
                (SELECT COUNT(*) FROM posts p JOIN threads t ON t.id = p.thread_id JOIN spaces s ON s.id = t.space_id
                   WHERE p.deleted_at IS NULL AND t.deleted_at IS NULL AND t.members_only_owner IS NULL AND s.visibility = 'public' AND s.members_only_owner IS NULL AND s.slug NOT IN ${HIDDEN}) AS posts,
                (SELECT COUNT(DISTINCT p.author_subject) FROM posts p WHERE p.deleted_at IS NULL AND p.author_subject IS NOT NULL AND p.origin = 'user') AS people`).get();
            const [newest] = await keepAroundPublic(async (limit, offset) => await db.prepare(`SELECT t.title, t.slug, t.external_key, s.slug AS space, s.slug AS space_slug
                FROM threads t JOIN spaces s ON s.id = t.space_id
                WHERE t.deleted_at IS NULL AND t.members_only_owner IS NULL AND s.visibility = 'public' AND s.members_only_owner IS NULL AND s.slug NOT IN ${HIDDEN}
                ORDER BY t.created_at DESC, t.id DESC LIMIT ? OFFSET ?`).all(limit, offset), 1);
            return { topics: Number(row.topics) || 0, posts: Number(row.posts) || 0, people: Number(row.people) || 0,
                newest: newest ? { title: newest.title, url: `/forum/${newest.space}/${newest.slug}` } : null };
        },

        async createThread(v, spaceSlug, body = {}) {
            const space = await spaceFor(v, spaceSlug);
            if (['pictures', 'videos', 'clips', 'pastes', 'around'].includes(space.slug)) fail(403, 'space.item_threads_only', 'Item discussions begin with a comment on the item');
            const w = writer(v);
            mayPostIn(v, space);
            await requireMembership(v, space);
            const gate = gateOwner(v, body.members_only, w.author, await moderates(v, space));
            const kind = space.thread_kind || 'discussion';
            if (kind === 'roadmap' && !moderator(v)) fail(403, 'space.staff_threads', 'Roadmap items are added by staff. Reply to one, or suggest something in Feedback');
            const category = body.category ? await store.getCategory(db, space.id, body.category) : null;
            if (body.category && !category) fail(404, 'category.not_found', 'No such category in this forum');
            const title = cleanTitle(body.title);
            if (title.length < TITLE_MIN || title.length > TITLE_MAX) fail(400, 'thread.invalid_title', `Titles are ${TITLE_MIN} to ${TITLE_MAX} characters`);
            const labels = body.labels === undefined || body.labels === null ? null : contentLabels.parseLabels(body.labels);
            if (body.labels !== undefined && body.labels !== null && labels === null) fail(400, 'thread.labels_invalid', `Labels are from this list: ${contentLabels.LABELS.join(', ')}`);
            const withFiles = [body.pictures, body.attachments].some((x) => (Array.isArray(x) ? x.length > 0 : x != null));
            const text = cleanBody(body.body != null ? body.body : body.body_markdown, { allowEmpty: withFiles });
            const pictureRows = await preparePictures(w, body.pictures);
            const listed = Array.isArray(body.attachments) ? body.attachments : (body.attachments == null ? [] : [body.attachments]);
            const images = await claimable(w, [...listed, ...pictureRows.map((x) => x.media_id)]);
            const pasteRows = await claimPastes(body.pastes);
            // "You just posted that" means the same name and the same pictures: a picture-only post that no description of
            // the person's names (an AI one or none) is called "Shared a picture · <minute>", and two different pictures
            // under that name are two posts (plan 115). The same pictures twice never get here: claimable() refuses them.
            const repeatKey = images.length ? `${title}\n${images.map((x) => x.media_id).join(',')}` : title;
            if (w.key) {
                checkWrite(threadLimiter, w, repeatKey);
                if (threadsPerDay > 0 && await store.countThreadsSince(db, w.author, '-1 day') >= threadsPerDay) fail(429, 'request.rate_limited', `Daily thread limit reached (${threadsPerDay}/day)`);
            }
            const { thread, post } = await store.createThread(db, { space_id: space.id, title, author_subject: w.author, origin: w.origin, body_markdown: text, members_only_owner: gate,
                kind, status: FIRST_STATUS[kind] || null, category_id: category ? category.id : null, content_labels: labels && labels.length ? contentLabels.shape(labels) : null,
                via_name: w.via && w.via.name, via_by: w.via && w.via.by });
            recordWrite(threadLimiter, w, repeatKey);
            await attach(images, post.id);
            await attachPastes(pasteRows, post.id);
            if (pulse) await hook(async () => await pulse.threadCreated(thread, space, { text, picture: images[0] && images[0].url }));
            if (relay) await hook(async () => await relay.enqueueThread(thread, space));
            if (follows) await hook(async () => await follows.threadCreated(thread, space));
            const projections = await authors.projectionsFor([thread.author_subject, thread.members_only_owner]);
            pingThread(space, thread, { withSpace: true });
            return { thread: await shapeThread(thread, space, v, projections, null), post: shapePost(post, v, projections, await attachmentsOf([post.id]), await pastesOf([post.id])) };
        },

        /** Media's composer files have already been checked and kept for this person by the posts route. */
        async attachComposerFiles(v, postId, files) {
            if (!person(v) || !v.subject) fail(401, 'post.sign_in_required', 'Sign in to attach files');
            const start = await db.prepare('SELECT COALESCE(MAX(position), -1) AS position FROM attachments WHERE post_id = ?').get(postId);
            for (const [index, f] of files.entries()) {
                await db.prepare(`INSERT INTO attachments (media_id, owner_subject, post_id, position, filename, mime, size_bytes, url)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(f.id, v.subject, postId, Number(start.position) + index + 1, f.name, f.mime, f.size, f.url);
            }
        },

        /** Reply { body } → { post } */
        async reply(v, spaceSlug, threadSlug, body = {}) {
            const { space, thread } = await threadFor(v, spaceSlug, threadSlug);
            const w = writer(v);
            mayPostIn(v, space);
            await requireMembership(v, space, thread);
            if (thread.locked && !await moderates(v, space)) fail(403, 'thread.locked', 'This thread is locked');
            // Platform blocks: nobody replies in a thread whose author blocked them.
            await blocks.refuseIfBlocked(db, [thread.author_subject], w.author, 'reply in this thread');
            const text = cleanBody(body.body != null ? body.body : body.body_markdown);
            const linked = await db.prepare('SELECT access_id FROM comment_threads WHERE forum_thread_id = ?').get(thread.id);
            if (linked) {
                if (!commentService) fail(503, 'comments.unavailable', 'Comments are unavailable');
                const pictureRows = await preparePictures(w, body.pictures);
                const listed = Array.isArray(body.attachments) ? body.attachments : (body.attachments == null ? [] : [body.attachments]);
                const images = await claimable(w, [...listed, ...pictureRows.map((x) => x.media_id)]);
                checkWrite(postLimiter, w, text);
                const out = await commentService.add(v, linked.access_id, { message: text });
                recordWrite(postLimiter, w, text);
                const post = await store.getPost(db, (await commentStore.getComment(db, out.comment.id)).forum_post_id);
                await attach(images, post.id);
                const projections = await authors.projectionsFor([post.author_subject]);
                const position = (await db.prepare('SELECT COUNT(*) AS c FROM posts WHERE thread_id = ? AND id <= ?').get(thread.id, post.id)).c;
                const page = Math.max(Math.ceil(position / POSTS_PER_PAGE), 1);
                pingThread(space, thread);
                return { post: shapePost(post, v, projections, await attachmentsOf([post.id]), null), page,
                    url: `${threadUrl(space, thread)}${page > 1 ? `?page=${page}` : ''}#post-${post.id}` };
            }
            const pictureRows = await preparePictures(w, body.pictures);
            const listed = Array.isArray(body.attachments) ? body.attachments : (body.attachments == null ? [] : [body.attachments]);
            const images = await claimable(w, [...listed, ...pictureRows.map((x) => x.media_id)]);
            const pasteRows = await claimPastes(body.pastes);
            checkWrite(postLimiter, w, text);
            const post = await store.addPost(db, { thread_id: thread.id, author_subject: w.author, origin: w.origin, body_markdown: text, via_name: w.via && w.via.name, via_by: w.via && w.via.by });
            recordWrite(postLimiter, w, text);
            await attach(images, post.id);
            await attachPastes(pasteRows, post.id);
            if (pulse) await hook(async () => await pulse.postCreated(post, thread, space, { picture: images[0] && images[0].url }));
            if (relay) await hook(async () => await relay.enqueuePost(post, thread, space));
            const projections = await authors.projectionsFor([post.author_subject]);
            // Where the new post lands: its page in the thread (posts are numbered in id order).
            const position = (await db.prepare('SELECT COUNT(*) AS c FROM posts WHERE thread_id = ? AND id <= ?').get(thread.id, post.id)).c;
            const page = Math.max(Math.ceil(position / POSTS_PER_PAGE), 1);
            pingThread(space, thread);
            return { post: shapePost(post, v, projections, await attachmentsOf([post.id]), await pastesOf([post.id])), page, url: `${threadUrl(space, thread)}${page > 1 ? `?page=${page}` : ''}#post-${post.id}` };
        },

        /** Edit { body } — the author (not on a locked thread) or a moderator. */
        async editPost(v, postId, body = {}) {
            const { post, thread, space } = await postFor(v, postId, { ownWords: true });
            await requireMembership(v, space, thread);
            const mine = person(v) && post.author_subject === v.subject;
            const mod = await moderates(v, space);
            if (!mine && !mod) fail(403, 'post.not_yours', 'Only the author or a moderator edits a post');
            if (thread.locked && !mod) fail(403, 'thread.locked', 'This thread is locked');
            if (post.comment_id) {
                if (!mine) fail(403, 'comment.not_yours', 'Only the author can edit a comment');
                const text = cleanBody(body.body != null ? body.body : body.body_markdown);
                await store.editPost(db, post.id, text, v.subject || v.service || null);
                await commentStore.editComment(db, post.comment_id, text, await announceComment(post.comment_id));
                const next = await store.getPost(db, post.id);
                const projections = await authors.projectionsFor([next.author_subject]);
                pingThread(space, thread);
                return { post: shapePost(next, v, projections, null, null, mod) };
            }
            const next = await store.editPost(db, post.id, cleanBody(body.body != null ? body.body : body.body_markdown), v.subject || v.service || null);
            if (relay && next && next.revision !== post.revision) await hook(async () => await relay.enqueueEdit(next));
            const projections = await authors.projectionsFor([next.author_subject]);
            pingThread(space, thread);
            return { post: shapePost(next, v, projections, null, null, mod) };
        },

        /** Edit history — the author or a moderator. */
        async postVersions(v, postId) {
            const { post, thread, space } = await postFor(v, postId);
            await requireMembership(v, space, thread);
            if (!(person(v) && post.author_subject === v.subject) && !await moderates(v, space)) fail(403, 'post.not_yours', 'Only the author or a moderator sees the history');
            const list = (await store.listPostVersions(db, post.id)).map((r) => ({ ...r, created_at: isoTime(r.created_at) }));
            return { revision: post.revision, versions: list.length ? list : [{ revision: post.revision, body_markdown: post.body_markdown, edited_by: post.author_subject, created_at: isoTime(post.created_at) }] };
        },

        /** Delete a post — the author or a moderator. Deleting the opening post deletes the thread. */
        async deletePost(v, postId, body = {}) {
            const { post, thread, space } = await postFor(v, postId, { ownWords: true });
            const mine = person(v) && post.author_subject === v.subject;
            if (!mine && !await moderates(v, space)) fail(403, 'post.not_yours', 'Only the author or a moderator deletes a post');
            if (post.is_opening) return await removeThread(v, thread, space, body);
            if (post.comment_id) {
                const refs = await db.prepare('SELECT media_id FROM comment_attachments WHERE comment_id = ?').all(post.comment_id);
                await commentStore.softDeleteComment(db, post.comment_id, v.subject || v.service || null, await announceComment(post.comment_id));
                if (media && typeof media.deleteObject === 'function') for (const ref of refs) {
                    try { await media.deleteObject(ref.media_id); } catch (err) { console.warn('[Forum] linked attachment cleanup failed:', err.message); }
                }
                pingThread(space, thread);
                return { ok: true, id: post.id };
            }
            // Its author's own reply can be undone for two minutes (plan §U.2): hidden now, the words kept until then.
            // The chat rooms it was relayed to lose it now (a restore brings back the forum reply, not the relay copy).
            if (mine) {
                const undo = require('../comments/undo');
                const until = Date.now() + undo.UNDO_MS;
                await store.hidePostForUndo(db, post.id, undo.stamp(until));
                if (pulse) await hook(async () => await pulse.postGone(post.id));
                if (relay) await hook(async () => await relay.enqueueDelete(thread.id, post.id, 'deleted by its author'));
                pingThread(space, thread);
                return { ok: true, id: post.id, undo: { until: new Date(until).toISOString(), restore: `/api/v1/posts/${post.id}/restore` } };
            }
            const fields = moderation.fields(body);
            await db.tx(async () => {
                await store.softDeletePost(db, post.id);
                if (!mine) {
                    await events.moderationAction(v, 'post.deleted', { type: 'post', id: String(post.id), owner_subject: post.author_subject || null }, { details: { thread: String(thread.id) } });
                    await logModeration(v, space, { thread, post, action: 'delete', ...fields });
                }
            });
            if (pulse) await hook(async () => await pulse.postGone(post.id));
            if (relay) await hook(async () => await relay.enqueueDelete(thread.id, post.id, mine ? 'deleted by its author' : 'deleted by a moderator'));
            pingThread(space, thread);
            return { ok: true, id: post.id };
        },

        /** POST /api/v1/posts/:id/restore: its author brings back a reply they deleted, inside two minutes. → { ok, id } */
        async restorePost(v, postId) {
            if (!person(v)) fail(401, 'auth.required', 'Sign in to bring a reply back');
            const undo = require('../comments/undo');
            const row = await store.getUndoablePost(db, String(postId), undo.stamp(Date.now()));
            if (!row) fail(410, 'post.gone', 'This reply can no longer be brought back');
            if (row.author_subject !== v.subject) fail(403, 'post.not_yours', 'Only its author brings a reply back');
            const back = await store.unhidePost(db, row.id);
            if (!back) fail(410, 'post.gone', 'This reply can no longer be brought back');
            return { ok: true, id: back.id };
        },

        /** True while `postId` is its viewer's own deleted reply, inside the undo window (the page's Undo bar). */
        async canRestorePost(v, postId) {
            if (!person(v) || !/^\d{1,15}$/.test(String(postId || ''))) return false;
            const undo = require('../comments/undo');
            const row = await store.getUndoablePost(db, String(postId), undo.stamp(Date.now()));
            return Boolean(row && row.author_subject === v.subject);
        },

        /** Delete a thread — its author or a moderator. */
        async deleteThread(v, spaceSlug, threadSlug, body = {}) {
            const { space, thread } = await threadFor(v, spaceSlug, threadSlug);
            return await removeThread(v, thread, space, body);
        },

        /** Vote { value: 1 | -1 | 0 } → { score, upvotes, downvotes, my_vote } */
        async voteThread(v, spaceSlug, threadSlug, body = {}) {
            const value = parseVote(body.value);
            if (value === null) fail(400, 'vote.invalid', 'value must be 1, -1 or 0');
            if (!person(v)) fail(401, 'auth.required', 'Sign in to vote');
            const { space, thread } = await threadFor(v, spaceSlug, threadSlug);
            if (space.votes === 0) fail(403, 'space.votes_off', 'Votes are off in this forum');
            await requireMembership(v, space, thread);
            if (thread.locked) fail(403, 'thread.locked', 'This thread is locked');
            voteLimiter.check(`s:${v.subject}`);
            const out = await applyVote(db, 'thread', thread.id, v.subject, value);
            voteLimiter.record(`s:${v.subject}`);
            return { thread_id: thread.id, ...out };
        },

        /** Pin / lock { pinned?, locked? } — moderators. */
        async moderateThread(v, spaceSlug, threadSlug, body = {}) {
            const { space, thread } = await threadFor(v, spaceSlug, threadSlug);
            if (!await moderates(v, space)) fail(403, 'capability.denied', 'Only moderators pin or lock threads');
            const flags = {};
            if (body.pinned !== undefined) flags.pinned = !!body.pinned;
            if (body.locked !== undefined) flags.locked = !!body.locked;
            if (!Object.keys(flags).length) fail(400, 'thread.nothing_to_change', 'Send pinned and/or locked');
            const fields = moderation.fields(body);
            const next = await db.tx(async () => {
                const r = await store.setThreadFlags(db, thread.id, flags);
                if (flags.locked !== undefined && !!thread.locked !== flags.locked) {
                    await events.moderationAction(v, flags.locked ? 'thread.locked' : 'thread.unlocked', { type: 'thread', id: String(thread.id), owner_subject: thread.author_subject || null });
                    await logModeration(v, space, { thread, action: flags.locked ? 'lock' : 'unlock', ...fields });
                }
                if (flags.pinned !== undefined && !!thread.pinned !== flags.pinned) {
                    await logModeration(v, space, { thread, action: flags.pinned ? 'pin' : 'unpin', ...fields });
                }
                return r;
            });
            const projections = await authors.projectionsFor([next.author_subject]);
            pingThread(space, next);
            return { thread: await shapeThread(next, space, v, projections, null) };
        },

        /**
         * Members-only for a thread { owner: 'usr_…' | null } (or { members_only: … }). Its author gates
         * it to themselves (and opens it again); moderators name any creator. Gating takes it out of
         * Pulse, cancels pending Discord relay deliveries, and makes the paste its opening post made private.
         */
        async setThreadMembersOnly(v, spaceSlug, threadSlug, body = {}) {
            const { space, thread } = await threadFor(v, spaceSlug, threadSlug);
            const mine = person(v) && thread.author_subject === v.subject;
            const mod = await moderates(v, space);
            if (!mine && !mod) fail(403, 'thread.not_yours', 'Only the author or a moderator makes a thread members-only');
            await requireMembership(v, space, null);
            const requested = body.members_only !== undefined ? body.members_only : body.owner;
            const owner = gateOwner(v, requested === undefined ? null : requested, thread.author_subject, mod);
            if (!owner && thread.members_only_owner && !mod && thread.members_only_owner !== v.subject) fail(403, 'members_only.not_yours', 'Only the creator it is gated to, or a moderator, opens it again');
            // The gate and its paste change together: a gated status never leaves its paste public.
            const next = await db.tx(async () => {
                const row = await store.setThreadMembersOnly(db, thread.id, owner);
                if (owner) await closeGatedPastes('t.id = ?', thread.id);
                return row;
            });
            if (owner) await hideGated([thread.id]);
            const projections = await authors.projectionsFor([next.author_subject, next.members_only_owner]);
            pingThread(space, thread);
            pingThread(space, next);
            return { thread: await shapeThread(next, space, v, projections, null) };
        },

        /**
         * A thread's content labels { labels: [...] } (L1), by its author or a moderator. A suggestion they confirm leaves
         * `suggested`. → { thread }
         */
        async setThreadLabels(v, spaceSlug, threadSlug, body = {}) {
            const { space, thread } = await threadFor(v, spaceSlug, threadSlug);
            const mine = person(v) && thread.author_subject === v.subject;
            const mod = await moderates(v, space);
            if (!mine && !mod) fail(403, 'thread.not_yours', 'Only the author or a moderator labels a thread');
            await requireMembership(v, space, thread);
            const labels = contentLabels.parseLabels(body.labels);
            if (labels === null) fail(400, 'thread.labels_invalid', `Labels are from this list: ${contentLabels.LABELS.join(', ')}`);
            const next = await store.setThreadLabels(db, thread.id, contentLabels.confirmed(thread.content_labels, labels));
            const projections = await authors.projectionsFor([next.author_subject, next.members_only_owner]);
            pingThread(space, next);
            return { thread: await shapeThread(next, space, v, projections, null) };
        },

        /** Members-only for a whole space { owner: 'usr_…' | null } — moderators. */
        async setSpaceMembersOnly(v, spaceSlug, body = {}) {
            const space = await moderatedSpace(v, spaceSlug, 'make it members-only');
            const requested = body.members_only !== undefined ? body.members_only : body.owner;
            const owner = gateOwner(v, requested === undefined ? null : requested, null, true);
            const next = await db.tx(async () => {
                const row = await store.setSpaceMembersOnly(db, space.id, owner);
                if (owner) await closeGatedPastes('t.space_id = ?', space.id);
                return row;
            });
            if (owner) await hideGated((await db.prepare('SELECT id FROM threads WHERE space_id = ?').all(space.id)).map((r) => r.id));
            pingSpace(space);
            pingSpace(next);
            return { space: await shapeSpace(next, await membersOnly(next.members_only_owner)) };
        },

        /** Latest threads in public spaces, with their opening post (sitemap, feeds). */
        async recentPublic({ limit = 50, space = null } = {}) {
            const rows = await keepAroundPublic((n, offset) => store.recentThreads(db, { visibilities: ['public'], limit: n, offset, spaceSlug: space }), limit);
            const opening = db.prepare('SELECT body_markdown FROM posts WHERE thread_id = ? AND is_opening = 1');
            return (await Promise.all(rows.map(async (t) => ({ ...t, opening: (await opening.get(t.id) || {}).body_markdown || '' }))));
        },

        /** When anything last happened in a public thread (a new thread or a reply), or null: one indexed read. */
        async newestPublicActivity() {
            const [t] = await keepAroundPublic((n, offset) => store.activeThreads(db, { limit: n, offset }), 1);
            return t ? t.last_activity_at : null;
        },

        /** Public, open spaces (sitemap, feeds): members-only spaces are left out. */
        async publicSpaces() { return (await Promise.all((await store.listSpaces(db, ['public'])).filter((s) => !s.members_only_owner).map(async (s) => await shapeSpace(s)))); },

        /** The newest threads in public, open spaces, with author names, for the network menu card's fallback. */
        async newestPublic(limit = 12) {
            const rows = await keepAroundPublic((n, offset) => store.recentThreads(db, { visibilities: ['public'], limit: n, offset }), limit);
            const projections = await authors.projectionsFor(rows.map((r) => r.author_subject));
            return rows.map((r) => ({ ...r, author: authors.author(r.author_subject, r.origin, projections) }));
        },

        /** The six threads with the most live replies in the last seven days, for the network menu card. */
        async hotThisWeek(limit = 6) {
            const since = new Date(Date.now() - 7 * 24 * 60 * 60_000).toISOString().replace('T', ' ').slice(0, 19);
            return (await keepAroundPublic((n, offset) => store.hotThisWeek(db, { since, limit: n, offset }), limit)).map((r) => ({ ...r, replies: Number(r.replies) || 0 }));
        },
    };
}

module.exports = { createForumService, THREADS_PER_PAGE, POSTS_PER_PAGE, STATUSES, ATTACH_MAX, ALT_SOURCES, sniffImage, STYLES, REACTIONS: reactions.REACTIONS };
