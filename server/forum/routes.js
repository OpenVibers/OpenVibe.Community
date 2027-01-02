'use strict';
const { threadRef, postRef, pasteRef, openRefFor } = require('../views/refs');
const { threadCounted, pasteCounted } = require('../render/view-attrs');

/**
 * Server-rendered forum routes (the pages are in render/forum.js, the rules in service.js):
 *
 *   GET  /forum                           the Forum's board index (a forum is a `space` in code and the API)
 *   GET  /s, /s/<rest>                   301 → /forum, /forum/<rest> (query kept); POST answers 308
 *   GET  /forum/feed.xml                 RSS: latest threads in public spaces
 *   GET  /forum/:space                   threads (?sort=hot|new|top&page=)
 *   GET  /forum/:space/feed.xml          RSS: latest threads of one public space
 *   GET  /forum/:space/log               the space's public moderation log (newest 100)
 *   GET  /forum/:space/:slug/feed.xml    RSS: a thread's newest posts, same visibility as the thread
 *   GET  /forum/:space/new   POST /forum/:space/new        start a thread
 *   GET  /forum/:space/:slug                              a thread (?page=)
 *   POST /forum/:space/:slug/reply | /vote | /state | /delete | /members-only   no-JS forms
 *   POST /forum/:space/:slug/post/:id/delete               a moderator removes a post (rule and reason)
 *   POST /forum/:space/chat-room, /forum/:space/chat-room/detach   the space's chat room (its owner or staff)
 *
 * The forum used to be /s (spaces were its old name) and a thread lived at /s/:space/t/:slug. Every old
 * address redirects permanently: 301 for reads, 308 for form posts so the method and body survive.
 *
 * A members-only (OpenVibe.VIP) space or thread the viewer may not use renders a teaser with the
 * creator's join link (403), never its posts.
 *
 * Form posts carry the ov_token cookie (SameSite=Lax, so other sites cannot post as the
 * visitor); an Origin header from somewhere else is refused as well.
 */
const express = require('express');
const labelsUi = require('../render/labels');
const seo = require('openvibe-shared/seo');
const cache = require('openvibe-shared/cache-policy');
const discovery = require('../discovery');
const { SITE_NAME, setRobotsHeader } = require('../render/layout');
const pages = require('../render/pages');
const forumPages = require('../render/forum');
const boardPages = require('../render/board');
const { ApiError } = require('../http/v1');
const { renderMarkdown } = require('../render/markdown');
const { spacePath, threadPath, legacyForumPath } = require('./paths');
const { draftPrefill } = require('./prefill');
const { readTraining, sendTraining } = require('../identity/ai-training');
const { noTraining } = require('openvibe-shared/agent-layer');

function createForumRoutes({ forum, viewers, config, fetchImpl = globalThis.fetch, mediaViews = null, aiTraining = null, terms = null }) {
    const router = express.Router();
    const viewOwnerOf = (item) => (item && item.author && item.author.subject) || (item && item.author_subject) || null;
    async function decorateViews(items, refOf, req) {
        if (!mediaViews || !Array.isArray(items) || !items.length) return { hasReal: false };
        const viewerSubject = req.user && req.user.subject_id ? req.user.subject_id : null;
        return await mediaViews.decorate(items, { refOf, ownerOf: viewOwnerOf, viewerSubject });
    }
    const withViewer = viewers.middleware({ services: false });
    const form = express.urlencoded({ extended: false, limit: '256kb' });
    /**
     * The image ids the shared uploader attached before the form was sent. Each was uploaded through
     * POST /api/v1/spaces/:space/attachments (Media, owned by the writer); claimable() checks the rest.
     */
    function attachmentIds(body) {
        const raw = body && body.attachments;
        const list = Array.isArray(raw) ? raw : (raw == null ? [] : [raw]);
        return list.map(String).filter(Boolean);
    }
    // The old inline multipart upload is gone: the page sends images one by one through the kit first.
    const noInlineUpload = (req, res, next) => {
        if (!req.is('multipart/form-data')) return next();
        return html(res, pages.errorPage({ status: 410, title: 'Images moved', message: 'Images are uploaded one by one before the post is sent. Reload this page and choose them again.' }), 410);
    };
    const worthUploading = (title, body) => (title == null || String(title).trim().length >= 3) && String(body || '').trim().length > 0;
    const html = (res, body, status = 200, { train } = {}) => {
        setRobotsHeader(res, body);
        if (train === false) noTraining(res);   // after setRobotsHeader, which replaces the header
        return res.status(status).type('html').set('Cache-Control', cache.htmlHeaders({ private: true })).send(body);
    };
    const login = (res, next) => res.redirect(303, `/auth/login?next=${encodeURIComponent(next)}`);
    const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

    /** Render an ApiError as a page: sign-in for 401, the error page for the rest. */
    function failPage(req, res, err, next) {
        if (!(err instanceof ApiError)) return next(err);
        if (err.status === 401) return login(res, req.originalUrl.replace(/\/(reply|vote|state|delete|members-only|react|crosspost|settings|status|category)$/, ''));
        if (err.code === 'vip.members_only' && err.extra) {
            return html(res, forumPages.membersOnlyPage({ ...err.extra, user: req.user, next: req.originalUrl.replace(/\/(reply|vote|state|delete|members-only|new)$/, '') }), 403);
        }
        const titles = { 404: 'Not found', 403: 'Not allowed', 429: 'Slow down' };
        return html(res, pages.errorPage({ status: err.status, title: titles[err.status] || 'That did not work', message: err.message }), err.status);
    }

    function sameOrigin(req, res, next) {
        const origin = req.get('origin');
        if (origin && origin !== 'null' && origin !== config.baseUrl) return html(res, pages.errorPage({ status: 403, title: 'Not allowed', message: 'That form was sent from another site.' }), 403);
        next();
    }

    // The old /s address (spaces) still works: every read answers a permanent 301 to /forum, every other
    // method a 308 (the method and body are kept). Old thread links /s/<space>/t/<slug> become /forum/<space>/<slug>.
    router.use('/s', (req, res) => {
        const status = req.method === 'GET' || req.method === 'HEAD' ? 301 : 308;
        res.redirect(status, legacyForumPath(req.url));
    });

    // The board index (vBulletin/SMF style): every space, grouped, with topics, posts and the last post.
    // 12-11 (the owner: "bringing back that old forum community style from the early 2000s"): the index ends the way those
    // forums did, with who is here now (Network's count for this site, held 30 s) and the board's statistics.
    const onlineSeen = { at: 0, body: null };
    async function whoIsHere() {
        if (Date.now() - onlineSeen.at < 30000) return onlineSeen.body;
        let body = null;
        try {
            const base = String((config && (config.networkInternalUrl || config.networkUrl)) || 'http://127.0.0.1:4000').replace(/\/+$/, '');
            const r = await fetchImpl(`${base}/api/frame/online?site=community`, { redirect: 'error', signal: AbortSignal.timeout(2000), headers: { Accept: 'application/json' } });
            if (r.ok) {
                const d = await r.json();
                if (Number.isFinite(Number(d.total))) {
                    body = { total: Number(d.total), members: Number(d.members) || 0, guests: Number(d.guests) || 0,
                        people: (Array.isArray(d.people) ? d.people : []).filter((p) => p && p.username).slice(0, 30).map((p) => ({ name: String(p.name || p.username).slice(0, 60), username: String(p.username).slice(0, 40),
                            ...(typeof p.subject === 'string' && /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(p.subject) ? { subject: p.subject } : {}) })) };
                }
            }
        } catch { body = null; }
        onlineSeen.at = Date.now(); onlineSeen.body = body;
        return body;
    }
    router.get('/forum', withViewer, wrap(async (req, res, next) => {
        try {
            const [spaces, stats, online] = await Promise.all([forum.listSpaces(req.viewer), forum.indexStats().catch((e) => { console.warn('[forum] index statistics:', e.message); return null; }), whoIsHere()]);
            html(res, boardPages.boardIndexPage({ ...spaces, user: req.user, canModerate: forum.isModerator(req.viewer), stats, online }));
        } catch (err) { failPage(req, res, err, next); }
    }));

    // Moderators: a new space, either style.
    router.get('/forum/new', withViewer, wrap(async (req, res, next) => {
        try {
            if (!req.user) return login(res, '/forum/new');
            if (!forum.isModerator(req.viewer)) throw new ApiError(403, 'capability.denied', 'Only moderators create forums');
            html(res, boardPages.newSpacePage({ groups: await forum.groups() }));
        } catch (err) { failPage(req, res, err, next); }
    }));
    /**
     * A post's preview (plan 2026-11-13 §Y.1 A9: "Forum needs a Markdown preview"): the words exactly as this site will
     * publish them, from the same renderer, for the person writing them. Signed in, same site, under /api/'s rate limit;
     * it stores nothing. Up to the post's own 40,000 characters.
     */
    router.post('/api/forum/preview', withViewer, sameOrigin, express.json({ limit: '128kb' }), wrap(async (req, res) => {
        if (!req.user) return res.status(401).json({ error: { code: 'auth.required', message: 'Sign in to preview a post' } });
        const source = String((req.body && req.body.body) || '').slice(0, 40000);
        res.set('Cache-Control', 'no-store').json({ html: source.trim() ? renderMarkdown(source) : '' });
    }));

    router.post('/forum/new', withViewer, sameOrigin, form, wrap(async (req, res, next) => {
        const b = req.body || {};
        const values = { name: b.name, slug: b.slug, description: b.description, style: b.style === 'feed' ? 'feed' : 'forum', votes: b.votes === '1', reactions: b.reactions === '1', group: b.group || null };
        try {
            const out = await forum.createSpace(req.viewer, values);
            discovery.resetCaches();
            res.redirect(303, spacePath(out.space.slug));
        } catch (err) {
            if (!(err instanceof ApiError) || err.status === 401 || err.status === 403) return failPage(req, res, err, next);
            html(res, boardPages.newSpacePage({ groups: await forum.groups(), error: err.message, values }), err.status);
        }
    }));

    // "Discuss in a space" from a paste or another site's share link: pick the space, then its
    // new-topic form with the paste attached or the draft title and body filled in.
    router.get('/forum/discuss', withViewer, wrap(async (req, res, next) => {
        try {
            const paste = String(req.query.paste || '').slice(0, 80);
            const { title, body } = draftPrefill(req.query);
            const { groups } = await forum.listSpaces(req.viewer);
            html(res, boardPages.discussPage({ groups, paste, title, draftBody: body, user: req.user }));
        } catch (err) { failPage(req, res, err, next); }
    }));

    // RSS of the latest threads, overall and per public space (openvibe-shared/seo feedXml). Each item is a thread's
    // title and opening post, the thread author's words (and a crosspost's, the words it copied): anyone of them who said
    // no to AI training → noai, noimageai.
    const threadFeed = async (res, space) => {
        const threads = await forum.recentPublic({ limit: 30, ...(space ? { space: space.slug } : {}) });
        const xml = seo.feedXml({
            title: space ? `${SITE_NAME} — ${space.name}` : `${SITE_NAME} — latest threads`,
            link: `${config.baseUrl}${space ? spacePath(space.slug) : '/forum'}`,
            description: space ? (space.description || space.name) : 'New threads in the public forums of OpenVibe.Community.',
            language: 'en',
            selfUrl: `${config.baseUrl}${space ? spacePath(space.slug) : '/forum'}/feed.xml`,
            items: discovery.threadFeedItems(threads),
        }, { format: 'rss' });
        await sendTraining(res, aiTraining, async () => [...threads.map((t) => t.author_subject), ...[...(await forum.crosspostAuthors(threads)).values()].flat()]);
        return res.type('application/rss+xml').set('Cache-Control', cache.htmlHeaders({ maxAge: 300 })).send(xml);
    };

    router.get('/forum/feed.xml', wrap(async (_req, res) => threadFeed(res, null)));

    router.get('/forum/:space/feed.xml', wrap(async (req, res) => {
        const space = (await forum.publicSpaces()).find((s) => s.slug === req.params.space);
        if (!space) return res.status(404).type('text/plain').send('Not found');
        await threadFeed(res, space);
    }));

    // A thread's replies as RSS: newest 50, under the same visibility rule as the thread itself.
    router.get('/forum/:space/:slug/feed.xml', withViewer, wrap(async (req, res, next) => {
        try {
            const out = await forum.threadFeed(req.viewer, req.params.space, req.params.slug);
            const base = `${config.baseUrl}${threadPath(out.space.slug, out.thread.slug)}`;
            // The thread's title (its author's words, or for a crosspost the original's) heads every item, then each post's words.
            await sendTraining(res, aiTraining, async () => [out.thread.author_subject, ...out.posts.map((p) => p.author_subject),
                ...((await forum.crosspostAuthors([out.thread])).get(String(out.thread.id)) || [])]);
            // A private or members-only thread's feed is the member's own: never kept by Cloudflare or a proxy.
            res.type('application/rss+xml').set('Cache-Control', out.shared ? cache.htmlHeaders({ maxAge: 300 }) : 'private, no-store').send(seo.feedXml({
                title: `${SITE_NAME} — ${out.thread.title}`,
                link: base,
                description: `New posts in ${out.thread.title} on ${out.space.name}.`,
                language: 'en',
                selfUrl: `${base}/feed.xml`,
                items: discovery.postFeedItems(out.space, out.thread, out.posts),
            }, { format: 'rss' }));
        } catch (err) {
            if (err instanceof ApiError) return res.status(err.status).type('text/plain').send(err.message);
            next(err);
        }
    }));

    // The space's public moderation log: what moderation did and why, in role only.
    router.get('/forum/:space/log', withViewer, wrap(async (req, res, next) => {
        try {
            const out = await forum.moderationLog(req.viewer, req.params.space);
            html(res, forumPages.moderationLogPage(out));
        } catch (err) { failPage(req, res, err, next); }
    }));

    router.get('/forum/:space', withViewer, wrap(async (req, res, next) => {
        try {
            const out = await forum.listThreads(req.viewer, req.params.space, { sort: req.query.sort, page: req.query.page, category: req.query.category, status: req.query.status, origin: req.query.origin });
            if (out.page > out.pages) throw new ApiError(404, 'page.not_found', 'There is no page with that number.');
            const threadsViews = await decorateViews(out.threads, threadRef, req);
            if (threadsViews.hasReal) res.set('Cache-Control', 'private, no-store');
            const chatRoom = forumPages.chatRoomBox(out.space, { canManage: out.viewer.can_manage_chat_room, error: typeof req.query.chat_error === 'string' ? req.query.chat_error.slice(0, 200) : null });
            const me = req.viewer && req.viewer.subject;
            const modError = typeof req.query.mod_error === 'string' ? req.query.mod_error.slice(0, 200) : null;
            const follow = await forum.followState(req.viewer, req.params.space).catch(() => null);
            if (out.space.style === 'forum') return html(res, boardPages.forumSpacePage({ ...out, user: req.user, chatRoom, me, modError, follow }));
            html(res, forumPages.spacePage({ ...out, user: req.user, chatRoom, follow, footer: out.viewer.can_moderate ? boardPages.settingsForm(out.space, out.groups) + boardPages.moderatorsBox(out.space, out.moderators || [], { me, error: modError }) : '' }));
        } catch (err) { failPage(req, res, err, next); }
    }));

    // Follow a forum or stop (server/forum/follows.js); back to the page the button was on.
    router.post('/forum/:space/follow', withViewer, sameOrigin, form, wrap(async (req, res, next) => {
        const slug = String(req.params.space);
        const back = typeof (req.body || {}).back === 'string' && req.body.back.startsWith(`/forum/${slug}`) && !req.body.back.startsWith('//') ? req.body.back.slice(0, 400) : `/forum/${slug}`;
        if (!req.user) return login(res, back);
        try {
            await forum.follow(req.viewer, slug, String((req.body || {}).on) === '1');
            res.redirect(303, back);
        } catch (err) { failPage(req, res, err, next); }
    }));

    router.get('/forum/:space/new', withViewer, wrap(async (req, res, next) => {
        try {
            const paste = /^[A-Za-z0-9_-]{3,80}$/.test(String(req.query.paste || '')) ? String(req.query.paste) : '';
            const { title, body } = draftPrefill(req.query);
            // A share link fills the form, but only a signed-in person can submit it. Send them to
            // sign in and come back to the same prefilled form (the query is kept in `next`).
            if (!req.user && (paste || title || body)) return login(res, req.originalUrl);
            // A members-only space: the teaser, not the form, for someone who may not post there.
            const probe = await forum.listThreads(req.viewer, req.params.space, { limit: 1 });
            if (!probe.viewer.can_start) throw new ApiError(403, 'space.staff_threads', 'Roadmap items are added by staff. Reply to one, or suggest something in Feedback');
            const { space } = await forum.space(req.viewer, req.params.space);
            const values = { title, body };
            if (paste) { values.pastes = paste; if (!values.title) values.title = await forum.pasteTitle(paste) || ''; }
            html(res, forumPages.newThreadPage({ space, user: req.user, categories: probe.categories, attachments: forum.attachmentsEnabled(), values }));
        } catch (err) { failPage(req, res, err, next); }
    }));

    router.post('/forum/:space/new', withViewer, sameOrigin, noInlineUpload, form, wrap(async (req, res, next) => {
        const values = { title: String((req.body || {}).title || '').slice(0, 200), body: String((req.body || {}).body || '').slice(0, 40_000) };
        if ((req.body || {}).members_only === '1') values.members_only = true;
        if ((req.body || {}).category) values.category = String(req.body.category).slice(0, 40);
        if ((req.body || {}).pastes) values.pastes = String(req.body.pastes).slice(0, 400);
        const labels = labelsUi.fromForm(req.body);
        if (labels !== undefined) values.labels = labels === null ? ['not-a-label'] : labels;
        try {
            // Name the images only when the rest can be saved (an empty form claims nothing).
            if (worthUploading(values.title, values.body)) { const ids = attachmentIds(req.body); if (ids.length) values.attachments = ids; }
            const out = await forum.createThread(req.viewer, req.params.space, values);
            discovery.resetCaches();
            res.redirect(303, out.thread.url);
        } catch (err) {
            if (!(err instanceof ApiError) || err.status === 401 || err.status === 404 || err.code === 'vip.members_only') return failPage(req, res, err, next);
            try {
                const { space } = await forum.space(req.viewer, req.params.space);
                const { categories } = await forum.categories(req.viewer, req.params.space);
                const kept = await forum.keptUploads(req.viewer, attachmentIds(req.body));
                html(res, forumPages.newThreadPage({ space, user: req.user, values, error: err.message, categories, attachments: forum.attachmentsEnabled(), kept }), err.status);
            } catch (e) { failPage(req, res, e, next); }
        }
    }));

    async function renderThread(req, res, { status = 200, error = null, draft = '', draftPastes = '', kept = [] } = {}) {
        const out = await forum.getThread(req.viewer, req.params.space, req.params.slug, { page: req.query.page });
        if (out.page > out.pages) throw new ApiError(404, 'page.not_found', 'There is no page with that number.');
        if (status === 200 && await forum.recordView(out.thread.id, req.user && req.user.subject_id ? `s:${req.user.subject_id}` : `ip:${req.ip}`)) out.thread.views += 1;
        // Quote (no JS): ?quote=<post id> fills the reply box with the quoted post.
        if (!draft && /^\d{1,15}$/.test(String(req.query.quote || '')) && out.viewer.can_reply) {
            try { draft = (await forum.quote(req.viewer, req.query.quote)).markdown; } catch { /* a post that is gone: an empty box */ }
        }
        const undoId = /^\d{1,15}$/.test(String(req.query.deleted || '')) && await forum.canRestorePost(req.viewer, String(req.query.deleted)) ? String(req.query.deleted) : null;
        const follow = await forum.followState(req.viewer, req.params.space).catch(() => null);
        const threadViews = await decorateViews([out.thread], threadRef, req);
        const postViews = await decorateViews(out.posts || [], postRef, req);
        // A public paste a post attaches or links shows Media's public number, as its card elsewhere does (the cards are
        // this request's own, built by getThread). Only in a thread that is counted, and never anyone's real numbers.
        if (mediaViews && threadCounted(out.thread, out.space)) {
            const cards = (out.posts || []).flatMap((p) => (p && Array.isArray(p.pastes) ? p.pastes : [])).filter((x) => pasteCounted(x));
            if (cards.length) await mediaViews.decorate(cards, { refOf: pasteRef });
        }
        if (threadViews.hasReal || postViews.hasReal) res.set('Cache-Control', 'private, no-store');
        // Terms (plan-link-graph-1218, piece 5, Shared's ov-terms-linker): only an indexable public thread page links,
        // after all access checks; the linker returns any other page as written and never waits on the registry. All
        // posts share one 60-word budget so three short adjacent posts do not each get a link.
        let mentionsLd = [];
        const gatedThread = !!(out.space.members_only || out.thread.members_only);
        const pageIndexable = status === 200 && !error && out.space.visibility === 'public' && !gatedThread;
        const threadOptOut = out.thread.autolink === false || out.space.autolink === false;
        if (terms && Array.isArray(out.posts) && out.posts.length) {
            const basePath = `/forum/${out.space.slug}/${out.thread.slug}`;
            const self = `${String(config.baseUrl).replace(/\/+$/, '')}${basePath}`;
            const marker = (i) => `<i data-ov-post-sep="${i}"></i>`;
            const linkablePost = (p) => p && !p.deleted && p.autolink !== false && typeof p.body_html === 'string' && p.body_html;
            const combined = out.posts.map((p, i) => `${linkablePost(p) ? p.body_html : ''}${marker(i)}`).join('');
            const linked = terms.link(combined, { self, public: pageIndexable, optOut: threadOptOut });
            const pieces = new Map();
            const re = /<i data-ov-post-sep="(\d+)"><\/i>/g;
            let cursor = 0, m;
            while ((m = re.exec(linked.html))) {
                pieces.set(Number(m[1]), linked.html.slice(cursor, m.index));
                cursor = m.index + m[0].length;
            }
            if (pieces.size === out.posts.length) {
                out.posts = out.posts.map((p, i) => {
                    if (!linkablePost(p)) return p;
                    const next = pieces.has(i) ? pieces.get(i) : p.body_html;
                    return next !== p.body_html ? { ...p, body_html: next } : p;
                });
            }
            if (linked.mentions.length) mentionsLd = terms.jsonLd(linked.mentions);
        }
        // Opened (counted) only when everyone may read it: not members-only, not in a closed place, not for adults.
        const openView = threadCounted(out.thread, out.space) ? openRefFor(threadRef(out.thread), viewOwnerOf(out.thread)) : null;
        // "Use my public posts for AI training": anyone on this page who said no (or could not be read) makes it say noai.
        // The page stays public and indexable. Whose words are on it (crossposts' authors, paste owners) and their answers
        // are read first; the achievement check stays the last lookup, so an item withdrawn meanwhile (during those
        // reads too) withholds the page; then, with nothing more awaited, a newer answer that came in during the check
        // is applied before rendering.
        const training = await readTraining(aiTraining, () => forum.voicesOn(out));
        out.achievement = await forum.achievement(req.viewer, req.params.space, req.params.slug);
        const signal = training();
        const view = { ...out, perPage: out.per_page, user: req.user, error, draft, draftPastes, attachmentsEnabled: forum.attachmentsEnabled(), kept, undoId, follow, openView, mentionsLd, ...signal };
        html(res, out.space.style === 'forum' ? boardPages.forumTopicPage(view) : forumPages.threadPage(view), status, signal);
    }

    router.get('/forum/:space/:slug', withViewer, wrap(async (req, res, next) => {
        try { await renderThread(req, res); } catch (err) { failPage(req, res, err, next); }
    }));

    router.post('/forum/:space/:slug/reply', withViewer, sameOrigin, noInlineUpload, form, wrap(async (req, res, next) => {
        const draft = String((req.body || {}).body || '').slice(0, 40_000);
        const pastes = String((req.body || {}).pastes || '').slice(0, 400);
        try {
            const attachments = worthUploading(null, draft) ? attachmentIds(req.body) : [];
            const out = await forum.reply(req.viewer, req.params.space, req.params.slug, { body: draft, attachments: attachments.length ? attachments : undefined, pastes: pastes || undefined });
            res.redirect(303, out.url);
        } catch (err) {
            if (!(err instanceof ApiError) || err.status === 401 || err.status === 404 || err.code === 'vip.members_only') return failPage(req, res, err, next);
            try {
                // The reply form lives on the thread's last page; show it there with the error and the draft.
                const probe = await forum.getThread(req.viewer, req.params.space, req.params.slug, {});
                req.query.page = String(probe.pages);
                const kept = await forum.keptUploads(req.viewer, attachmentIds(req.body));
                await renderThread(req, res, { status: err.status, error: err.message, draft, draftPastes: pastes, kept });
            } catch (e) { failPage(req, res, e, next); }
        }
    }));

    const back = (req) => threadPath(req.params.space, req.params.slug);

    router.post('/forum/:space/:slug/vote', withViewer, sameOrigin, form, wrap(async (req, res, next) => {
        try {
            await forum.voteThread(req.viewer, req.params.space, req.params.slug, { value: (req.body || {}).value });
            res.redirect(303, back(req));
        } catch (err) { failPage(req, res, err, next); }
    }));

    // Members-only on/off (no JS): on gates the thread to its author's VIP members.
    router.post('/forum/:space/:slug/members-only', withViewer, sameOrigin, form, wrap(async (req, res, next) => {
        try {
            await forum.setThreadMembersOnly(req.viewer, req.params.space, req.params.slug, { members_only: (req.body || {}).on === '1' ? true : null });
            discovery.resetCaches();
            res.redirect(303, back(req));
        } catch (err) { failPage(req, res, err, next); }
    }));

    // Content labels (L1, no JS): the author or a moderator ticks what the thread carries.
    router.post('/forum/:space/:slug/labels', withViewer, sameOrigin, form, wrap(async (req, res, next) => {
        try {
            const labels = labelsUi.fromForm(req.body);
            await forum.setThreadLabels(req.viewer, req.params.space, req.params.slug, { labels: labels === undefined ? [] : (labels === null ? ['not-a-label'] : labels) });
            discovery.resetCaches();
            res.redirect(303, `${back(req)}?labelled=1`);
        } catch (err) { failPage(req, res, err, next); }
    }));

    router.post('/forum/:space/:slug/state', withViewer, sameOrigin, form, wrap(async (req, res, next) => {
        const b = req.body || {};
        const flags = { rule: b.rule, reason: b.reason };
        if (b.pinned !== undefined) flags.pinned = b.pinned === '1';
        if (b.locked !== undefined) flags.locked = b.locked === '1';
        try {
            await forum.moderateThread(req.viewer, req.params.space, req.params.slug, flags);
            res.redirect(303, back(req));
        } catch (err) { failPage(req, res, err, next); }
    }));

    // Rate a post (no JS): the rating's button in the post's form; back to the post.
    router.post('/forum/:space/:slug/react', withViewer, sameOrigin, form, wrap(async (req, res, next) => {
        const b = req.body || {};
        try {
            await forum.react(req.viewer, String(b.post || ''), { reaction: String(b.reaction || '') || null });
            const page = Math.max(parseInt(b.page, 10) || 1, 1);
            res.redirect(303, `${back(req)}${page > 1 ? `?page=${page}` : ''}#post-${encodeURIComponent(String(b.post || ''))}`);
        } catch (err) { failPage(req, res, err, next); }
    }));

    // Crosspost to another space (no JS).
    router.post('/forum/:space/:slug/crosspost', withViewer, sameOrigin, form, wrap(async (req, res, next) => {
        try {
            const out = await forum.crosspost(req.viewer, req.params.space, req.params.slug, { to: String((req.body || {}).to || '') });
            discovery.resetCaches();
            res.redirect(303, out.thread.url);
        } catch (err) { failPage(req, res, err, next); }
    }));

    // Moderators: a space's settings (no JS).
    router.post('/forum/:space/settings', withViewer, sameOrigin, form, wrap(async (req, res, next) => {
        const b = req.body || {};
        try {
            // The group (the board index) is staff's; a space's own moderators change the rest.
            await forum.updateSpaceSettings(req.viewer, req.params.space, { name: b.name, description: b.description, style: b.style, votes: b.votes === '1', reactions: b.reactions === '1', group: forum.isModerator(req.viewer) ? b.group || null : undefined });
            discovery.resetCaches();
            res.redirect(303, spacePath(req.params.space));
        } catch (err) { failPage(req, res, err, next); }
    }));

    // The space's own moderators (no JS): add one by @username (or Network subject), remove one; back to the space's
    // moderators box. A refusal about the person named (unknown, blocked, malformed) comes back as a notice there.
    const modsBack = (req, error) => `${spacePath(req.params.space)}${error ? `?mod_error=${encodeURIComponent(error)}` : ''}#moderators`;
    const modRefusal = (err) => err instanceof ApiError && (String(err.code).startsWith('moderator.') || err.code === 'community.blocked' || err.code === 'identity.unavailable');
    router.post('/forum/:space/moderators', withViewer, sameOrigin, form, wrap(async (req, res, next) => {
        try {
            await forum.addModerator(req.viewer, req.params.space, String((req.body || {}).subject || '').trim().slice(0, 64));
            res.redirect(303, modsBack(req));
        } catch (err) {
            if (modRefusal(err)) return res.redirect(303, modsBack(req, err.message));
            failPage(req, res, err, next);
        }
    }));
    router.post('/forum/:space/moderators/remove', withViewer, sameOrigin, form, wrap(async (req, res, next) => {
        try {
            await forum.removeModerator(req.viewer, req.params.space, String((req.body || {}).subject || '').trim().slice(0, 64));
            res.redirect(303, modsBack(req));
        } catch (err) {
            if (modRefusal(err)) return res.redirect(303, modsBack(req, err.message));
            failPage(req, res, err, next);
        }
    }));

    // The space's chat room (no JS): attach by address or link, detach. A refusal comes back as a notice on the space.
    const chatBack = (req, error) => `${spacePath(req.params.space)}${error ? `?chat_error=${encodeURIComponent(error)}` : ''}#chat-room`;
    router.post('/forum/:space/chat-room', withViewer, sameOrigin, form, wrap(async (req, res, next) => {
        try {
            await forum.attachChatRoom(req.viewer, req.params.space, { room: String((req.body || {}).room || '').slice(0, 300) });
            res.redirect(303, chatBack(req));
        } catch (err) {
            if (err instanceof ApiError && String(err.code).startsWith('chat_room.')) return res.redirect(303, chatBack(req, err.message));
            failPage(req, res, err, next);
        }
    }));
    router.post('/forum/:space/chat-room/detach', withViewer, sameOrigin, form, wrap(async (req, res, next) => {
        try {
            await forum.detachChatRoom(req.viewer, req.params.space);
            res.redirect(303, chatBack(req));
        } catch (err) { failPage(req, res, err, next); }
    }));

    // Status (moderators) and category (the author or moderators), no JS.
    router.post('/forum/:space/:slug/status', withViewer, sameOrigin, form, wrap(async (req, res, next) => {
        const b = req.body || {};
        try {
            await forum.setThreadStatus(req.viewer, req.params.space, req.params.slug, { status: String(b.status || ''), rule: b.rule, reason: b.reason });
            res.redirect(303, back(req));
        } catch (err) { failPage(req, res, err, next); }
    }));

    router.post('/forum/:space/:slug/category', withViewer, sameOrigin, form, wrap(async (req, res, next) => {
        try {
            await forum.setThreadCategory(req.viewer, req.params.space, req.params.slug, { category: String((req.body || {}).category || '') || null });
            res.redirect(303, back(req));
        } catch (err) { failPage(req, res, err, next); }
    }));

    // A moderator removes one post (its opening post removes the thread): rule and reason are optional.
    router.post('/forum/:space/:slug/post/:id/delete', withViewer, sameOrigin, form, wrap(async (req, res, next) => {
        try {
            const out = await forum.deletePost(req.viewer, req.params.id, req.body || {});
            // Its author's own reply comes back with an Undo bar for two minutes (plan §U.2).
            res.redirect(303, out && out.undo ? `${back(req)}?deleted=${encodeURIComponent(req.params.id)}#posts` : back(req));
        } catch (err) { failPage(req, res, err, next); }
    }));
    router.post('/forum/:space/:slug/post/:id/restore', withViewer, sameOrigin, form, wrap(async (req, res, next) => {
        try {
            await forum.restorePost(req.viewer, req.params.id);
            res.redirect(303, back(req));
        } catch (err) { failPage(req, res, err, next); }
    }));

    router.post('/forum/:space/:slug/delete', withViewer, sameOrigin, form, async (req, res, next) => {
        try {
            await forum.deleteThread(req.viewer, req.params.space, req.params.slug, req.body || {});
            discovery.resetCaches();
            res.redirect(303, spacePath(req.params.space));
        } catch (err) { failPage(req, res, err, next); }
    });

    return router;
}

module.exports = { createForumRoutes };
