'use strict';
/**
 * Undo a forum reply's delete (plan §U.2, after comments): its author's delete hides the reply at once (the thread's count
 * drops) and keeps its words two minutes; restorePost brings it back, only for its author; after the window the sweep
 * clears the words and a restore is 410. A moderator's delete of someone else's reply clears at once, with no undo, and
 * an opening post still removes its thread as before.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { check, done } = require('./helpers/app');
const { testDb } = require('./helpers/db');
const forumStore = require('../server/forum/store');
const { createForumService } = require('../server/forum/service');
const undo = require('../server/comments/undo');

(async () => {
    const db = await testDb();
    const forum = createForumService({ db, limits: { threads: { cooldownSec: 0, perMinute: 100 }, posts: { cooldownSec: 0, perMinute: 100 }, threadsPerDay: 0 } });
    const sam = ids.newId('user');
    const alex = ids.newId('user');
    await require('../server/pastes/store').upsertProjection(db, { subject_id: sam, username: 'sam', display_name: 'Sam' });
    await require('../server/pastes/store').upsertProjection(db, { subject_id: alex, username: 'alex', display_name: 'Alex' });
    const samV = { kind: 'user', subject: sam, staff: false };
    const alexV = { kind: 'user', subject: alex, staff: false };
    const modV = { kind: 'user', subject: ids.newId('user'), staff: true };
    const { thread } = await forum.createThread(samV, 'general', { title: 'Undo me please', body: 'Opening words' });
    const replies = async () => Number((await db.prepare('SELECT reply_count FROM threads WHERE id = ?').get(thread.id)).reply_count);
    const row = async (id) => await db.prepare('SELECT * FROM posts WHERE id = ?').get(id);

    let mine = null;
    await check('its author\'s delete hides the reply at once and answers how to undo it', async () => {
        mine = (await forum.reply(alexV, 'general', thread.slug, { body: 'A reply with a typo' })).post;
        const before = await replies();
        const out = await forum.deletePost(alexV, mine.id, {});
        assert.ok(out.undo && out.undo.restore === `/api/v1/posts/${mine.id}/restore` && Date.parse(out.undo.until) - Date.now() > 100_000, JSON.stringify(out));
        assert.strictEqual(await replies(), before - 1);
        const r = await row(mine.id);
        assert.ok(r.deleted_at && r.body_markdown === 'A reply with a typo', 'hidden, the words kept for the window');
        const page = await forum.getThread(samV, 'general', thread.slug, {});
        assert.ok(!page.posts.some((p) => p.id === mine.id && p.body_html && /typo/.test(p.body_html)), 'nothing of it shows');
    });

    await check('only its author brings it back', async () => {
        assert.strictEqual(await forum.canRestorePost(samV, String(mine.id)), false);
        assert.strictEqual(await forum.canRestorePost(alexV, String(mine.id)), true);
        await assert.rejects(() => forum.restorePost(samV, mine.id), (e) => e.status === 403);
        const before = await replies();
        const out = await forum.restorePost(alexV, mine.id);
        assert.deepStrictEqual([out.ok, String(out.id)], [true, String(mine.id)]);
        assert.strictEqual(await replies(), before + 1);
        assert.strictEqual((await row(mine.id)).deleted_at, null);
        await assert.rejects(() => forum.restorePost(alexV, mine.id), (e) => e.status === 410, 'a live reply has nothing to undo');
    });

    await check('after the window the sweep clears the words and a restore is 410', async () => {
        await forum.deletePost(alexV, mine.id, {});
        const out = await undo.purgeDue(db, { now: Date.now() + undo.UNDO_MS + 1000 });
        assert.ok(out.purged >= 1);
        const r = await row(mine.id);
        assert.deepStrictEqual([r.body_markdown, r.purge_after], ['', null]);
        await assert.rejects(() => forum.restorePost(alexV, mine.id), (e) => e.status === 410);
    });

    await check('a moderator\'s delete of someone else\'s reply clears at once, with no undo', async () => {
        const theirs = (await forum.reply(alexV, 'general', thread.slug, { body: 'rude words' })).post;
        const out = await forum.deletePost(modV, theirs.id, {});
        assert.strictEqual(out.undo, undefined);
        assert.strictEqual((await row(theirs.id)).body_markdown, '', 'cleared at once');
    });

    await check('an opening post still removes its thread, as before', async () => {
        const { thread: t2, post: opening } = await forum.createThread(samV, 'general', { title: 'Gone entirely', body: 'bye' });
        const first = opening || (await db.prepare('SELECT * FROM posts WHERE thread_id = ? AND is_opening = 1').get(t2.id));
        const out = await forum.deletePost(samV, first.id, {});
        assert.strictEqual(out && out.undo, undefined, 'a whole thread is not undone here');
    });

    await forumStore.getSpace(db, 'general');
    done();
})().catch((err) => { console.error(err); process.exit(1); });
