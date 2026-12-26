'use strict';
// Task 21 (12-16): Community cards and lists carry data-ov-view="community:<kind>:<id>" (and the view number), paste
// and thread pages carry <meta name="ov-open-view"> with the shared ov-views.js script so the page opens once.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { viewAttrs, viewCount, fmtCount } = require('../server/render/view-attrs');
const { pasteRef, threadRef, postRef, openRefFor } = require('../server/views/refs');
const layout = require('../server/render/layout');

const SUBJ = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W';
const a = viewAttrs('paste', 'abc', { views: 42, media_views: 42, views_real: { people: 3, watched: 2, by_site: [] } }, true);
assert.match(a, /^ data-ov-view="community:paste:abc" data-ov-views="42" data-ov-views-real="/);
assert.ok(a.includes('&quot;people&quot;:3'), 'real numbers are attribute-escaped JSON');
assert.strictEqual(viewAttrs('thread', 7, { views: 5, media_views: 5 }, true), ' data-ov-view="community:thread:7" data-ov-views="5"');
assert.strictEqual(viewAttrs('thread', 7, { views: 5 }, true), ' data-ov-view="community:thread:7"', 'Community\'s own counter is not Media\'s number');
assert.strictEqual(viewAttrs('post', 9, null, true), ' data-ov-view="community:post:9"');
assert.strictEqual(viewAttrs('post', 9, null), '', 'not counted unless the caller says the item is public');
assert.strictEqual(viewAttrs('nope', 1, null, true), '');

// The count place: Media's number, when the server knows it, is drawn in the page as ov-views.js draws it (a reader
// with JavaScript off sees it); unknown, the place is empty for the client to ask, never a 0 or Community's own counter.
const known = viewCount('paste', 'abc', { views: 87, media_views: 87 }, true);
assert.match(known, /^<span class="cm-view-count ov-view-count" data-ov-view-count aria-label="87 views"><svg class="ov-view-eye" [^>]*aria-hidden="true"[^>]*>[\s\S]*<\/svg><span class="ov-view-num">87<\/span><\/span>$/);
assert.strictEqual(viewCount('paste', 'abc', { views: 5 }, true), '<span class="cm-view-count" data-ov-view-count></span>', 'Community\'s own 5 is not drawn');
assert.strictEqual(viewCount('paste', 'abc', null, true), '<span class="cm-view-count" data-ov-view-count></span>');
assert.strictEqual(viewCount('paste', 'abc', { media_views: 87 }), '', 'not counted: nothing');
const head = viewCount('thread', 7, { media_views: 1234 }, true, { standalone: true, before: '<span class="sep">·</span>' });
assert.match(head, /^<span class="cm-views"><span class="sep">·<\/span><span class="cm-view-count ov-view-count" data-ov-view-count="community:thread:7" data-ov-views="1234" aria-label="1.2k views">[\s\S]*<span class="ov-view-num">1.2k<\/span><\/span><\/span>$/);
assert.match(viewCount('post', 9, { media_views: 0 }, true), /<span class="ov-view-num">0<\/span>/, 'Media\'s 0 is a known number');
for (const bad of [-1, 'x', '', ' ', '12abc', true, [], null]) {
    assert.strictEqual(viewCount('post', 9, { media_views: bad }, true), '<span class="cm-view-count" data-ov-view-count></span>', `${JSON.stringify(bad)} is not a number`);
}
assert.deepStrictEqual([0, 87, 999, 1000, 1250, 999999, 2.5e6, 3e9].map(fmtCount), ['0', '87', '999', '1k', '1.3k', '1000k', '2.5m', '3b'], 'ov-views.js\'s compact form');

const html = layout.renderPage({
    title: 'A paste', body: '<p>x</p>',
    openView: openRefFor(pasteRef({ slug: 'abc' }), SUBJ),
});
assert.ok(html.includes('name="ov-open-view"'), 'the page names its open ref');
const meta = /<meta name="ov-open-view" content="([^"]+)">/.exec(html);
assert.ok(meta, 'the open ref meta exists');
const ref = JSON.parse(meta[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
assert.deepStrictEqual(ref, { service: 'community', kind: 'paste', id: 'abc', site: 'community', creator: SUBJ });
assert.ok(/\/shared\/ov-views\.js\?v=[0-9a-f]+/.test(html), 'the page loads the shared ov-views client');
assert.strictEqual((html.match(/ov-views\.js/g) || []).length, 1, 'loaded once');

const communityJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'community.js'), 'utf8');
assert.ok(communityJs.includes("meta[name=\"ov-open-view\"]") && communityJs.includes('window.OpenVibeViews.open(ref)'), 'community.js calls OpenVibeViews.open for the page ref');
assert.ok(communityJs.includes('window.OpenVibeViews') && communityJs.includes('tries++ < 40'), 'the open call is guarded and waits for the script');

// The templates put the refs on cards, lists and posts.
const pages = fs.readFileSync(path.join(__dirname, '..', 'server', 'render', 'pages.js'), 'utf8');
const forum = fs.readFileSync(path.join(__dirname, '..', 'server', 'render', 'forum.js'), 'utf8');
const board = fs.readFileSync(path.join(__dirname, '..', 'server', 'render', 'board.js'), 'utf8');
assert.ok(pages.includes("viewAttrs('paste', p.slug, p, counted)"), 'paste cards and the paste page carry the paste ref');
assert.ok(forum.includes("viewAttrs('thread', t.id, t, counted)") && board.includes("viewAttrs('thread', t.id, t, counted)"), 'thread rows carry the thread ref');
assert.ok(forum.includes("viewAttrs('post', p.id, p, counted)") && board.includes("viewAttrs('post', p.id, p, counted)"), 'post cards carry the post ref');
assert.ok(pages.includes('openView: counted ? openRefFor(pasteRef(p), p.owner_subject) : null'), 'the paste page opens its view when it is public');
assert.ok(forum.includes('...(openView ? { openView } : {})') && board.includes('...(openView ? { openView } : {})'), 'both thread page styles open the thread view');
const routes = fs.readFileSync(path.join(__dirname, '..', 'server', 'forum', 'routes.js'), 'utf8');
assert.ok(routes.includes('threadCounted(out.thread, out.space) ? openRefFor(threadRef(out.thread), viewOwnerOf(out.thread)) : null'), 'the thread route passes the open ref for a public thread');

// ref helpers
assert.strictEqual(pasteRef({ slug: 'p' }).kind, 'paste');
assert.strictEqual(threadRef({ id: 3 }).kind, 'thread');
assert.strictEqual(postRef({ id: 4 }).kind, 'post');
console.log('views-markup: ok');
