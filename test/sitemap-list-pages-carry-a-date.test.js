'use strict';
// Every page in the sitemap carries a date: a list page carries the date of its newest change, whatever row the list
// shows first, and a page with nothing on it carries no date at all (the owner, 12-27: a changed page has a new lastmod).
//   node test/sitemap-list-pages-carry-a-date.test.js
process.env.NODE_ENV = 'test';
process.env.BASE_URL = 'https://openvibe.community';
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

const LISTS = ['/', '/pastes', '/feed', '/pastes?sort=views', '/forum', '/pulse'];
const at = (rows, loc) => {
    const row = rows.find((r) => r.loc === `https://openvibe.community${loc}`);
    assert.ok(row, `${loc} is in the sitemap`);
    return row.lastmod;
};

/** The sitemap rows with the paste list and the forum reads stubbed (fresh modules, so no app is behind them). */
async function stubbedRows({ pastes = [], threads = [], spaces = [], newestPaste = null, newestThread = null }) {
    for (const k of Object.keys(require.cache)) if (k.includes('/server/')) delete require.cache[k];
    const source = require('../server/pastes/source');
    const discovery = require('../server/discovery');
    const asked = { pastes: 0, threads: 0 };
    source.listPastes = async ({ offset }) => ({ pastes: pastes.slice(offset, offset + 200) });
    source.newestPublicChange = async () => { asked.pastes++; return newestPaste; };
    discovery.useForum({
        recentPublic: async ({ limit }) => threads.slice(0, limit),
        newestPublicActivity: async () => { asked.threads++; return newestThread; },
        publicSpaces: async () => spaces,
    });
    return { rows: await discovery.sitemapRows(), asked };
}
const paste = (n, created, updated = created, extra = {}) => ({ slug: `paste-${n}`, public_id: `Id${String(n).padStart(6, '0')}`, title: `Paste ${n}`, visibility: 'public', created_at: created, updated_at: updated, ...extra });
const thread = (n, created, activity = created) => ({ slug: `thread-${n}`, space_slug: 'general', title: `Thread ${n}`, created_at: created, last_activity_at: activity });

(async () => {
    await check('a list page carries the newest change over all its rows, not the date of its first row', async () => {
        const { rows, asked } = await stubbedRows({
            // Pinned first, then by creation: the old pinned paste leads, an older paste was edited last.
            pastes: [paste(1, '2026-11-01 10:00:00', '2026-11-01 10:00:00', { pinned: 1 }), paste(2, '2026-11-05 10:00:00'), paste(3, '2026-11-03 10:00:00', '2026-11-10 10:00:00')],
            // By creation: the older thread had a reply last.
            threads: [thread(2, '2026-10-05 10:00:00'), thread(1, '2026-10-01 10:00:00', '2026-10-12 10:00:00')],
            spaces: [{ slug: 'general', last_activity_at: '2026-10-12 10:00:00' }],
        });
        for (const row of rows) assert.ok(/^\d{4}-\d{2}-\d{2}T/.test(String(row.lastmod)), `${row.loc} carries a date`);
        assert.strictEqual(at(rows, '/pastes'), '2026-11-10T10:00:00.000Z', 'the edit of an older paste dates the paste list');
        assert.strictEqual(at(rows, '/feed'), '2026-11-10T10:00:00.000Z');
        assert.strictEqual(at(rows, '/pastes?sort=views'), '2026-11-10T10:00:00.000Z');
        assert.strictEqual(at(rows, '/forum'), '2026-10-12T10:00:00.000Z', 'a reply in an older thread dates the forum');
        assert.strictEqual(at(rows, '/pulse'), '2026-10-12T10:00:00.000Z');
        assert.strictEqual(at(rows, '/'), '2026-11-10T10:00:00.000Z', 'the home page carries the newest of both');
        assert.strictEqual(at(rows, '/p/paste-3-Id000003'), '2026-11-10T10:00:00.000Z', 'a paste carries its own last change');
        assert.strictEqual(at(rows, '/forum/general/thread-1'), '2026-10-12T10:00:00.000Z', 'a thread carries its last activity');
        assert.deepStrictEqual(asked, { pastes: 0, threads: 0 }, 'rows that are all of them need no other read');
    });

    await check('when the rows read stop short of all of them, the store says the newest change', async () => {
        const threads = Array.from({ length: 1000 }, (_, i) => thread(i, '2026-10-05 10:00:00'));
        const { rows, asked } = await stubbedRows({ threads, newestThread: '2026-12-01 09:00:00' });
        assert.strictEqual(asked.threads, 1);
        assert.strictEqual(at(rows, '/forum'), '2026-12-01T09:00:00.000Z', 'a reply in a thread past the thousand read dates the forum');
        assert.strictEqual(at(rows, '/'), '2026-12-01T09:00:00.000Z');
    });

    await check('a page with nothing on it carries no date, never null', async () => {
        const { rows } = await stubbedRows({ spaces: [{ slug: 'empty', last_activity_at: null }] });
        for (const loc of [...LISTS, '/forum/empty']) {
            const row = rows.find((r) => r.loc === `https://openvibe.community${loc}`);
            assert.ok(row, `${loc} is listed`);
            assert.ok(!('lastmod' in row), `${loc} has no lastmod key`);
        }
    });

    // The real store: what an anonymous reader is not shown never dates a list page.
    for (const k of Object.keys(require.cache)) if (k.includes('/server/')) delete require.cache[k];
    const t = await boot();
    const db = t.db;
    const discovery = require('../server/discovery');
    const rowsNow = async () => { discovery.resetCaches(); return await discovery.sitemapRows(); };
    const addPaste = async (slug, created, updated, extra = {}) => {
        const cols = { slug, title: slug, content: `text of ${slug}`, created_at: created, updated_at: updated, ...extra };
        const keys = Object.keys(cols);
        return (await db.prepare(`INSERT INTO pastes (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')}) RETURNING id`).run(...keys.map((k) => cols[k]))).lastInsertRowid;
    };
    const general = (await db.prepare("SELECT id FROM spaces WHERE slug = 'general'").get()).id;
    const addThread = async (slug, created, activity, extra = {}) => {
        const cols = { space_id: general, slug, title: slug, created_at: created, last_activity_at: activity, ...extra };
        const keys = Object.keys(cols);
        const id = (await db.prepare(`INSERT INTO threads (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')}) RETURNING id`).run(...keys.map((k) => cols[k]))).lastInsertRowid;
        await db.prepare('INSERT INTO posts (thread_id, is_opening, body_markdown, created_at) VALUES (?, 1, ?, ?)').run(id, `opening of ${slug}`, created);
        return id;
    };
    try {
        await db.prepare('UPDATE threads SET deleted_at = ov_now() WHERE deleted_at IS NULL').run();
        await db.prepare('UPDATE pastes SET deleted_at = ov_now() WHERE deleted_at IS NULL').run();

        await check('an old pinned paste above a newer one: the newer one dates the list', async () => {
            await addPaste('old-pinned', '2026-11-01 10:00:00', '2026-11-01 10:00:00', { pinned: 1 });
            await addPaste('newer', '2026-11-05 10:00:00', '2026-11-05 10:00:00');
            const rows = await rowsNow();
            assert.ok(rows.findIndex((r) => r.loc.includes('/p/old-pinned')) < rows.findIndex((r) => r.loc.includes('/p/newer')), 'the pinned paste is read first');
            assert.strictEqual(at(rows, '/pastes'), '2026-11-05T10:00:00.000Z');
        });

        await check('an edit of an older paste dates the list', async () => {
            const id = await addPaste('older', '2026-11-03 10:00:00', '2026-11-03 10:00:00');
            await db.prepare("UPDATE pastes SET title = 'older, edited', updated_at = '2026-11-10 10:00:00' WHERE id = ?").run(id);
            assert.strictEqual(at(await rowsNow(), '/pastes'), '2026-11-10T10:00:00.000Z');
            assert.strictEqual(await t.app.locals.pastes.newestPublicChange(), '2026-11-10 10:00:00', 'the store\'s own read agrees');
        });

        await check('a deleted, private, unlisted, burn or AI newest paste does not date the list', async () => {
            const gone = await addPaste('deleted-newest', '2026-11-20 10:00:00', '2026-11-20 10:00:00');
            await db.prepare('UPDATE pastes SET deleted_at = ov_now() WHERE id = ?').run(gone);
            await addPaste('private-newest', '2026-11-21 10:00:00', '2026-11-21 10:00:00', { visibility: 'private' });
            await addPaste('unlisted-newest', '2026-11-22 10:00:00', '2026-11-22 10:00:00', { visibility: 'unlisted' });
            await addPaste('burn-newest', '2026-11-23 10:00:00', '2026-11-23 10:00:00', { burn_after_read: 1 });
            await addPaste('ai-newest', '2026-11-24 10:00:00', '2026-11-24 10:00:00', { origin: 'ai' });
            await addPaste('nsfw-newest', '2026-11-25 10:00:00', '2026-11-25 10:00:00', { is_nsfw: 1 });
            const rows = await rowsNow();
            for (const loc of ['/pastes', '/feed', '/pastes?sort=views']) assert.strictEqual(at(rows, loc), '2026-11-10T10:00:00.000Z', loc);
            assert.ok(!rows.some((r) => /-newest/.test(r.loc)), 'none of them is listed');
            assert.strictEqual(await t.app.locals.pastes.newestPublicChange(), '2026-11-10 10:00:00', 'the store\'s own read leaves them out too');
        });

        await check('a reply to an older thread dates the forum', async () => {
            const older = await addThread('older-thread', '2026-10-01 10:00:00', '2026-10-01 10:00:00');
            await addThread('newer-thread', '2026-10-05 10:00:00', '2026-10-05 10:00:00');
            assert.strictEqual(at(await rowsNow(), '/forum'), '2026-10-05T10:00:00.000Z');
            await db.prepare("INSERT INTO posts (thread_id, body_markdown, created_at) VALUES (?, 'a reply', '2026-10-12 10:00:00')").run(older);
            await db.prepare("UPDATE threads SET reply_count = reply_count + 1, last_activity_at = '2026-10-12 10:00:00' WHERE id = ?").run(older);
            const rows = await rowsNow();
            assert.strictEqual(at(rows, '/forum'), '2026-10-12T10:00:00.000Z');
            assert.strictEqual(at(rows, '/pulse'), '2026-10-12T10:00:00.000Z');
            assert.strictEqual(await t.app.locals.forum.newestPublicActivity(), '2026-10-12 10:00:00', 'the store\'s own read agrees');
        });

        await check('a deleted or members-only newest thread does not date the forum', async () => {
            const gone = await addThread('deleted-thread', '2026-10-20 10:00:00', '2026-10-20 10:00:00');
            await db.prepare('UPDATE threads SET deleted_at = ov_now() WHERE id = ?').run(gone);
            await addThread('members-thread', '2026-10-21 10:00:00', '2026-10-21 10:00:00', { members_only_owner: 'usr_cora' });
            const rows = await rowsNow();
            assert.strictEqual(at(rows, '/forum'), '2026-10-12T10:00:00.000Z');
            assert.strictEqual(at(rows, '/pulse'), '2026-10-12T10:00:00.000Z');
            assert.ok(!rows.some((r) => /(deleted|members)-thread/.test(r.loc)), 'neither is listed');
            assert.strictEqual(await t.app.locals.forum.newestPublicActivity(), '2026-10-12 10:00:00', 'the store\'s own read leaves them out too');
            assert.strictEqual(at(rows, '/'), '2026-11-10T10:00:00.000Z', 'the home page carries the newest of pastes and threads');
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
