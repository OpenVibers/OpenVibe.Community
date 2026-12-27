'use strict';
const assert = require('assert');
const { boot } = require('./helpers/app');

(async () => {
    let published = true, reads = 0;
    const realFetch = globalThis.fetch;
    const t = await boot({ appOpts: { commentLimits: { comments: { cooldownSec: 0, perMinute: 1000 } }, fetchImpl: async (url, opts) => {
        if (String(url).includes('/api/v1/feed/items/ref?')) {
            reads++;
            return new Response(JSON.stringify(published ? { item: { title: 'Alex has a new profile picture', site_name: 'Network', url: 'https://openvibe.pics/faces/med_01KZK5GRQ088Y3CW1TMEF4Z4RN' } } : { error: 'not found' }), { status: published ? 200 : 404 });
        }
        return realFetch(url, opts);
    } } });
    try {
        const person = t.network.addUser({ network_user_id: 7, username: 'alex', display_name: 'Alex' });
        const token = t.network.sign({ id: 7, subject_id: person.subject_id, username: 'alex', display_name: 'Alex', role: 'user' });
        const ref = { service: 'network', type: 'avatar', id: '71' }; // a pre-existing avatar keeps its historical ref
        const call = (path, body) => t.get('/api/v1/comments' + path, { method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
        const resolve = () => call('/threads/resolve', { ref });
        const feed = await resolve();
        assert.equal(feed.status, 201, feed.text);
        const id = feed.json().thread.id;
        const pics = await resolve();
        assert.equal(pics.json().thread.id, id, 'feed and Pics resolve the same thread');
        assert.equal(pics.json().created, false);
        const comment = await call(`/threads/${id}/comments`, { message: 'One conversation from either page' });
        assert.equal(comment.status, 201, comment.text);
        const cid = comment.json().comment.id;
        const vote = await call(`/threads/${id}/section-reactions`, { section_id: 'item', value: 1 });
        assert.equal(vote.status, 200, vote.text);
        const counts = await call(`/threads/${id}/section-reactions`);
        assert.deepStrictEqual(counts.json().sections.item, { up: 1, down: 0, mine: 1 });
        const bulk = '/reactions?section=item&refs=' + encodeURIComponent(JSON.stringify([ref]));
        assert.equal((await call(bulk)).json().counts['network:avatar:71'].up, 1, 'the feed sees the Pics reaction');
        const opened = await call(`/threads/${id}`);
        assert.equal(opened.status, 200);
        assert.ok(opened.json().comments.some((c) => c.id === cid));
        const before = reads;
        published = false;
        assert.equal((await resolve()).status, 404, 'a withdrawn picture cannot reopen the thread');
        assert.equal((await call(`/threads/${id}`)).status, 404, 'a saved direct thread id stops working immediately');
        assert.equal((await call(`/threads/${id}/section-reactions`)).status, 404);
        assert.equal((await call(`/threads/${id}/section-reactions`, { section_id: 'item', value: 1 })).status, 404);
        assert.equal((await call(`/threads/${id}/comments`, { message: 'No longer public' })).status, 404);
        assert.deepStrictEqual((await call(bulk)).json(), { counts: {} }, 'bulk feed counts hide withdrawn threads too');
        assert.ok(reads >= before + 6, 'avatar visibility is never served from the one-minute forum cache');
        console.log('Feed and Pics share a thread and item like; withdrawal closes direct reads, writes and bulk counts immediately');
    } finally { await t.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
