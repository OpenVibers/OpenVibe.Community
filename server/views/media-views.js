'use strict';
/**
 * Community's view numbers, read from OpenVibe.Media's view store (views plan step 5, Task 21, 12-16).
 *
 * Public `views` come from Media's `GET /api/v1/views/counts?refs=` (up to 50 refs a call, cached 60 s).
 * Where Media has no number for a ref, the item keeps Community's own `views` (the caller leaves it untouched).
 * The creator's own items also get the real side from `?real=1` with Community's service token (audience
 * openvibe.media): at most 12 refs a page, at most 4 calls in flight, never cached, and only when the viewer's
 * subject is the item's owner. Other people's items never carry real numbers.
 *
 * Writes (12-17, M11): `recordChat` posts one chat event for a reply's author (media.views.record, asserted
 * subject) under the thread's ref, so the poster is engaged and counted a chatter in Media's store.
 */
const { serviceAuth } = require('openvibe-contracts');
const config = require('../config');
const { SUBJECT_RE, refKey } = require('./refs');

const REFS_PER_CALL = 50;
const OWN_REFS_LIMIT = 12;
const OWN_IN_FLIGHT = 4;
const TTL_MS = 60_000;
const TIMEOUT_MS = 2000;
const SERVICE_RE = /^[a-z][a-z0-9-]{1,39}$/;
const KIND_RE = /^[a-z][a-z0-9_]{1,39}$/;

function normRef(ref) {
    if (!ref || typeof ref !== 'object') return null;
    const service = String(ref.service || ''), kind = String(ref.kind || ''), id = ref.id == null ? '' : String(ref.id);
    if (!SERVICE_RE.test(service) || !KIND_RE.test(kind) || !id || id.length > 200) return null;
    return { service, kind, id };
}

function createMediaViews({ config: cfg = config, fetchImpl = globalThis.fetch, now = () => Date.now(), ttlMs = TTL_MS } = {}) {
    const base = String(cfg.mediaInternalUrl || cfg.mediaUrl || '').replace(/\/+$/, '');
    const tokens = cfg.oauth && cfg.oauth.clientSecret
        ? serviceAuth.createTokenClient({
            tokenUrl: `${cfg.networkInternalUrl}/oauth/token`, clientId: cfg.oauth.clientId, clientSecret: cfg.oauth.clientSecret,
            audience: 'openvibe.media', scope: 'media.object.read', fetchImpl,
        })
        : null;
    // Recording for a person needs its own token: the capability is asked for as the scope (media.views.record).
    const recordTokens = cfg.oauth && cfg.oauth.clientSecret
        ? serviceAuth.createTokenClient({
            tokenUrl: `${cfg.networkInternalUrl}/oauth/token`, clientId: cfg.oauth.clientId, clientSecret: cfg.oauth.clientSecret,
            audience: 'openvibe.media', scope: 'media.views.record', fetchImpl,
        })
        : null;
    const cache = new Map(); // key → { at, views }

    async function requestJson(url, headers = {}) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
        try {
            const res = await fetchImpl(url, { headers: { Accept: 'application/json', ...headers }, signal: ctrl.signal });
            if (!res || !res.ok) return null;
            return await res.json().catch(() => null);
        } catch {
            return null;
        } finally {
            clearTimeout(timer);
        }
    }

    /** Public views for these refs (Map key → number), cached per ref for 60 s. */
    async function publicViews(refs) {
        const out = new Map();
        const nowMs = now();
        const missing = new Map();
        for (const raw of refs || []) {
            const ref = normRef(raw);
            if (!ref) continue;
            const key = refKey(ref);
            const kept = cache.get(key);
            if (kept && nowMs - kept.at < ttlMs) {
                if (kept.views != null) out.set(key, kept.views);
            } else if (!missing.has(key)) {
                missing.set(key, ref);
            }
        }
        const list = [...missing.values()];
        for (let i = 0; i < list.length; i += REFS_PER_CALL) {
            const chunk = list.slice(i, i + REFS_PER_CALL);
            const url = `${base}/api/v1/views/counts?refs=${encodeURIComponent(JSON.stringify(chunk))}`;
            const body = await requestJson(url);
            if (!body || !body.counts || typeof body.counts !== 'object') continue;
            for (const ref of chunk) {
                const key = refKey(ref);
                const entry = body.counts[key];
                const views = entry && entry.views != null && Number.isFinite(Number(entry.views)) ? Math.max(0, Number(entry.views)) : null;
                cache.set(key, { at: nowMs, views });
                if (views != null) out.set(key, views);
            }
        }
        if (cache.size > 5000) for (const [k, v] of cache) if (nowMs - v.at >= ttlMs) cache.delete(k);
        return out;
    }

    /** The real numbers for at most 12 owned refs, at most 4 Media calls in flight; never cached. */
    async function ownRealViews(refs) {
        const out = new Map();
        if (!tokens) return out;
        const list = [];
        const seen = new Set();
        for (const raw of refs || []) {
            const ref = normRef(raw);
            if (!ref) continue;
            const key = refKey(ref);
            if (seen.has(key)) continue;
            seen.add(key);
            if (list.length < OWN_REFS_LIMIT) list.push(ref);
        }
        if (!list.length) return out;
        let auth;
        try { auth = await tokens.authHeaders(); } catch { return out; }
        let next = 0;
        const worker = async () => {
            while (next < list.length) {
                const ref = list[next++];
                const q = `service=${encodeURIComponent(ref.service)}&kind=${encodeURIComponent(ref.kind)}&id=${encodeURIComponent(ref.id)}&real=1`;
                const body = await requestJson(`${base}/api/v1/views/counts?${q}`, auth);
                const real = body && body.counts && body.counts.real && typeof body.counts.real === 'object' ? body.counts.real : null;
                if (real) out.set(refKey(ref), real);
            }
        };
        await Promise.all(Array.from({ length: Math.min(OWN_IN_FLIGHT, list.length) }, () => worker()));
        return out;
    }

    /**
     * Set Media's public `views` on each item when Media has them (own number stays as fallback) and, when the
     * viewer is signed in, set `views_real` only on the items the viewer owns. → { hasReal }.
     */
    async function decorate(items, { refOf, ownerOf = () => null, viewerSubject = null } = {}) {
        const list = (Array.isArray(items) ? items : []).filter(Boolean);
        if (!list.length) return { hasReal: false };
        // The real numbers are their owner's alone, and an item may be a row another request decorated before
        // (a cached catalog row): whatever real numbers it carries go first, and only this viewer's own come back.
        for (const item of list) {
            delete item.views_real;
            if (item.counts && typeof item.counts === 'object' && 'real' in item.counts) {
                const counts = { ...item.counts };
                delete counts.real;
                item.counts = counts;
            }
        }
        const unique = new Map();
        const itemRefs = new Map();
        for (const item of list) {
            let ref = null;
            try { ref = normRef(refOf ? refOf(item) : null); } catch { ref = null; }
            if (!ref) continue;
            const key = refKey(ref);
            itemRefs.set(item, key);
            if (!unique.has(key)) unique.set(key, ref);
        }
        if (unique.size) {
            const pubs = await publicViews([...unique.values()]);
            for (const item of list) {
                const key = itemRefs.get(item);
                if (!key || !pubs.has(key)) continue;
                const views = pubs.get(key);
                item.media_views = views;
                item.views = views;
                item.counts = { ...(item.counts && typeof item.counts === 'object' ? item.counts : {}), views };
            }
        }
        const viewer = typeof viewerSubject === 'string' && SUBJECT_RE.test(viewerSubject) ? viewerSubject : null;
        if (!viewer) return { hasReal: false };
        const own = [];
        const ownKeys = new Set();
        for (const item of list) {
            const key = itemRefs.get(item);
            if (!key) continue;
            let owner = null;
            try { owner = ownerOf(item); } catch { owner = null; }
            if (owner !== viewer || ownKeys.has(key)) continue;
            ownKeys.add(key);
            if (own.length < OWN_REFS_LIMIT) own.push(
                [...unique.values()].find((r) => refKey(r) === key) || null,
            );
        }
        const refs = own.filter(Boolean);
        if (!refs.length) return { hasReal: false };
        const reals = await ownRealViews(refs);
        let hasReal = false;
        for (const item of list) {
            const key = itemRefs.get(item);
            if (!key || !ownKeys.has(key)) continue;
            const real = reals.get(key);
            if (!real) continue;
            item.views_real = real;
            item.counts = { ...(item.counts && typeof item.counts === 'object' ? item.counts : { views: item.views }), real };
            hasReal = true;
        }
        return { hasReal };
    }

    /**
     * Record one chat for a person — a Community reply (12-17, M11): Media accepts the asserted subject
     * from a service holding media.views.record (its audience token, scoped for this call), and counts
     * the poster engaged at once under the thread's ref. Fire-and-forget by contract: never rejects and
     * never throws into the reply that already succeeded; false when there is no token, no such subject,
     * or Media did not take it (the grant seeds with the contracts pin round — until then this is inert).
     */
    async function recordChat(refRaw, subject) {
        const ref = normRef(refRaw);
        if (!ref || !recordTokens || typeof subject !== 'string' || !SUBJECT_RE.test(subject)) return false;
        let auth;
        try { auth = await recordTokens.authHeaders(); } catch { return false; }
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
        try {
            const res = await fetchImpl(`${base}/api/v1/views`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...auth },
                body: JSON.stringify({ events: [{ ref, how: 'chat', seconds: 0, subject }] }),
                signal: ctrl.signal,
            });
            return !!(res && res.status >= 200 && res.status < 300);
        } catch {
            return false;
        } finally {
            clearTimeout(timer);
        }
    }

    return { publicViews, ownRealViews, decorate, recordChat };
}

module.exports = { createMediaViews, REFS_PER_CALL, OWN_REFS_LIMIT, OWN_IN_FLIGHT, TTL_MS };
