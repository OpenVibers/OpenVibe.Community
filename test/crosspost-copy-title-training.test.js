'use strict';
/**
 * "Use my public posts for AI training" (COMMUNITY_AI_TRAINING on) on the original thread's JSON and page: the
 * answer carries crosspost.to, the copies made of the thread, with each copy's title. The person who made a copy is
 * a voice on the original while that title stands there, so their no makes the original say noai, noimageai too —
 * as the original author's no already does on a copy (crosspost.from: test/ai-training-feeds.test.js). Everybody on:
 * nothing changes.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { boot, check, done } = require('./helpers/app');

const SECRET = `whsec_${'cd'.repeat(32)}`;
const noAi = (r) => /noai, noimageai/.test(r.headers.get('x-robots-tag') || '');

(async () => {
    process.env.COMMUNITY_EVENTS_SECRET = SECRET;
    const t = await boot({ authority: 'community', appOpts: { forumLimits: { threads: { cooldownSec: 0, perMinute: 1000 }, posts: { cooldownSec: 0, perMinute: 1000 }, threadsPerDay: 1000 } }, env: { COMMUNITY_AI_TRAINING: '1' } });
    let n = 40;
    const person = (username) => {
        const u = t.network.addUser({ network_user_id: n++, username, display_name: username });
        return { ...u, jwt: t.network.sign({ id: u.network_user_id, subject_id: u.subject_id, username, display_name: username, role: 'user' }) };
    };
    const call = (path, { method = 'GET', who, json } = {}) => t.get(path, {
        method, headers: json ? { 'content-type': 'application/json' } : {}, body: json ? JSON.stringify(json) : undefined,
        cookies: who ? [`ov_token=${who.jwt}`] : [],
    });
    const orig = person('orig'), copier = person('copier');
    const made = await call('/api/v1/spaces/help/threads', { method: 'POST', who: orig, json: { title: 'Original title', body: 'original body words' } });
    assert.strictEqual(made.status, 201, made.text);
    const original = made.json().thread.slug;
    const copied = await call(`/api/v1/spaces/help/threads/${original}/crosspost`, { method: 'POST', who: copier, json: { to: 'off-topic' } });
    assert.strictEqual(copied.status, 201, copied.text);

    await check('a crosscopier who said no: the original thread JSON and page say noai because the copy title stands in crosspost.to', async () => {
        const before = await call(`/api/v1/spaces/help/threads/${original}`);
        assert.strictEqual(before.status, 200, before.text);
        assert.strictEqual(before.json().crosspost.to[0].title, 'Original title');
        assert.ok(!noAi(before), 'everybody on: no training restriction');
        // The copy's author says no (Network's answer and its changed event, as in test/ai-training-feeds.test.js).
        t.network.aiTraining.people.set(copier.subject_id, { use: false, revision: 2 });
        const event = { event_id: ids.newId('event'), event_type: 'network.ai_training.changed', version: 1, source: 'network', visibility: 'internal',
            timestamp: new Date().toISOString(), actor: { type: 'user', id: copier.subject_id }, subject: { type: 'user', id: copier.subject_id },
            payload: { subject_id: copier.subject_id, revision: 2, use_for_training: false } };
        const body = JSON.stringify({ event, seq: 1 });
        const delivered = await fetch(`${t.base}/internal/events`, { method: 'POST', body, headers: { 'content-type': 'application/json', ...signDeliveryHeaders(body, SECRET) } });
        assert.strictEqual((await delivered.json()).outcome, 'ai_training:applied');
        const forum = t.app.locals.forum;
        const out = await forum.getThread(null, 'help', original, {});
        assert.ok((await forum.voicesOn(out)).includes(copier.subject_id), 'voicesOn counts the copy author');
        const json = await call(`/api/v1/spaces/help/threads/${original}`);
        assert.strictEqual(json.status, 200, json.text);
        assert.strictEqual(json.json().crosspost.to[0].title, 'Original title', 'the copy title still stands in the answer');
        assert.ok(noAi(json), `thread JSON: ${json.headers.get('x-robots-tag')}`);
        const page = await call(`/forum/help/${original}`);
        assert.strictEqual(page.status, 200, page.text.slice(0, 300));
        assert.ok(noAi(page), `thread page: ${page.headers.get('x-robots-tag')}`);
        assert.ok(/noai, noimageai/.test(page.text), 'the page robots meta says noai too');
    });
    // Timing controlled by the test, no waiting: the copier deletes their copy after the original's GET read
    // crosspost.to (the copy's title is in that answer) but before voicesOn. That in-flight answer still says noai; the
    // next GET lists no copy and carries no restriction.
    await check('crosspost-copy-title-training::delete-during-read: a copy deleted while the original is read keeps the no on that answer', async () => {
        const forum = t.app.locals.forum;
        const copy = copied.json().thread;
        const orig2 = forum.voicesOn;
        let deleted = null;
        forum.voicesOn = async (out) => {
            forum.voicesOn = orig2;
            assert.strictEqual(out.crosspost.to.length, 1, 'the answer lists the copy');
            deleted = await call(`/api/v1/spaces/off-topic/threads/${copy.slug}`, { method: 'DELETE', who: copier, json: {} });
            return orig2.call(forum, out);
        };
        let json;
        try { json = await call(`/api/v1/spaces/help/threads/${original}`); } finally { forum.voicesOn = orig2; }
        assert.ok(deleted, 'the copy was deleted during the read');
        assert.strictEqual(deleted.status, 200, deleted.text);
        assert.strictEqual(json.status, 200, json.text);
        assert.strictEqual(json.json().crosspost.to[0].title, 'Original title', 'the in-flight answer still lists the copy title');
        assert.ok(!('author_subject' in json.json().crosspost.to[0]), 'the copy authors are kept internally, never sent');
        assert.ok(noAi(json), `in-flight thread JSON: ${json.headers.get('x-robots-tag')}`);
        const next = await call(`/api/v1/spaces/help/threads/${original}`);
        assert.strictEqual(next.status, 200, next.text);
        assert.strictEqual(next.json().crosspost.to.length, 0, 'the copy is gone');
        assert.ok(!noAi(next), `next thread JSON: ${next.headers.get('x-robots-tag')}`);
        const page = await call(`/forum/help/${original}`);
        assert.strictEqual(page.status, 200, page.text.slice(0, 300));
        assert.ok(!noAi(page), `next thread page: ${page.headers.get('x-robots-tag')}`);
    });
    await t.close();
    done();
})().catch((err) => { console.error(err); process.exit(1); });
