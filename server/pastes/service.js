'use strict';

/**
 * Paste service — the rules of the paste system, on top of store.js.
 *
 * This is the paste API Community's own pages and browser clients use: the same status codes,
 * error texts, response shapes and limits, with identity reworked around Network subjects:
 *   - a "limited" caller is one acting as a person (a signed-in browser, or a service naming
 *     X-OV-Subject): Media's paste cooldown / daily cap and comment limits apply to them, just as
 *     they applied to Media's user callers. Anonymous writes are limited per address in api.js.
 *   - private pastes are visible to their owner and to staff only; unlisted ones by slug or to
 *     their owner. Nothing private is ever listed for anyone else.
 *   - AI output (service + X-OV-Origin: ai) is stored with origin 'ai' and no owner.
 *
 * Every method takes the resolved viewer (identity/viewer.js) and returns a plain object for
 * the JSON response, or throws PasteError(status, body).
 */
const crypto = require('crypto');
const events = require('../events');
const store = require('./store');
const { screenshotVersionFor } = require('./screenshot-version');
const recordingPictures = require('./recording-pictures');
const { canonicalSlug, publicIdOfRef } = require('./url');
const { pasteIndexable } = require('./indexable');
const spam = require('./spam');
const commentStore = require('../comments/store');
const { discussionModerator } = require('../identity/capabilities');
const { sniffImage } = require('../media/sniff-image');
const { capabilities } = require('openvibe-contracts');
const { inspectEnvelope } = require('openvibe-sdk/locker/server');
const blocks = require('../identity/blocks');

const DEFAULT_LIMITS = {
    maxSizeKb: 512,
    screenshotMaxSizeMb: 8,
    cooldownSeconds: 30,
    maxPerUserPerDay: 200,
    commentCooldownSeconds: 10,
    commentMaxLength: 2000,
    commentsPerMinute: 5,
    commentAnonAllowed: true,
    viewCooldownSec: 6 * 3600,
    viewEventsPerMinPerIp: 60,
};
const SERVICE_SLUG_RE = /^[A-Za-z0-9_-]{3,80}$/;
// Literal /api/pastes/<word> routes: a paste with one of these slugs would be unreachable there.
const RESERVED_SLUGS = new Set(['config', 'screenshot', 'bulk', 'admin', 'by-user']);
const BOT_UA = /bot|crawl|spider|slurp|facebookexternalhit|preview|discordbot|twitterbot|whatsapp|telegram|curl\/|wget\/|python-requests|go-http-client|headless/i;
const AI_DISPLAY_NAME = 'OpenVibe AI';
/** A link preview, a crawler or a HEAD request: it never spends a burn-after-read paste (and is shown nothing of it). */
const isPreview = ({ userAgent = '', method = 'GET' } = {}) => method === 'HEAD' || BOT_UA.test(String(userAgent));
/** How long a burning screenshot's first reader has to load its picture after their page opened. */
const BURN_HOLD_MS = 10 * 60_000;
const holdHash = (ticket) => crypto.createHash('sha256').update(String(ticket)).digest('hex');
/** What a locked paste is called when its owner kept the title inside the envelope. */
const LOCKED_TITLE = 'A locked paste';
const LOCK_KINDS = ['people', 'password', 'link'];

class PasteError extends Error {
    constructor(status, body) {
        super(body && body.error);
        this.name = 'PasteError';
        this.status = status;
        this.body = body;
    }
}
const fail = (status, error, extra) => { throw new PasteError(status, { error, ...(extra || {}) }); };

const truthy = (v) => v === true || v === 1 || v === '1' || v === 'true' || v === 'on';
// A pending or hidden review keeps a paste out of public/unlisted visibility, whatever the owner asks later.
const { reviewHidden, HELD_REQUEST } = require('./review');
const intIn = (v, def, min, max) => Math.min(Math.max(parseInt(v, 10) || def, min), max);

function parseJson(text) { try { return text ? JSON.parse(text) : null; } catch { return null; } }
/**
 * What a paste's metadata shows to everyone but its owner and services: never the uploader's browser (user_agent), the
 * file's original name or the page it came from. Every screenshot recorded all three and the public API served them
 * (2026-10-24). The rest (an AI moment's links, an avatar's kind, size and type) stays.
 */
const PRIVATE_META = ['user_agent', 'original_name', 'page_url'];
function metadataFor(raw, full) {
    if (!raw || full) return raw || null;
    const obj = typeof raw === 'string' ? parseJson(raw) : { ...raw };
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    for (const k of PRIVATE_META) delete obj[k];
    if (!Object.keys(obj).length) return null;
    return typeof raw === 'string' ? JSON.stringify(obj) : obj;
}
/** A list's ?before= ('<pinned 0|1>:<id>:<created_at>' of the last paste read) → { pinned, id, createdAt }, null when absent; false when unreadable. */
function beforeParam(value) {
    if (value == null || value === '') return null;
    const m = /^([01]):(\d{1,18}):([0-9][0-9T :.+Zz-]{9,34})$/.exec(String(value));
    return m ? { pinned: m[1] === '1', id: m[2], createdAt: m[3] } : false;
}
/** A list's ?since= as 'YYYY-MM-DD HH:MM:SS' (UTC), from that form or ISO 8601; null when absent or unreadable. */
function sinceParam(value) {
    if (value == null || value === '') return null;
    const s = String(value).trim();
    if (/^\d{4}-\d{2}-\d{2}( \d{2}:\d{2}:\d{2})?$/.test(s)) return s.length === 10 ? `${s} 00:00:00` : s;
    const t = Date.parse(s);
    return Number.isFinite(t) ? new Date(t).toISOString().replace('T', ' ').slice(0, 19) : null;
}

const undo = require('./undo');
const preview = require('./preview');
const alike = require('./alike');

function createPasteService({ db, network = null, media = null, config = {}, limits = {}, pulse = null, indexnow = null, shares = null, review = null } = {}) {
    const L = { ...DEFAULT_LIMITS, ...limits };
    // Pulse (server/pulse) hears about public pastes written by people; a Pulse problem never fails a paste write.
    const tell = async (fn) => { if (!pulse) return; try { await fn(pulse); } catch (err) { console.warn('[Pastes] pulse:', err.message); } };
    const site = String(config.baseUrl || '').replace(/\/$/, '');
    // IndexNow (openvibe-shared/indexnow): a public paste a person wrote is indexed (12-15, ./indexable.js), so a change
    // to one is announced, and so is one that stops being indexable (made private, unlisted, 18+…), so engines read
    // its noindex sooner. A paste that never was indexable is never announced.
    const pingIndexNow = (...versions) => {
        if (!indexnow || !indexnow.enabled || !site) return;
        const urls = new Set();
        for (const x of versions) if (x && pasteIndexable(x)) urls.add(`${site}/p/${canonicalSlug(x)}`);
        if (urls.size) indexnow.pingSoon([...urls]);
    };
    const visitorSecret = process.env.VIEW_HASH_SECRET
        || crypto.createHash('sha256').update(`community-views:${(config.oauth && config.oauth.clientSecret) || crypto.randomBytes(16).toString('hex')}`).digest('hex');

    // ── who may do what ──────────────────────────────────────
    const isOwner = (v, p) => !!(v && v.subject && p.owner_subject && v.subject === p.owner_subject);
    const isStaff = (v) => !!(v && v.staff);
    const canSeeHidden = (v, p) => isOwner(v, p) || isStaff(v);
    const shareRef = (p) => ({ service: 'community', kind: 'paste', id: String(p.slug) });
    /** The audience a request asks for: the new name wins, else the three old visibility words map 1:1. */
    function audienceOf(v, value) {
        const map = { public: 'public', unlisted: 'link', link: 'link', people: 'people', private: 'private' };
        if (value !== undefined && value !== null && value !== '') {
            const a = map[String(value)];
            if (!a) fail(400, 'visibility must be public, unlisted, link, people or private');
            return a;
        }
        return 'public';
    }
    const visibilityFor = (audience) => ({ public: 'public', link: 'unlisted', people: 'private', private: 'private' }[audience] || 'private');
    const subjectOf = (v) => (v && v.subject ? { type: String(v.subject).startsWith('gst_') ? 'guest' : 'user', id: v.subject } : null);
    /**
     * Specific people names people: an anonymous (or AI) paste has nobody to share it with, refused.
     * Only me on an ownerless paste is the old rule: nobody could ever open it, so it becomes the link
     * audience (unlisted) rather than a private paste with no owner.
     */
    function audienceFor(v, audience) {
        if (audience === 'people' && !v.subject) fail(401, 'Sign in to share with specific people');
        return audience === 'private' && !v.subject ? 'link' : audience;
    }
    const noBurnForPeople = (audience, burnAfterRead) => { if (audience === 'people' && burnAfterRead) fail(400, 'Burn-after-reading pastes cannot be shared with specific people'); };
    /** An SDK share error becomes this API's error shape (status, text, stable code) instead of a 500. */
    async function shareCall(fn) {
        try { return await fn(); }
        catch (err) {
            if (err && err.name === 'ShareError') fail(err.status, err.message, { code: err.code });
            throw err;
        }
    }
    // Media applied cooldowns/daily caps to callers acting as a person; not to anonymous app calls.
    const limited = (v) => !!(v && v.subject);
    const hasCap = (v, cap) => !!(v && v.kind === 'service' && capabilities.check(v.claims, cap).allowed);
    const isService = (v) => !!(v && v.kind === 'service');
    const pasteRef = (p) => ({ service: 'community', type: 'paste', id: p.slug });
    const needIdentity = (v) => { if (!v || (!v.subject && !v.staff)) fail(401, 'Authentication required'); };

    /**
     * The one access check: openvibe-sdk/share's canView over the paste's share row (owner, audience,
     * members, staff, and a pending transfer's recipient previewing). Missing pastes deny.
     */
    async function mayView(v, p) {
        if (!p) return false;
        if (shares) return await shares.canViewPaste(v, p);
        return !(p.visibility === 'private' && !canSeeHidden(v, p));
    }

    /**
     * A paste the viewer may see, or 404: a people/private paste looks exactly like a missing one to
     * everyone but its owner, members and staff — for reads, and for edits/deletes too (no 403 that
     * confirms a slug).
     */
    async function visible(v, slug) {
        const ref = String(slug);
        let p = await store.getBySlug(db, ref);
        // A canonical /p/<title-slug>-<id> (or the bare id) names the paste by its id: the title slug is
        // decoration and may have changed since the link was copied. The old adjective-noun-number slug still
        // resolves through getBySlug, so it can 301 on the page route.
        if (!p) {
            const id = publicIdOfRef(ref);
            if (id) {
                const byId = await store.getByPublicId(db, id);
                // A secret paste's secret part is its access control: the stored public id is not a second key.
                if (byId && byId.visibility === 'public' && !Number(byId.burn_after_read)) p = byId;
            }
        }
        // A burning screenshot goes when its first reader's picture loads: whoever comes after finds it read, not missing.
        if (!p && await store.burnedScreenshot(db, ref)) fail(410, 'This paste has been burned after reading.');
        if (!p || !await mayView(v, p)) fail(404, 'Paste not found');
        return p;
    }

    /**
     * Register a new paste's share row in the same transaction as the paste (the SDK joins the ambient
     * transaction): a paste exists only with its audience. An ownerless paste (anonymous or AI) is
     * registered to Community itself, which nobody can sign in as.
     */
    async function registerShare(v, row, audience, lock = 'none') {
        if (!shares) return;
        await shares.shares.register(shareRef(row), { owner_subject: subjectOf(v) || { type: 'service', id: 'community' }, audience, lock });
    }

    /** The optional members/transfer in a create (and the uniform API's job, done here for one call). */
    async function applyShareRequest(v, slug, audience, body = {}) {
        if (!shares) return null;
        // JSON sends an array; a multipart form field arrives as one string ("@a, @b").
        let members = body.members;
        if (typeof members === 'string') members = members.split(/[\s,]+/).filter(Boolean);
        if (members !== undefined && !Array.isArray(members)) fail(400, 'members must be an array');
        if (members && members.length && audience !== 'people') fail(400, 'members are only for audience people');
        const out = {};
        if (members && members.length) out.share = await shareCall(() => shares.addMembers(v, slug, members));
        if (body.transfer_to) {
            if (!v.subject) fail(401, 'Sign in to transfer a paste');
            out.transfer = await shareCall(() => shares.transfer(v, slug, { to: body.transfer_to, keep_access: truthy(body.keep_access) }));
        }
        return Object.keys(out).length ? out : null;
    }

    async function shareInfo(v, p) {
        if (!shares) return { audience: p.visibility === 'public' ? 'public' : p.visibility === 'unlisted' ? 'link' : 'private', transfer: null, can_manage: isOwner(v, p) || isStaff(v) };
        const s = await shares.shareOf(p.slug);
        return {
            audience: s ? s.audience : null,
            transfer: s ? await shares.pendingTransfer(v, p.slug) : null,
            can_manage: !!(s && (isOwner(v, p) || isStaff(v))),
        };
    }

    // ── response shapes ──────────────────────────────────────
    function streamIdOf(ref) {
        return ref && ref.service === 'live' && ref.type === 'stream' && /^\d+$/.test(String(ref.id)) ? Number(ref.id) : null;
    }

    function authorFields(subject, origin, projections) {
        if (origin === 'ai') return { username: null, display_name: AI_DISPLAY_NAME, avatar_url: null, profile_color: null };
        const p = subject ? projections.get(subject) : null;
        return {
            username: p ? p.username : null,
            display_name: p ? (p.display_name || p.username) : null,
            avatar_url: p ? p.avatar_url : null,
            profile_color: p ? p.profile_color : null,
        };
    }

    /**
     * Media's pastePublic shape plus the author projection. `user_id` carries the owner's subject
     * id — Community has no numeric user ids — so "user_id is falsy ⇒ anonymous" keeps working,
     * and a comparison against some service's numeric id never matches by accident.
     */
    function shape(p, v, projections) {
        const ref = parseJson(p.stream_ref);
        // A locked paste's plaintext is not ours: the content is never in a response, and the title is there only if
        // its owner chose to keep it outside the envelope. The envelope's address is how a browser opens it.
        const locked = !!p.locked;
        const titleShown = !locked || !!p.title_shown;
        const canonical = canonicalSlug(p);
        return {
            unique_views: p.unique_views || 0,
            id: p.id,
            app_id: 'community',
            slug: p.slug,
            canonical_slug: canonical,
            user_id: p.owner_subject || null,
            owner_subject: p.owner_subject || null,
            origin: p.origin,
            type: p.type,
            title: titleShown ? p.title : null,
            content: locked ? null : p.content,
            language: locked ? 'text' : p.language,
            preview: preview.stored(p),
            visibility: p.visibility,
            locked,
            lock: locked ? (p.lock_kind || null) : null,
            title_shown: locked ? !!p.title_shown : true,
            envelope_url: locked ? `/p/${encodeURIComponent(canonical)}/raw` : null,
            stream_id: streamIdOf(ref),
            stream_ref: ref,
            // The guarded address, never Media's own object URL: screenshots are stored private in Media (the share
            // rules decide who sees one), so /o/<id> is a 404 to every browser. /p/<slug>/screenshot checks the paste's
            // audience and streams the bytes (2026-11-07: every image paste and AI moment on openvibe.live was broken).
            ...screenshotVersionFor(p),
            screenshot_url: p.screenshot_url && !locked ? `${site || ''}/p/${encodeURIComponent(canonical)}/screenshot${p.read_ticket ? `?read=${p.read_ticket}` : ''}` : null,
            metadata: metadataFor(p.metadata, isOwner(v, p) || isService(v)),
            burn_after_read: !!p.burn_after_read,
            forked_from: p.forked_from || null,
            pinned: !!p.pinned,
            views: p.views || 0,
            copies: p.copies || 0,
            likes: p.likes || 0,
            is_nsfw: !!p.is_nsfw,
            review_category: p.review_category || null,
            review_status: p.review_status || null,
            review_report_id: p.review_report_id || null,
            reviewed_at: p.reviewed_at || null,
            ai_summary: locked ? null : (p.ai_summary || null),
            ai_tags: locked ? null : (p.ai_tags || null),
            ai_analyzed_at: locked ? null : (p.ai_analyzed_at || null),
            revision: p.revision,
            thread: p.thread_id ? { id: p.thread_id, kind: 'paste', owner: pasteRef(p), views: ['forum', 'feed'] } : null,
            url: `/p/${canonical}`,
            raw_url: `/p/${canonical}/raw`,
            created_at: p.created_at,
            updated_at: p.updated_at,
            is_owner: isOwner(v, p),
            ...authorFields(p.owner_subject, p.origin, projections),
        };
    }

    async function projectionsFor(subjects) {
        if (!network) return await store.getProjections(db, subjects);
        try { return await network.projections(subjects); } catch { return await store.getProjections(db, subjects); }
    }

    async function shapeMany(rows, v, { preview = false } = {}) {
        const projections = await projectionsFor(rows.map((r) => r.owner_subject));
        return rows.map((r) => {
            const out = shape(r, v, projections);
            if (preview && !r.locked) {
                out.content = r.type === 'paste' ? String(r.content || '').slice(0, 300) : null; // preview only in lists
                if (r.visibility === 'public') out.content_hash = r.content_hash || (r.type === 'paste' && !r.locked
                    ? crypto.createHash('sha256').update(String(r.content || ''), 'utf8').digest('hex') : null);
            }
            return out;
        });
    }
    async function shapeOne(row, v) { return (await shapeMany([row], v))[0]; }

    /** A typed comment (comments/store.js) in the paste API's old shape: the paste's id, is_deleted, user_id = the author's subject. */
    function shapeComment(c, p, projections) {
        const out = {
            id: c.id, paste_id: p.id, user_id: c.author_subject || null, author_subject: c.author_subject || null,
            parent_id: c.parent_id || null, anon_name: c.anon_name, message: c.message, is_deleted: c.deleted_at ? 1 : 0,
            created_at: c.created_at, updated_at: c.updated_at,
            attachments: c.deleted_at ? [] : (c.attachments || []).map((a) => ({ id: a.media_id, name: a.filename || 'file', media_type: a.mime, size: Number(a.size_bytes) || 0, storage: { provider: 'media', key: a.media_id }, access: { readers: [a.owner_subject] }, read: { method: 'not_readable', reason: 'Attached to a comment.' }, role: 'input' })),
            ...authorFields(c.author_subject, c.origin, projections),
        };
        if (c.replies) { out.replies = c.replies.map((r) => shapeComment(r, p, projections)); out.reply_count = c.reply_count; }
        return out;
    }

    // ── rate limits (acting persons) ─────────────────────────
    async function pasteRateCheck(v) {
        if (!limited(v)) return;
        if (L.cooldownSeconds > 0) {
            const elapsed = (Date.now() - await store.lastPasteTime(db, v.subject)) / 1000;
            if (elapsed < L.cooldownSeconds) {
                const wait = Math.ceil(L.cooldownSeconds - elapsed);
                fail(429, `Please wait ${wait}s before creating another paste`, { cooldown: wait });
            }
        }
        if (L.maxPerUserPerDay > 0 && await store.countOwnerSince(db, v.subject, '-1 day') >= L.maxPerUserPerDay) {
            fail(429, `Daily paste limit reached (${L.maxPerUserPerDay}/day)`);
        }
    }

    // Comment limits, per acting person (Media keyed them by address, which behind a proxy is the proxy).
    const recentComments = new Map(); // key → [{ at, message }] newest first
    function commentRateCheck(key, message) {
        const now = Date.now();
        const list = (recentComments.get(key) || []).filter((c) => now - c.at < 60_000);
        recentComments.set(key, list);
        if (list.length && now - list[0].at < L.commentCooldownSeconds * 1000) {
            fail(429, `Please wait ${Math.ceil((L.commentCooldownSeconds * 1000 - (now - list[0].at)) / 1000)}s before commenting again`);
        }
        if (list.length >= L.commentsPerMinute) fail(429, 'Too many comments. Please slow down.');
        if (list.length && list[0].message === message) fail(400, 'Duplicate comment');
    }
    function commentRecorded(key, message) {
        const list = recentComments.get(key) || [];
        list.unshift({ at: Date.now(), message });
        recentComments.set(key, list.slice(0, 20));
    }

    // ── view counting (Media's rules: per visitor, cooldown, no owner/bot views) ──
    const ipBudget = new Map();
    function overBudget(ip) {
        const now = Date.now();
        const b = ipBudget.get(ip);
        if (!b || now - b.start >= 60_000) { ipBudget.set(ip, { start: now, n: 1 }); return false; }
        b.n += 1;
        return b.n > L.viewEventsPerMinPerIp;
    }
    const sweep = setInterval(async () => {
        const now = Date.now();
        for (const [k, b] of ipBudget) if (now - b.start > 120_000) ipBudget.delete(k);
        for (const [k, l] of recentComments) if (!l.length || now - l[0].at > 120_000) recentComments.delete(k);
        try { await store.pruneVisits(db, 30); } catch { /* db closed in tests */ }
    }, 10 * 60_000);
    if (sweep.unref) sweep.unref();

    async function countView(v, p, { ip, userAgent } = {}) {
        if (BOT_UA.test(String(userAgent || ''))) return;
        if (overBudget(ip || 'unknown')) return;
        const visitor = v && v.subject ? `u:${v.subject}` : `ip:${crypto.createHmac('sha256', visitorSecret).update(String(ip || 'unknown')).digest('hex').slice(0, 32)}`;
        const r = await store.recordVisit(db, p.id, visitor, L.viewCooldownSec);
        p.views = r.views; p.unique_views = r.unique_views;
    }

    /** Burn-after-read: the paste is gone the moment this read makes it spent. */
    async function burn(p) {
        await store.softDelete(db, p.id);
        fail(410, 'This paste has been burned after reading.');
    }
    const holdLive = (p) => !!p.burn_hold && Number(p.burn_hold_at) >= Date.now() - BURN_HOLD_MS;
    /** A spent read: 410, and the paste goes, unless its first reader's picture is still held for them (it goes then). */
    async function spent(p) {
        if (holdLive(p)) fail(410, 'This paste has been burned after reading.');
        await burn(p);
    }

    /** Counts one read of a burn paste on its current row (p takes its count and hold); a spent read ends in 410. */
    async function readOnce(p, ticket) {
        const r = await store.readBurn(db, p.id, ticket ? holdHash(ticket) : null, Date.now());
        if (!r) fail(410, 'This paste has been burned after reading.');
        Object.assign(p, r);
        if (p.views > 1) await spent(p);
    }

    // ── validation helpers ───────────────────────────────────
    function streamRefFor(v, body) {
        if (v.kind === 'service' && v.sourceRef) return JSON.stringify(v.sourceRef);
        const sid = body.stream_id;
        if (sid != null && /^\d{1,18}$/.test(String(sid))) return JSON.stringify({ service: 'live', type: 'stream', id: String(sid) });
        return null;
    }

    /** Service callers may carry structured metadata (AI moments); browsers may not. */
    function serviceMetadata(v, body) {
        if (!isService(v) || body.metadata == null || body.metadata === '') return null;
        const obj = typeof body.metadata === 'string' ? parseJson(body.metadata) : body.metadata;
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) fail(400, 'metadata must be a JSON object');
        const text = JSON.stringify(obj);
        if (text.length > 16 * 1024) fail(400, 'metadata too large (max 16 KB)');
        return obj;
    }

    function aiFields(v, body) {
        if (!isService(v) || body.ai_summary == null) return {};
        const tags = body.ai_tags == null ? null : (typeof body.ai_tags === 'string' ? body.ai_tags : JSON.stringify(body.ai_tags)).slice(0, 2000);
        // AI text is stored as written: describing people is fine (owner, 2026-10-31).
        return { ai_summary: String(body.ai_summary).slice(0, 2000), ai_tags: tags, ai_analyzed_at: new Date().toISOString().replace('T', ' ').slice(0, 19) };
    }

    /**
     * A service may name the slug of a PUBLIC paste (Live's imports); otherwise it is generated. An
     * unlisted or private paste always gets a secret slug: its slug is its only protection, and a
     * service forwarding a person's request (Live's /api/pastes) passes their body through as-is.
     * A burn-after-read paste is the same — it is never listed, so its short adj-noun-NN slug could be
     * walked and the paste read (and burned) by a stranger before its intended reader.
     */
    async function slugFor(v, body, visibility, burnAfterRead = false) {
        const secret = visibility !== 'public' || burnAfterRead;
        if (!isService(v) || body.slug == null || body.slug === '' || secret) return await store.generateSlug(db, { secret });
        const slug = String(body.slug);
        if (!SERVICE_SLUG_RE.test(slug) || RESERVED_SLUGS.has(slug.toLowerCase())) fail(400, 'Invalid slug');
        if (await store.slugTaken(db, slug)) fail(409, 'Slug already taken');   // an erased paste's slug too: it never comes back
        return slug;
    }

    /**
     * A locked text paste (Locker design 2026-11-06, the pilot): the browser sealed the content before it was sent.
     * The request carries `locked: true` and `envelope: <base64 locker.envelope.v1>` **instead of** `content`;
     * a request with both is refused, and so is an envelope that is not one. Community stores the bytes, checks
     * the header's shape with openvibe-sdk/locker/server, and never receives or sees the content key.
     */
    async function lockedCreate(v, body = {}) {
        await pasteRateCheck(v);
        if (!v.subject) fail(401, 'Sign in to lock a paste');
        if (body.content !== undefined && String(body.content).length) fail(400, 'A locked paste carries the envelope, not the content');
        const raw = body.envelope;
        if (typeof raw !== 'string' || !raw.length) fail(400, 'A locked paste needs its envelope');
        const bytes = Buffer.from(raw, 'base64');
        if (!bytes.length || bytes.toString('base64') !== raw.replace(/\s+/g, '')) fail(400, 'The envelope is not base64');
        if (bytes.length > L.maxSizeKb * 1024) fail(400, `Locked paste too large (max ${L.maxSizeKb} KB)`);
        const read = inspectEnvelope(new Uint8Array(bytes));
        if (!read.valid) fail(400, `The envelope is not a Locker envelope: ${read.errors[0]}`);
        if (!LOCK_KINDS.includes(read.lock)) fail(400, 'The envelope’s lock is not one we know');
        const lock = read.lock;
        // The audience follows the lock: a people lock lives on a list of people; a password or link lock is
        // opened by whoever holds the link. Either way it can never be public.
        const audience = lock === 'people' ? 'people' : 'link';
        if (body.audience !== undefined && body.audience !== '' && audienceOf(v, body.audience) !== audience) {
            fail(400, lock === 'people'
                ? 'A people-locked paste is shared with specific people'
                : 'A password- or link-locked paste is opened with its link');
        }
        if (truthy(body.burn_after_read)) fail(400, 'A locked paste cannot burn after reading');
        // The title stays inside the envelope unless its owner ticks "Show the title to people who can open it".
        const showTitle = truthy(body.show_title);
        if (showTitle && !String(body.title || '').trim()) fail(400, 'A title to show needs a title');
        const row = await db.tx(async () => {
            const r = await store.insertPaste(db, {
                slug: await store.generateSlug(db, { secret: true }),
                owner_subject: v.subject,
                origin: v.origin === 'ai' ? 'ai' : 'user',
                type: 'paste',
                title: showTitle ? store.sanitizeTitle(body.title) : LOCKED_TITLE,
                content: null,
                language: 'text',
                visibility: visibilityFor(audience),
                locked: true,
                lock_kind: lock,
                envelope: bytes.toString('base64'),
                title_shown: showTitle ? 1 : 0,
                is_nsfw: truthy(body.is_nsfw) ? 1 : 0,
            });
            await registerShare(v, r, audience, lock);
            return r;
        });
        const sharing = await applyShareRequest(v, row.slug, audience, body);
        return await created(row, { paste: { ...(await shapeOne(row, v)), audience }, ...(sharing || {}) });
    }

    async function created(row, extra = {}) {
        await tell((p) => p.pasteCreated(row));
        pingIndexNow(row);
        return { id: row.id, slug: row.slug, url: `/p/${canonicalSlug(row)}`, ...extra };
    }

    // ═════════════════════════════════════════════════════════
    return {
        PasteError,
        limits: L,

        async duplicate(v, hash) {
            if (!v || !v.subject) fail(401, 'Sign in to check your own uploads');
            if (!/^[a-f0-9]{64}$/.test(String(hash || '').toLowerCase())) fail(400, 'sha256 must be a SHA-256 digest');
            const row = await store.findOwnedHash(db, v.subject, String(hash).toLowerCase());
            if (!row) return { duplicate: false };
            const paste = await shapeOne(row, v);
            const address = `/p/${canonicalSlug(row)}`;
            return { duplicate: true, object: { id: row.slug, name: row.title || 'Untitled', date: row.created_at, address, url: address }, paste };
        },

        /** GET /api/pastes */
        async list(v, q = {}) {
            const needsAi = truthy(q.needs_ai);
            if (needsAi && !hasCap(v, 'community.paste.moderate')) fail(403, 'needs_ai requires community.paste.moderate');
            const limit = intIn(q.limit, 50, 1, 200);
            const offset = Math.max(parseInt(q.offset, 10) || 0, 0);
            const before = beforeParam(q.before);
            if (before === false) fail(400, 'before must be <pinned 0|1>:<id>:<created_at>, the last paste of the page before');
            if (before && (q.sort === 'oldest' || q.sort === 'top')) fail(400, 'before follows the newest-first list');
            const opts = {
                limit, offset, type: q.type, ...(before ? { before } : {}), sort: q.sort, origin: q.origin, needsAi, search: q.search ? String(q.search).slice(0, 200) : null,
                since: sinceParam(q.since), pinnedFirst: !['0', 'false'].includes(String(q.pinned_first)),
            };
            // ?username= lists one person's pastes (Live resolved it to its own id; we go through
            // the projection cache). Their own unlisted/private ones only for them (or staff).
            if (q.username && q.username !== 'all') {
                const subject = (await store.subjectsByUsername(db, q.username))[0];
                if (!subject) return { pastes: [], total: 0, limit: 0, offset: 0, hasMore: false };
                opts.ownerSubject = subject;
                if (truthy(q.include_unlisted) && (v.subject === subject || isStaff(v))) opts.includeHidden = true;
            }
            // ?stream_id= (12-12, Live's delete sheet: "what came from this video"): the pastes made during one Live
            // stream (their stream_ref, as Live and its AI write it). With mine=1, the acting person's own, their unlisted
            // and private ones too; without it, public ones only, as any list.
            if (q.stream_id != null && q.stream_id !== '') {
                if (!/^\d{1,18}$/.test(String(q.stream_id))) fail(400, 'stream_id must be a Live stream id');
                opts.streamRef = JSON.stringify({ service: 'live', type: 'stream', id: String(q.stream_id) });
                if (truthy(q.mine)) {
                    if (!v.subject) fail(401, 'mine=1 lists your own pastes: sign in');
                    opts.ownerSubject = v.subject;
                    opts.includeHidden = true;
                }
            }
            const { rows, total } = await store.listPastes(db, opts);
            const pastes = await shapeMany(rows, v, { preview: true });
            // Near-identical public pastes of this page as one group (./alike.js): alike = { count: how many more, key }
            // on each member, so every list that shows them can stand them as one card. Nothing is dropped here.
            if (!opts.includeHidden && !needsAi) {
                const groups = alike.groups(rows);
                pastes.forEach((p, i) => { if (groups.has(rows[i].id)) p.alike = groups.get(rows[i].id); });
            }
            return { pastes, total, limit, offset };
        },

        /** GET /api/pastes/by-user/:username */
        async byUser(v, username, q = {}) {
            const subject = (await store.subjectsByUsername(db, username))[0];
            if (!subject) fail(404, 'User not found');
            const limit = intIn(q.limit, 30, 1, 100);
            const includeHidden = v.subject === subject;
            const { rows, total } = await store.listPastes(db, { ownerSubject: subject, includeHidden, limit, offset: 0, sort: q.sort === 'oldest' ? 'oldest' : 'newest' });
            const proj = (await store.getProjections(db, [subject])).get(subject);
            return { pastes: await shapeMany(rows, v, { preview: true }), total, username: (proj && proj.username) || String(username) };
        },

        /** The last change (made or edited) of any paste search engines are told about, or null; at most five short indexed reads. */
        async newestPublicChange() {
            for (let offset = 0; offset < 250; offset += 50) {
                const rows = await store.recentlyChanged(db, { limit: 50, offset });
                const p = rows.find((r) => pasteIndexable(r));
                if (p) return [p.created_at, p.updated_at].filter(Boolean).sort().pop();
                if (rows.length < 50) break;
            }
            return null;
        },

        /** A fresh public text paste for discovery; reading it has no view or burn side effects. */
        async publicForDiscovery(slug) {
            const p = await store.getBySlug(db, String(slug));
            if (!p || p.visibility !== 'public' || p.type !== 'paste' || Number(p.is_nsfw) || Number(p.burn_after_read)) return null;
            return { slug: p.slug, public_id: p.public_id, canonical_slug: canonicalSlug(p), title: p.title, content: p.content, owner_subject: p.owner_subject || null };
        },

        /**
         * Does this paste burn after reading? → its type, or null. Asked for a link preview, a crawler or a HEAD request,
         * which never read it: it counts nothing, and a paste this viewer may not see (private, deleted) or that has been read
         * answers 404/410 here exactly as a read would, so the answer says no more than a person is told.
         */
        async burnsAfterReading(v, slug) {
            const p = await visible(v, slug);
            if (!Number(p.burn_after_read)) return null;
            // Already read (its picture may still be held for that reader): a person would be told so, and so is this.
            if (Number(p.views) > 0 && !isOwner(v, p)) fail(410, 'This paste has been burned after reading.');
            return { type: p.type };
        },

        /** The share state of a paste for the page: its audience and, for the recipient, their pending offer. */
        async shareState(v, p) { return await shareInfo(v, p); },

        /**
         * GET /api/pastes/:slug — counts a page view unless noView; burns a spent burn-after-read paste. `look` is a call
         * that shows nobody the paste (a link preview, a crawler, a HEAD request, a form that only needs its slug): it never
         * spends a burn paste's read, and answers 409 for one (410 once it has been read), its owner's own looks excepted.
         */
        async get(v, slug, ctx = {}) {
            const p = await visible(v, slug);
            if (ctx.look && Number(p.burn_after_read) && !isOwner(v, p)) {
                if (Number(p.views) > 0) fail(410, 'This paste has been burned after reading.');
                fail(409, 'This paste burns after reading: open its page to read it.', { code: 'paste.burns_after_reading' });
            }
            // ?no_view=1 skips view counting, never the burn: any read of a burn paste is the read.
            if ((!ctx.noView || p.burn_after_read) && !isOwner(v, p)) {
                if (p.burn_after_read) {
                    // The page open is the read; the picture it shows is a second request, so it is held for this
                    // reader by a one-time address in its screenshot_url, and goes once that address is loaded. The
                    // count and the hold are one statement, so a read at the same moment sees this hold and leaves it.
                    const ticket = p.type === 'screenshot' && p.screenshot_url ? crypto.randomBytes(18).toString('base64url') : null;
                    await readOnce(p, ticket);
                    if (ticket && p.burn_hold === holdHash(ticket)) p.read_ticket = ticket;
                } else {
                    await countView(v, p, ctx);
                }
            }
            const liked = v.subject ? await store.hasLiked(db, p.id, v.subject) : false;
            const share = await shareInfo(v, p);
            return { paste: { ...(await shapeOne(p, v)), liked, audience: share.audience, can_manage: share.can_manage, transfer: share.transfer } };
        },

        /**
         * A locked paste's envelope, or 404. The bytes are served exactly as they were uploaded; nothing here opens
         * them, and they go only to somebody canView already allows.
         */
        async envelope(v, slug) {
            const p = await store.getBySlug(db, String(slug));
            if (!p || !p.locked || !p.envelope || !await mayView(v, p)) fail(404, 'Not found');
            return { bytes: Buffer.from(p.envelope, 'base64'), filename: `${p.slug}.ovlk` };
        },

        /** GET /p/:slug/raw — plain text, Media's raw rules (a burn paste survives exactly one read). */
        async raw(v, slug, ctx = {}) {
            const p = await visible(v, slug);
            if (p.type === 'screenshot') return { redirect: `/p/${encodeURIComponent(canonicalSlug(p))}/screenshot`, owner_subject: p.owner_subject };
            if (p.type !== 'paste') fail(404, 'Not found');
            // A locked paste's raw is its envelope, as bytes: application/octet-stream, `.ovlk`.
            if (p.locked) {
                if (!isOwner(v, p)) await countView(v, p, ctx);
                return { bytes: Buffer.from(String(p.envelope || ''), 'base64'), filename: `${p.slug}.ovlk`, owner_subject: p.owner_subject };
            }
            if (!isOwner(v, p)) {
                if (p.burn_after_read) {
                    // Counted first, in one statement, and judged by the count it returns (get()'s rule): of two reads at
                    // the same moment only the first gets the text.
                    await readOnce(p, null);
                } else {
                    await countView(v, p, ctx);
                }
            }
            return { content: String(p.content || ''), owner_subject: p.owner_subject };
        },

        /**
         * GET /p/:slug/screenshot: { url, take }. For a burn-after-read screenshot opened first by this address it is the
         * read (raw's rule). Its first reader's one-time address (`ticket`, from their page) gets the held picture: `take`
         * is then set, and the route calls it once it has the bytes; it is true for one caller only, and removes the paste.
         */
        async screenshotUrl(v, slug, { ticket } = {}) {
            const p = await visible(v, slug);
            if (!p.screenshot_url) fail(404, 'Not found');
            let take = null;
            if (p.burn_after_read && !isOwner(v, p)) {
                const hash = ticket ? holdHash(ticket) : '';
                if (hash && holdLive(p) && hash === p.burn_hold) {
                    take = async () => {
                        // Taken only as it was checked: still there, still burning, the same audience.
                        if (!await store.takeBurnRead(db, p.id, hash, Date.now() - BURN_HOLD_MS, p.visibility)) return false;
                        await store.softDelete(db, p.id);
                        return true;
                    };
                } else {
                    if (p.views > 0) await spent(p);
                    await readOnce(p, null);
                }
            }
            return { url: p.screenshot_url, take };
        },

        /** POST /api/pastes with locked: true */
        async createLocked(v, body = {}) { return await lockedCreate(v, body); },

        /**
         * A paste made from a forum post (plan §AB.36: pictures in the feed become a paste): the post's
         * pictures, the post's words as the paste's text, the poster as its owner, public as the post is.
         *
         * It is one paste per post, made by the forum service (server/forum/service.js: ensurePostPaste),
         * which links it back to the post and opens the post's thread on it. The paste is an image paste:
         * its first picture is the one the feed card shows, and every picture is in its metadata, so the
         * page shows them all.
         *
         * The unsafe-image review does not run here: the picture was already accepted by the forum's own
         * upload (the same bytes are already public on the post), and a review that made the paste
         * private would leave the post public and the paste not — the two would disagree.
         * → the stored row
         */
        async createPostPaste(v, { title, content = '', pictures = [], audience = 'public', metadata = null } = {}) {
            if (!pictures.length) fail(400, 'paste.no_pictures', 'A post paste carries at least one picture');
            const who = audience === 'public' ? 'public' : 'private';
            const row = await db.tx(async () => {
                const r = await store.insertPaste(db, {
                    slug: await store.generateSlug(db, { secret: false }),
                    owner_subject: v.subject || null,
                    origin: v.origin === 'ai' ? 'ai' : 'user',
                    type: 'screenshot',
                    title: store.sanitizeTitle(title),
                    content: String(content == null ? '' : content),
                    language: 'text',
                    visibility: visibilityFor(who),
                    screenshot_url: String(pictures[0].url || ''),
                    metadata: metadata ? JSON.stringify(metadata) : null,
                    burn_after_read: 0,
                    is_nsfw: 0,
                });
                await registerShare(v, r, who);
                return r;
            });
            await tell((p) => p.pasteCreated(row));
            return row;
        },

        /** POST /api/pastes (text) */
        async createText(v, body = {}) {
            if (truthy(body.locked)) return await lockedCreate(v, body);
            if (body.envelope !== undefined && body.envelope !== '') fail(400, 'Send locked: true with an envelope');
            await pasteRateCheck(v);
            const content = body.content;
            if (!content || typeof content !== 'string' || content.trim().length === 0) fail(400, 'Content is required');
            if (content.length > L.maxSizeKb * 1024) fail(400, `Paste too large (max ${L.maxSizeKb} KB)`);
            const contentHash = crypto.createHash('sha256').update(content.trim(), 'utf8').digest('hex');
            if (v.subject && !truthy(body.keep_both)) {
                const same = await store.findOwnedHash(db, v.subject, contentHash);
                if (same) return { id: same.id, slug: same.slug, url: `/p/${canonicalSlug(same)}`, duplicate: true, paste: await shapeOne(same, v) };
            }
            const metadata = serviceMetadata(v, body);
            let audience = audienceOf(v, body.audience !== undefined ? body.audience : body.visibility);
            audience = audienceFor(v, audience);
            noBurnForPeople(audience, truthy(body.burn_after_read));
            // Link spam from someone signed out is kept but unlisted (./spam.js); people with an account and AI pastes are
            // never checked.
            const spammy = !v.subject && v.origin !== 'ai' && audience === 'public' ? spam.linkSpam({ title: body.title, content }) : null;
            if (spammy && spammy.unlist) audience = 'link';
            const visibility = visibilityFor(audience);
            const row = await db.tx(async () => {
                // A note of a recording that is not public is not public either: its slug is secret, as any unlisted one's.
                const hiddenRecording = await recordingPictures.hidden(db, v.origin === 'ai' ? 'ai' : 'user', metadata ? JSON.stringify(metadata) : null, streamRefFor(v, body));
                const r = await store.insertPaste(db, {
                    slug: await slugFor(v, body, hiddenRecording ? 'private' : visibility, truthy(body.burn_after_read)),
                    owner_subject: v.subject || null,
                    origin: v.origin === 'ai' ? 'ai' : 'user',
                    type: 'paste',
                    // An AI paste's title and body are AI text too; a person's are theirs, as written.
                    title: store.sanitizeTitle(body.title),
                    content: content.trim(),
                    content_hash: contentHash,
                    language: store.detectLanguage(content, body.language),
                    visibility,
                    stream_ref: streamRefFor(v, body),
                    metadata: metadata ? JSON.stringify(metadata) : null,
                    burn_after_read: truthy(body.burn_after_read) ? 1 : 0,
                    is_nsfw: truthy(body.is_nsfw) ? 1 : 0,
                    ...aiFields(v, body),
                });
                await registerShare(v, r, audience);
                // An AI note of a recording already made private (or deleted) starts as the recording is.
                return await recordingPictures.followNew(db, r);
            });
            // One call can make a paste people-only and offer it away (the agent path): members and a
            // transfer are applied after the paste and its share row exist. Name lookups need their own
            // transaction (the SDK refuses them inside one), which is why this is after the commit.
            const sharing = await applyShareRequest(v, row.slug, audience, body);
            return await created(row, {
                paste: { ...(await shapeOne(row, v)), audience: row.followed_audience || audience }, ...(sharing || {}),
                ...(spammy && spammy.unlist ? { unlisted_reason: spammy.reason, notice: spam.NOTICE } : {}),
            });
        },

        /** POST /api/pastes/screenshot (and multipart POST /api/pastes) */
        async createScreenshot(v, body = {}, file, ctx = {}) {
            // Screenshots stay on the proxy: only a text paste is sealed in the browser (design 2026-11-06, the pilot).
            if (truthy(body.locked)) fail(400, 'Only text pastes can be locked: a screenshot stays on the proxy');
            await pasteRateCheck(v);
            if (!file || !file.buffer) fail(400, 'No screenshot uploaded');
            // The type comes from the bytes, never the client's declared Content-Type: a JPEG declaring
            // image/png would otherwise keep its EXIF/GPS (stripPng bails on the signature mismatch).
            const mime = sniffImage(file.buffer);
            if (!mime) fail(400, 'Only PNG, JPEG, WebP, or GIF images allowed');
            if (file.buffer.length > L.screenshotMaxSizeMb * 1024 * 1024) fail(400, `File too large (max ${L.screenshotMaxSizeMb} MB)`);
            if (!media) fail(503, 'Media service unavailable');
            let audience = audienceOf(v, body.audience !== undefined ? body.audience : body.visibility);
            audience = audienceFor(v, audience);
            noBurnForPeople(audience, truthy(body.burn_after_read));
            const visibility = visibilityFor(audience);
            const slug = await slugFor(v, body, visibility, truthy(body.burn_after_read));
            const extra = serviceMetadata(v, body);
            const sourceHash = crypto.createHash('sha256').update(file.buffer).digest('hex');
            if (v.subject && !truthy(body.keep_both)) {
                const same = await store.findOwnedHash(db, v.subject, sourceHash);
                if (same) return { id: same.id, slug: same.slug, url: `/p/${canonicalSlug(same)}`, duplicate: true, paste: await shapeOne(same, v) };
            }
            let stored;
            try {
                // Screenshot bytes are private Media objects owned by the person: only Community's proxy
                // (which calls canView) serves them, never a bare Media URL.
                stored = await media.upload({ buffer: file.buffer, filename: file.originalname || 'screenshot.png', mime, owner: v.subject || null, visibility: 'private' });
            } catch (err) {
                console.warn('[Pastes] screenshot upload failed:', err.message);
                fail(502, 'Media service unavailable');
            }
            const storedBytes = Number(stored.size_bytes ?? stored.size) || file.buffer.length;
            const metadata = {
                ...(extra || {}),
                page_url: body.page_url || (extra && extra.page_url) || null,
                user_agent: body.user_agent || ctx.userAgent || null,
                original_name: file.originalname || null,
                size_bytes: storedBytes,
                mime_type: mime,
                media_visibility: 'private',
            };
            let row = await db.tx(async () => {
                // A picture of a recording that is not public gets a secret slug, not the guessable one a service named
                // (the slug above was chosen for the caller's audience before the upload).
                const secret = visibility !== 'public' || truthy(body.burn_after_read);
                const recordingHidden = await recordingPictures.hidden(db, v.origin === 'ai' ? 'ai' : 'user', JSON.stringify(metadata), streamRefFor(v, body));
                const hiddenRecording = !secret && recordingHidden;
                const r = await store.insertPaste(db, {
                    slug: hiddenRecording ? await store.generateSlug(db, { secret: true }) : slug,
                    owner_subject: v.subject || null,
                    origin: v.origin === 'ai' ? 'ai' : 'user',
                    type: 'screenshot',
                    title: store.sanitizeTitle(body.title || 'Screenshot'),
                    content: String(body.description || body.content || ''),
                    content_hash: stored.content_hash || sourceHash,
                    source_hash: sourceHash,
                    language: 'text',
                    visibility,
                    screenshot_url: stored.url,
                    media_ref: stored.media_ref,
                    stream_ref: streamRefFor(v, body),
                    metadata: JSON.stringify(metadata),
                    burn_after_read: truthy(body.burn_after_read) ? 1 : 0,
                    is_nsfw: truthy(body.is_nsfw) ? 1 : 0,
                    ...aiFields(v, body),
                });
                await registerShare(v, r, audience);
                // An AI picture of a recording already made private (or deleted) starts as the recording is.
                return await recordingPictures.followNew(db, r);
            });
            const sharing = await applyShareRequest(v, row.slug, audience, body);
            // The review comes after the share row exists, so it can close the share and remove every
            // member in the same pass. The owner's requested visibility is kept for a retry that says fine.
            if (review && review.enabled) {
                await db.prepare('UPDATE pastes SET review_requested_visibility = ?, review_requested_audience = ?, review_requested_nsfw = ? WHERE id = ?')
                    // A picture that followed its recording asks for the recording's audience, not the caller's.
                    .run(row.followed_audience ? row.visibility : visibility, row.followed_audience || audience, truthy(body.is_nsfw) ? 1 : 0, row.id);
                row = await store.getById(db, row.id) || row;
                row = (await review.reviewPaste(db, row, stored.url)) || row;
            }
            const reviewedAudience = (row.review_status === 'hidden' || row.review_status === 'quarantined' || row.review_status === 'pending') ? 'private' : (row.followed_audience || audience);
            return await created(row, {
                paste: { ...(await shapeOne(row, v)), audience: reviewedAudience }, ...(sharing || {}),
            });
        },

        /** PUT /api/pastes/:slug — owner (or staff) only. */
        async update(v, slug, body = {}) {
            needIdentity(v);
            const p = await visible(v, slug);
            if (!isOwner(v, p) && !isStaff(v)) fail(403, 'Not authorized for this paste');
            // A locked paste's title and content live inside the envelope; only who can open it can change.
            if (p.locked && (body.title !== undefined || body.content !== undefined || body.language !== undefined)) {
                fail(400, 'A locked paste cannot be edited: its content is not ours to read');
            }
            const patch = {};
            if (body.title !== undefined) patch.title = store.sanitizeTitle(body.title);
            if (body.content !== undefined && p.type === 'paste') {
                const content = String(body.content);
                if (content.length > L.maxSizeKb * 1024) fail(400, 'Too large');
                patch.content = content;
                patch.content_hash = crypto.createHash('sha256').update(content.trim(), 'utf8').digest('hex');
                patch.language = store.detectLanguage(content, body.language);
            }
            if (reviewHidden(p)) {
                const requested = body.audience !== undefined ? String(body.audience)
                    : body.visibility !== undefined ? audienceOf(v, body.visibility) : null;
                if (requested && requested !== 'private') fail(409, 'This paste is hidden by an unsafe-image review and cannot be made public', { code: 'paste.review_hidden' });
            }
            let audience = null;
            if (body.audience !== undefined || body.visibility !== undefined) {
                audience = audienceOf(v, body.audience !== undefined ? body.audience : body.visibility);
                noBurnForPeople(audience, truthy(body.burn_after_read !== undefined ? body.burn_after_read : p.burn_after_read));
                patch.visibility = visibilityFor(audience);
            }
            if (body.is_nsfw !== undefined) patch.is_nsfw = truthy(body.is_nsfw) ? 1 : 0;
            if (body.pinned !== undefined && isStaff(v)) patch.pinned = truthy(body.pinned) ? 1 : 0;
            if (!Object.keys(patch).length) fail(400, 'Nothing to update');
            const row = await db.tx(async () => {
                const r = await store.updatePaste(db, p.id, patch, v.subject || null);
                // Set by hand: a recording's audience never makes this paste more public (./recording-pictures.js).
                if (audience) await db.prepare(`UPDATE pastes SET hand_audience = ?, ${HELD_REQUEST('?', '?')} WHERE id = ?`).run(audience, patch.visibility, audience, p.id);
                // The share row is the authority; its onAudienceChange keeps pastes.visibility in step
                // (people maps to private) and drops the paste from Search.
                if (audience && shares) await shareCall(() => shares.setAudience(v, p.slug, audience));
                // Staff editing someone else's paste goes to the moderation audit log (ADR-022).
                if (!isOwner(v, p) && isStaff(v)) await events.moderationAction(v, audience && Object.keys(patch).length === 1 ? 'paste.visibility_changed' : 'paste.edited', { type: 'paste', id: p.slug, owner_subject: p.owner_subject || null }, { details: { fields: Object.keys(patch) } });
                return r;
            });
            await tell((pl) => pl.pasteChanged(row));
            pingIndexNow(p, row);
            return { paste: await shapeOne(row, v) };
        },

        /** POST /api/pastes/:slug/restore — the owner's Undo, inside the ten minutes after their delete. */
        async restore(v, slug) {
            needIdentity(v);
            const row = await store.getUndoable(db, slug, undo.stamp(Date.now()));
            if (!row) fail(410, 'This paste can no longer be brought back');
            if (!isOwner(v, row)) fail(403, 'Not authorized for this paste');
            // Back from Undo: an AI picture of a recording made private meanwhile comes back private.
            let back;
            try {
                back = await db.tx(async () => {
                    await recordingPictures.hidden(db, row.origin, row.metadata, row.stream_ref);
                    const b = await store.unhide(db, row.id);
                    return b ? await recordingPictures.followNew(db, b) : b;
                });
            } catch (err) {
                // A failed Undo (closing a review-held paste's share row in unhide, say) rolls back, so the
                // paste stays deleted and Undo can be tried again: say so readably instead of a bare 500.
                if (err instanceof PasteError) throw err;
                console.warn('[Pastes] restore failed:', err && err.message);
                fail(503, 'We could not restore it. Try again.');
            }
            if (!back) fail(410, 'This paste can no longer be brought back');
            try { await require('../events').pasteCreated(back); } catch (err) { console.warn('[Pastes] restore event:', err.message); }
            await tell((pl) => pl.pasteCreated(back));
            pingIndexNow(back);
            return { success: true, paste: await shapeOne(back, v), url: `/p/${canonicalSlug(back)}` };
        },

        /** DELETE /api/pastes/:slug — owner (or staff) only. The owner's can be undone for ten minutes (./undo.js). */
        async remove(v, slug, { undo: undoable = true } = {}) {
            needIdentity(v);
            const p = await visible(v, slug);
            if (!isOwner(v, p) && !isStaff(v)) fail(403, 'Not authorized for this paste');
            // Undo is for a person deleting on the site; a service acting for the owner (Network's resource control)
            // has no page to undo from, so its delete clears at once as before.
            if (undoable && v.kind !== 'service' && isOwner(v, p) && !truthy(p.burn_after_read)) {
                const until = Date.now() + undo.UNDO_MS;
                await store.hideForUndo(db, p.id, undo.stamp(until));
                await tell((pl) => pl.pasteGone(p.slug));
                pingIndexNow(p);
                return { success: true, undo: { until: new Date(until).toISOString(), restore: `/api/pastes/${encodeURIComponent(p.slug)}/restore` } };
            }
            await db.tx(async () => {
                await store.softDelete(db, p.id);
                if (!isOwner(v, p)) await events.moderationAction(v, 'paste.deleted', { type: 'paste', id: p.slug, owner_subject: p.owner_subject || null });
            });
            await tell((pl) => pl.pasteGone(p.slug));
            pingIndexNow(p);
            // "Delete this paste? There is no undo": its picture goes too, unless another paste still shows the same object.
            if (p.media_ref && media && typeof media.remove === 'function') {
                try {
                    const other = await db.prepare('SELECT 1 FROM pastes WHERE media_ref = ? AND id <> ? AND deleted_at IS NULL LIMIT 1').get(p.media_ref, p.id);
                    if (!other) await media.remove(p.media_ref);
                } catch (err) { console.warn('[Pastes] picture cleanup failed:', err.message); }
            }
            return { success: true };
        },

        /** GET /api/pastes/:slug/versions — edit history, owner (or staff) only. */
        async versions(v, slug) {
            needIdentity(v);
            const p = await visible(v, slug);
            if (!isOwner(v, p) && !isStaff(v)) fail(403, 'Not authorized for this paste');
            const list = await store.listVersions(db, p.id);
            return { revision: p.revision, versions: list.length ? list : [{ revision: p.revision, title: p.title, content: p.content, language: p.language, edited_by: p.owner_subject, created_at: p.updated_at }] };
        },

        /** POST /api/pastes/:slug/fork */
        async fork(v, slug) {
            const original = await visible(v, slug);
            if (original.locked) fail(400, 'A locked paste cannot be forked: its content is not ours to read');
            if (original.type !== 'paste') fail(400, 'Only text pastes can be forked');
            // A lasting copy would outlive the burn; only the owner (or staff) may fork one.
            if (original.burn_after_read && !canSeeHidden(v, original)) fail(403, 'Burn-after-read pastes cannot be forked');
            await pasteRateCheck(v);
            // A fork never widens who can find the content: link stays link, people and private become
            // the forker's own private paste (a new share list would name the wrong people).
            const audience = original.visibility === 'public' ? 'public' : original.visibility === 'unlisted' ? 'link' : 'private';
            const visibility = visibilityFor(audience);
            const row = await db.tx(async () => {
                const r = await store.insertPaste(db, {
                    slug: await store.generateSlug(db, { secret: visibility !== 'public' }),
                    owner_subject: v.subject || null,
                    origin: v.origin === 'ai' ? 'ai' : 'user',
                    type: 'paste',
                    title: store.sanitizeTitle(`Fork of ${original.title}`),
                    content: original.content,
                    language: original.language,
                    visibility,
                    // An 18+ paste's copy is 18+ too: unmarked it would be listed, in Pulse and open a public board thread.
                    is_nsfw: Number(original.is_nsfw) ? 1 : 0,
                    forked_from: original.id,
                });
                await registerShare(v, r, audience);
                return r;
            });
            return await created(row, { paste: { ...(await shapeOne(row, v)), audience } });
        },

        /** POST /api/pastes/:slug/like — toggles; needs a person. */
        async like(v, slug) {
            if (!v.subject) fail(401, 'Authentication required');
            const p = await visible(v, slug);
            return await store.toggleLike(db, p.id, v.subject);
        },

        /** POST /api/pastes/:slug/copy */
        async copy(v, slug) {
            const p = await visible(v, slug);
            return { copies: await store.incrementCopies(db, p.id) };
        },

        /**
         * Paste comments live on the paste's typed comment thread (ref community/paste/<slug>, comments/store.js),
         * the one /p/:slug, /c/:accessId and /api/v1/comments show; these routes keep their old shapes and rules.
         * A hidden thread lists nothing and, like a locked one, takes comments from moderators only.
         *
         * GET /api/pastes/:slug/comments
         */
        async comments(v, slug, q = {}) {
            const p = await visible(v, slug);
            const limit = Math.min(parseInt(q.limit || '50', 10) || 50, 100);
            const offset = Math.max(parseInt(q.offset || '0', 10) || 0, 0);
            const t = await commentStore.getThreadByRef(db, pasteRef(p));
            if (!t || (t.visibility === 'hidden' && !discussionModerator(v))) return { comments: [], total: 0 };
            const list = await commentStore.listNewest(db, t.id, { limit, offset });
            const subjects = [];
            for (const c of list) { subjects.push(c.author_subject); for (const r of c.replies) subjects.push(r.author_subject); }
            const projections = await projectionsFor(subjects);
            return { comments: list.map((c) => shapeComment(c, p, projections)), total: Number(t.comment_count) };
        },

        /** POST /api/pastes/:slug/comments — anonymous comments allowed (with a name). */
        async addComment(v, slug, body = {}, ctx = {}) {
            const p = await visible(v, slug);
            const origin = v.origin === 'ai' ? 'ai' : 'user';
            const author = origin === 'ai' ? null : (v.subject || null);
            if (!author && origin !== 'ai' && !L.commentAnonAllowed) fail(401, 'You must be logged in to comment');
            const message = String(body.message || '').trim();
            if (!message) fail(400, 'Comment cannot be empty');
            if (message.length > L.commentMaxLength) fail(400, `Comment must be under ${L.commentMaxLength} characters`);
            let anonName = null;
            if (!author && origin !== 'ai') {
                anonName = String(body.anon_name || '').trim().substring(0, 32) || 'Anonymous';
                anonName = anonName.replace(/[^a-zA-Z0-9 _-]/g, '').trim() || 'Anonymous';
            }
            const rateKey = author ? `s:${author}` : `ip:${ctx.ip || 'unknown'}`;
            if (limited(v)) commentRateCheck(rateKey, message);
            let t = await commentStore.getThreadByRef(db, pasteRef(p));
            if (t && t.visibility !== 'public' && !discussionModerator(v)) fail(403, 'This comment thread is locked', { code: 'thread.locked' });
            const parentId = body.parent_id ? parseInt(body.parent_id, 10) : null;
            let parent = null;
            if (parentId) {
                parent = Number.isSafeInteger(parentId) ? await commentStore.getComment(db, parentId) : null;
                if (!parent || !t || parent.thread_id !== t.id || parent.deleted_at) fail(400, 'Invalid parent comment');
                if (parent.parent_id) fail(400, 'Cannot reply to a reply — reply to the original comment instead');
            }
            // Platform blocks: no comment on a paste whose owner blocked you, no reply to a comment whose author did.
            if (author && await blocks.hasBlocked(db, p.owner_subject, author)) fail(403, 'You cannot comment on this paste: its owner blocked you', { code: 'community.blocked' });
            if (author && parent && await blocks.hasBlocked(db, parent.author_subject, author)) fail(403, 'You cannot reply to this comment: its author blocked you', { code: 'community.blocked' });
            if (!t) t = (await commentStore.resolveThread(db, pasteRef(p), { createdBy: author || (isService(v) ? v.service : null) })).thread;
            const c = await commentStore.insertComment(db, { thread_id: t.id, parent_id: parentId, author_subject: author, anon_name: anonName, origin, message });
            if (limited(v)) commentRecorded(rateKey, message);
            return { comment: shapeComment(c, p, await projectionsFor([author])) };
        },

        /** DELETE /api/pastes/:slug/comments/:id — the author, the paste's owner, or staff. */
        async deleteComment(v, slug, commentId) {
            needIdentity(v);
            const p = await visible(v, slug);
            const c = /^\d{1,15}$/.test(String(commentId)) ? await commentStore.getComment(db, Number(commentId)) : null;
            const t = c ? await commentStore.getThread(db, c.thread_id) : null;
            const ref = pasteRef(p);
            if (!t || t.ref_service !== ref.service || t.ref_type !== ref.type || t.ref_id !== ref.id) fail(404, 'Comment not found');
            const isAuthor = !!(v.subject && c.author_subject && c.author_subject === v.subject);
            if (!isAuthor && !isOwner(v, p) && !isStaff(v)) fail(403, 'Not authorized to delete this comment');
            if (c.deleted_at) return { message: 'Comment deleted' };   // deleting again is a no-op, as before
            await db.tx(async () => {
                await commentStore.softDeleteComment(db, c.id, v.subject || v.service || null);
                if (!isAuthor && !isOwner(v, p)) await events.moderationAction(v, 'comment.deleted', { type: 'paste_comment', id: String(c.id), owner_subject: c.author_subject || null }, { details: { paste: p.slug } });
            });
            return { message: 'Comment deleted' };
        },

        /** GET /api/pastes/config */
        async config(v) {
            return {
                maxSizeKb: L.maxSizeKb,
                screenshotMaxSizeMb: L.screenshotMaxSizeMb,
                cooldownSeconds: L.cooldownSeconds,
                maxPerUserPerDay: L.maxPerUserPerDay,
                lockedMaxSizeKb: L.maxSizeKb,
                todayCount: v.subject ? await store.countOwnerSince(db, v.subject, '-1 day') : 0,
            };
        },

        // ── staff (api.js has already checked the viewer is staff) ──
        async stats() { return { stats: await store.stats(db) }; },

        /** Daily counts behind the paste total (Live's "over time" chart; Media's frozen copy stopped at the move). */
        async statSeries(q = {}) { return await store.statSeries(db, intIn(q.days, 30, 1, 365)); },

        async forks(q = {}) {
            const limit = intIn(q.limit, 100, 1, 500);
            const offset = Math.max(parseInt(q.offset, 10) || 0, 0);
            const { forks, total } = await store.listForks(db, limit, offset);
            return { forks: forks.map((f) => ({ ...f, user_id: f.owner_subject || null })), total, limit, offset };
        },

        async deleteForks(v) {
            return await db.tx(async () => {
                const deleted = await store.deleteAllForks(db);
                await events.moderationAction(v, 'forks.deleted', { type: 'pastes', id: 'forks' }, { details: { deleted } });
                return { success: true, deleted };
            });
        },

        async bulk(body = {}, v = null) {
            const { slugs, action } = body;
            if (!Array.isArray(slugs) || !slugs.length) fail(400, 'No slugs provided');
            if (!['delete', 'public', 'unlisted', 'private'].includes(action)) fail(400, 'Invalid action');
            let done = 0, skipped = 0;
            await db.tx(async () => {
                for (const slug of slugs.slice(0, 500)) {
                    const p = await store.getBySlug(db, String(slug));
                    if (!p) { skipped++; continue; }
                    if (reviewHidden(p) && (action === 'public' || action === 'unlisted')) { skipped++; continue; }
                    if (action === 'delete') await store.softDelete(db, p.id);
                    else {
                        await store.setVisibility(db, p.id, action);
                        // Staff moderation sets the same audience the old column names, so canView agrees.
                        if (shares) await db.prepare(`UPDATE shares SET audience = ? WHERE service = 'community' AND kind = 'paste' AND resource_id = ?`)
                            .run(audienceOf(v, action), String(slug));
                        await db.prepare(`UPDATE pastes SET hand_audience = ?, ${HELD_REQUEST('?', '?')} WHERE id = ?`).run(audienceOf(v, action), action, audienceOf(v, action), p.id);
                    }
                    if (action !== 'public') await tell((pl) => pl.pasteGone(p.slug));
                    pingIndexNow(action === 'public' ? { ...p, visibility: 'public' } : p);
                    done++;
                }
                if (done) await events.moderationAction(v, 'pastes.bulk', { type: 'pastes', id: 'bulk' }, { details: { bulk_action: action, done, skipped } });
            });
            return { done, skipped };
        },

        /** POST /api/pastes/:slug/censor — replace a screenshot's image. (The numeric-id fallback went with C-15.) */
        async censor(v, slug, file) {
            const p = await store.getBySlug(db, String(slug));
            if (!p) fail(404, 'Paste not found');
            if (p.type !== 'screenshot' || !p.screenshot_url) fail(400, 'Not a screenshot paste');
            if (!file || !file.buffer) fail(400, 'Censored image is required');
            const mime = sniffImage(file.buffer);
            if (!mime || mime === 'image/gif') fail(400, 'Only PNG, JPEG, or WebP images allowed');
            if (!media) fail(503, 'Media service unavailable');
            let stored;
            try {
                stored = await media.upload({ buffer: file.buffer, filename: file.originalname || 'censored.png', mime, owner: p.owner_subject || null, visibility: 'private' });
            } catch (err) {
                console.warn('[Pastes] censor upload failed:', err.message);
                fail(502, 'Media service unavailable');
            }
            let row = await db.tx(async () => {
                const r = await store.setScreenshot(db, p.id, stored.url, stored.media_ref);
                await events.moderationAction(v, 'paste.censored', { type: 'paste', id: p.slug, owner_subject: p.owner_subject || null });
                return r;
            });
            if (review && review.enabled) row = (await review.reviewPaste(db, row, stored.url)) || row;
            pingIndexNow(row);
            return { paste: await shapeOne(row, v) };
        },

        /** POST /api/pastes/:slug/ai — the AI pass writes its results back. */
        async setAi(v, slug, body = {}) {
            const p = await store.getBySlug(db, String(slug));
            if (!p) fail(404, 'Paste not found');
            const summary = body.ai_summary == null ? null : String(body.ai_summary).slice(0, 2000);
            const tags = body.ai_tags == null ? null : (typeof body.ai_tags === 'string' ? body.ai_tags : JSON.stringify(body.ai_tags)).slice(0, 2000);
            const row = await store.setAi(db, p.id, summary, tags, body.ai_preview_lines);
            pingIndexNow(row);
            return { ok: true, paste: await shapeOne(row, v) };
        },
    };
}

module.exports = { createPasteService, PasteError, DEFAULT_LIMITS, AI_DISPLAY_NAME, isPreview };
