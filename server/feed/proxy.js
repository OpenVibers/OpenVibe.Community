'use strict';

/**
 * GET /api/v1/feed — the menu's Feed on every OpenVibe site, read from Network (feed.item@1).
 *
 * Network owns the one feed (server/feed/api.js there): it reads Events and the sites' public APIs,
 * ranks For you / Following and applies the privacy rules. Community answers the same path by asking
 * it, forwarding the person's own session token and their address as X-Forwarded-For (as
 * server/feed/frame.js does for card actions) and nothing else, so Pulse and the menu show the same
 * items and the same ids and Network counts the visitor, not this server. Pulse's own collector is
 * gone (server/pulse/sources.js, consumer.js).
 *
 * A Network outage answers an empty page, never an error: the menu's Feed is not a reason to fail a
 * Community page.
 */
const express = require('express');
const { run } = require('../http/v1');
const { extractToken } = require('../auth/routes');

const PASS = ['kind', 'site', 'q', 'following', 'cursor', 'limit'];
const SEARCH_PASS = ['q', 'kind', 'site', 'kinds', 'sites', 'following'];

const own = (o, k) => Object.prototype.hasOwnProperty.call(o || {}, k);
// Network keeps an absent Following selector, an explicit empty/off one and an invalid one apart, and
// treats any request that carries one (or a credential) as personal. Match that before asking/caching.
const personalOf = (req, token) => !!token || !!req.get('authorization')
    || (!!req.cookies && own(req.cookies, 'ov_token'))
    || /(?:^|;\s*)ov_token=/.test(String(req.get('cookie') || ''))
    || own(req.query, 'following');

function createFeedProxy({ config, fetchImpl = globalThis.fetch }) {
    const base = String(config.networkInternalUrl || config.networkUrl || 'https://openvibe.network').replace(/\/+$/, '');
    const publicCache = new Map();

    /**
     * One read of Network's feed. The person's own token goes along when there is one (their own rows);
     * only a public read is cached for half a minute. Scope values are forwarded exactly as the caller
     * gave them, including an explicit empty value, an invalid value or a repeated parameter, so Network
     * applies its own validation (dropping one here could widen a search). A feed problem from Network
     * (sign-in required for Following, a missing search term) keeps its status and body; any other
     * failure, a 404 or a non-problem 4xx included, is a Network outage and gives an empty feed marked
     * `unavailable: true`, never cached, never an error: a feed is not a reason to fail a page.
     */
    async function read(path, params, token, timeoutMs = 8000, { personal = null, forwardedFor = null } = {}) {
        const u = new URL(path, base);
        for (const [k, v] of Object.entries(params)) {
            if (v === undefined || v === null) continue;
            if (Array.isArray(v)) for (const x of v) u.searchParams.append(k, String(x));
            else u.searchParams.set(k, String(v));
        }
        const isPersonal = personal ?? (!!token || own(params, 'following'));
        const key = `${path}?${u.searchParams}`;
        if (!isPersonal) {
            const kept = publicCache.get(key);
            if (kept && Date.now() - kept.at < 30_000) return { status: 200, body: kept.body, cached: true };
        }
        const unavailable = async () => {
            const body = path === '/api/v1/feed/examples'
                ? { examples: [], unavailable: true }
                : { items: [], next_cursor: null, unavailable: true };
            return { status: 200, body, cached: false, unavailable: true };
        };
        try {
            const r = await fetchImpl(u.href, {
                headers: { Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(forwardedFor ? { 'X-Forwarded-For': forwardedFor } : {}) },
                signal: AbortSignal.timeout(timeoutMs),
            });
            const text = await r.text();
            if (!r.ok) {
                // Only Network's own feed problems are outcomes (feed.sign_in_required 401, feed.search_required 400,
                // server/feed/api.js there). Any other 4xx (a 404 for a route Network does not answer, a proxy's 403
                // or 429, a body that is not a feed problem) says nothing about the feed: it is an outage.
                const problem = feedProblem(r.status, text);
                if (problem) return { status: r.status, body: problem, cached: false, unavailable: false };
                return await unavailable();
            }
            let body;
            try { body = JSON.parse(text); } catch { return await unavailable(); }
            if (!isPersonal) {
                if (publicCache.size >= 300) publicCache.clear();
                publicCache.set(key, { at: Date.now(), body });
            }
            return { status: 200, body, cached: false, unavailable: false };
        } catch {
            return await unavailable();
        }
    }

    async function relay(req, path, params) {
        const token = extractToken(req);
        return await read(path, params, token, undefined, { personal: personalOf(req, token), forwardedFor: req.ip || null });
    }

    function send(req, res, out) {
        const token = extractToken(req);
        const personal = personalOf(req, token);
        const cacheControl = out.unavailable ? 'no-store'
            : out.status >= 400 ? (personal ? 'private, no-store' : 'no-store')
                : personal ? 'private, no-store' : 'public, max-age=30';
        res.set({
            'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization', Vary: 'Authorization, Cookie',
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': cacheControl,
            'X-Feed-Source': 'network',
        });
        return res.status(out.status || 200).json(out.body);
    }

    // Scope query values stay raw: an explicit empty value is not dropped, an array stays repeated, and
    // invalid/oversized values reach Network untouched so its validation cannot be bypassed by truncation.
    function relayParams(query, keys) {
        const params = {};
        for (const k of keys) if (own(query, k)) params[k] = query[k];
        return params;
    }

    const router = express.Router();
    router.get('/', run(async (req, res) => {
        send(req, res, await relay(req, '/api/v1/feed', relayParams(req.query, PASS)));
    }));
    router.get('/search', run(async (req, res) => {
        send(req, res, await relay(req, '/api/v1/feed/search', relayParams(req.query, SEARCH_PASS)));
    }));
    router.get('/examples', run(async (req, res) => {
        send(req, res, await relay(req, '/api/v1/feed/examples', {}));
    }));
    router.get('/wall', run(async (req, res) => {
        send(req, res, await relay(req, '/api/v1/feed/wall', {
            limit: rawValue(req.query.limit) || '20',
            cursor: rawValue(req.query.cursor) || rawValue(req.query.after) || '',
        }));
    }));
    return { router, read };
}

// A 4xx body that is one of Network's feed problems ({ code: 'feed.…' }), or null.
function feedProblem(status, text) {
    if (status < 400 || status >= 500) return null;
    let body;
    try { body = JSON.parse(text); } catch { return null; }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    return typeof body.code === 'string' && /^feed\.[a-z0-9_.]+$/.test(body.code) ? body : null;
}

function rawValue(v) {
    if (v === undefined || v === null) return undefined;
    return Array.isArray(v) ? v.map(String) : String(v);
}

module.exports = { createFeedProxy };
