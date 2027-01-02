'use strict';

/**
 * Per-actor rate limits at the API routes (roadmap WS-R task 4; openvibe-sdk/limits).
 *
 * The per-address /api/ limit (app.js) and the per-person content limits (limits.js: cooldowns, writes
 * a minute) stay. These count requests by who makes them, once req.viewer is resolved:
 *
 *   a person                        user:usr_… (their own token, or named by a service or app in X-OV-Subject)
 *   a first-party service relaying  ip:<address> of the signed-out visitor it forwards (X-Forwarded-For),
 *     a signed-out visitor          as the per-address limit counts them
 *   a service or app acting as      its principal (svc:live, app:app_…): moderation, AI output, Pulse ingest
 *     itself
 *   a signed-out browser            ip:<address>
 *
 * A first-party service reading for itself (no person, no visitor) is not counted on reads: its pages
 * speak for all its visitors, and the per-address /api/ limit already bounds it. Past a limit the route
 * answers 429 problem+json `rate_limited` with Retry-After before it does any work; the refusal is
 * logged once and counted in community_rate_limited_total{limit,window}. Reads get COMMUNITY_LIMITS_MINUTE
 * / COMMUNITY_LIMITS_HOUR (120 and 3000); writes set their own numbers where they are mounted. Counters
 * live in this process: a restart forgets them.
 *
 * Never limited: /api/health, /api/ready, /release.json, /metrics, and the signed Events deliveries
 * (/internal/events: Events pushes at its own pace, and a 429 would only make it retry and fall behind;
 * they also carry token cutoffs and account deletions). Pages keep their per-address form limits.
 */
const { isIP } = require('node:net');
const { createActorLimiter, createValkeyLimitStore, defaultActor } = require('openvibe-sdk/limits');
const config = require('./config');

const FIRST_PARTY = /^svc:/;
const LOOPBACK = /^(::1$|127\.|::ffff:127\.)/;
// The shape the SDK's forwardedFor accepts (openvibe-sdk/community): IPv4/IPv6 characters only, so a
// forwarded chain can never be counted under arbitrary header text. The characters alone accept an
// impossible address (203.0.113.256), so a candidate must also parse as an IP (node:net isIP).
const FORWARDED_RE = /^[0-9A-Fa-f:.]{2,45}$/;

/** A parsed IPv4/IPv6 address that is not loopback. */
function visitorAddress(s) {
    const a = typeof s === 'string' ? s.trim() : '';
    return FORWARDED_RE.test(a) && isIP(a) !== 0 && !LOOPBACK.test(a) ? a : null;
}

/**
 * The visitor a first-party service forwards: the first X-Forwarded-For entry, when it parses as an
 * IP address and is not loopback. The service is caller-verified (a Network service token for this
 * audience), so its forwarded chain is trusted exactly as a forwardedFor header is. Falling back to
 * req.ip keeps the old count when the first entry is loopback or unparseable but Express resolved a
 * real address from the rest of the chain; req.ip must pass the same check. When neither does, there is
 * no visitor and the service is counted as itself.
 */
function forwardedVisitor(req) {
    const raw = req.get ? req.get('x-forwarded-for') : null;
    if (!raw) return null;
    return visitorAddress(String(raw).split(',')[0]) || visitorAddress(req.ip);
}

/** A first-party service that forwards the address of the visitor it acts for. */
function relaysVisitor(req) {
    const v = req.viewer;
    return !!(v && v.kind === 'service' && FIRST_PARTY.test(String(v.service)) && forwardedVisitor(req));
}

function actor(req) {
    const v = req.viewer;
    if (!v || v.kind === 'anonymous') return defaultActor(req);
    // An agent acting for a person is counted as itself here; the person's own bucket is counted by the
    // content limiters (server/limits.js), which check both keys on every agent write (12-17, M20).
    if (v.agent) return `agent:${v.agent.by}`;
    if (v.subject) return `user:${v.subject}`;
    if (v.kind === 'service') { const ip = FIRST_PARTY.test(String(v.service)) ? forwardedVisitor(req) : null; return ip ? `ip:${ip}` : v.service; }
    return defaultActor(req);
}

/** A first-party service reading for itself: no person, no visitor. */
function serviceItself(req) {
    const v = req.viewer;
    return !!(v && v.kind === 'service' && !v.subject && FIRST_PARTY.test(String(v.service)) && !relaysVisitor(req));
}

/**
 * limits(name, own) middleware for one app, plus limits.reads(name): the defaults on every GET/HEAD of
 * a router (its writes set their own limits per route). opts.limits and opts.now are for tests.
 */
function createActorLimits({ limits = null, now = () => Date.now(), registry = null, log = console, valkey = null } = {}) {
    const refused = registry
        ? registry.counter({ name: 'community_rate_limited_total', help: 'Requests refused 429 by a per-actor limit, by limit name and window', labelNames: ['limit', 'window'] })
        : null;
    const limiter = createActorLimiter({
        limits: limits || { minute: config.limits.minute, hour: config.limits.hour },
        actor,
        now,
        // Shared across processes on Valkey (ADR-035) when VALKEY_URL is set; in-process otherwise.
        ...(valkey ? { store: createValkeyLimitStore(valkey) } : {}),
        onLimited(e) {
            // The actor is a subject id, a principal or an address, never a token.
            log.warn(`[Limits] ${e.name}: ${e.actor} refused, over ${e.limit} per ${e.window}`);
            if (refused) refused.inc({ limit: e.name, window: e.window });
        },
    });
    limiter.reads = (name) => {
        const limit = limiter(name);
        return (req, res, next) => ((req.method === 'GET' || req.method === 'HEAD') && !serviceItself(req) ? limit(req, res, next) : next());
    };
    return limiter;
}

module.exports = { createActorLimits, actor, serviceItself };
