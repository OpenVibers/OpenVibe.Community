'use strict';

/**
 * Which pastes search engines are told about (12-15, the owner: "make it so anything not offered to search engines is
 * offered and indexable"). A public paste a person wrote is indexed, listed in the sitemap and announced through
 * IndexNow, as the paste FAQ promises ("A public paste is listed and can be found in search"). Until now every paste
 * page was noindex (SEO-29, "link-shared content").
 *
 * Kept out, each for its own reason:
 *   - unlisted (link), people-only and private: the owner chose who sees it;
 *   - locked: its words are not ours to describe;
 *   - 18+ and burn-after-read: not for a search result;
 *   - a profile picture (metadata.kind "avatar"): a public paste only because the avatar is public, not something shared;
 *   - the AI's moment pastes (origin "ai"): text caught from live streams, which Live's own moment pages carry.
 */
function metaKind(p) {
    const m = p && p.metadata;
    if (!m) return null;
    try { return (typeof m === 'string' ? JSON.parse(m) : m).kind || null; } catch { return null; }
}

function pasteIndexable(p, share = null) {
    if (!p || !p.slug) return false;
    if ((p.visibility == null ? 'public' : p.visibility) !== 'public') return false;
    if (share && share.audience && share.audience !== 'public') return false;
    if (p.locked || Number(p.is_nsfw) || Number(p.burn_after_read)) return false;
    if (p.origin === 'ai') return false;
    if (metaKind(p) === 'avatar') return false;
    return true;
}

module.exports = { pasteIndexable };
