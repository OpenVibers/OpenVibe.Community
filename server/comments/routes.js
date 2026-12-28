'use strict';

/**
 * A comment thread's own page (render/comments.js has the markup, service.js the rules):
 *
 *   GET  /c/:accessId     the thread, newest first (?after=<last comment id> for older ones)
 *   POST /c/:accessId     comment (signed in; the no-JS form)
 *
 * Only an unguessable id opens a page — the access id (cth_…), or a paste's shared thread reference
 * (thr_…, common.thread-reference@1), which is what resolve hands out as the id of a paste's thread —
 * so pages cannot be walked either. Hidden threads are 404. Form posts
 * carry the ov_token cookie (SameSite=Lax) and an Origin from another site is refused, as in the
 * forum.
 */
const express = require('express');
const pages = require('../render/pages');
const { threadPage } = require('../render/comments');
const { ApiError } = require('../http/v1');
const commentForm = require('./form');
const cache = require('openvibe-shared/cache-policy');
const { setRobotsHeader } = require('../render/layout');

const ACCESS_ID_RE = /^(?:cth_[A-Za-z0-9_-]{22}|thr_[0-9A-HJKMNP-TV-Z]{26})$/;

function createCommentPages({ comments, viewers, config }) {
    const router = express.Router();
    const withViewer = viewers.middleware({ services: false });
    const form = express.urlencoded({ extended: false, limit: '64kb' });
    const html = (res, body, status = 200) => {
        setRobotsHeader(res, body);
        return res.status(status).type('html').set('Cache-Control', cache.htmlHeaders({ private: true })).send(body);
    };
    const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

    function failPage(req, res, err, next) {
        if (!(err instanceof ApiError)) return next(err);
        if (err.status === 401) return res.redirect(303, `/auth/login?next=${encodeURIComponent(`/c/${req.params.accessId}`)}`);
        const titles = { 404: 'Not found', 403: 'Not allowed', 429: 'Slow down' };
        return html(res, pages.errorPage({ status: err.status, title: titles[err.status] || 'That did not work', message: err.status === 404 ? 'There is no comment thread at that address.' : err.message }), err.status);
    }

    const notFound = () => new ApiError(404, 'thread.not_found', 'Comment thread not found');

    async function render(req, res, { status = 200, error = null, draft = '' } = {}) {
        const after = /^(?:-?\d{1,12}:)?\d{1,15}$/.test(String(req.query.after || '')) ? String(req.query.after) : null;
        const sort = req.query.sort === 'new' ? 'new' : 'top';
        const page = await comments.get(req.viewer, req.params.accessId, { sort, after, limit: 30 });
        const expandedId = /^\d{1,15}$/.test(String(req.query.replies || '')) ? String(req.query.replies) : null;
        let expandedReplies = null;
        if (expandedId && page.comments.some((c) => String(c.id) === expandedId)) {
            expandedReplies = [];
            let cursor = null;
            do {
                const more = await comments.get(req.viewer, req.params.accessId, { parent: expandedId, after: cursor, limit: 100 });
                expandedReplies.push(...more.comments);
                cursor = more.next_cursor;
            } while (cursor);
        }
        const undoId = /^\d{1,15}$/.test(String(req.query.deleted || '')) && await comments.canRestore(req.viewer, String(req.query.deleted)) ? String(req.query.deleted) : null;
        // Asked last: an achievement Network withdrew (404) or could not answer for (503) meanwhile withholds the page.
        page.achievement = await comments.achievement(req.viewer, req.params.accessId);
        html(res, threadPage({ accessId: req.params.accessId, page, user: req.user, after, sort, replyId: req.query.reply, expandedId, expandedReplies, error, draft, undoId }), status);
    }

    router.get('/c/:accessId', withViewer, wrap(async (req, res, next) => {
        try {
            if (!ACCESS_ID_RE.test(req.params.accessId)) throw notFound();
            await render(req, res);
        } catch (err) { failPage(req, res, err, next); }
    }));

    router.post('/c/:accessId', withViewer, form, commentForm.parse, wrap(async (req, res, next) => {
        const origin = req.get('origin');
        if (origin && origin !== 'null' && origin !== config.baseUrl) return html(res, pages.errorPage({ status: 403, title: 'Not allowed', message: 'That form was sent from another site.' }), 403);
        const draft = String((req.body || {}).message || '').slice(0, 5000);
        try {
            if (!ACCESS_ID_RE.test(req.params.accessId)) throw notFound();
            // Signed-in people only on this page, whatever the thread allows through the API.
            if (!req.viewer || !req.viewer.subject) throw new ApiError(401, 'auth.required', 'Sign in to comment');
            const page = await comments.get(req.viewer, req.params.accessId, { sort: 'top', limit: 1 });
            const body = await commentForm.bodyFor(comments, req.viewer, page.thread.ref, req);
            const out = await comments.add(req.viewer, req.params.accessId, body);
            res.redirect(303, `/c/${req.params.accessId}#comment-${out.comment.id}`);
        } catch (err) {
            if (!(err instanceof ApiError) || err.status === 401 || err.status === 404) return failPage(req, res, err, next);
            try { await render(req, res, { status: err.status, error: err.message, draft }); } catch (e) { failPage(req, res, e, next); }
        }
    }));

    router.post('/c/:accessId/delete', withViewer, form, wrap(async (req, res, next) => {
        const origin = req.get('origin');
        if (origin && origin !== 'null' && origin !== config.baseUrl) return html(res, pages.errorPage({ status: 403, title: 'Not allowed', message: 'That form was sent from another site.' }), 403);
        try {
            if (!ACCESS_ID_RE.test(req.params.accessId)) throw notFound();
            const id = String((req.body || {}).comment_id || '');
            if (!/^\d{1,15}$/.test(id)) throw notFound();
            // The thread's ref only: an author deletes their own words even while an achievement is withdrawn.
            const out = await comments.remove(req.viewer, id, await comments.pageRef(req.viewer, req.params.accessId));
            return res.redirect(303, out && out.undo ? `/c/${req.params.accessId}?deleted=${id}#comments` : `/c/${req.params.accessId}#comments`);
        } catch (err) { return failPage(req, res, err, next); }
    }));

    // Undo a delete (plan §U.2): its author, for two minutes, from the bar the delete left.
    router.post('/c/:accessId/restore', withViewer, form, wrap(async (req, res, next) => {
        const origin = req.get('origin');
        if (origin && origin !== 'null' && origin !== config.baseUrl) return html(res, pages.errorPage({ status: 403, title: 'Not allowed', message: 'That form was sent from another site.' }), 403);
        try {
            if (!ACCESS_ID_RE.test(req.params.accessId)) throw notFound();
            const id = String((req.body || {}).comment_id || '');
            if (!/^\d{1,15}$/.test(id)) throw notFound();
            await comments.restore(req.viewer, id);
            return res.redirect(303, `/c/${req.params.accessId}#comments`);
        } catch (err) { return failPage(req, res, err, next); }
    }));

    return router;
}

module.exports = { createCommentPages };
