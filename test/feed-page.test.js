'use strict';

const assert = require('assert');
const { feedPage } = require('../server/render/feed');

const page = feedPage({ kind: 'video', cursor: 'page-one', nextCursor: 'page-two', examples: [{ text: 'alex' }], items: [
    { id: 'f:media-hub:video:3', kind: 'video', url: 'https://openvibe.video/watch/3', title: 'A video', text: 'Fresh upload', at: '2026-11-10T12:00:00.000Z', site: 'media-hub', site_name: 'Video', actor: { name: 'Ada', avatar: null }, subject: null, media: { thumb: 'https://openvibe.media/thumb.webp', ratio: 1.777 }, counts: {} },
    { id: 'f:live:stream:9', kind: 'live', url: 'https://openvibe.live/@grace', title: 'A stream', text: '', at: '2026-11-10T12:01:00.000Z', site: 'live', site_name: 'Live', actor: { name: 'Grace', avatar: null, handle: 'grace' }, subject: 'usr_01JZ0000000000000000000AAA', media: null, counts: {} },
    { id: 'f:blog:post:4', kind: 'post', url: 'https://openvibe.blog/p/4', title: 'A post', text: '', at: '2026-11-10T12:02:00.000Z', site: 'blog', site_name: 'Blog', actor: { name: 'Lin', avatar: null, handle: 'lin' }, subject: null, media: null, counts: {} },
] });
assert.match(page, /href="\/feed\?kind=video" aria-current="page"/);
assert.match(page, /A video/);
assert.match(page, /Fresh upload/);
assert.match(page, /https:\/\/openvibe\.video\/watch\/3/);
assert.match(page, /"@type":"ItemList"/);
assert.match(page, /https:\/\/openvibe\.media\/thumb\.webp/);
assert.match(page, /href="\/feed\?kind=video&amp;cursor=page-two"/);
assert.ok(page.includes('<span class="feed-who"><span data-ov-subject="usr_01JZ0000000000000000000AAA">Grace</span></span>'), 'the actor is marked by subject (not the wrapper with the picture)');
assert.ok(page.includes('<span class="feed-who"><span data-ov-user="lin">Lin</span></span>'), 'an actor known only by username is marked with it');
assert.ok(page.includes('<span class="feed-who">Ada</span>'), 'an actor with neither stays plain');
// Plan-chat-overhaul §4: the Feed's sideways rows wear the shared ov-scroll strip (‹ › paging, edge fades on touch).
assert.ok(page.includes('<p class="feed-try" data-ov-scroll="strip">'), 'the Try row is a shared scroll strip');
assert.ok(page.includes('<nav class="tabs sort-tabs feed-kind-tabs" data-ov-scroll="strip" aria-label="Feed type">'), 'the kind tabs are a shared scroll strip');
console.log('feed page markup and ItemList JSON-LD passed');
