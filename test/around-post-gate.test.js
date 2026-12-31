'use strict';
// A post in an Around OpenVibe thread follows its item, as the thread page does: once Network no longer lists the item
// as public, the post is not quoted into a reply on another thread, not rated and its history not shown (postFor), no
// comment thread is opened on it and a comment in one opened earlier is not announced publicly (comments/service.js).
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

(async () => {
    let shown = true, broken = false;
    const fetchImpl = async (url, options) => {
        const text = String(url);
        if (text.includes('/api/v1/feed/items/ref?')) {
            if (broken) throw new Error('Network is down');
            const q = new URL(text).searchParams;
            if (q.get('service') === 'news' && q.get('id') === 'sty_9' && shown) {
                return new Response(JSON.stringify({ item: { id: 'f:news:story:sty_9', title: 'A quiet story', url: 'https://openvibe.news/s/quiet',
                    site: 'news', site_name: 'News', by: 'Ada' } }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            return new Response('{"error":"No such public item"}', { status: 404, headers: { 'content-type': 'application/json' } });
        }
        return fetch(url, options);
    };
    const t = await boot({ authority: 'community', appOpts: { fetchImpl, commentLimits: { comments: { cooldownSec: 0, perMinute: 1000 } },
        forumLimits: { threads: { cooldownSec: 0, perMinute: 1000 }, posts: { cooldownSec: 0, perMinute: 1000 }, threadsPerDay: 1000 } } });
    // The outbox records the events (nothing is sent: Events is offline) so a comment event's audience can be read.
    const events = require('../server/events');
    events.init(t.db, { eventsUrl: 'http://127.0.0.1:9', clientSecret: 'test-secret', intervalMs: 3_600_000, fetchImpl: async () => { throw new Error('offline'); } });
    const net = t.network;
    const writer = net.addUser({ network_user_id: 31, username: 'writer', display_name: 'Writer' });
    const alex = net.addUser({ network_user_id: 32, username: 'alex', display_name: 'Alex' });
    const writerJwt = net.sign({ id: 31, subject_id: writer.subject_id, username: 'writer', display_name: 'Writer', role: 'user' });
    const alexJwt = net.sign({ id: 32, subject_id: alex.subject_id, username: 'alex', display_name: 'Alex', role: 'user' });
    const service = net.signService({ sub: 'svc:network', cap: ['community.comment.write'] });
    const call = (path, { method = 'GET', cookie, json, headers = {} } = {}) => t.get(path, {
        method, headers: { ...(json === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
        body: json === undefined ? undefined : JSON.stringify(json), cookies: cookie ? [`ov_token=${cookie}`] : [],
    });

    const resolved = await call('/api/v1/comments/threads/resolve', { method: 'POST', json: { ref: { service: 'news', type: 'story', id: 'sty_9' } }, headers: { authorization: `Bearer ${service}` } });
    assert.strictEqual(resolved.status, 201, resolved.text);
    const access = resolved.json().thread.id;
    const added = await call(`/api/v1/comments/threads/${access}/comments`, { method: 'POST', json: { message: 'Words only for this story' },
        headers: { authorization: `Bearer ${service}`, 'x-ov-subject': writer.subject_id } });
    assert.strictEqual(added.status, 201, added.text);
    const mapped = await t.db.prepare('SELECT forum_thread_id FROM comment_threads WHERE access_id = ?').get(access);
    assert.ok(mapped.forum_thread_id, 'the comment is a post on Around OpenVibe');
    const post = await t.db.prepare('SELECT id FROM posts WHERE thread_id = ? AND author_subject = ?').get(mapped.forum_thread_id, writer.subject_id);
    assert.ok(post, 'the reply post');
    await t.db.prepare("UPDATE spaces SET reactions = 1 WHERE slug = 'around'").run();
    const made = await call('/api/v1/spaces/general/threads', { method: 'POST', cookie: alexJwt, json: { title: 'Elsewhere', body: 'Another thread.' } });
    assert.strictEqual(made.status, 201, made.text);
    const elsewhere = `/forum/general/${made.json().thread.slug}`;
    // The comment threads opened on a post (POST /api/v1/comments/threads/resolve, any signed-in person) ask the same.
    const onPost = (who) => call('/api/v1/comments/threads/resolve', { method: 'POST', cookie: who, json: { ref: { service: 'community', type: 'post', id: String(post.id) } } });
    const envelopes = async () => (await t.db.prepare('SELECT envelope FROM event_outbox ORDER BY id').all()).map((r) => (typeof r.envelope === 'string' ? JSON.parse(r.envelope) : r.envelope));
    const commentEvent = async (id) => (await envelopes()).find((e) => e.event_type === 'community.comment.created' && e.payload.comment_id === id);
    let postThread = null;

    await check('while the story is public: its post is quoted, rated and its history shown', async () => {
        assert.ok((await call(`${elsewhere}?quote=${post.id}`, { cookie: alexJwt })).text.includes('Words only for this story'), 'quoted');
        const rated = await call(`/api/v1/posts/${post.id}/reactions`, { method: 'POST', cookie: alexJwt, json: { reaction: 'agree' } });
        assert.strictEqual(rated.status, 200, rated.text);
        assert.strictEqual((await call(`/api/v1/posts/${post.id}/versions`, { cookie: writerJwt })).status, 200);
        const opened = await onPost(alexJwt);
        assert.strictEqual(opened.status, 201, opened.text);
        postThread = opened.json().thread.id;
        const said = await call(`/api/v1/comments/threads/${postThread}/comments`, { method: 'POST', cookie: alexJwt, json: { message: 'A word on that reply' } });
        assert.strictEqual(said.status, 201, said.text);
        const e = await commentEvent(said.json().comment.id);
        assert.ok(e && e.visibility === 'public', 'a comment on a public post is a public event');
    });

    await check('once the story is not public: no quote of it, no rating, no history (404, as its thread)', async () => {
        shown = false;
        const realNow = Date.now;
        Date.now = () => realNow() + 61_000;   // Network's answer is kept a minute
        try {
            assert.strictEqual((await call(`/api/v1/spaces/around/threads/${(await t.db.prepare('SELECT slug FROM threads WHERE id = ?').get(mapped.forum_thread_id)).slug}`)).status, 404, 'its thread is gone');
            const page = await call(`${elsewhere}?quote=${post.id}`, { cookie: alexJwt });
            assert.strictEqual(page.status, 200, page.text);
            assert.ok(!page.text.includes('Words only for this story'), 'the reply box does not quote it');
            const rated = await call(`/api/v1/posts/${post.id}/reactions`, { method: 'POST', cookie: alexJwt, json: { reaction: 'funny' } });
            assert.strictEqual(rated.status, 404, rated.text);
            assert.strictEqual(rated.json().code, 'post.not_found');
            const history = await call(`/api/v1/posts/${post.id}/versions`, { cookie: writerJwt });
            assert.strictEqual(history.status, 404, history.text);
            assert.ok(!history.text.includes('Words only for this story'));
            const opened = await onPost(alexJwt);
            assert.strictEqual(opened.status, 404, opened.text);
            assert.strictEqual(opened.json().code, 'ref.not_found', 'no comment thread is opened (or handed back) on it');
            const said = await call(`/api/v1/comments/threads/${postThread}/comments`, { method: 'POST', cookie: alexJwt, json: { message: 'Another word on it' } });
            assert.strictEqual(said.status, 201, said.text);
            const e = await commentEvent(said.json().comment.id);
            assert.ok(e, 'the comment is still recorded');
            assert.notStrictEqual(e.visibility, 'public', 'but not announced publicly: its post no longer follows a public item');
            assert.strictEqual(e.payload.url, null);
        } finally { Date.now = realNow; }
    });

    await check('Network could not be asked: the post stays hidden (a failed lookup is not "public")', async () => {
        shown = true; broken = true;
        const realNow = Date.now;
        Date.now = () => realNow() + 122_000;
        try {
            assert.ok(!(await call(`${elsewhere}?quote=${post.id}`, { cookie: alexJwt })).text.includes('Words only for this story'), 'not quoted');
            assert.strictEqual((await call(`/api/v1/posts/${post.id}/versions`, { cookie: writerJwt })).status, 404);
            assert.strictEqual((await onPost(alexJwt)).status, 404, 'no comment thread on it either');
        } finally { Date.now = realNow; broken = false; }
    });
    events._reset();
    await t.close();
    await done();
})();
