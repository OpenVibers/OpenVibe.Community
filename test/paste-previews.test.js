'use strict';
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');
const preview = require('../server/pastes/preview');

(async () => {
    const t = await boot({ pasteLimits: { cooldownSeconds: 0 }, appOpts: { startPastePreviewBackfill: false } });
    const alex = t.network.addUser({ network_user_id: 91, username: 'previewer', display_name: 'Previewer' });
    const jwt = t.network.sign({ id: 91, subject_id: alex.subject_id, username: 'previewer', display_name: 'Previewer', role: 'user' });
    const headers = { cookie: `ov_token=${jwt}`, 'content-type': 'application/json' };
    const create = async (body) => {
        const r = await t.get('/api/pastes', { method: 'POST', headers, body: JSON.stringify(body) });
        assert.strictEqual(r.status, 201, r.text);
        return r.json().paste;
    };

    await check('rules choose a heading, a function, then changed lines within the size budget', () => {
        const base = { type: 'paste', visibility: 'public', title: 'Example', language: 'text' };
        const heading = preview.build({ ...base, content: 'intro\n# Heading\nbody\nfunction later() {}' });
        assert.deepStrictEqual(heading.highlight, [2, 4]);
        assert.strictEqual(heading.kind, 'markdown');
        const code = preview.build({ ...base, language: 'js', content: 'intro\nfunction hello() {}\nreturn 3' });
        assert.strictEqual(code.highlight[0], 2);
        assert.strictEqual(code.kind, 'code');
        const change = preview.build({ ...base, content: 'intro\n context\n+one\n+two\n-three\noutro' });
        assert.ok(change.lines.some((line) => line === '+one'));
        const long = preview.build({ ...base, content: 'z'.repeat(2000) });
        assert.ok(JSON.stringify(long).length < 600, 'compact response');
        const escaped = preview.build({ ...base, title: '\\'.repeat(80), content: '\\'.repeat(2000) });
        assert.ok(JSON.stringify(escaped).length <= 600, 'compact even after JSON escaping');
    });

    await check('public list, detail, edit and existing AI pass carry the stored preview', async () => {
        const p = await create({ title: 'Preview API', content: 'intro\nfunction hello() {}\nreturn 3', language: 'js', visibility: 'public' });
        assert.strictEqual(p.preview.kind, 'code');
        assert.strictEqual(p.preview.highlight[0], 2);
        const detail = await t.get(`/api/pastes/${p.slug}`);
        assert.strictEqual(detail.status, 200, detail.text);
        assert.deepStrictEqual(detail.json().paste.preview, p.preview);
        const list = await t.get('/api/pastes');
        assert.strictEqual(list.status, 200, list.text);
        assert.deepStrictEqual(list.json().pastes.find((x) => x.slug === p.slug).preview, p.preview);
        const edited = await t.get(`/api/pastes/${p.slug}`, { method: 'PUT', headers, body: JSON.stringify({ content: '# New heading\nnew body', language: 'markdown' }) });
        assert.strictEqual(edited.status, 200, edited.text);
        assert.strictEqual(edited.json().paste.preview.kind, 'markdown');
        const stored = await t.db.prepare('SELECT preview_data FROM pastes WHERE slug = ?').get(p.slug);
        assert.ok(stored.preview_data.includes('New heading'));
        const store = require('../server/pastes/store');
        const row = await store.setAi(t.db, p.id, 'Summary', '[]', [2, 2]);
        assert.deepStrictEqual(row.preview_data && JSON.parse(row.preview_data).highlight, [2, 2], 'the existing AI write can name the best line');
    });

    await check('hidden, unlisted, password and burn pastes have no cached or returned preview', async () => {
        for (const extra of [{ visibility: 'unlisted' }, { visibility: 'private' }, { burn_after_read: true }]) {
            const p = await create({ title: 'Secret', content: 'DO-NOT-PREVIEW', ...extra });
            assert.strictEqual(p.preview, null);
            const row = await t.db.prepare('SELECT preview_data FROM pastes WHERE slug = ?').get(p.slug);
            assert.strictEqual(row.preview_data, null);
        }
        const publicPaste = await create({ title: 'Temporarily public', content: 'SECRET-AFTER-HIDE' });
        const edit = await t.get(`/api/pastes/${publicPaste.slug}`, { method: 'PUT', headers, body: JSON.stringify({ visibility: 'private' }) });
        assert.strictEqual(edit.status, 200, edit.text);
        assert.strictEqual(edit.json().paste.preview, null);
        assert.strictEqual((await t.db.prepare('SELECT preview_data FROM pastes WHERE slug = ?').get(publicPaste.slug)).preview_data, null);
        assert.ok(!(await t.get('/api/pastes')).text.includes('SECRET-AFTER-HIDE'));
        const locked = await create({ title: 'Will lock', content: 'NO-PASSWORD-PREVIEW' });
        await t.db.prepare("UPDATE pastes SET locked = true, lock_kind = 'password' WHERE id = ?").run(locked.id);
        const lockRow = await t.db.prepare('SELECT preview_data FROM pastes WHERE id = ?').get(locked.id);
        assert.strictEqual(lockRow.preview_data, null, 'database guard clears a password-locked paste');
        assert.ok(!(await t.get('/api/pastes')).text.includes('NO-PASSWORD-PREVIEW'));
    });

    await check('bounded backfill repairs old public rows and ignores private rows', async () => {
        const p = await create({ title: 'Old paste', content: 'first\n+new' });
        await t.db.prepare('UPDATE pastes SET preview_data = NULL WHERE slug = ?').run(p.slug);
        assert.strictEqual(await preview.backfillBatch(t.db, 1), 1);
        const row = await t.db.prepare('SELECT preview_data FROM pastes WHERE slug = ?').get(p.slug);
        assert.ok(row.preview_data.includes('+new'));
        assert.strictEqual(await preview.backfillBatch(t.db, 1), 0);
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
