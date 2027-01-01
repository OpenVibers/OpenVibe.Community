'use strict';
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');
(async () => {
    const subject = ids.newId('user'), group = `${subject}~499000`;
    const ref = { service: 'quest', type: 'achievement', id: group };
    const questKey = `quest:achievement:${group}`;
    let size = 1;
    // Network's answer per ref, as its by-ref endpoint gives it: the card id is f:<service>:<type>:<id> (feed/card.js).
    // state: 'public' answers the card, 'refused' answers 404, 'unavailable' cannot be reached. `wrongCard` names refs
    // for which Network (wrongly) answers with the Quest card; `finalAt` turns the n-th lookup of the Quest ref.
    const state = new Map();
    const wrongCard = new Set();
    let lookups = 0, finalAt = null;
    const questCard = () => ({ id: `f:${questKey}`, title: `Finished ${size} quests`, url: `https://openvibe.quest/achievements/${group}`,
        site: 'quest', site_name: 'Quest', kind: 'quest', subject, by: 'Quester', at: new Date().toISOString(),
        achievements: Array.from({ length: size }, (_, i) => ({ id: `completion-${i}`, kind: 'quest', title: `Quest ${i + 1}`, image: null, rewards: ['25 XP'], url: `https://openvibe.quest/quests/${i}` })) });
    const cardFor = (service, type, id) => service === 'quest' ? questCard() : ({ id: `f:${service}:${type}:${id}`, title: 'Reached level 2',
        url: `https://openvibe.${service}/${type}s/${id}`, site: service, site_name: service, kind: 'game', subject, by: 'Player', at: new Date().toISOString(),
        achievements: [{ id: `${type}-${id}`, kind: type, title: `${service} ${type}`, image: null, rewards: ['Badge'], url: `https://openvibe.${service}/${type}s/${id}` }] });
    // "Use my public posts for AI training" on, so a thread page reads whose words are on it (forum.voicesOn).
    const t = await boot({ env: { COMMUNITY_AI_TRAINING: '1' }, appOpts: { commentLimits: { comments: { cooldownSec: 0, perMinute: 1000 } }, fetchImpl: async (url, options) => {
        if (String(url).includes('/api/v1/feed/items/ref')) {
            const q = new URL(url).searchParams, key = `${q.get('service')}:${q.get('type')}:${q.get('id')}`;
            let now = state.get(key) || 'public';
            if (key === questKey) { lookups += 1; if (finalAt && lookups >= finalAt.at) now = finalAt.mode; }
            if (now === 'unavailable') throw new TypeError('fetch failed');
            const data = wrongCard.has(key) ? questCard() : cardFor(q.get('service'), q.get('type'), q.get('id'));
            return new Response(JSON.stringify({ item: data }), { status: now === 'refused' ? 404 : 200, headers: { 'Content-Type': 'application/json' } });
        }
        return fetch(url, options);
    } } });
    const person = t.network.addUser({ network_user_id: 71, username: 'replyer', display_name: 'Replyer' });
    const token = t.network.sign({ id: 71, subject_id: person.subject_id, username: 'replyer', display_name: 'Replyer', role: 'user' });
    const call = (path, body, method) => t.get(path, { method: method || (body ? 'POST' : 'GET'), headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const events = require('../server/events');
    const forumLinks = require('../server/comments/forum-links');
    const { cardOf } = require('../server/render/achievement');
    events.init(t.db, { eventsUrl: 'http://127.0.0.1:9', clientSecret: 'test-secret', intervalMs: 3600000, fetchImpl: async () => { throw new Error('offline'); } });
    const envelopes = async () => (await t.db.prepare('SELECT envelope FROM event_outbox').all()).map((r) => typeof r.envelope === 'string' ? JSON.parse(r.envelope) : r.envelope);
    const changed = async () => (await envelopes()).filter((e) => e.event_type === 'community.achievement.changed').length;
    let thread, comment, forumSlug;
    try {
        await check('growing the achievement group resolves the same Community thread', async () => {
            const first = await call('/api/v1/comments/threads/resolve', { ref });
            assert.strictEqual(first.status, 201, first.text); thread = first.json().thread;
            size = 7;
            const next = await call('/api/v1/comments/threads/resolve', { ref });
            assert.strictEqual(next.status, 200, next.text);
            assert.strictEqual(next.json().thread.id, thread.id);
            const r = await call(`/api/v1/comments/threads/${thread.id}/comments`, { message: 'Well done on those quests!' });
            assert.strictEqual(r.status, 201, r.text); comment = r.json().comment;
        });
        await check('the feed reply is mirrored once in the existing forum with shared counts and item likes', async () => {
            const page = await call(`/api/v1/comments/threads/${thread.id}`);
            assert.strictEqual(page.json().thread.comment_count, 1);
            assert.strictEqual(page.json().comments[0].message, 'Well done on those quests!');
            const mirrors = await t.db.prepare('SELECT id, body_markdown FROM posts WHERE comment_id = ?').all(comment.id);
            assert.strictEqual(mirrors.length, 1);
            assert.strictEqual(mirrors[0].body_markdown, page.json().comments[0].message);
            const vote = await call(`/api/v1/comments/threads/${thread.id}/section-reactions`, { section_id: 'item', value: 1 });
            assert.strictEqual(vote.status, 200, vote.text);
            const counts = await call(`/api/v1/comments/threads/${thread.id}/section-reactions`);
            assert.strictEqual(counts.json().sections.item.up, 1);
            const html = await call(`/c/${thread.access_id}`);
            assert.strictEqual(html.status, 200, html.text.slice(0, 200));
            assert.ok(html.text.includes('data-ov-achievement-card'));
            assert.ok(html.text.includes('Quest 7'), 'the Community page reads the grown card');
        });
        await check('a forum reply returns to the same inline discussion and queues ref-only live refresh', async () => {
            const ct = await t.db.prepare('SELECT forum_thread_id FROM comment_threads WHERE access_id = ?').get(thread.id);
            forumSlug = (await t.db.prepare('SELECT slug FROM threads WHERE id = ?').get(ct.forum_thread_id)).slug;
            const reply = await call(`/api/v1/spaces/around/threads/${forumSlug}/posts`, { body: 'Reply from the forum' });
            assert.strictEqual(reply.status, 201, reply.text);
            const page = await call(`/api/v1/comments/threads/${thread.id}`);
            assert.strictEqual(page.json().thread.comment_count, 2);
            assert.ok(page.json().comments.some((c) => c.message === 'Reply from the forum'));
            const html = await call(`/forum/around/${forumSlug}`);
            assert.strictEqual(html.status, 200);
            assert.ok(html.text.includes('data-ov-achievement-card'));
            const all = await envelopes();
            const changes = all.filter((e) => e.event_type === 'community.achievement.changed');
            assert.ok(changes.length >= 3, 'both replies and the like invalidate other surfaces');
            for (const event of changes) { assert.strictEqual(event.visibility, 'public'); assert.deepStrictEqual(event.payload, { ref }); }
            assert.strictEqual(all.filter((e) => e.event_type === 'community.comment.created').length, 2, 'both entry points notify through the usual event');
        });
        await check('existing Games levels, unlocks and Inventory items use the same public discussion and refresh path', async () => {
            for (const [service, type] of [['games', 'level'], ['games', 'achievement'], ['inventory', 'item']]) {
                const otherRef = { service, type, id: 'existing-public-item' };
                const key = `${service}:${type}:existing-public-item`;
                const opened = await call('/api/v1/comments/threads/resolve', { ref: otherRef });
                assert.strictEqual(opened.status, 201, opened.text);
                const other = opened.json().thread;
                const reply = await call(`/api/v1/comments/threads/${other.id}/comments`, { message: `Congratulations on this ${service} ${type}!` });
                assert.strictEqual(reply.status, 201, reply.text);
                const page = await call(`/c/${other.access_id}`);
                assert.strictEqual(page.status, 200);
                assert.ok(page.text.includes(`f:${key}`));
                const all = await envelopes();
                assert.ok(all.some((e) => e.event_type === 'community.achievement.changed' && e.payload.ref.service === service && e.payload.ref.type === type));
                state.set(key, 'refused');
                const gone = await call(`/api/v1/comments/threads/${other.id}`);
                assert.strictEqual(gone.status, 404, 'withdrawing the public item hides its discussion immediately');
                state.delete(key);
            }
        });
        await check('typed-ref-must-match-returned-card', async () => {
            // Network answering a Games ref with the Quest card: no projection, no card, no thread.
            const gamesRef = { service: 'games', type: 'level', id: 'level-9' };
            const quest = (status = 200) => async () => new Response(JSON.stringify({ item: questCard() }), { status, headers: { 'Content-Type': 'application/json' } });
            assert.strictEqual(await forumLinks.publicFeedItem(gamesRef, quest()), null, 'a card for another item is not this ref');
            assert.strictEqual((await forumLinks.feedItemState(gamesRef, quest())).state, 'refused');
            assert.strictEqual(cardOf(gamesRef, { title: 'x', url: 'https://openvibe.quest/', card_id: `f:${questKey}`, achievements: questCard().achievements }), null,
                'the card is never relabelled with the asked ref');
            wrongCard.add('games:level:level-9');
            const refused = await call('/api/v1/comments/threads/resolve', { ref: gamesRef });
            assert.strictEqual(refused.status, 404, refused.text);
            assert.strictEqual(refused.json().code, 'ref.not_found');
            wrongCard.delete('games:level:level-9');
            state.set('games:level:level-9', 'unavailable');
            const down = await call('/api/v1/comments/threads/resolve', { ref: gamesRef });
            assert.strictEqual(down.status, 503, 'a lookup that failed is not "no such achievement"');
            state.delete('games:level:level-9');
            // The matching answers keep their own exact identity and destination.
            const game = await forumLinks.publicFeedItem(gamesRef, async () => new Response(JSON.stringify({ item: cardFor('games', 'level', 'level-9') }), { status: 200 }));
            assert.strictEqual(game.card_id, 'f:games:level:level-9');
            assert.strictEqual(game.url, 'https://openvibe.games/levels/level-9');
            const gameCard = cardOf(gamesRef, game);
            assert.strictEqual(gameCard.id, 'f:games:level:level-9');
            assert.strictEqual(gameCard.url, 'https://openvibe.games/levels/level-9');
            assert.deepStrictEqual(gameCard.achievements.map((a) => a.url), ['https://openvibe.games/levels/level-9']);
            const questItem = await forumLinks.publicFeedItem(ref, quest());
            assert.strictEqual(cardOf(ref, questItem).id, `f:${questKey}`);
            assert.strictEqual(cardOf(ref, questItem).url, `https://openvibe.quest/achievements/${group}`);
            // Control: no item at all.
            assert.strictEqual(await forumLinks.publicFeedItem(gamesRef, quest(404)), null);
            assert.strictEqual(cardOf(gamesRef, null), null);
        });
        await check('latest-visibility-governs-both-pages', async () => {
            // Load each page once to count its lookups, then load it again with only the last lookup turned.
            const lastLookupTurned = async (path, mode) => {
                lookups = 0; finalAt = null;
                const base = await call(path);
                assert.strictEqual(base.status, 200, base.text.slice(0, 200));
                assert.ok(base.text.includes('Well done on those quests!'));
                const at = lookups;
                lookups = 0; finalAt = { at, mode };
                try { return await call(path); } finally { finalAt = null; assert.strictEqual(lookups, at, `${path} made as many lookups again`); }
            };
            for (const path of [`/c/${thread.access_id}`, `/forum/around/${forumSlug}`]) {
                const refused = await lastLookupTurned(path, 'refused');
                assert.strictEqual(refused.status, 404, `${path}: a final refusal withholds the page`);
                assert.ok(!refused.text.includes('Well done on those quests!'), `${path}: no saved reply after a refusal`);
                const down = await lastLookupTurned(path, 'unavailable');
                assert.strictEqual(down.status, 503, `${path}: a final lookup that failed is 503, not "none"`);
                assert.ok(!down.text.includes('Well done on those quests!'), `${path}: no saved reply while Network cannot answer`);
                const shown = await call(path);
                assert.strictEqual(shown.status, 200);
                assert.ok(shown.text.includes('Well done on those quests!') && shown.text.includes('data-ov-achievement-card'));
            }
            // The API twins answer the same way.
            state.set(questKey, 'unavailable');
            assert.strictEqual((await call(`/api/v1/comments/threads/${thread.id}`)).status, 503);
            assert.strictEqual((await call(`/api/v1/spaces/around/threads/${forumSlug}`)).status, 503);
            state.set(questKey, 'refused');
            assert.strictEqual((await call(`/api/v1/comments/threads/${thread.id}`)).status, 404);
            assert.strictEqual((await call(`/api/v1/spaces/around/threads/${forumSlug}`)).status, 404);
            state.delete(questKey);
        });
        await check('withdraw-during-voices', async () => {
            // The thread page reads whose words are on it (and their AI training answers) before its last achievement
            // lookup: an item withdrawn (or unanswerable) while those reads are under way still withholds the page.
            const forum = t.app.locals.forum;
            const hold = () => {
                const orig = forum.voicesOn;
                let reached, open;
                const at = new Promise((r) => { reached = r; });
                const gate = new Promise((r) => { open = r; });
                forum.voicesOn = async (...a) => { reached(); await gate; return orig.apply(forum, a); };
                return { at, release: () => { forum.voicesOn = orig; open(); } };
            };
            const during = async (mode) => {
                const h = hold();
                const pending = call(`/forum/around/${forumSlug}`);
                await h.at;
                if (mode) state.set(questKey, mode);
                h.release();
                try { return await pending; } finally { state.delete(questKey); }
            };
            const shown = await during(null);
            assert.strictEqual(shown.status, 200, shown.text.slice(0, 200));
            assert.ok(shown.text.includes('Well done on those quests!') && shown.text.includes('data-ov-achievement-card'), 'unchanged public: the reply and the card');
            const withdrawn = await during('refused');
            assert.strictEqual(withdrawn.status, 404, 'withdrawn while the voices were read: the page is withheld');
            assert.ok(!withdrawn.text.includes('Well done on those quests!'), 'no saved reply after a withdrawal');
            assert.ok(!withdrawn.text.includes('data-ov-achievement-card'), 'no card after a withdrawal');
            const down = await during('unavailable');
            assert.strictEqual(down.status, 503, 'Network unanswerable meanwhile: 503, not the page');
            assert.ok(!down.text.includes('Well done on those quests!') && !down.text.includes('data-ov-achievement-card'), 'nothing shown while Network cannot answer');
        });
        await check('undo-refresh-requires-current-public-item', async () => {
            const undoOnce = async (prepare, expected, label) => {
                const r = await call(`/api/v1/comments/threads/${thread.id}/comments`, { message: `Undo ${label}` });
                assert.strictEqual(r.status, 201, r.text);
                const id = r.json().comment.id;
                const del = await call(`/api/v1/comments/${id}`, null, 'DELETE');
                assert.strictEqual(del.status, 200, del.text);
                assert.ok(del.json().undo, 'the author delete is undoable');
                await prepare();
                const before = await changed();
                const back = await call(`/api/v1/comments/${id}/restore`, {});
                assert.strictEqual(back.status, 200, `${label}: the author's own Undo still works: ${back.text}`);
                const row = await t.db.prepare('SELECT deleted_at FROM comments WHERE id = ?').get(id);
                assert.strictEqual(row.deleted_at, null, `${label}: the comment is back`);
                assert.strictEqual(await changed() - before, expected, `${label}: public refreshes queued by the Undo`);
                state.delete(questKey);
                await t.db.prepare("UPDATE comment_threads SET visibility = 'public' WHERE id = ?").run((await t.db.prepare('SELECT id FROM comment_threads WHERE access_id = ?').get(thread.id)).id);
            };
            await undoOnce(async () => state.set(questKey, 'refused'), 0, 'withdrawn');
            await undoOnce(async () => state.set(questKey, 'unavailable'), 0, 'unavailable');
            await undoOnce(async () => {}, 1, 'public');
            await undoOnce(async () => t.db.prepare("UPDATE comment_threads SET visibility = 'hidden' WHERE access_id = ?").run(thread.id), 0, 'hidden');
            // The forum's twin path: editing the mirrored reply there asks Network as well.
            const post = await t.db.prepare('SELECT forum_post_id FROM comments WHERE id = ?').get(comment.id);
            state.set(questKey, 'refused');
            let before = await changed();
            const quiet = await call(`/api/v1/posts/${post.forum_post_id}`, { body: 'Edited while withdrawn' }, 'PUT');
            assert.strictEqual(quiet.status, 200, quiet.text);
            assert.strictEqual(await changed() - before, 0, 'a forum edit of a withdrawn achievement announces nothing');
            state.delete(questKey);
            before = await changed();
            const loud = await call(`/api/v1/posts/${post.forum_post_id}`, { body: 'Edited while public' }, 'PUT');
            assert.strictEqual(loud.status, 200, loud.text);
            assert.strictEqual(await changed() - before, 1, 'a forum edit of a public achievement refreshes it');
        });
        await check('author-edit-delete-while-withheld', async () => {
            // The author fixes or deletes their own words while the achievement is withdrawn or Network cannot answer,
            // through the API and the /c form alike; nobody else learns the comment is there, and nothing is announced.
            const other = t.network.addUser({ network_user_id: 72, username: 'stranger', display_name: 'Stranger' });
            const otherToken = t.network.sign({ id: 72, subject_id: other.subject_id, username: 'stranger', display_name: 'Stranger', role: 'user' });
            const asOther = (path, body, method) => t.get(path, { method, headers: { authorization: `Bearer ${otherToken}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
            const form = (path, body) => t.get(path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body).toString(), cookies: [`ov_token=${token}`] });
            const row = (id) => t.db.prepare('SELECT message, deleted_at FROM comments WHERE id = ?').get(id);
            for (const mode of ['refused', 'unavailable']) try {
                const r = await call(`/api/v1/comments/threads/${thread.id}/comments`, { message: `Typo while ${mode}` });
                assert.strictEqual(r.status, 201, r.text);
                const id = r.json().comment.id;
                state.set(questKey, mode);
                const before = await changed();
                const stranger = await asOther(`/api/v1/comments/${id}`, { message: 'Not mine' }, 'PATCH');
                assert.strictEqual(stranger.status, mode === 'refused' ? 404 : 503, `${mode}: someone else's edit learns nothing: ${stranger.text}`);
                const strangerDel = await asOther(`/api/v1/comments/${id}`, {}, 'DELETE');
                assert.strictEqual(strangerDel.status, mode === 'refused' ? 404 : 503, `${mode}: someone else's delete learns nothing`);
                const fixed = await call(`/api/v1/comments/${id}`, { message: `Fixed while ${mode}` }, 'PATCH');
                assert.strictEqual(fixed.status, 200, `${mode}: the author's edit still happens: ${fixed.text}`);
                assert.strictEqual(fixed.json().comment.message, `Fixed while ${mode}`);
                assert.strictEqual((await row(id)).message, `Fixed while ${mode}`);
                const del = await call(`/api/v1/comments/${id}`, null, 'DELETE');
                assert.strictEqual(del.status, 200, `${mode}: the author's delete still happens: ${del.text}`);
                assert.ok((await row(id)).deleted_at, `${mode}: the comment is deleted`);
                const back = await call(`/api/v1/comments/${id}/restore`, {});
                assert.strictEqual(back.status, 200, back.text);
                const gone = await form(`/c/${thread.access_id}/delete`, { comment_id: String(id) });
                assert.strictEqual(gone.status, 303, `${mode}: the /c delete form works for its author: ${gone.text.slice(0, 200)}`);
                assert.ok((await row(id)).deleted_at, `${mode}: the form deleted it`);
                assert.strictEqual(await changed() - before, 0, `${mode}: nothing announced`);
            } finally { state.delete(questKey); }
        });
        await check('forum-own-edit-delete-while-withheld', async () => {
            // The forum's twin of the above (forum/service.js postFor ownWords): the author edits and deletes their own
            // mirrored reply through /api/v1/posts while the achievement is withdrawn or Network cannot answer; anyone
            // else's edit, delete or rating, and the author's own read of its history, still find no post; nothing is
            // announced; a hidden discussion stays hidden from its author too.
            const other = t.network.addUser({ network_user_id: 74, username: 'forumstranger', display_name: 'Forum Stranger' });
            const otherToken = t.network.sign({ id: 74, subject_id: other.subject_id, username: 'forumstranger', display_name: 'Forum Stranger', role: 'user' });
            const asOther = (path, body, method) => t.get(path, { method, headers: { authorization: `Bearer ${otherToken}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
            const postOf = async (id) => (await t.db.prepare('SELECT forum_post_id FROM comments WHERE id = ?').get(id)).forum_post_id;
            const row = (id) => t.db.prepare('SELECT message, deleted_at FROM comments WHERE id = ?').get(id);
            for (const mode of ['refused', 'unavailable']) try {
                const r = await call(`/api/v1/comments/threads/${thread.id}/comments`, { message: `Forum typo while ${mode}` });
                assert.strictEqual(r.status, 201, r.text);
                const id = r.json().comment.id, postId = await postOf(id);
                assert.ok(postId, 'mirrored as a forum post');
                state.set(questKey, mode);
                const before = await changed();
                const strangerEdit = await asOther(`/api/v1/posts/${postId}`, { body: 'Not mine' }, 'PUT');
                assert.strictEqual(strangerEdit.status, 404, `${mode}: someone else's forum edit learns nothing: ${strangerEdit.text}`);
                const strangerDel = await asOther(`/api/v1/posts/${postId}`, {}, 'DELETE');
                assert.strictEqual(strangerDel.status, 404, `${mode}: someone else's forum delete learns nothing`);
                const rated = await asOther(`/api/v1/posts/${postId}/reactions`, { reaction: 'agree' }, 'POST');
                assert.strictEqual(rated.status, 404, `${mode}: no rating of a withheld reply`);
                const history = await call(`/api/v1/posts/${postId}/versions`);
                assert.strictEqual(history.status, 404, `${mode}: reads stay gated, the author's own history read too`);
                const fixed = await call(`/api/v1/posts/${postId}`, { body: `Forum fix while ${mode}` }, 'PUT');
                assert.strictEqual(fixed.status, 200, `${mode}: the author's forum edit still happens: ${fixed.text}`);
                assert.strictEqual((await row(id)).message, `Forum fix while ${mode}`);
                const del = await call(`/api/v1/posts/${postId}`, null, 'DELETE');
                assert.strictEqual(del.status, 200, `${mode}: the author's forum delete still happens: ${del.text}`);
                assert.ok((await row(id)).deleted_at, `${mode}: the comment is deleted`);
                assert.strictEqual(await changed() - before, 0, `${mode}: nothing announced`);
            } finally { state.delete(questKey); }
            // Hidden discussion: the author's forum edit finds no post either, as on the comment side.
            const r = await call(`/api/v1/comments/threads/${thread.id}/comments`, { message: 'Before hiding' });
            assert.strictEqual(r.status, 201, r.text);
            const postId = await postOf(r.json().comment.id);
            await t.db.prepare("UPDATE comment_threads SET visibility = 'hidden' WHERE access_id = ?").run(thread.id);
            state.set(questKey, 'refused');
            try {
                const hidden = await call(`/api/v1/posts/${postId}`, { body: 'Edited while hidden' }, 'PUT');
                assert.strictEqual(hidden.status, 404, `a hidden discussion stays hidden: ${hidden.text}`);
                assert.strictEqual((await row(r.json().comment.id)).message, 'Before hiding');
            } finally {
                state.delete(questKey);
                await t.db.prepare("UPDATE comment_threads SET visibility = 'public' WHERE access_id = ?").run(thread.id);
            }
        });
        await check('withheld-maintenance-is-own-only', async () => {
            // A bystander's comment, and the author's reply to it. While the achievement is public the author's edit and
            // Undo answer with the usual shape (whom it replied to, by name); withdrawn, unanswered, or withdrawn right
            // after the write, the same edit and Undo still happen and announce nothing, and answer with the author's
            // own comment only: not the bystander's name, username or subject.
            const bystander = t.network.addUser({ network_user_id: 73, username: 'bystander', display_name: 'Bystander Person' });
            const byToken = t.network.sign({ id: 73, subject_id: bystander.subject_id, username: 'bystander', display_name: 'Bystander Person', role: 'user' });
            state.delete(questKey);
            const theirs = await t.get(`/api/v1/comments/threads/${thread.id}/comments`, { method: 'POST', headers: { authorization: `Bearer ${byToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ message: 'Bystander words' }) });
            assert.strictEqual(theirs.status, 201, theirs.text);
            const theirId = theirs.json().comment.id;
            const unrelated = [bystander.subject_id, 'bystander', 'Bystander Person'];
            const leaks = (text) => unrelated.filter((x) => text.includes(x));
            const row = (id) => t.db.prepare('SELECT message, deleted_at FROM comments WHERE id = ?').get(id);
            const mine = await call(`/api/v1/comments/threads/${thread.id}/comments`, { message: 'My reply', parent_id: theirId });
            assert.strictEqual(mine.status, 201, mine.text);
            const id = mine.json().comment.id;
            assert.strictEqual(mine.json().comment.reply_to_id, theirId);
            const edit = (message) => call(`/api/v1/comments/${id}`, { message }, 'PATCH');
            const undo = async () => {
                const del = await call(`/api/v1/comments/${id}`, null, 'DELETE');
                assert.strictEqual(del.status, 200, del.text);
                return await call(`/api/v1/comments/${id}/restore`, {});
            };
            const ownOnly = (r, label, message) => {
                assert.strictEqual(r.status, 200, `${label}: the author's own write still happens: ${r.text}`);
                assert.deepStrictEqual(leaks(r.text), [], `${label}: nothing about the bystander in ${r.text}`);
                const c = r.json().comment;
                assert.strictEqual(c.id, id);
                assert.strictEqual(c.message, message);
                assert.strictEqual(c.author.subject, person.subject_id, `${label}: the author's own comment`);
                assert.deepStrictEqual(c.reply_to, { id: theirId }, `${label}: whom it replied to, by id only`);
            };
            // Public control: the normal projection, the bystander named, and a refresh announced.
            lookups = 0;
            let before = await changed();
            const open = await edit('Public edit');
            assert.strictEqual(open.status, 200, open.text);
            assert.deepStrictEqual(leaks(open.text).sort(), unrelated.slice().sort(), 'a public item keeps the normal projection');
            assert.strictEqual(open.json().comment.reply_to.display_name, 'Bystander Person');
            assert.strictEqual(await changed() - before, 1, 'a public edit is announced');
            const editLookups = lookups;
            lookups = 0;
            const openBack = await undo();
            assert.strictEqual(openBack.status, 200, openBack.text);
            assert.strictEqual(openBack.json().comment.reply_to.username, 'bystander', 'a public Undo keeps the normal projection');
            const undoLookups = lookups;
            for (const mode of ['refused', 'unavailable']) try {
                state.set(questKey, mode);
                before = await changed();
                ownOnly(await edit(`Edited while ${mode}`), `${mode} edit`, `Edited while ${mode}`);
                assert.strictEqual((await row(id)).message, `Edited while ${mode}`, `${mode}: the edit is saved`);
                ownOnly(await edit(`Edited while ${mode}`), `${mode} unchanged edit`, `Edited while ${mode}`);
                ownOnly(await undo(), `${mode} Undo`, `Edited while ${mode}`);
                assert.strictEqual((await row(id)).deleted_at, null, `${mode}: the Undo brought it back`);
                assert.strictEqual(await changed() - before, 0, `${mode}: nothing announced`);
            } finally { state.delete(questKey); }
            // Withdrawn after the write was announced, before the answer: the answer is still the author's own only.
            for (const [label, run, at] of [['late edit', () => edit('Edited, then withdrawn'), editLookups], ['late Undo', undo, undoLookups]]) try {
                lookups = 0; finalAt = { at, mode: 'refused' };
                ownOnly(await run(), label, 'Edited, then withdrawn');
                assert.strictEqual(lookups, at, `${label}: as many lookups as the public control`);
            } finally { finalAt = null; }
        });
        await check('late-flip-discards-json-reads', async () => {
            // Network withdraws the item (or stops answering) right after a read's first lookup, while the read is still
            // shaping what it found: the read must not return it. A control read first, with nothing turned.
            const turnedLast = async (read, mode) => {
                lookups = 0; finalAt = null;
                const base = await read();
                assert.ok(lookups >= 1, 'the control read asked Network');
                lookups = 0; finalAt = { at: 2, mode };
                try { return { base, turned: await read() }; } catch (err) { return { base, error: err }; } finally { finalAt = null; }
            };
            state.delete(questKey);
            const words = 'Reply from the forum';
            const commentService = t.app.locals.comments;
            const svc = { kind: 'service', service: 'svc:quest', claims: {} };
            for (const mode of ['refused', 'unavailable']) {
                const status = mode === 'refused' ? 404 : 503;
                for (const path of [`/api/v1/comments/threads/${thread.id}`, `/api/v1/spaces/around/threads/${forumSlug}`]) {
                    const { base, turned } = await turnedLast(() => call(path), mode);
                    assert.strictEqual(base.status, 200, base.text);
                    assert.ok(base.text.includes(words), `${path}: the control read shows the replies`);
                    assert.strictEqual(turned.status, status, `${path}: a ${mode} answer after the first lookup discards the read: ${turned.text.slice(0, 200)}`);
                    assert.ok(!turned.text.includes(words), `${path}: no saved replies after a late ${mode}`);
                }
                const one = await t.db.prepare("SELECT c.id FROM comments c JOIN comment_threads ct ON ct.id = c.thread_id WHERE ct.access_id = ? AND c.message = ? AND c.deleted_at IS NULL").get(thread.id, words);
                const { base, turned, error } = await turnedLast(() => commentService.getComment(svc, one.id), mode);
                assert.strictEqual(base.comment.message, words, 'the control getComment shows the reply');
                assert.ok(!turned, `getComment: a ${mode} answer after the first lookup returned ${JSON.stringify(turned && turned.comment)}`);
                assert.strictEqual(error.status, status, `getComment: a late ${mode} is ${status}`);
            }
        });
    } finally { events._reset(); await t.close(); }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
