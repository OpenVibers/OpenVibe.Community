'use strict';
// Plan-connected-content-1219 piece 4 ("Pastes and posts join threads"): every paste carries the shared
// thread reference (common.thread-reference@1, kind 'paste') minted once at creation.
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const t = await boot({ authority: 'community', pasteLimits: { cooldownSeconds: 0, commentCooldownSeconds: 0 } });
    const net = t.network;
    const alex = net.addUser({ network_user_id: 7, username: 'alex', display_name: 'Alex' });
    const jwt = net.sign({ id: 7, subject_id: alex.subject_id, username: 'alex', display_name: 'Alex', role: 'user' });
    const create = (title, content) => t.get('/api/pastes', {
        method: 'POST', headers: { cookie: `ov_token=${jwt}`, 'content-type': 'application/json' },
        body: JSON.stringify({ title, content, language: 'text', visibility: 'public' }),
    });
    let first;

    await check('a paste mints its shared thread reference once and every read carries it', async () => {
        const r = await create('Threaded paste', 'one paste');
        assert.strictEqual(r.status, 201, r.text);
        first = r.json().paste;
        assert.match(first.thread.id, /^thr_[0-9A-HJKMNP-TV-Z]{26}$/);
        assert.strictEqual(first.thread.kind, 'paste');
        // The owner is the paste's stable slug (the comment resolver's key), never the numeric row id.
        assert.deepStrictEqual(first.thread.owner, { service: 'community', type: 'paste', id: first.slug });
        assert.deepStrictEqual(first.thread.views, ['forum', 'feed']);
        const got = await t.get(`/api/pastes/${encodeURIComponent(first.canonical_slug || first.slug)}`);
        assert.strictEqual(got.status, 200, got.text);
        const body = got.json();
        assert.deepStrictEqual(body.paste ? body.paste.thread : body.thread, first.thread);
    });

    await check('the advertised owner opens the paste comment thread', async () => {
        const resolved = await t.get('/api/v1/comments/threads/resolve', {
            method: 'POST', headers: { cookie: `ov_token=${jwt}`, 'content-type': 'application/json' },
            body: JSON.stringify({ ref: first.thread.owner }),
        });
        assert.ok(resolved.status === 200 || resolved.status === 201, resolved.text);
        const thread = resolved.json().thread;
        assert.ok(thread && thread.id, resolved.text);
        assert.strictEqual(thread.ref.id, first.slug);
        assert.strictEqual(thread.id, first.thread.id, 'owner-forum-shared-reference: the same shared ID round-trips');
        assert.match(thread.access_id, /^cth_/, 'the local comment thread access id stays unchanged');
        const row = await t.db.prepare('SELECT id, access_id FROM comment_threads WHERE ref_service = ? AND ref_type = ? AND ref_id = ?').get('community', 'paste', first.slug);
        assert.strictEqual(row.access_id, thread.access_id);
        const opened = await t.get(`/api/v1/comments/threads/${thread.id}`);
        assert.strictEqual(opened.status, 200, opened.text);
        assert.strictEqual(opened.json().thread.id, first.thread.id, 'reads by the shared ID resolve the same thread');
    });

    await check('two pastes have different thread references', async () => {
        const r = await create('Second threaded paste', 'another paste');
        assert.strictEqual(r.status, 201, r.text);
        const second = r.json().paste;
        assert.match(second.thread.id, /^thr_[0-9A-HJKMNP-TV-Z]{26}$/);
        assert.notStrictEqual(second.thread.id, first.thread.id);
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
