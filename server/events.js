'use strict';
const { isAchievementRef } = require('./comments/achievement-refs');
/**
 * Community → OpenVibe.Events (contracts community.*@1, openvibe-contracts 0.35.0).
 *
 *   community.paste.created | updated | deleted     server/pastes/store.js
 *   community.thread.created, community.post.created server/forum/store.js
 *   community.comment.created                        server/comments/store.js
 *
 * Each event is written to Community's own outbox inside the SAME transaction as the change (the SDK
 * outbox refuses anything else), and a relay publishes it with Community's service token (audience
 * openvibe.events, capability events.event.publish). Events down: rows wait and are retried; a write
 * never waits on Events. Payloads carry ids, the owner/author subject, visibility and the public URL,
 * never a body, title or content. Envelope visibility is public only for public items.
 *
 * Off unless EVENTS_URL and OV_OAUTH_CLIENT_SECRET are set (EVENTS_PUBLISH=off disables it).
 */
const { createClient } = require('openvibe-sdk/core');
const { createServiceTokenClient } = require('openvibe-sdk/auth');
const { createEventsClient, createPgOutbox } = require('openvibe-sdk/events');
const config = require('./config');

let outbox = null;
let outboxDb = null;   // the handle enqueue() writes through (it joins the caller's ambient transaction)
let pruneTimer = null;
const stats = { queued: 0, lastError: null };
const PRUNE_EVERY_MS = 6 * 60 * 60 * 1000;

function init(db, { eventsUrl = process.env.EVENTS_URL, clientSecret = config.oauth && config.oauth.clientSecret, fetchImpl, intervalMs } = {}) {
    if (outbox) return outbox;
    if (process.env.EVENTS_PUBLISH === 'off' || !eventsUrl || !clientSecret) return null;
    const tokens = createServiceTokenClient({ tokenUrl: `${config.networkInternalUrl}/oauth/token`, clientId: (config.oauth && config.oauth.clientId) || 'community', clientSecret, fetch: fetchImpl });
    const client = createClient({ baseUrls: { events: String(eventsUrl).replace(/\/+$/, '') }, tokenProvider: tokens, fetch: fetchImpl, retries: 0 });
    outboxDb = db;
    // The PostgreSQL outbox (its table is in migrations/0001_initial.sql); several processes relay it safely (leases).
    outbox = createPgOutbox(db, {
        events: createEventsClient(client, { source: 'community' }),
        intervalMs: intervalMs || 2000,
        onError: (err) => { const m = err && err.message; if (m !== stats.lastError) console.warn('[Events] publish failed (will retry):', m); stats.lastError = m; },
    });
    outbox.start();
    pruneTimer = setInterval(() => { outbox.prune().catch(() => { /* next time */ }); }, PRUNE_EVERY_MS);
    if (pruneTimer.unref) pruneTimer.unref();
    outbox.pending().then((n) => console.log(`[Events] community to ${eventsUrl} (${n} pending)`), () => {});
    return outbox;
}

const subjectRef = (sub) => (sub && /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(sub) ? { type: 'user', id: sub } : (sub && /^gst_/.test(sub) ? { type: 'guest', id: sub } : null));

/**
 * Queue one event. MUST run inside the transaction that makes the change; throws if the insert fails,
 * so the change rolls back with it. A no-op (null) while publishing is off.
 */
async function record(eventType, subject, payload, { isPublic = false, actor = null } = {}) {
    if (!outbox) return null;
    const env = await outbox.enqueue(outboxDb, {
        event_type: eventType,
        actor: actor || { type: 'service', id: 'community' },
        subject,
        visibility: isPublic ? 'public' : 'internal',
        priority: 'low',
        payload,
    });
    stats.queued++;
    outboxDb.afterCommit(() => outbox && outbox.kick());
    return env;
}

/**
 * Enqueue a prepared envelope (openvibe-sdk/share's share.* events) through the same outbox, joining
 * the caller's transaction. Off while the outbox is off; returns null then.
 */
async function publish(envelope) {
    if (!outbox) return null;
    const env = await outbox.enqueue(outboxDb, envelope);
    outboxDb.afterCommit(() => outbox && outbox.kick());
    return env;
}

// ── Builders (read the row as it is after the change) ─────────────────────────────
// The id alone: an event is a machine envelope, and the canonical title+id address would carry the title.
// Public means a public paste that does not burn: a link-only, private or burn paste's slug is what keeps it
// closed, and a public event reaches every realtime listener and app.
const pastePublic = (p) => !!p && p.visibility === 'public' && !Number(p.burn_after_read);
const pasteUrl = (p) => (pastePublic(p) && !p.deleted_at ? `${config.baseUrl}/p/${encodeURIComponent(p.public_id || p.slug)}` : null);
const actorOf = (sub) => { const r = subjectRef(sub); return r ? { type: r.type, id: r.id } : null; };

async function pasteCreated(p) {
    return await record('community.paste.created', { type: 'paste', id: p.slug }, {
        paste_id: p.slug, type: p.type === 'screenshot' ? 'screenshot' : 'paste', origin: ['user', 'ai', 'import'].includes(p.origin) ? p.origin : 'user',
        visibility: p.visibility || 'public', owner: subjectRef(p.owner_subject), url: pasteUrl(p),
    }, { isPublic: pastePublic(p), actor: actorOf(p.owner_subject) });
}
async function pasteUpdated(p, changed) {
    const list = [...new Set(changed)].filter((c) => ['title', 'content', 'language', 'visibility', 'is_nsfw', 'pinned'].includes(c));
    if (!list.length) return null;
    return await record('community.paste.updated', { type: 'paste', id: p.slug, revision: Number(p.revision) || 1 }, {
        paste_id: p.slug, changed: list, visibility: p.deleted_at ? 'deleted' : (p.visibility || 'public'), revision: Number(p.revision) || 1, url: pasteUrl(p),
    }, { isPublic: pastePublic(p) });
}
/**
 * The row as it was just before the delete. An Undo brings a paste back with the same slug and audience,
 * so the delete of a paste that was not public stays internal like its other events.
 */
async function pasteDeleted(p) {
    return await record('community.paste.deleted', { type: 'paste', id: p.slug }, { paste_id: p.slug }, { isPublic: pastePublic(p) });
}
// A thread or post is public only in a public space and outside a members-only thread (staff spaces count as members).
const forumVisibility = (thread, spaceVisibility) => (thread.members_only_owner || spaceVisibility !== 'public' ? 'members' : 'public');
async function threadCreated(thread, spaceSlug, spaceVisibility = 'public') {
    const visibility = forumVisibility(thread, spaceVisibility);
    return await record('community.thread.created', { type: 'thread', id: String(thread.id) }, {
        thread_id: Number(thread.id), space: spaceSlug, author: subjectRef(thread.author_subject), visibility,
        url: visibility === 'public' ? `${config.baseUrl}/forum/${encodeURIComponent(spaceSlug)}/${encodeURIComponent(thread.slug)}` : null,
    }, { isPublic: visibility === 'public', actor: actorOf(thread.author_subject) });
}
async function postCreated(post, thread, spaceSlug, spaceVisibility = 'public') {
    const visibility = forumVisibility(thread, spaceVisibility);
    return await record('community.post.created', { type: 'post', id: String(post.id) }, {
        post_id: Number(post.id), thread_id: Number(thread.id), space: spaceSlug, author: subjectRef(post.author_subject), visibility,
        url: visibility === 'public' ? `${config.baseUrl}/forum/${encodeURIComponent(spaceSlug)}/${encodeURIComponent(thread.slug)}#p${post.id}` : null,
    }, { isPublic: visibility === 'public', actor: actorOf(post.author_subject) });
}
/**
 * Public only when the item the thread belongs to is known to be public (itemPublic: comments/store.js
 * refIsPublic): the thread's access id and its ref (an unlisted paste's slug, a private VOD's id) are
 * what keep a private item's comments private, and public events reach every realtime listener and app.
 */
async function commentCreated(comment, cthread, { itemPublic = false } = {}) {
    const visibility = ['public', 'hidden', 'locked'].includes(cthread.visibility) ? cthread.visibility : 'public';
    const isPublic = visibility !== 'hidden' && !!itemPublic;
    return await record('community.comment.created', { type: 'comment', id: String(comment.id) }, {
        comment_id: Number(comment.id), thread_access_id: String(cthread.access_id), ref: { service: cthread.ref_service, type: cthread.ref_type, id: String(cthread.ref_id) },
        author: subjectRef(comment.author_subject), visibility, url: isPublic ? `${config.baseUrl}/c/${encodeURIComponent(cthread.access_id)}` : null,
    }, { isPublic, actor: actorOf(comment.author_subject) });
}

/**
 * Public group invalidation; the event contains no discussion text or participant identity. Queued only when the
 * caller has just asked Network and it still lists the achievement as public (`itemPublic`, forum-links.js
 * achievementPublicNow): a withdrawn item, or one Network could not answer for, is never announced; nor a hidden thread.
 */
async function achievementChanged(thread, { itemPublic = false } = {}) {
    if (!thread || !isAchievementRef(thread) || thread.visibility === 'hidden' || itemPublic !== true) return null;
    return record('community.achievement.changed', { type: 'achievement', id: thread.ref_id }, {
        ref: { service: thread.ref_service, type: thread.ref_type, id: thread.ref_id },
    }, { isPublic: true });
}

/**
 * A staff action on someone else's content: community.moderation.action, for the network's
 * moderation audit log (ADR-022). Call inside the same transaction as the change. Never the content.
 */
async function moderationAction(v, action, target, { reason = null, details = {} } = {}) {
    const actorSubject = v && v.subject ? v.subject : null;
    const t = { type: target.type, id: String(target.id).slice(0, 200), ...(target.owner_subject !== undefined ? { owner_subject: target.owner_subject || null } : {}) };
    return await record('community.moderation.action', { type: 'moderation_action', id: `${t.type}:${t.id}`.slice(0, 200) },
        { action, target: t, actor_subject: actorSubject, reason: reason ? String(reason).slice(0, 500) : null, details: details || {} },
        { actor: actorOf(actorSubject) || (v && v.service ? { type: 'service', id: String(v.service) } : null) });
}

/** Synchronous: whether the relay is on, and what this process queued. */
function status() {
    if (!outbox) return { enabled: false };
    return { enabled: true, queued_since_boot: stats.queued, last_error: stats.lastError };
}
/** status() with the outbox's backlog (rows not sent yet, rows Events refused). */
async function backlog() {
    if (!outbox) return { enabled: false };
    return { ...status(), pending: await outbox.pending(), rejected: await outbox.rejected() };
}
/**
 * Graceful stop (server/index.js): no further sends; resolves when the send in progress has finished.
 * Rows written after this (a request that was still finishing) stay in the outbox for the next start.
 */
function stop() {
    if (pruneTimer) clearInterval(pruneTimer);
    pruneTimer = null;
    return outbox ? outbox.stop() : Promise.resolve();
}
function _reset() { if (outbox) outbox.stop(); outbox = null; outboxDb = null; stats.queued = 0; stats.lastError = null; }

module.exports = { achievementChanged, init, record, publish, moderationAction, pasteCreated, pasteUpdated, pasteDeleted, threadCreated, postCreated, commentCreated, status, backlog, stop, _reset };
