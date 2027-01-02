'use strict';
// Comments on an item that stood on the Around board go with it once Network says the item is no longer public, also for
// somebody who kept the thread's access id. An item that was never listed (an unlisted post) keeps its comments, and a
// Network that cannot be asked hides nothing (server/comments/service.js entityVisible).
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

(async () => {
    let shown = true;
    let down = false;
    const fetchImpl = async (url, options) => {
        const text = String(url);
        if (text.includes('/api/v1/feed/items/ref?')) {
            if (down) return new Response('down', { status: 503 });
            const q = new URL(text).searchParams;
            if (q.get('service') === 'news' && q.get('type') === 'story' && q.get('id') === 'sty_delist' && shown) {
                return new Response(JSON.stringify({ item: { id: 'f:news:story:sty_delist', title: 'The river is open again', url: 'https://openvibe.news/s/river',
                    site: 'news', site_name: 'News', by: 'Ada' } }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            return new Response('{"error":"No such public item"}', { status: 404, headers: { 'content-type': 'application/json' } });
        }
        return fetch(url, options);
    };
    const t = await boot({ authority: 'community', appOpts: { fetchImpl, commentLimits: { comments: { cooldownSec: 0, perMinute: 1000 } } } });
    const person = t.network.addUser({ network_user_id: 91, username: 'reader', display_name: 'Reader' });
    const network = t.network.signService({ sub: 'svc:network', cap: ['community.comment.write'] });
    const call = (url, method = 'GET', json = null, headers = {}) => t.get(url, {
        method, headers: { ...(json == null ? {} : { 'content-type': 'application/json' }), ...headers },
        body: json == null ? undefined : JSON.stringify(json),
    });

    await check('a delisted generic feed item: its saved access id no longer reads its comments (GET 404)', async () => {
        const resolved = await call('/api/v1/comments/threads/resolve', 'POST', { ref: { service: 'news', type: 'story', id: 'sty_delist' } },
            { authorization: `Bearer ${network}` });
        assert.strictEqual(resolved.status, 201, resolved.text);
        const access = resolved.json().thread.id;
        const added = await call(`/api/v1/comments/threads/${access}/comments`, 'POST', { message: 'Words for the river story' },
            { authorization: `Bearer ${network}`, 'x-ov-subject': person.subject_id });
        assert.strictEqual(added.status, 201, added.text);

        const whilePublic = await call(`/api/v1/comments/threads/${access}`);
        assert.strictEqual(whilePublic.status, 200, whilePublic.text);
        assert.ok(whilePublic.text.includes('Words for the river story'), 'the comment is readable while the item is in the feed');

        shown = false;
        const realNow = Date.now;
        Date.now = () => realNow() + 61_000;   // Network's answer is kept a minute (forum-links.js feedItemState)
        try {
            down = true;
            assert.strictEqual((await call(`/api/v1/comments/threads/${access}`)).status, 200, 'Network cannot be asked: nothing is hidden');
            down = false;
            Date.now = () => realNow() + 122_000;
            const gone = await call(`/api/v1/comments/threads/${access}`);
            assert.strictEqual(gone.status, 404, gone.text);
            assert.strictEqual(gone.json().code, 'thread.not_found');
            assert.ok(!gone.text.includes('Words for the river story'), 'no comment leaks through the saved access id');
        } finally { Date.now = realNow; }
    });
    await check('an item that was never in the feed (an unlisted post) keeps its comments for who has its access id', async () => {
        const access = (await call('/api/v1/comments/threads/resolve', 'POST', { ref: { service: 'blog', type: 'post', id: 'pst_unlisted' } }, { authorization: `Bearer ${network}` })).json().thread.id;
        const added = await call(`/api/v1/comments/threads/${access}/comments`, 'POST', { message: 'Only for who has the link' }, { authorization: `Bearer ${network}`, 'x-ov-subject': person.subject_id });
        assert.strictEqual(added.status, 201, added.text);
        const read = await call(`/api/v1/comments/threads/${access}`);
        assert.ok(read.status === 200 && read.text.includes('Only for who has the link'), read.text);
    });
    await done();
})();
