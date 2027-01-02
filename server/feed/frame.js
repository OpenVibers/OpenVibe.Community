'use strict';

/**
 * The shared feed's card actions on Community's own pages (openvibe-shared ov-home.js with frameBase '/api/v1',
 * public/js/pulse.js and pulse-glimpse.js). Every other site sends them to Network's frame
 * (https://openvibe.network/api/frame/…). Here the feed asks the same paths under /api/v1. Most of them are
 * Community's own routes, the very ones Network's frame calls (comments/threads/:id, …/comments, …/section-reactions,
 * comments/:id/votes, posts, feed). The ones below were missing: POST /api/v1/comments/resolve answered 404, so the
 * comment button under every Pulse card left for the item's own page.
 *
 * Each one is passed on to Network's frame, the way server/feed/proxy.js passes on the feed, so its rules stay
 * Network's alone: which feed items are public (a public item's thread is opened by Network itself), the limits, the
 * checks of the body and the error codes. Only the person's own Bearer token goes along, never a cookie (a cross-site
 * form cannot send one). The token is never logged or kept. The person's address goes along as X-Forwarded-For, so
 * Network's per-address limit counts them and not this server. Network's status and body come back unchanged.
 */
const express = require('express');

const BEARER = /^Bearer [A-Za-z0-9._~+/=-]{10,4096}$/;

// path here (under /api/v1) → Network's frame path, with Network's own body limit for it (server/frame/service.js there).
// The timeouts stay within Network's own downstream limits (20s staging a picture, 8s for the rest): waiting
// longer would turn Network's refusal into our 502 only after its work may have landed, so a retry could
// duplicate a post or orphan a staged image.
const ROUTES = [
    { method: 'post', path: '/comments/resolve', to: '/api/frame/comments/resolve', limit: '4kb' },
    { method: 'post', path: '/status', to: '/api/frame/status', limit: '8kb' },
    { method: 'post', path: '/attachments', to: '/api/frame/attachments', limit: '8500kb', timeoutMs: 20000 },
    { method: 'get', path: '/wall', to: '/api/frame/wall' },
    { method: 'get', path: '/actor', to: '/api/frame/actor' },
];

function createFramePassOn({ config, fetchImpl = globalThis.fetch }) {
    const base = String(config.networkInternalUrl || config.networkUrl || 'https://openvibe.network').replace(/\/+$/, '');

    async function passOn(req, res, route) {
        const auth = BEARER.test(String(req.get('authorization') || '')) ? req.get('authorization') : '';
        const u = new URL(route.to, base);
        if (route.method === 'get') {
            const at = req.originalUrl.indexOf('?');
            if (at >= 0) u.search = req.originalUrl.slice(at);
            // The shared wall client pages with `after` (ov-home pulseUrl), but Network's wall
            // read takes only `cursor`: forwarded verbatim, "Show more" asked for page one again.
            // Rename it here, an explicit cursor winning, as feed/proxy.js does for /api/v1/feed/wall.
            if (route.path === '/wall' && u.search) {
                const q = new URLSearchParams(u.search);
                const after = q.get('after');
                if (!q.get('cursor') && after) q.set('cursor', after);
                q.delete('after');
                u.search = q.toString();
            }
        }
        const body = Buffer.isBuffer(req.body) && req.body.length ? req.body : undefined;
        res.set({ 'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8', Vary: 'Authorization' });
        let r, text;
        try {
            r = await fetchImpl(u.href, {
                method: route.method.toUpperCase(), redirect: 'error', signal: AbortSignal.timeout(route.timeoutMs || 8000),
                headers: {
                    Accept: 'application/json',
                    ...(auth ? { Authorization: auth } : {}),
                    ...(body ? { 'Content-Type': String(req.get('content-type') || 'application/octet-stream') } : {}),
                    ...(req.ip ? { 'X-Forwarded-For': req.ip } : {}),
                },
                body,
            });
            text = await r.text();
        } catch {
            return res.status(502).send('{"error":"Network did not answer","code":"frame.unavailable"}');
        }
        // A public read Network allows a shared cache to keep (the signed-out wall) keeps that; anything with a token never.
        const kept = r.headers && typeof r.headers.get === 'function' ? r.headers.get('cache-control') : null;
        if (!auth && route.method === 'get' && r.ok && kept && /^public\b/.test(kept)) res.set('Cache-Control', kept);
        else if (auth) res.set('Cache-Control', 'private, no-store');
        return res.status(r.status).send(text);
    }

    function mount(app, prefix = '/api/v1') {
        for (const route of ROUTES) {
            const handlers = [];
            if (route.method === 'post') {
                const read = express.raw({ type: () => true, limit: route.limit });
                handlers.push((req, res, next) => read(req, res, (err) => {
                    if (!err) return next();
                    res.set('Cache-Control', 'no-store');
                    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'That is too large', code: 'frame.too_large' });
                    return res.status(400).json({ error: 'The request could not be read', code: 'frame.bad_request' });
                }));
            }
            handlers.push((req, res, next) => passOn(req, res, route).catch(next));
            app[route.method](`${prefix}${route.path}`, ...handlers);
        }
    }

    return { mount, routes: ROUTES.map((r) => ({ method: r.method.toUpperCase(), path: r.path, to: r.to })) };
}

module.exports = { createFramePassOn };
