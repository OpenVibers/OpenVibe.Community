'use strict';
/**
 * GET /api/v1/comments/reactions — one section's counts for many refs in one call (12-16: a page of feed
 * cards needs all their counts in one call). Counts for several refs, mine signed in vs out, a missing
 * thread left out and never created, a hidden or locked thread left out, a bad ref and more than 50
 * refused, and one query for the threads plus one for the counts.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const t = await boot({ authority: 'community', pasteLimits: { cooldownSeconds: 0 }, appOpts: { commentLimits: { comments: { cooldownSec: 0, perMinute: 1000 } } } });
    const net = t.network;
    const alex = net.addUser({ network_user_id: 7, username: 'alex', display_name: 'Alex' });
    const sam = net.addUser({ network_user_id: 9, username: 'sam', display_name: 'Sam' });
    const alexJwt = net.sign({ id: 7, subject_id: alex.subject_id, username: 'alex', display_name: 'Alex', role: 'user' });
    const samJwt = net.sign({ id: 9, subject_id: sam.subject_id, username: 'sam', display_name: 'Sam', role: 'user' });
    const adminJwt = net.sign({ id: 1, subject_id: ids.newId('user'), username: 'boss', display_name: 'Boss', role: 'admin' });
    const svc = (cap, extra = {}) => net.signService({ cap, ...extra });
    const MOD = 'community.comment.moderate';

    const call = (path, { method = 'GET', token, cookie, headers = {}, json } = {}) => {
        const h = { ...headers };
        if (token) h.authorization = `Bearer ${token}`;
        let body;
        if (json !== undefined) { h['content-type'] = 'application/json'; body = JSON.stringify(json); }
        return t.get(path, { method, headers: h, body, cookies: cookie ? [`ov_token=${cookie}`] : [] });
    };
    const resolve = (ref, who = {}) => call('/api/v1/comments/threads/resolve', { method: 'POST', json: { ref }, ...who });
    const react = (threadId, json, who = {}) => call(`/api/v1/comments/threads/${threadId}/section-reactions`, { method: 'POST', json, ...who });
    const batch = (refs, who = {}, section = 'item') => call(`/api/v1/comments/reactions?refs=${encodeURIComponent(JSON.stringify(refs))}&section=${section}`, who);

    const refA = { service: 'blog', type: 'post', id: 'pst_1' };
    const refB = { service: 'blog', type: 'post', id: 'pst_2' };
    const refC = { service: 'live', type: 'stream', id: '123' };
    const refHidden = { service: 'live', type: 'channel', id: 'hid-1' };
    const refLocked = { service: 'live', type: 'channel', id: 'lock-1' };
    const refMissing = { service: 'live', type: 'channel', id: 'missing-9' };
    const key = (r) => `${r.service}:${r.type}:${r.id}`;

    const thA = (await resolve(refA, { cookie: alexJwt })).json().thread;
    const thB = (await resolve(refB, { cookie: alexJwt })).json().thread;
    const thC = (await resolve(refC, { cookie: alexJwt })).json().thread;
    const thH = (await resolve(refHidden, { cookie: alexJwt })).json().thread;
    const thL = (await resolve(refLocked, { cookie: alexJwt })).json().thread;

    assert.strictEqual((await react(thA.id, { section_id: 'item', value: 1 }, { cookie: alexJwt })).status, 200);
    assert.strictEqual((await react(thA.id, { section_id: 'item', value: -1 }, { cookie: samJwt })).status, 200);
    assert.strictEqual((await react(thA.id, { section_id: 'other', value: 1 }, { cookie: samJwt })).status, 200);
    assert.strictEqual((await react(thB.id, { section_id: 'item', value: 1 }, { cookie: samJwt })).status, 200);
    assert.strictEqual((await react(thH.id, { section_id: 'item', value: 1 }, { cookie: samJwt })).status, 200);
    assert.strictEqual((await react(thL.id, { section_id: 'item', value: 1 }, { cookie: samJwt })).status, 200);
    assert.strictEqual((await call(`/api/v1/comments/threads/${thH.id}/visibility`, { method: 'PUT', json: { visibility: 'hidden' }, cookie: adminJwt })).status, 200);
    assert.strictEqual((await call(`/api/v1/comments/threads/${thL.id}/visibility`, { method: 'PUT', json: { visibility: 'locked' }, token: svc([MOD]) })).status, 200);

    await check('counts for several refs; missing, hidden and locked threads are left out and nothing is created', async () => {
        const r = await batch([refA, refB, refC, refMissing, refHidden, refLocked]);
        assert.strictEqual(r.status, 200, r.text);
        const counts = r.json().counts;
        assert.deepStrictEqual(Object.keys(counts).sort(), [key(refA), key(refB), key(refC)].sort(), 'only the public threads are answered');
        assert.deepStrictEqual(counts[key(refA)], { up: 1, down: 1, mine: 0 }, 'section item only, not other sections');
        assert.deepStrictEqual(counts[key(refB)], { up: 1, down: 0, mine: 0 });
        assert.deepStrictEqual(counts[key(refC)], { up: 0, down: 0, mine: 0 }, 'a public thread with no reactions is zeros');
        assert.strictEqual(counts[key(refMissing)], undefined, 'a ref with no thread is left out');
        const made = await t.db.prepare("SELECT COUNT(*) AS c FROM comment_threads WHERE ref_service = 'live' AND ref_type = 'channel' AND ref_id = 'missing-9'").get();
        assert.strictEqual(Number(made.c), 0, 'reading never creates a thread');
    });

    await check('mine is the signed-in person\'s value (1, -1 or 0), and 0 when signed out or a service', async () => {
        const alexView = (await batch([refA, refB, refC], { cookie: alexJwt })).json().counts;
        assert.deepStrictEqual(alexView[key(refA)], { up: 1, down: 1, mine: 1 });
        assert.deepStrictEqual(alexView[key(refB)], { up: 1, down: 0, mine: 0 });
        const samView = (await batch([refA, refB, refC], { cookie: samJwt })).json().counts;
        assert.deepStrictEqual(samView[key(refA)], { up: 1, down: 1, mine: -1 });
        assert.deepStrictEqual(samView[key(refB)], { up: 1, down: 0, mine: 1 });
        const out = (await batch([refA, refB], {})).json().counts;
        assert.strictEqual(out[key(refA)].mine, 0, 'signed out: 0');
        const asService = (await batch([refA, refB], { token: svc([MOD]) })).json().counts;
        assert.strictEqual(asService[key(refA)].mine, 0, 'a service token without a person: 0');
    });

    await check('one query for the threads and one for the counts (no N+1)', async () => {
        const refs = [refA, refB, refC, refA, refB];
        const sql = [];
        const original = t.db.prepare;
        t.db.prepare = function (text) { sql.push(String(text)); return original.call(this, text); };
        let r;
        try { r = await batch(refs, { cookie: alexJwt }); }
        finally { t.db.prepare = original; }
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(sql.filter((s) => /FROM comment_threads\s+WHERE\s+\(ref_service/.test(s)).length, 1, 'one threads query');
        assert.strictEqual(sql.filter((s) => /FROM thread_section_reactions/.test(s)).length, 1, 'one counts query');
        assert.strictEqual(Object.keys(r.json().counts).length, 3, 'duplicate refs answered once each');
    });

    await check('bad refs, missing section and more than 50 refs are refused with 400', async () => {
        const bad = await batch([{ service: 'Blog', type: 'post', id: '1' }]);
        assert.strictEqual(bad.status, 400);
        assert.strictEqual(bad.json().code, 'ref.invalid');
        assert.strictEqual((await batch([{ service: 'blog', type: 'post' }])).status, 400, 'id required');
        assert.strictEqual((await batch([{ service: 'blog', type: 'post', id: '1', evil: true }])).status, 400, 'extra fields refused as resolve does');
        assert.strictEqual((await batch([null])).status, 400);
        assert.strictEqual((await call('/api/v1/comments/reactions?section=item')).status, 400, 'refs required');
        assert.strictEqual((await call('/api/v1/comments/reactions?refs=not-json&section=item')).status, 400, 'refs must be JSON');
        assert.strictEqual((await call(`/api/v1/comments/reactions?refs=${encodeURIComponent(JSON.stringify([refA]))}`)).status, 400, 'section required');
        assert.strictEqual((await batch([refA], {}, 'Not A Slug')).status, 400, 'section is a slug');
        const fiftyOne = Array.from({ length: 51 }, (_, i) => ({ service: 'blog', type: 'post', id: `p${i}` }));
        const over = await batch(fiftyOne);
        assert.strictEqual(over.status, 400, 'at most 50 refs');
        assert.strictEqual(over.json().code, 'refs.too_many');
        const fifty = fiftyOne.slice(0, 50);
        fifty[0] = refA;
        const ok = await batch(fifty);
        assert.strictEqual(ok.status, 200, '50 refs is allowed');
        assert.deepStrictEqual(Object.keys(ok.json().counts), [key(refA)]);
    });

    await check('every site may read it (CORS) and a service token needs a comment read capability', async () => {
        const ok = await call(`/api/v1/comments/reactions?refs=${encodeURIComponent(JSON.stringify([refA]))}&section=item`, { headers: { origin: 'https://openvibe.network' } });
        assert.strictEqual(ok.status, 200, ok.text);
        assert.ok(ok.headers.get('access-control-allow-origin'), 'public read CORS header');
        const wrong = await call(`/api/v1/comments/reactions?refs=${encodeURIComponent(JSON.stringify([refA]))}&section=item`, { token: svc(['community.paste.write']) });
        assert.strictEqual(wrong.status, 403, 'a service token for something else is no pass');
        assert.strictEqual(wrong.json().code, 'capability.denied');
    });

    t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
