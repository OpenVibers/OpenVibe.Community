'use strict';
// Around OpenVibe (12-11, the owner: "the feed also, you should be able to comment on things, like … Facebook … but
// it's also interconnected with the openvibe.community and, like, the forum … when someone actually posts on something,
// it'll actually make, like, a forum post for that … in the old forum style"): a comment on any other public feed item
// (a news story, a deal, a game …) is also a post in that item's thread on the Around OpenVibe board, titled the way old
// forums tagged a topic, and the thread goes away when the item stops being public.
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

(async () => {
    let shown = true;
    const seen = [];
    const fetchImpl = async (url, options) => {
        const text = String(url);
        if (text.includes('/api/v1/feed/items/ref?')) {
            seen.push(text);
            const q = new URL(text).searchParams;
            if (q.get('service') === 'news' && q.get('id') === 'sty_1' && shown) {
                return new Response(JSON.stringify({ item: { id: 'f:news:story:sty_1', title: 'The river is open again', url: 'https://openvibe.news/s/river',
                    site: 'news', site_name: 'News', picture: 'https://openvibe.news/p/river.jpg', by: 'Ada' } }), { status: 200, headers: { 'content-type': 'application/json' } });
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

    await check("a comment on a news story makes its thread on Around OpenVibe, titled like an old forum's topic", async () => {
        const resolved = await call('/api/v1/comments/threads/resolve', 'POST', { ref: { service: 'news', type: 'story', id: 'sty_1', label: 'The river is open again' } },
            { authorization: `Bearer ${network}` });
        assert.strictEqual(resolved.status, 201, resolved.text);
        const access = resolved.json().thread.id;
        assert.deepStrictEqual((await call('/api/v1/spaces/around/threads')).json().threads, [], 'no thread before anyone writes');
        const added = await call(`/api/v1/comments/threads/${access}/comments`, 'POST', { message: 'Finally!' },
            { authorization: `Bearer ${network}`, 'x-ov-subject': person.subject_id });
        assert.strictEqual(added.status, 201, added.text);
        const row = await t.db.prepare('SELECT id, forum_thread_id FROM comment_threads WHERE access_id = ?').get(access);
        assert.ok(row.forum_thread_id, 'mapped to a forum thread');
        const list = (await call('/api/v1/spaces/around/threads')).json().threads;
        assert.deepStrictEqual(list.map((x) => x.title), ['[News] The river is open again']);
        const forum = await call(`/api/v1/spaces/around/threads/item-${row.id}`);
        assert.strictEqual(forum.status, 200, forum.text);
        const posts = forum.json().posts;
        assert.ok(posts[0].body_markdown.includes('https://openvibe.news/s/river') && posts[0].body_markdown.includes('Shared by Ada'), 'the opening post links the item');
        assert.strictEqual(posts[1].body_markdown, 'Finally!', 'the comment is the reply');
        const again = await call(`/api/v1/comments/threads/${access}`);
        assert.strictEqual(again.json().thread.forum_url, `/forum/around/item-${row.id}`, 'the comment sheet links the forum thread');
    });

    await check('a story that stops being public leaves the board, the index, the feeds, the sitemap, the menu card and Search', async () => {
        const row = await t.db.prepare("SELECT forum_thread_id AS id FROM comment_threads WHERE ref_service = 'news' AND ref_id = 'sty_1'").get();
        const slug = `/forum/around/${(await t.db.prepare('SELECT slug FROM threads WHERE id = ?').get(row.id)).slug}`;
        const title = 'The river is open again';
        const events = require('../server/events');
        events.init(t.db, { eventsUrl: 'http://127.0.0.1:9', clientSecret: 'test-secret', intervalMs: 3_600_000, fetchImpl: async () => { throw new Error('offline'); } });
        const docs = require('../server/search/documents').createSearchDocuments({ db: t.db, fetchImpl });
        const discovery = require('../server/discovery');
        const surfaces = async () => {
            discovery.resetCaches();
            return {
                board: (await call('/api/v1/spaces/around/threads')).text, index: (await call('/api/v1/spaces')).text, forum: (await call('/forum')).text,
                feed: (await call('/forum/feed.xml')).text, boardFeed: (await call('/forum/around/feed.xml')).text,
                sitemap: (await call('/sitemap.xml')).text,
            };
        };
        for (const [where, text] of Object.entries(await surfaces())) assert.ok(text.includes(where === 'sitemap' ? slug : title), `listed in ${where} while public`);
        assert.strictEqual(await docs.publishThread(row.id), 'sent', 'Search holds it while public');

        shown = false;
        const realNow = Date.now;
        Date.now = () => realNow() + 61_000;   // Network's answer is kept a minute
        try {
            // The menu card is read only now: it keeps its answer five minutes on its own clock.
            const menu = (await call('/.well-known/openvibe-menu.json')).text;
            for (const [where, text] of Object.entries({ ...await surfaces(), menu })) {
                assert.ok(!text.includes(title) && !text.includes(slug), `${where} no longer names it`);
            }
            assert.strictEqual((await call('/api/v1/spaces/around/threads')).json().total, 0, 'the board counts it no more');
            assert.strictEqual((await call(`/api/v1/spaces/around/threads${slug.slice('/forum/around'.length)}`)).status, 404);
            assert.strictEqual(await docs.publishThread(row.id), 'tombstone', 'Search gets a tombstone');
            const sent = (await t.db.prepare('SELECT envelope FROM event_outbox ORDER BY id').all())
                .map((r) => (typeof r.envelope === 'string' ? JSON.parse(r.envelope) : r.envelope)).filter((e) => e.event_type === 'community.index_document.deleted');
            assert.deepStrictEqual(sent.map((e) => e.payload), [{ type: 'thread', id: String(row.id), revision: 2 }]);
        } finally {
            Date.now = realNow;
            events._reset();
        }
    });

    await check('an item that is no longer public: its thread answers 404 (Network asked, kept a minute)', async () => {
        shown = false;
        const row = await t.db.prepare("SELECT id FROM comment_threads WHERE ref_service = 'news' AND ref_id = 'sty_2'").get();
        assert.strictEqual(row, undefined);
        const resolved = await call('/api/v1/comments/threads/resolve', 'POST', { ref: { service: 'news', type: 'story', id: 'sty_2' } }, { authorization: `Bearer ${network}` });
        const access = resolved.json().thread.id;
        const added = await call(`/api/v1/comments/threads/${access}/comments`, 'POST', { message: 'Hm' }, { authorization: `Bearer ${network}`, 'x-ov-subject': person.subject_id });
        assert.strictEqual(added.status, 404, added.text);
        assert.strictEqual(added.json().code, 'thread.not_found', 'a delisted item takes its comment thread with it, access id or not');
        const mapped = await t.db.prepare('SELECT forum_thread_id FROM comment_threads WHERE access_id = ?').get(access);
        assert.strictEqual(mapped.forum_thread_id, null, 'not a public feed item: no forum thread');
    });
    await done();
})();
