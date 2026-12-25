'use strict';
// Plan-connected-content-1219 piece 4 ("Pastes and posts join threads"): every paste carries the shared
// thread reference (common.thread-reference@1, kind 'paste') minted once at creation.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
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

    await check('the shared ID resolve hands out opens the no-JS comment page and takes its form', async () => {
        const page = await t.get(`/c/${first.thread.id}`);
        assert.strictEqual(page.status, 200, page.text);
        const posted = await t.get(`/c/${first.thread.id}`, {
            method: 'POST', cookies: [`ov_token=${jwt}`], headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ message: 'from the no-JS form' }).toString(),
        });
        assert.strictEqual(posted.status, 303, posted.text);
        const again = await t.get(`/c/${first.thread.id}`);
        assert.ok(again.text.includes('from the no-JS form'), 'the comment is on the page');
        // An unknown shared ID is a missing thread, like an unknown access id.
        assert.strictEqual((await t.get('/c/thr_0000000000000000000000000Z')).status, 404);
    });

    await check('an edit keeps the shared thread reference and a fork mints its own', async () => {
        const headers = { cookie: `ov_token=${jwt}`, 'content-type': 'application/json' };
        const edited = await t.get(`/api/pastes/${encodeURIComponent(first.slug)}`, { method: 'PUT', headers, body: JSON.stringify({ content: 'one paste, edited' }) });
        assert.strictEqual(edited.status, 200, edited.text);
        assert.deepStrictEqual(edited.json().paste.thread, first.thread, 'the edit keeps the same shared ID');
        const forked = await t.get(`/api/pastes/${encodeURIComponent(first.slug)}/fork`, { method: 'POST', headers, body: '{}' });
        assert.strictEqual(forked.status, 201, forked.text);
        const fork = forked.json().paste;
        assert.match(fork.thread.id, /^thr_[0-9A-HJKMNP-TV-Z]{26}$/);
        assert.notStrictEqual(fork.thread.id, first.thread.id, 'a fork is its own thread');
        assert.deepStrictEqual(fork.thread.owner, { service: 'community', type: 'paste', id: fork.slug });
    });

    await check('the backfill gives existing pastes random references, never ones derived from the row id', async () => {
        const r = await create('Backfilled paste', 'older paste');
        const row = await t.db.prepare('SELECT id FROM pastes WHERE slug = ?').get(r.json().paste.slug);
        await t.db.prepare('UPDATE pastes SET thread_id = NULL WHERE id = ?').run(row.id);
        const sql = fs.readFileSync(path.join(__dirname, '../migrations/0052_paste_thread_id.sql'), 'utf8');
        // The whole migration, DDL included, as the owner that runs it in production (the serving role may not ALTER).
        await t.db.asOwner((owner) => owner.exec(sql));
        const { thread_id: filled } = await t.db.prepare('SELECT thread_id FROM pastes WHERE id = ?').get(row.id);
        assert.match(filled, /^thr_[0-9A-HJKMNP-TV-Z]{26}$/);
        // The id opens the paste's comment thread, so it must not be computable from the sequential row id (C-14).
        const { derived } = await t.db.prepare("SELECT 'thr_' || upper(substr(md5('community-paste-a-' || ?) || md5('community-paste-b-' || ?), 1, 26)) AS derived").get(String(row.id), String(row.id));
        assert.notStrictEqual(filled, derived);
        await t.db.asOwner((owner) => owner.exec(sql));
        assert.strictEqual((await t.db.prepare('SELECT thread_id FROM pastes WHERE id = ?').get(row.id)).thread_id, filled, 'a re-run keeps it');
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
