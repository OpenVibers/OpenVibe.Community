'use strict';
// A post in an Around OpenVibe thread follows its item, as the thread page does: once Network no longer lists the item
// as public, the post is not quoted into a reply on another thread, not rated and its history not shown (postFor), no
// comment thread is opened on it and a comment in one opened earlier is not announced publicly (comments/service.js).
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

(async () => {
    let shown = true, broken = false, vodShown = true;
    const fetchImpl = async (url, options) => {
        const text = String(url);
        if (text === 'https://openvibe.live/api/vods/906') {
            return vodShown ? new Response(JSON.stringify({ vod: { id: 906, title: 'A long stream', visibility: 'public', username: 'streamer' } }), { status: 200, headers: { 'content-type': 'application/json' } })
                : new Response('{"error":"Not found"}', { status: 404, headers: { 'content-type': 'application/json' } });
        }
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

    await check('the store announces a comment on a forum post only when its caller checked the post (ref_public)', async () => {
        const store = require('../server/comments/store');
        const ct = await t.db.prepare('SELECT id FROM comment_threads WHERE access_id = ?').get(postThread);
        const unsaid = await store.insertComment(t.db, { thread_id: ct.id, author_subject: alex.subject_id, message: 'A caller that forgot to ask' });
        const quiet = await commentEvent(unsaid.id);
        assert.ok(quiet, 'recorded');
        assert.notStrictEqual(quiet.visibility, 'public', 'a caller that did not ask about the post announces nothing publicly');
        const said = await store.insertComment(t.db, { thread_id: ct.id, author_subject: alex.subject_id, message: 'A caller that asked', ref_public: true });
        assert.strictEqual((await commentEvent(said.id)).visibility, 'public', 'the caller\'s yes still announces it');
        const refused = await store.insertComment(t.db, { thread_id: ct.id, author_subject: alex.subject_id, message: 'A caller told no', ref_public: false });
        assert.notStrictEqual((await commentEvent(refused.id)).visibility, 'public');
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
            const said = await call(`/api/v1/comments/threads/${postThread}/comments`, { method: 'POST', cookie: alexJwt, json: { message: 'A word while Network is down' } });
            assert.strictEqual(said.status, 201, said.text);
            const e = await commentEvent(said.json().comment.id);
            assert.ok(e, 'the comment is still recorded');
            assert.notStrictEqual(e.visibility, 'public', 'but not announced publicly while the post\'s item cannot be checked');
            assert.strictEqual(e.payload.url, null);
        } finally { Date.now = realNow; broken = false; }
    });

    await check('a post in a Live video thread follows the video the same way (postItemPublic, Live/Pics branch)', async () => {
        const forumLinks = require('../server/comments/forum-links');
        vodShown = true;
        const vod = await call('/api/v1/comments/threads/resolve', { method: 'POST', json: { ref: { service: 'live', type: 'vod', id: '906' } }, headers: { authorization: `Bearer ${service}` } });
        assert.ok([200, 201].includes(vod.status), vod.text);
        const said = await call(`/api/v1/comments/threads/${vod.json().thread.id}/comments`, { method: 'POST', json: { message: 'Words on the stream' },
            headers: { authorization: `Bearer ${service}`, 'x-ov-subject': writer.subject_id } });
        assert.strictEqual(said.status, 201, said.text);
        const map = await t.db.prepare('SELECT forum_thread_id FROM comment_threads WHERE access_id = ?').get(vod.json().thread.id);
        assert.ok(map.forum_thread_id, 'mapped on the Videos board');
        const vodPost = await t.db.prepare('SELECT id FROM posts WHERE thread_id = ? AND author_subject = ?').get(map.forum_thread_id, writer.subject_id);
        assert.ok(vodPost, 'the reply post');
        const onVodPost = () => call('/api/v1/comments/threads/resolve', { method: 'POST', cookie: alexJwt, json: { ref: { service: 'community', type: 'post', id: String(vodPost.id) } } });
        assert.strictEqual(await forumLinks.postItemPublic(t.db, vodPost.id, fetchImpl), true, 'a public video: its post is public');
        const opened = await onVodPost();
        assert.strictEqual(opened.status, 201, opened.text);
        const first = await call(`/api/v1/comments/threads/${opened.json().thread.id}/comments`, { method: 'POST', cookie: alexJwt, json: { message: 'On a public video post' } });
        assert.strictEqual(first.status, 201, first.text);
        assert.strictEqual((await commentEvent(first.json().comment.id)).visibility, 'public');
        vodShown = false;
        try {
            assert.strictEqual(await forumLinks.postItemPublic(t.db, vodPost.id, fetchImpl), false, 'a video no longer public: its post is not');
            const again = await onVodPost();
            assert.strictEqual(again.status, 404, again.text);
            assert.strictEqual(again.json().code, 'ref.not_found');
            const later = await call(`/api/v1/comments/threads/${opened.json().thread.id}/comments`, { method: 'POST', cookie: alexJwt, json: { message: 'On a withdrawn video post' } });
            assert.strictEqual(later.status, 201, later.text);
            assert.notStrictEqual((await commentEvent(later.json().comment.id)).visibility, 'public', 'not announced once the video is not public');
        } finally { vodShown = true; }
        assert.strictEqual(await forumLinks.postItemPublic(t.db, 'x1', fetchImpl), false, 'a bad id is not public');
        assert.strictEqual(await forumLinks.postItemPublic(t.db, 999999999, fetchImpl), false, 'a missing post is not public');
    });
    events._reset();
    await t.close();
    await done();
})();
