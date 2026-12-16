'use strict';
/**
 * The view ref and number attributes on a Community card or page (Task 21, 12-16): the shared navbar loads
 * ov-views.js for a page with a [data-ov-view] element and records the impression; the creator's own item also
 * carries the real numbers under data-ov-views-real for the UI.
 */
const { pasteRef, threadRef, postRef, refKey } = require('../views/refs');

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

/** ` data-ov-view="community:<kind>:<id>" data-ov-views="N" [data-ov-views-real='{...}']` (leading spaces). */
function viewAttrs(kind, id, item = null) {
    const ref = id == null || id === '' ? null : refFor(kind, id);
    if (!ref) return '';
    let out = ` data-ov-view="${escAttr(refKey(ref))}"`;
    const views = item && item.views != null ? Number(item.views) : NaN;
    if (Number.isFinite(views) && views >= 0) out += ` data-ov-views="${Math.round(views)}"`;
    if (item && item.views_real && typeof item.views_real === 'object') out += ` data-ov-views-real="${escAttr(JSON.stringify(item.views_real))}"`;
    return out;
}

module.exports = { viewAttrs, refFor, escAttr };
