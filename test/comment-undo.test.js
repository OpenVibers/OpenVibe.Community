'use strict';
/**
 * Undo a comment's delete (plan §U.2; the owner, 2026-11-12: "a short undo time period on deletion, and undo right on
 * it"). Its author's delete hides the comment at once (no words, author or pictures through the API, the thread's count
 * drops) and keeps it for two minutes; POST /api/v1/comments/:id/restore brings it back, only for its author; after the
 * window the sweep clears the words and a restore is 410. A moderator's delete of someone else's comment clears at once
 * and offers no undo.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');
const undo = require('../server/comments/undo');

(async () => {
    const t = await boot({ authority: 'community', pasteLimits: { cooldownSeconds: 0 }, appOpts: { commentLimits: { comments: { cooldownSec: 0, perMinute: 1000 } } } });
    const net = t.network;
    const alex = net.addUser({ network_user_id: 7, username: 'alex', display_name: 'Alex' });
    const sam = net.addUser({ network_user_id: 9, username: 'sam', display_name: 'Sam' });
    const alexJwt = net.sign({ id: 7, subject_id: alex.subject_id, username: 'alex', display_name: 'Alex', role: 'user' });
    const samJwt = net.sign({ id: 9, subject_id: sam.subject_id, username: 'sam', display_name: 'Sam', role: 'user' });
    const call = (path, { method = 'GET', cookie, json } = {}) => t.get(path, {
        method, headers: json !== undefined ? { 'content-type': 'application/json' } : {}, body: json !== undefined ? JSON.stringify(json) : undefined,
        cookies: cookie ? [`ov_token=${cookie}`] : [],
    });
    const slug = (await t.app.locals.pastes.createText({ kind: 'user', subject: alex.subject_id, origin: 'user' }, { content: 'comment on me', visibility: 'public' })).slug;
    const thread = (await call('/api/v1/comments/threads/resolve', { method: 'POST', json: { ref: { service: 'community', type: 'paste', id: slug } } })).json().thread;
    const say = async (message, cookie) => {
        const r = await call(`/api/v1/comments/threads/${thread.id}/comments`, { method: 'POST', json: { message }, cookie });
        assert.strictEqual(r.status, 201, r.text);
        return r.json().comment;
    };
    let threadRow = null;   // the thread's own row id (the API answers its public access id)
    const count = async () => Number((await t.db.prepare('SELECT comment_count FROM comment_threads WHERE id = ?').get(threadRow)).comment_count);
    const row = async (id) => await t.db.prepare('SELECT * FROM comments WHERE id = ?').get(id);

    let mine = null;
    await check('its author\'s delete hides it at once and answers how to undo it', async () => {
        mine = await say('a typo-ridden thought', samJwt);
        threadRow = (await row(mine.id)).thread_id;
        const before = await count();
        const r = await call(`/api/v1/comments/${mine.id}`, { method: 'DELETE', cookie: samJwt });
        assert.strictEqual(r.status, 200, r.text);
        const u = r.json().undo;
        assert.ok(u && u.restore === `/api/v1/comments/${mine.id}/restore` && Date.parse(u.until) - Date.now() > 100_000, JSON.stringify(r.json()));
        assert.strictEqual(await count(), before - 1, 'the count drops at once');
        const seen = (await call(`/api/v1/comments/threads/${thread.id}/comments`)).json();
        const shown = (seen.comments || []).find((c) => c.id === mine.id);
        assert.ok(!shown || (shown.deleted && shown.message === null && shown.author === null), 'nothing of it shows while it can be undone');
        assert.strictEqual((await row(mine.id)).message, 'a typo-ridden thought', 'the words are kept for the window');
    });

    await check('only its author brings it back; then it is whole again', async () => {
        const other = await call(`/api/v1/comments/${mine.id}/restore`, { method: 'POST', cookie: alexJwt });
        assert.strictEqual(other.status, 403);
        const before = await count();
        const r = await call(`/api/v1/comments/${mine.id}/restore`, { method: 'POST', cookie: samJwt });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.json().comment.message, 'a typo-ridden thought');
        assert.strictEqual(await count(), before + 1);
        const again = await call(`/api/v1/comments/${mine.id}/restore`, { method: 'POST', cookie: samJwt });
        assert.strictEqual(again.status, 410, 'a live comment has nothing to undo');
    });

    await check('after the window the sweep clears the words and a restore is 410', async () => {
        await call(`/api/v1/comments/${mine.id}`, { method: 'DELETE', cookie: samJwt });
        const out = await undo.purgeDue(t.db, { now: Date.now() + undo.UNDO_MS + 1000 });
        assert.ok(out.purged >= 1);
        const r = await row(mine.id);
        assert.strictEqual(r.message, '');
        assert.strictEqual(r.purge_after, null);
        assert.strictEqual((await call(`/api/v1/comments/${mine.id}/restore`, { method: 'POST', cookie: samJwt })).status, 410);
    });

    await check('the item\'s owner deleting someone else\'s comment clears at once, with no undo', async () => {
        const theirs = await say('rude words', samJwt);
        const r = await call(`/api/v1/comments/${theirs.id}`, { method: 'DELETE', cookie: alexJwt });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.json().undo, undefined);
        assert.strictEqual((await row(theirs.id)).message, '', 'cleared at once');
        assert.strictEqual((await call(`/api/v1/comments/${theirs.id}/restore`, { method: 'POST', cookie: samJwt })).status, 410);
    });

    await check('the page: a delete leaves an Undo bar for its author, and the bar brings the comment back', async () => {
        const c = await say('said on the page', samJwt);
        const form = (path, body, cookie) => t.get(path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body).toString(), cookies: [`ov_token=${cookie}`] });
        const gone = await form(`/c/${thread.access_id}/delete`, { comment_id: String(c.id) }, samJwt);
        assert.strictEqual(gone.status, 303, gone.text);
        const to = gone.headers.location || gone.headers.get && gone.headers.get('location');
        assert.strictEqual(to, `/c/${thread.access_id}?deleted=${c.id}#comments`);
        const page = await call(`/c/${thread.access_id}?deleted=${c.id}`, { cookie: samJwt });
        assert.ok(page.text.includes('class="comment-undo"') && page.text.includes(`action="/c/${thread.access_id}/restore"`) && page.text.includes(`value="${c.id}"`), 'the bar, with its form');
        const stranger = await call(`/c/${thread.access_id}?deleted=${c.id}`, { cookie: alexJwt });
        assert.ok(!stranger.text.includes('class="comment-undo"'), 'nobody else sees an Undo');
        const back = await form(`/c/${thread.access_id}/restore`, { comment_id: String(c.id) }, samJwt);
        assert.strictEqual(back.status, 303, back.text);
        assert.strictEqual((await row(c.id)).deleted_at, null, 'back');
        const after = await call(`/c/${thread.access_id}`, { cookie: samJwt });
        assert.ok(after.text.includes('said on the page') && !after.text.includes('class="comment-undo"'));
    });

    done();
})();
