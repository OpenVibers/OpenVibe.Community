'use strict';
/**
 * The view ref and number attributes on a Community card or page (Task 21, 12-16): the shared navbar loads
 * ov-views.js for a page with a [data-ov-view] element and records the impression; the creator's own item also
 * carries the real numbers under data-ov-views-real for the UI.
 *
 * Views on everything (the owner, 12-25): a card's meta line holds <span data-ov-view-count></span>, which
 * openvibe-shared's ov-views.js (4.531.0+) fills with the eye and the number. data-ov-views is only Media's number
 * (item.media_views, set by server/views/media-views.js), never Community's own counter; without it the shared
 * client asks Media, and a number nobody could read is left out. Only public items are counted and shown: a
 * private, unlisted, people-only, burn-after-read or 18+ paste, and a thread or post in a members-only or non-public
 * place or labelled for adults, carry no ref and no count place, so nothing is counted for others and nothing shows.
 */
const { pasteRef, threadRef, postRef, refKey } = require('../views/refs');
const { labelsOf } = require('../forum/labels');

function escAttr(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function refFor(kind, id) {
    if (kind === 'paste') return pasteRef({ slug: id });
    if (kind === 'thread') return threadRef({ id });
    if (kind === 'post') return postRef({ id });
    return null;
}

/** A paste everyone may see: public, not people-only (share audience), not 18+, not burn-after-read. */
function pasteCounted(p, share = null) {
    if (!p || p.visibility !== 'public' || p.is_nsfw || p.burn_after_read) return false;
    return !(share && share.audience && share.audience !== 'public');
}

const ADULT_LABELS = new Set(['18+', 'nudity']);
/** A thread (and so its posts) everyone may read: a public, open place, not members-only, not labelled for adults. */
function threadCounted(t, space) {
    if (!t || !space || t.deleted || t.members_only || space.members_only || space.visibility !== 'public') return false;
    return !labelsOf(t.content_labels).labels.some((l) => ADULT_LABELS.has(l));
}

/** Media's public number for the item, or NaN when the server does not know it (Community's own counter is not it). */
function mediaViews(item) {
    const n = item && item.media_views != null ? Number(item.media_views) : NaN;
    return Number.isFinite(n) && n >= 0 ? Math.round(n) : NaN;
}

/**
 * ` data-ov-view="community:<kind>:<id>" data-ov-views="N" [data-ov-views-real='{...}']` (leading spaces), or ''
 * unless `counted` is true (pasteCounted / threadCounted).
 */
function viewAttrs(kind, id, item = null, counted = false) {
    const ref = counted !== true || id == null || id === '' ? null : refFor(kind, id);
    if (!ref) return '';
    let out = ` data-ov-view="${escAttr(refKey(ref))}"`;
    const views = mediaViews(item);
    if (!Number.isNaN(views)) out += ` data-ov-views="${views}"`;
    if (item && item.views_real && typeof item.views_real === 'object') out += ` data-ov-views-real="${escAttr(JSON.stringify(item.views_real))}"`;
    return out;
}

/**
 * The place the eye and the number go, inside a card that carries viewAttrs: `<span data-ov-view-count></span>`.
 * standalone (the item's own page head, which is not a card): it names its item and carries the number itself.
 * `before` (a separator) is wrapped with it, so an empty place hides both (community.css); `cls` gives the wrapper the
 * line's own classes (the time's size and colour). '' when not counted.
 */
function viewCount(kind, id, item = null, counted = false, { standalone = false, before = '', cls = '' } = {}) {
    const ref = counted !== true || id == null || id === '' ? null : refFor(kind, id);
    if (!ref) return '';
    let attrs = ' data-ov-view-count';
    if (standalone) {
        attrs += `="${escAttr(refKey(ref))}"`;
        const views = mediaViews(item);
        if (!Number.isNaN(views)) attrs += ` data-ov-views="${views}"`;
    }
    const place = `<span class="cm-view-count"${attrs}></span>`;
    return before ? `<span class="cm-views${cls ? ` ${escAttr(cls)}` : ''}">${before}${place}</span>` : place;
}

module.exports = { viewAttrs, viewCount, pasteCounted, threadCounted, refFor, escAttr };
