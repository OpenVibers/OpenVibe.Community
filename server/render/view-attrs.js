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
    const raw = item ? item.media_views : null;
    // A number, or a string of digits; a blank or garbled value is unknown, never a 0.
    const n = typeof raw === 'number' || (typeof raw === 'string' && /^\d+(?:\.\d+)?$/.test(raw.trim())) ? Number(raw) : NaN;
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

/** ov-views.js's compact number (87, 1.2k, 3m), so the server's and the client's look the same. */
function trim1(x) {
    const s = (Math.round(x * 10) / 10).toFixed(1);
    return s.endsWith('.0') ? s.slice(0, -2) : s;
}
function fmtCount(n) {
    const v = Number(n);
    if (!Number.isFinite(v) || v <= 0) return '0';
    if (v < 1000) return String(Math.round(v));
    if (v < 1e6) return `${trim1(v / 1000)}k`;
    if (v < 1e9) return `${trim1(v / 1e6)}m`;
    return `${trim1(v / 1e9)}b`;
}
// The eye ov-views.js draws (its eyeIcon), as markup: drawn here it needs no script and no stylesheet.
const EYE = '<svg class="ov-view-eye" viewBox="0 0 24 24" width="1em" height="1em" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12Z"></path><circle cx="12" cy="12" r="3"></circle></svg>';

/**
 * The place the eye and the number go, inside a card that carries viewAttrs: `<span data-ov-view-count></span>`.
 * standalone (the item's own page head, which is not a card): it names its item and carries the number itself.
 * When Media's number is known here the place already holds the eye and the number, as ov-views.js draws them, so a
 * reader with JavaScript off sees it too (the script draws the same number over it); unknown, the place stays empty
 * for the script to ask Media, and is never a 0.
 * `before` (a separator) is wrapped with it, so an empty place hides both (community.css); `cls` gives the wrapper the
 * line's own classes (the time's size and colour). '' when not counted.
 */
function viewCount(kind, id, item = null, counted = false, { standalone = false, before = '', cls = '' } = {}) {
    const ref = counted !== true || id == null || id === '' ? null : refFor(kind, id);
    if (!ref) return '';
    const views = mediaViews(item);
    const known = !Number.isNaN(views);
    let attrs = ' data-ov-view-count';
    if (standalone) {
        attrs += `="${escAttr(refKey(ref))}"`;
        if (known) attrs += ` data-ov-views="${views}"`;
    }
    const place = known
        ? `<span class="cm-view-count ov-view-count"${attrs} aria-label="${fmtCount(views)} views">${EYE}<span class="ov-view-num">${fmtCount(views)}</span></span>`
        : `<span class="cm-view-count"${attrs}></span>`;
    return before ? `<span class="cm-views${cls ? ` ${escAttr(cls)}` : ''}">${before}${place}</span>` : place;
}

module.exports = { viewAttrs, viewCount, pasteCounted, threadCounted, refFor, escAttr, fmtCount };
