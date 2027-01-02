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
const pasteStore = require('../server/pastes/store');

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
    // The outbox records the events (nothing is sent: Events is offline) so a comment event's audience can be read.
    const events = require('../server/events');
    events.init(t.db, { eventsUrl: 'http://127.0.0.1:9', clientSecret: 'test-secret', intervalMs: 3_600_000, fetchImpl: async () => { throw new Error('offline'); } });
    const commentEvents = async (access) => (await t.db.prepare('SELECT envelope FROM event_outbox ORDER BY id').all())
        .map((r) => (typeof r.envelope === 'string' ? JSON.parse(r.envelope) : r.envelope))
        .filter((e) => e.event_type === 'community.comment.created' && e.payload.thread_access_id === access);
    const discussButton = (html) => /Discuss in the forum/.test(html);
    // The paste page, at its canonical /p/<title-slug>-<id> address.
    const pastePage = async (slug) => {
        const first = await call(`/p/${slug}`);
        return first.status === 301 ? await call(first.headers.get('location')) : first;
    };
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
        assert.strictEqual(comments.json().thread.forum_url, null, 'no forum link for an 18+ paste');
        const evs = await commentEvents(access);
        assert.ok(evs.length, 'the comment is still recorded');
        for (const e of evs) {
            assert.strictEqual(e.visibility, 'internal', 'a comment under an 18+ paste is not announced to every realtime listener');
            assert.strictEqual(e.payload.url, null);
        }
        const page = await pastePage(slug);
        assert.strictEqual(page.status, 200, page.text);
        assert.ok(!discussButton(page.text), 'the 18+ paste page offers no forum discussion');
    });

    await check('forking an 18+ paste makes an 18+ copy, which opens no board thread either', async () => {
        const slug = await createPaste({ is_nsfw: true });
        const forked = await call(`/api/pastes/${slug}/fork`, 'POST', {});
        assert.strictEqual(forked.status, 201, forked.text);
        const copy = forked.json().paste.slug;
        const row = await t.db.prepare('SELECT is_nsfw, visibility FROM pastes WHERE slug = ?').get(copy);
        assert.strictEqual(row.visibility, 'public');
        assert.strictEqual(Number(row.is_nsfw), 1, 'the fork keeps the 18+ mark');
        const { row: thread } = await commentOn(copy, 'Said under the copy');
        assert.strictEqual(thread.forum_thread_id, null, 'the copy opens no public board thread');

        const plain = await call(`/api/pastes/${await createPaste({})}/fork`, 'POST', {});
        assert.strictEqual(plain.status, 201, plain.text);
        assert.strictEqual(Number((await t.db.prepare('SELECT is_nsfw FROM pastes WHERE slug = ?').get(plain.json().paste.slug)).is_nsfw), 0, 'an ordinary fork stays ordinary');
    });

    await check('marking a public paste 18+ hides its board thread everywhere, and unmarking brings it back', async () => {
        const slug = await createPaste({});
        const { access, row } = await commentOn(slug, 'Said while the paste was ordinary');
        const threadId = row.forum_thread_id;
        assert.ok(threadId, 'an ordinary public paste has a board thread');
        const api = `/api/v1/spaces/pastes/threads/item-${row.id}`;
        const page = `/forum/pastes/item-${row.id}`;
        assert.strictEqual((await anon(api)).status, 200);
        assert.deepStrictEqual([...await publicSearchThreads(t.db, [threadId])], [String(threadId)], 'counted for Search while ordinary');
        assert.strictEqual((await call(`/api/v1/comments/threads/${access}`)).json().thread.forum_url, page, 'the comment thread links its board thread');
        assert.ok((await commentEvents(access)).every((e) => e.visibility === 'public'), 'a comment on an ordinary public paste stays a public event');
        const before = await pastePage(slug);
        assert.ok(discussButton(before.text) && before.text.includes(`href="${page}"`), 'the page links the board thread');

        const marked = await call(`/api/pastes/${slug}`, 'PUT', { is_nsfw: true });
        assert.strictEqual(marked.status, 200, marked.text);
        assert.strictEqual((await anon(api)).status, 404, 'the board thread is gone for anyone signed out');
        assert.strictEqual((await anon(page)).status, 404, 'its forum page is not found');
        assert.ok(!(await anon('/api/v1/spaces/pastes/threads')).text.includes('Said while the paste was ordinary'), 'not listed on the board');
        assert.deepStrictEqual([...await publicSearchThreads(t.db, [threadId])], [], 'no count place on a Search card');
        const doc = await createSearchDocuments({ db: t.db }).threadDocument(threadId);
        assert.strictEqual(doc.deleted, true, 'Search is sent a tombstone, not a document');
        // The paste page and the comment API no longer point at the hidden thread, which is a 404 now.
        assert.strictEqual((await call(`/api/v1/comments/threads/${access}`)).json().thread.forum_url, null, 'no forum link to a hidden board thread');
        const after = await pastePage(slug);
        assert.strictEqual(after.status, 200, after.text);
        assert.ok(!discussButton(after.text) && !after.text.includes(`href="${page}"`), 'the 18+ page neither offers nor links the hidden thread');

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
        assert.strictEqual((await call(`/api/v1/comments/threads/${access}`)).json().thread.forum_url, page, 'the link comes back with the thread');
    });

    await check('a board thread hidden while its paste is private is not linked either', async () => {
        const slug = await createPaste({});
        const { access, row } = await commentOn(slug, 'Said while the paste was public');
        const { id } = await t.db.prepare('SELECT id FROM pastes WHERE slug = ?').get(slug);
        await pasteStore.setVisibility(t.db, id, 'private');
        assert.strictEqual((await anon(`/api/v1/spaces/pastes/threads/item-${row.id}`)).status, 404);
        assert.strictEqual((await call(`/api/v1/comments/threads/${access}`)).json().thread.forum_url, null, 'no link to a thread that reads as not found');
        await pasteStore.setVisibility(t.db, id, 'public');
        assert.strictEqual((await call(`/api/v1/comments/threads/${access}`)).json().thread.forum_url, `/forum/pastes/item-${row.id}`);
    });

    // The first comment on an ordinary paste reads it as eligible, then inserts its board thread. An 18+ edit that lands
    // between the two must not leave a public thread: the read locks the paste row (comments/forum-links.js
    // eligiblePaste), so the edit commits first or waits and then hides the committed thread.
    const onPostgres = process.env.COMMUNITY_TEST_STORE === 'pg';
    const realPrepare = t.db.prepare.bind(t.db);
    const beforeBoardInsert = async (fn, body) => {
        t.db.prepare = (sql) => {
            const st = realPrepare(sql);
            if (!/INSERT INTO threads \(space_id, slug, title, author_subject, origin, external_key, thread_id\)/.test(sql)) return st;
            return { ...st, run: async (...a) => { await fn(); return await st.run(...a); } };
        };
        try { return await body(); } finally { t.db.prepare = realPrepare; }
    };

    await check('mark-during-first-comment: an 18+ edit between the eligibility read and the thread insert leaves no public thread', async () => {
        const slug = await createPaste({});
        const { id } = await realPrepare('SELECT id FROM pastes WHERE slug = ?').get(slug);
        let held = null, markedInWindow = false, heldOff = false;
        const { access, row } = await beforeBoardInsert(async () => {
            // Inside the comment's transaction: the paste row is locked by it.
            held = (await realPrepare('SELECT xmax::text = pg_current_xact_id()::text AS mine FROM pastes WHERE id = ?').get(id)).mine;
            // PostgreSQL: the owner's 18+ edit on a connection of its own, as a second request would be. PGlite runs one
            // transaction at a time, so there the edit can only come after the comment, as below.
            if (!onPostgres) return;
            await t.db.asOwner(async (other) => {
                try {
                    await other.tx(async () => {
                        await other.prepare('SELECT id FROM pastes WHERE id = ? FOR UPDATE NOWAIT').get(id);
                        await pasteStore.updatePaste(other, id, { is_nsfw: 1 });
                    });
                    markedInWindow = true;
                } catch (err) {
                    if ((err.code || (err.cause && err.cause.code)) !== '55P03') throw err;
                    heldOff = true;   // the edit would wait here for the comment to commit
                }
            });
        }, () => commentOn(slug, 'Said while the paste was being marked'));
        assert.strictEqual(held, true, 'the paste row is locked by the first comment while its board thread is inserted');
        if (onPostgres) assert.ok(heldOff && !markedInWindow, 'the 18+ edit cannot commit between the read and the insert');
        // The edit that waited: it runs now, after the comment committed, and finds the thread to hide.
        if (!markedInWindow) assert.strictEqual((await call(`/api/pastes/${slug}`, 'PUT', { is_nsfw: true })).status, 200);
        assert.ok(Number((await realPrepare('SELECT is_nsfw FROM pastes WHERE id = ?').get(id)).is_nsfw));
        const comments = await call(`/api/v1/comments/threads/${access}`);
        assert.deepStrictEqual(comments.json().comments.map((c) => c.message), ['Said while the paste was being marked'], 'the comment is kept');
        if (row.forum_thread_id) assert.deepStrictEqual([...await publicSearchThreads(t.db, [row.forum_thread_id])], [], 'no Search count');
        assert.strictEqual((await anon(`/api/v1/spaces/pastes/threads/item-${row.id}`)).status, 404, 'no public board thread');
    });

    await check('mark-during-first-comment: marked before the first comment opens no thread; never marked stays public', async () => {
        const before = await createPaste({});
        assert.strictEqual((await call(`/api/pastes/${before}`, 'PUT', { is_nsfw: true })).status, 200);
        const early = await commentOn(before, 'Said after the marking');
        assert.strictEqual(early.row.forum_thread_id, null, 'no board thread for a paste marked before its first comment');
        assert.strictEqual((await anon(`/api/v1/spaces/pastes/threads/item-${early.row.id}`)).status, 404);

        const plain = await createPaste({});
        let held = null;
        const { row } = await beforeBoardInsert(async () => {
            held = (await realPrepare('SELECT xmax::text = pg_current_xact_id()::text AS mine FROM pastes WHERE slug = ?').get(plain)).mine;
        }, () => commentOn(plain, 'An ordinary first comment'));
        assert.strictEqual(held, true);
        assert.ok(row.forum_thread_id, 'an ordinary paste still gets its board thread');
        assert.strictEqual((await anon(`/api/v1/spaces/pastes/threads/item-${row.id}`)).status, 200);
        assert.deepStrictEqual([...await publicSearchThreads(t.db, [row.forum_thread_id])], [String(row.forum_thread_id)]);
    });

    await check('the migration hides a board thread opened before its paste was marked, and leaves an ordinary one', async () => {
        const markedSlug = await createPaste({});
        const marked = await commentOn(markedSlug, 'Opened before the marking');
        const plainSlug = await createPaste({});
        const plain = await commentOn(plainSlug, 'An ordinary thread');
        assert.ok(marked.row.forum_thread_id && plain.row.forum_thread_id);
        // As the faulty releases left it: the paste is 18+ in the row, but nothing hid its open thread.
        await t.db.prepare('UPDATE pastes SET is_nsfw = 1 WHERE slug = ?').run(markedSlug);
        const sql = fs.readFileSync(path.join(__dirname, '../migrations/0060_nsfw_paste_threads.sql'), 'utf8');
        await t.db.exec(sql);
        await t.db.exec(sql);
        const hidden = await t.db.prepare('SELECT deleted_at FROM threads WHERE id = ?').get(marked.row.forum_thread_id);
        assert.ok(hidden.deleted_at, 'the pre-existing 18+ paste thread is hidden');
        assert.strictEqual((await anon(`/api/v1/spaces/pastes/threads/item-${marked.row.id}`)).status, 404);
        const kept = await t.db.prepare('SELECT deleted_at FROM threads WHERE id = ?').get(plain.row.forum_thread_id);
        assert.strictEqual(kept.deleted_at, null, 'an ordinary paste\'s thread is untouched');
        assert.strictEqual((await anon(`/api/v1/spaces/pastes/threads/item-${plain.row.id}`)).status, 200);
    });

    events._reset();
    await t.close();
    done();
})().catch((err) => { console.error(err); process.exit(1); });
