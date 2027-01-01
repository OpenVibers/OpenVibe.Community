'use strict';
// A public paste marked 18+ has no public Pastes board thread: none is opened for it, marking one hides
// the thread that is open (off the board, out of Search's count and documents), unmarking brings it back,
// and the migration hides threads opened before the marking existed. The paste and its comments still work.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { boot, check, done } = require('./helpers/app');
const { publicSearchThreads } = require('../server/forum/store');
const { createSearchDocuments } = require('../server/search/documents');

(async () => {
    const t = await boot({ authority: 'community', pasteLimits: { cooldownSeconds: 0 }, appOpts: {
        commentLimits: { comments: { cooldownSec: 0, perMinute: 1000 } },
        forumLimits: { posts: { cooldownSec: 0, perMinute: 1000 } },
    } });
    const person = t.network.addUser({ network_user_id: 81, username: 'adultposter', display_name: 'Adult Poster' });
    const cookie = t.network.sign({ id: 81, subject_id: person.subject_id, username: 'adultposter', display_name: 'Adult Poster', role: 'user' });
    const call = (url, method = 'GET', json = null) => t.get(url, {
        method, headers: json == null ? {} : { 'content-type': 'application/json' },
        body: json == null ? undefined : JSON.stringify(json), cookies: [`ov_token=${cookie}`],
    });
    const anon = (url) => t.get(url);
    const createPaste = async (fields) => {
        const response = await call('/api/pastes', 'POST', { title: 'A paste', content: `words ${Math.random()}`, visibility: 'public', ...fields });
        assert.strictEqual(response.status, 201, response.text);
        return response.json().slug;
    };
    // Resolve the paste's comment thread, say something in it, and name its board thread.
    const commentOn = async (slug, message) => {
        const resolved = await call('/api/v1/comments/threads/resolve', 'POST', { ref: { service: 'community', type: 'paste', id: slug } });
        assert.ok(resolved.status === 200 || resolved.status === 201, resolved.text);
        const access = resolved.json().thread.access_id;
        assert.strictEqual((await call(`/api/v1/comments/threads/${access}/comments`, 'POST', { message })).status, 201);
        const row = await t.db.prepare('SELECT id, forum_thread_id FROM comment_threads WHERE access_id = ?').get(access);
        return { access, row };
    };

    await check('a comment on a public 18+ paste opens no board thread, and the comment still works', async () => {
        const slug = await createPaste({ is_nsfw: true });
        const { access, row } = await commentOn(slug, 'Said under an 18+ paste');
        assert.strictEqual(row.forum_thread_id, null, 'no Pastes board thread is opened for an 18+ paste');
        assert.strictEqual(await t.db.prepare('SELECT id FROM threads WHERE external_key = ?').get(`community:paste:${slug}`), undefined, 'no board thread row names the paste');
        const comments = await call(`/api/v1/comments/threads/${access}`);
        assert.strictEqual(comments.status, 200, comments.text);
        assert.deepStrictEqual(comments.json().comments.map((c) => c.message), ['Said under an 18+ paste'], 'the comment itself is kept');
    });

    await check('marking a public paste 18+ hides its board thread everywhere, and unmarking brings it back', async () => {
        const slug = await createPaste({});
        const { row } = await commentOn(slug, 'Said while the paste was ordinary');
        const threadId = row.forum_thread_id;
        assert.ok(threadId, 'an ordinary public paste has a board thread');
        const api = `/api/v1/spaces/pastes/threads/item-${row.id}`;
        const page = `/forum/pastes/item-${row.id}`;
        assert.strictEqual((await anon(api)).status, 200);
        assert.deepStrictEqual([...await publicSearchThreads(t.db, [threadId])], [String(threadId)], 'counted for Search while ordinary');

        const marked = await call(`/api/pastes/${slug}`, 'PUT', { is_nsfw: true });
        assert.strictEqual(marked.status, 200, marked.text);
        assert.strictEqual((await anon(api)).status, 404, 'the board thread is gone for anyone signed out');
        assert.strictEqual((await anon(page)).status, 404, 'its forum page is not found');
        assert.ok(!(await anon('/api/v1/spaces/pastes/threads')).text.includes('Said while the paste was ordinary'), 'not listed on the board');
        assert.deepStrictEqual([...await publicSearchThreads(t.db, [threadId])], [], 'no count place on a Search card');
        const doc = await createSearchDocuments({ db: t.db }).threadDocument(threadId);
        assert.strictEqual(doc.deleted, true, 'Search is sent a tombstone, not a document');

        // Making it public again in the share sheet must not bring the thread back while it is still 18+.
        const shared = await t.get(`/api/v1/paste/${encodeURIComponent(slug)}/share`, {
            method: 'PUT', headers: { 'content-type': 'application/json', 'x-requested-with': 'ov-share' },
            body: JSON.stringify({ audience: 'public' }), cookies: [`ov_token=${cookie}`],
        });
        assert.strictEqual(shared.status, 200, shared.text);
        assert.strictEqual((await anon(api)).status, 404, 'the share sheet does not reopen an 18+ paste\'s thread');

        const unmarked = await call(`/api/pastes/${slug}`, 'PUT', { is_nsfw: false });
        assert.strictEqual(unmarked.status, 200, unmarked.text);
        assert.strictEqual((await anon(api)).status, 200, 'unmarking brings the board thread back');
        assert.deepStrictEqual([...await publicSearchThreads(t.db, [threadId])], [String(threadId)], 'counted again once ordinary');
    });

    await check('the migration hides a board thread opened before its paste was marked, and leaves an ordinary one', async () => {
        const markedSlug = await createPaste({});
        const marked = await commentOn(markedSlug, 'Opened before the marking');
        const plainSlug = await createPaste({});
        const plain = await commentOn(plainSlug, 'An ordinary thread');
        assert.ok(marked.row.forum_thread_id && plain.row.forum_thread_id);
        // As the faulty releases left it: the paste is 18+ in the row, but nothing hid its open thread.
        await t.db.prepare('UPDATE pastes SET is_nsfw = 1 WHERE slug = ?').run(markedSlug);
        const sql = fs.readFileSync(path.join(__dirname, '../migrations/0059_nsfw_paste_threads.sql'), 'utf8');
        await t.db.exec(sql);
        await t.db.exec(sql);
        const hidden = await t.db.prepare('SELECT deleted_at FROM threads WHERE id = ?').get(marked.row.forum_thread_id);
        assert.ok(hidden.deleted_at, 'the pre-existing 18+ paste thread is hidden');
        assert.strictEqual((await anon(`/api/v1/spaces/pastes/threads/item-${marked.row.id}`)).status, 404);
        const kept = await t.db.prepare('SELECT deleted_at FROM threads WHERE id = ?').get(plain.row.forum_thread_id);
        assert.strictEqual(kept.deleted_at, null, 'an ordinary paste\'s thread is untouched');
        assert.strictEqual((await anon(`/api/v1/spaces/pastes/threads/item-${plain.row.id}`)).status, 200);
    });

    await t.close();
    done();
})().catch((err) => { console.error(err); process.exit(1); });
