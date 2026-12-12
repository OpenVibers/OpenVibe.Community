'use strict';
/**
 * One Live stream's pastes (12-12, Live's delete sheet: deleting a video offers what came from it). GET
 * /api/pastes?stream_id= lists the pastes made during that stream (stream_ref); with mine=1 the acting person's own,
 * unlisted ones too, and never anyone else's; a bad id is a 400.
 *
 *   node test/pastes-by-stream.test.js
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const t = await boot({ authority: 'community', pasteLimits: { cooldownSeconds: 0, commentCooldownSeconds: 0 } });
    const net = t.network;
    const alex = net.addUser({ network_user_id: 7, username: 'alex', display_name: 'Alex' });
    const sam = net.addUser({ network_user_id: 9, username: 'sam', display_name: 'Sam' });
    const live = net.signService({ sub: 'svc:live', cap: ['community.paste.create', 'community.paste.write'] });
    const call = (path, { method = 'GET', subject, json } = {}) => {
        const headers = { authorization: `Bearer ${live}` };
        if (subject) headers['x-ov-subject'] = subject;
        let body;
        if (json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(json); }
        return t.get(path, { method, headers, body });
    };
    try {
        const make = async (subject, content, stream_id, visibility = 'public') => {
            const r = await call('/api/pastes', { method: 'POST', subject, json: { content, stream_id, visibility } });
            assert.strictEqual(r.status, 201, r.text);
            return r.json().slug || r.json().paste.slug;
        };
        const a1 = await make(alex.subject_id, 'alex during 41', 41);
        const a2 = await make(alex.subject_id, 'alex unlisted during 41', 41, 'unlisted');
        const a3 = await make(alex.subject_id, 'alex during 42', 42);
        const s1 = await make(sam.subject_id, 'sam during 41', 41);

        await check('a stream\'s pastes: public ones for anyone', async () => {
            const r = await call('/api/pastes?stream_id=41&limit=50');
            assert.strictEqual(r.status, 200, r.text);
            const slugs = r.json().pastes.map((p) => p.slug).sort();
            assert.deepStrictEqual(slugs, [a1, s1].sort());
            assert.ok(!slugs.includes(a3), 'another stream\'s stay out');
        });

        await check('mine=1: the acting person\'s own from that stream, unlisted too, never someone else\'s', async () => {
            const r = await call('/api/pastes?stream_id=41&mine=1&limit=50', { subject: alex.subject_id });
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json().pastes.map((p) => p.slug).sort(), [a1, a2].sort());
            const none = await call('/api/pastes?stream_id=41&mine=1');
            assert.strictEqual(none.status, 401, 'mine needs a person');
        });

        await check('a stream id that is not one is refused', async () => {
            assert.strictEqual((await call('/api/pastes?stream_id=abc')).status, 400);
        });
    } finally {
        await t.close();
        done();
    }
})();
