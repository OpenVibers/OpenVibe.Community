'use strict';
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');
(async () => {
    const subject = ids.newId('user'), group = `${subject}~499000`;
    const ref = { service: 'quest', type: 'achievement', id: group };
    let size = 1, hidden = false;
    const item = () => ({ id: `f:quest:achievement:${group}`, title: `Finished ${size} quests`, url: `https://openvibe.quest/achievements/${group}`,
        site: 'quest', site_name: 'Quest', subject, by: 'Quester', at: new Date().toISOString(),
        achievements: Array.from({ length: size }, (_, i) => ({ id: `completion-${i}`, kind: 'quest', title: `Quest ${i + 1}`, image: null, rewards: ['25 XP'], url: `https://openvibe.quest/quests/${i}` })) });
    const t = await boot({ appOpts: { commentLimits: { comments: { cooldownSec: 0, perMinute: 1000 } }, fetchImpl: async (url, options) => {
        if (String(url).includes('/api/v1/feed/items/ref')) {
            const q = new URL(url).searchParams, data = item();
            if (q.get('service') !== 'quest') { data.kind = 'game'; data.title = 'Reached level 2'; data.site_name = q.get('service'); }
            return new Response(JSON.stringify({ item: data }), { status: hidden ? 404 : 200, headers: { 'Content-Type': 'application/json' } });
        }
        return fetch(url, options);
    } } });
    const person = t.network.addUser({ network_user_id: 71, username: 'replyer', display_name: 'Replyer' });
    const token = t.network.sign({ id: 71, subject_id: person.subject_id, username: 'replyer', display_name: 'Replyer', role: 'user' });
    const call = (path, body) => t.get(path, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const events = require('../server/events');
    events.init(t.db, { eventsUrl: 'http://127.0.0.1:9', clientSecret: 'test-secret', intervalMs: 3600000, fetchImpl: async () => { throw new Error('offline'); } });
    let thread, comment;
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
            const ft = await t.db.prepare('SELECT slug FROM threads WHERE id = ?').get(ct.forum_thread_id);
            const reply = await call(`/api/v1/spaces/around/threads/${ft.slug}/posts`, { body: 'Reply from the forum' });
            assert.strictEqual(reply.status, 201, reply.text);
            const page = await call(`/api/v1/comments/threads/${thread.id}`);
            assert.strictEqual(page.json().thread.comment_count, 2);
            assert.ok(page.json().comments.some((c) => c.message === 'Reply from the forum'));
            const html = await call(`/forum/around/${ft.slug}`);
            assert.strictEqual(html.status, 200);
            assert.ok(html.text.includes('data-ov-achievement-card'));
            const envelopes = (await t.db.prepare('SELECT envelope FROM event_outbox').all()).map((r) => typeof r.envelope === 'string' ? JSON.parse(r.envelope) : r.envelope);
            const changes = envelopes.filter((e) => e.event_type === 'community.achievement.changed');
            assert.ok(changes.length >= 3, 'both replies and the like invalidate other surfaces');
            for (const event of changes) { assert.strictEqual(event.visibility, 'public'); assert.deepStrictEqual(event.payload, { ref }); }
            assert.strictEqual(envelopes.filter((e) => e.event_type === 'community.comment.created').length, 2, 'both entry points notify through the usual event');
        });
        await check('existing Games levels, unlocks and Inventory items use the same public discussion and refresh path', async () => {
            for (const [service, type] of [['games', 'level'], ['games', 'achievement'], ['inventory', 'item']]) {
                const otherRef = { service, type, id: 'existing-public-item' };
                const opened = await call('/api/v1/comments/threads/resolve', { ref: otherRef });
                assert.strictEqual(opened.status, 201, opened.text);
                const other = opened.json().thread;
                const reply = await call(`/api/v1/comments/threads/${other.id}/comments`, { message: `Congratulations on this ${service} ${type}!` });
                assert.strictEqual(reply.status, 201, reply.text);
                const page = await call(`/c/${other.access_id}`);
                assert.strictEqual(page.status, 200);
                assert.ok(page.text.includes(`f:${service}:${type}:existing-public-item`));
                const envelopes = (await t.db.prepare('SELECT envelope FROM event_outbox').all()).map((r) => typeof r.envelope === 'string' ? JSON.parse(r.envelope) : r.envelope);
                assert.ok(envelopes.some((e) => e.event_type === 'community.achievement.changed' && e.payload.ref.service === service && e.payload.ref.type === type));
                hidden = true;
                const gone = await call(`/api/v1/comments/threads/${other.id}`);
                assert.strictEqual(gone.status, 404, 'withdrawing the public item hides its discussion immediately');
                hidden = false;
            }
        });
    } finally { events._reset(); await t.close(); }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
