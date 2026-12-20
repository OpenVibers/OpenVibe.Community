'use strict';
/**
 * Server-side term linking for Community content (plan-link-graph-1218, piece 5): fetch OpenVibe.Network's term
 * registry, compile it once per version with openvibe-shared/ov-terms, and link safe terms in a paste document or
 * forum post before it is rendered. Registry reads are cached by TTL; a failed refresh keeps the last good matcher
 * and never breaks a page. A failed first read leaves the text plain.
 */
const OVTerms = require('openvibe-shared/ov-terms');

function createTermsLinker({ config, fetchImpl = globalThis.fetch, now = () => Date.now(), ttlMs = 5 * 60_000, retryMs = 30_000, log = null } = {}) {
    const base = String((config && (config.networkInternalUrl || config.networkUrl)) || 'https://openvibe.network').replace(/\/+$/, '');
    const url = `${base}/api/v1/terms`;
    let current = null;
    let fetchedAt = 0;
    let failedAt = 0;
    let pending = null;

    async function refresh() {
        const res = await fetchImpl(url, { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(5000) });
        if (!res || !res.ok) throw new Error(`terms registry answered ${res ? res.status : 'nothing'}`);
        const doc = await res.json();
        if (!doc || !Array.isArray(doc.terms)) throw new Error('terms registry answer has no terms list');
        const version = doc.version == null ? '' : String(doc.version);
        // An unchanged registry version reuses the compiled matcher rather than recompiling the whole registry.
        if (current && current.version === version) {
            fetchedAt = now();
            return current.matcher;
        }
        const matcher = OVTerms.compile(doc.terms, { version });
        current = { matcher, version };
        fetchedAt = now();
        return matcher;
    }

    async function matcher() {
        const at = now();
        if (current && at - fetchedAt < ttlMs) return current.matcher;
        if (failedAt && at - failedAt < retryMs) return current ? current.matcher : null;
        if (!pending) {
            pending = refresh().then((m) => m, (err) => {
                failedAt = now();
                if (log && typeof log.warn === 'function') log.warn(`[terms] ${err && err.message ? err.message : err}`);
                return current ? current.matcher : null;
            }).finally(() => { pending = null; });
        }
        return pending;
    }

    function linkHtml(html, { matcher: compiled = null, self = null, density = 60 } = {}) {
        const m = compiled || (current && current.matcher);
        if (!m) return { html, mentions: [] };
        try {
            return OVTerms.linkHtml(html, { matcher: m, self, density });
        } catch {
            return { html, mentions: [] };
        }
    }

    return { url, matcher, linkHtml, jsonLd: OVTerms.jsonLd, reset() { current = null; fetchedAt = 0; failedAt = 0; pending = null; } };
}

module.exports = { createTermsLinker };
