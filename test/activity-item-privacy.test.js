'use strict';
/**
 * GET /api/v1/activity lists a forum thread that is a view of another product's item (a Live VOD or clip, a Pics
 * picture, an Around OpenVibe feed item) only while that item is still public: once its owner makes it private, the
 * thread and its comments leave the activity, and a comment written while it is private never enters it.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

(async () => {
    let visibility = 'public';
    let liveDown = false;
    const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    const fetchImpl = async (url, options) => {
        const text = String(url);
        if (text === 'https://openvibe.live/api/vods/771') {
            if (liveDown) throw new Error('connect ECONNREFUSED');
            return json({ vod: { id: 771, title: 'Sunday recording', visibility, username: 'maker' } });
        }
        if (text.includes('/api/v1/feed/items/ref?')) {
            const id = new URL(text).searchParams.get('id');
            if (id === 'open-story') return json({ item: { title: 'An open story', url: 'https://openvibe.blog/p/open-story', site_name: 'Blog' } });
            return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
        }
        return fetch(url, options);
    };
    const t = await boot({ authority: 'community', appOpts: { fetchImpl, startRelay: false, startSharingWorker: false,
        commentLimits: { comments: { cooldownSec: 0, perMinute: 1000 } } } });
    const person = t.network.addUser({ network_user_id: 91, username: 'watcher', display_name: 'Watcher' });
    const service = t.network.signService({ cap: ['community.comment.write'] });
    const call = (url, method = 'GET', body = null, headers = {}) => t.get(url, {
        method, headers: { ...(body == null ? {} : { 'content-type': 'application/json' }), ...headers },
        body: body == null ? undefined : JSON.stringify(body),
    });
    const comment = (access, message) => call(`/api/v1/comments/threads/${access}/comments`, 'POST', { message },
        { authorization: `Bearer ${service}`, 'x-ov-subject': person.subject_id });
    const activity = async () => (await call('/api/v1/activity?limit=200')).json().items;

    const resolved = await call('/api/v1/comments/threads/resolve', 'POST', { ref: { service: 'live', type: 'vod', id: '771' } },
        { authorization: `Bearer ${service}` });
    assert.strictEqual(resolved.status, 201, resolved.text);
    const access = resolved.json().thread.id;
    const added = await comment(access, 'What a set');
    assert.strictEqual(added.status, 201, added.text);
    const row = await t.db.prepare('SELECT forum_thread_id FROM comment_threads WHERE access_id = ?').get(access);
    assert.ok(row.forum_thread_id, 'the comment opened a Videos thread');
    const forumThread = String(row.forum_thread_id);
    const forumPosts = async () => (await t.db.prepare('SELECT id FROM posts WHERE thread_id = ? AND is_opening = 0').all(row.forum_thread_id)).map((p) => String(p.id));
    const ofThread = (items, postIds) => items.filter((i) => (i.type === 'thread' && i.id === forumThread) || (i.type === 'post' && postIds.includes(i.id)));

    await check('a public VOD\'s thread and its comment are in the activity', async () => {
        const items = ofThread(await activity(), await forumPosts());
        assert.ok(items.some((i) => i.type === 'thread'), 'the thread is listed');
        assert.ok(items.some((i) => i.type === 'post' && i.text === 'What a set'), 'the comment is listed');
    });

    await check('once the VOD is private, neither the thread nor its comments are listed', async () => {
        visibility = 'private';
        const items = await activity();
        assert.deepStrictEqual(ofThread(items, await forumPosts()), []);
        assert.ok(!items.some((i) => /What a set|Sunday recording/.test(`${i.title} ${i.text}`)), 'no title or comment text either');
    });

    await check('a comment written while the VOD is private is not listed', async () => {
        const late = await comment(access, 'Said while private');
        assert.strictEqual(late.status, 201, late.text);
        const items = await activity();
        assert.deepStrictEqual(ofThread(items, await forumPosts()), []);
        assert.ok(!items.some((i) => i.text === 'Said while private'));
    });

    await check('public again: the thread and both comments come back', async () => {
        visibility = 'public';
        const items = ofThread(await activity(), await forumPosts());
        assert.ok(items.some((i) => i.type === 'thread'));
        assert.ok(items.some((i) => i.text === 'Said while private'));
    });

    await check('when Live does not answer, the VOD counts as private', async () => {
        liveDown = true;
        assert.deepStrictEqual(ofThread(await activity(), await forumPosts()), []);
        liveDown = false;
    });

    await check('Around OpenVibe: a feed item no longer public is not listed, a public one is', async () => {
        const around = await t.db.prepare("SELECT id FROM spaces WHERE slug = 'around'").get();
        assert.ok(around, 'the Around board exists');
        const ids = {};
        for (const [slug, key] of [['item-open', 'blog:post:open-story'], ['item-gone', 'blog:post:gone-story']]) {
            const made = await t.db.prepare(`INSERT INTO threads (space_id, slug, title, origin, external_key, thread_id)
                VALUES (?, ?, ?, 'system', ?, ?) RETURNING id`).run(around.id, slug, `[Blog] ${slug}`, key, `thr_${slug}`);
            ids[slug] = String(made.lastInsertRowid);
            await t.db.prepare("INSERT INTO posts (thread_id, origin, is_opening, body_markdown) VALUES (?, 'system', 1, 'opening')").run(made.lastInsertRowid);
            await t.db.prepare("INSERT INTO posts (thread_id, author_subject, origin, is_opening, body_markdown) VALUES (?, ?, 'user', 0, ?)")
                .run(made.lastInsertRowid, person.subject_id, `reply on ${slug}`);
        }
        const items = await activity();
        assert.ok(items.some((i) => i.type === 'thread' && i.id === ids['item-open']), 'the public item\'s thread is listed');
        assert.ok(items.some((i) => i.type === 'post' && i.text === 'reply on item-open'), 'and its reply');
        assert.ok(!items.some((i) => i.type === 'thread' && i.id === ids['item-gone']), 'the gone item\'s thread is not');
        assert.ok(!items.some((i) => i.text === 'reply on item-gone'), 'nor its reply');
    });

    await t.close();
    done();
})().catch((err) => { console.error(err); process.exit(1); });
