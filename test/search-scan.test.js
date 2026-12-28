'use strict';
/**
 * Search's minute scan and hourly refresh (server/search/documents.js, migrations/0053_thread_changed_at.sql): the
 * scan reads only the threads that changed since the previous one (a new post, a space made staff-only or public
 * again; a view does not count), and no thread at all when nothing changed; the hourly refresh still reads every
 * thread and removes one erased from the database; one pass runs at a time, also after a failed one; the refresh
 * reads pastes in id-ordered pages with only the columns a document needs; the scan's queries are served by indexes;
 * a thread or paste whose send failed, and an Around thread hidden while Network could not be asked, is read again by
 * the next scan, not only by the hourly refresh.
 */
const assert = require('assert');
const { testDb } = require('./helpers/db');
const events = require('../server/events');
const pastes = require('../server/pastes/store');
const forum = require('../server/forum/store');
const { createSearchDocuments } = require('../server/search/documents');

(async () => {
    const db = await testDb();
    events.init(db, { eventsUrl: 'http://127.0.0.1:9', clientSecret: 'test-secret', intervalMs: 3_600_000, fetchImpl: async () => { throw new Error('offline'); } });
    const USR = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
    const LONG_AGO = '2000-01-01 00:00:00';

    // Every statement the documents module prepares, with what it returned.
    const seen = [];
    let failNext = null;
    const spy = Object.create(db);
    spy.prepare = (sql) => {
        const st = db.prepare(sql);
        const wrap = (fn) => async (...args) => {
            if (failNext && failNext.test(sql)) { failNext = null; throw new Error('the database is away'); }
            const out = await fn(...args);
            seen.push({ sql, args, rows: Array.isArray(out) ? out.length : (out ? 1 : 0) });
            return out;
        };
        return { get: wrap(st.get.bind(st)), all: wrap(st.all.bind(st)), run: wrap(st.run.bind(st)) };
    };
    const threadReads = () => seen.filter((q) => /FROM threads t JOIN spaces s ON s\.id = t\.space_id LEFT JOIN categories/.test(q.sql)).map((q) => Number(q.args[0]));
    const outbox = async () => (await db.prepare('SELECT envelope FROM event_outbox ORDER BY id').all())
        .map((r) => (typeof r.envelope === 'string' ? JSON.parse(r.envelope) : r.envelope)).filter((e) => /^community\.index_document\./.test(e.event_type));
    const docs = createSearchDocuments({ db: spy });
    let clock = Date.now();
    // Each scan a little later than the last, so what was just written falls inside its window.
    const scan = async () => { clock = Math.max(clock + 2000, Date.now() + 2000); seen.length = 0; return await docs.scan({ now: clock }); };
    // Nothing written before this point counts as changed since the previous scan.
    const settle = async () => {
        await db.prepare('UPDATE threads SET changed_at = ?').run(LONG_AGO);
        await db.prepare('UPDATE pastes SET created_at = ?, updated_at = ?').run(LONG_AGO, LONG_AGO);
    };

    let n = 0;
    async function check(name, fn) { await fn(); n++; console.log(`  ✓ ${name}`); }

    await db.prepare("INSERT INTO spaces (slug, name, visibility) VALUES ('general', 'General', 'public') ON CONFLICT DO NOTHING").run();
    const general = (await db.prepare("SELECT id FROM spaces WHERE slug = 'general'").get()).id;
    const { thread: a } = await forum.createThread(db, { space_id: general, title: 'Alpha thread', author_subject: USR, body_markdown: 'alpha opening' });
    const { thread: b } = await forum.createThread(db, { space_id: general, title: 'Beta thread', author_subject: USR, body_markdown: 'beta opening' });

    await check('the hourly refresh reads every thread, also one made before threads had a change time', async () => {
        await db.prepare('UPDATE threads SET changed_at = NULL WHERE id = ?').run(a.id);
        seen.length = 0;
        await docs.refresh();
        assert.deepStrictEqual(threadReads().sort(), [a.id, b.id].map(Number).sort());
        const sent = (await outbox()).filter((e) => e.event_type === 'community.index_document.upserted').map((e) => e.payload.id);
        assert.ok(sent.includes(String(a.id)) && sent.includes(String(b.id)), 'both are in Search');
    });

    await check('a minute with nothing changed reads no thread; a view does not count as a change', async () => {
        await settle();
        await scan();
        await scan();
        await forum.bumpViews(db, a.id);
        assert.strictEqual(await scan(), 0);
        assert.deepStrictEqual(threadReads(), [], 'no thread is read');
    });

    await check('a new post: only its thread is read again, and Search gets its new text', async () => {
        await forum.addPost(db, { thread_id: b.id, author_subject: USR, body_markdown: 'a fresh reply about rivers' });
        await scan();
        assert.deepStrictEqual(threadReads(), [Number(b.id)]);
        const last = (await outbox()).at(-1);
        assert.strictEqual(last.payload.id, String(b.id));
        assert.ok(last.payload.body.includes('a fresh reply about rivers'));
        await scan();
        assert.deepStrictEqual(threadReads(), [Number(b.id)], 'the next scan reaches back over the last one, and reads only it');
    });

    await check('a space made staff-only takes its threads out of Search at the next scan, and public again brings them back', async () => {
        await settle(); await scan(); await scan();
        const before = (await outbox()).length;
        await db.prepare("UPDATE spaces SET visibility = 'staff' WHERE id = ?").run(general);
        await scan();
        assert.deepStrictEqual(threadReads().sort(), [a.id, b.id].map(Number).sort());
        const gone = (await outbox()).slice(before);
        assert.deepStrictEqual(gone.map((e) => e.event_type), ['community.index_document.deleted', 'community.index_document.deleted']);
        await db.prepare("UPDATE spaces SET visibility = 'public' WHERE id = ?").run(general);
        await scan();
        const back = (await outbox()).slice(before + 2);
        assert.deepStrictEqual(back.map((e) => e.event_type), ['community.index_document.upserted', 'community.index_document.upserted']);
    });

    await check('a thread erased from the database leaves Search at the hourly refresh', async () => {
        await db.prepare('DELETE FROM threads WHERE id = ?').run(a.id);
        await docs.refresh();
        const last = (await outbox()).at(-1);
        assert.strictEqual(last.event_type, 'community.index_document.deleted');
        assert.strictEqual(last.payload.id, String(a.id));
        assert.strictEqual((await db.prepare("SELECT deleted FROM search_doc_pushes WHERE type = 'thread' AND id = ?").get(String(a.id))).deleted, 1);
    });

    await check('one pass at a time: a second scan or a refresh started during a scan returns at once', async () => {
        seen.length = 0;
        clock += 2000;
        const [first, second, hourly] = await Promise.all([docs.scan({ now: clock }), docs.scan({ now: clock }), docs.refresh()]);
        assert.strictEqual(typeof first, 'number');
        assert.strictEqual(second, null);
        assert.strictEqual(hourly, null);
        assert.strictEqual(seen.filter((q) => /^SELECT id FROM threads WHERE changed_at/.test(q.sql)).length, 1, 'the threads were looked up once');
        assert.strictEqual(seen.filter((q) => /^SELECT id FROM threads WHERE id >/.test(q.sql)).length, 0, 'the refresh did not run');
        assert.strictEqual(docs.stats().busy, 2);
    });

    await check('a scan that failed does not leave the next one waiting forever, and its window is read again', async () => {
        await forum.addPost(db, { thread_id: b.id, author_subject: USR, body_markdown: 'written while the database was away' });
        failNext = /^SELECT id FROM threads WHERE changed_at/;
        await assert.rejects(scan(), /the database is away/);
        await scan();
        assert.deepStrictEqual(threadReads(), [Number(b.id)]);
        assert.ok((await outbox()).at(-1).payload.body.includes('written while the database was away'));
    });

    await check('the hourly refresh reads pastes in pages, without their full rows, and still sends every one', async () => {
        const slugs = [];
        for (let i = 0; i < 5; i++) {
            const p = await pastes.insertPaste(db, { slug: `paged-paste-${i}`, owner_subject: USR, type: 'paste', title: `Paged ${i}`, content: `body ${i}`, visibility: 'public' });
            slugs.push(p.slug);
        }
        const paged = createSearchDocuments({ db: spy, pageSize: 2 });
        seen.length = 0;
        await paged.refresh();
        const reads = seen.filter((q) => /\bFROM pastes\b/.test(q.sql) && /^SELECT/.test(q.sql));
        assert.ok(reads.length >= 3, 'more than one page');
        for (const q of reads) {
            assert.ok(q.rows <= 2, `a page holds at most two rows: ${q.rows}`);
            assert.ok(!/SELECT \*/.test(q.sql) && !/\benvelope\b/.test(q.sql), 'only the columns a document needs');
        }
        const held = (await db.prepare("SELECT id FROM search_doc_pushes WHERE type = 'paste' AND deleted = 0").all()).map((r) => r.id);
        for (const slug of slugs) assert.ok(held.includes(slug), `${slug} is in Search`);
    });

    await check('the scan\'s thread and paste queries are served by indexes, not a read of the whole table', async () => {
        seen.length = 0;
        clock += 2000;
        await docs.scan({ now: clock });
        const queries = seen.filter((q) => /^SELECT id FROM threads WHERE changed_at/.test(q.sql) || /FROM pastes WHERE \(updated_at/.test(q.sql));
        assert.strictEqual(queries.length, 2);
        for (const q of queries) {
            const plan = await db.tx(async () => {
                await db.prepare('SET LOCAL enable_seqscan = off').run();
                return (await db.prepare(`EXPLAIN ${q.sql}`).all(...q.args)).map((r) => Object.values(r)[0]).join('\n');
            });
            assert.ok(!/Seq Scan on (threads|pastes)\b/.test(plan), `no full read:\n${plan}`);
        }
    });

    const sqlTime = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
    const held = async (type, id) => await db.prepare('SELECT deleted, revision FROM search_doc_pushes WHERE type = ? AND id = ?').get(type, String(id));

    await check('a thread whose document failed to send is read again by the next scan, also when its change is older than the overlap', async () => {
        await settle();
        const fresh = createSearchDocuments({ db: spy });
        await forum.addPost(db, { thread_id: b.id, author_subject: USR, body_markdown: 'kept for the next minute' });
        clock = Math.max(clock + 2000, Date.now() + 2000);
        // Changed eight minutes ago: inside the first scan's ten-minute window, outside the next one's reach back.
        await db.prepare('UPDATE threads SET changed_at = ? WHERE id = ?').run(sqlTime(clock - 8 * 60 * 1000), b.id);
        const before = (await held('thread', b.id)).revision;
        failNext = /^SELECT hash, revision, deleted FROM search_doc_pushes/;
        seen.length = 0;
        await fresh.scan({ now: clock });
        assert.strictEqual(failNext, null, 'the send failed');
        assert.deepStrictEqual(threadReads(), [Number(b.id)]);
        assert.strictEqual((await held('thread', b.id)).revision, before, 'nothing was sent');
        assert.strictEqual(fresh.stats().retrying, 1);
        clock += 60 * 1000;
        seen.length = 0;
        await fresh.scan({ now: clock });
        assert.deepStrictEqual(threadReads(), [Number(b.id)], 'read again a minute later');
        const last = (await outbox()).at(-1);
        assert.strictEqual(last.payload.id, String(b.id));
        assert.ok(last.payload.body.includes('kept for the next minute'), 'Search gets the new text');
        clock += 60 * 1000;
        seen.length = 0;
        await fresh.scan({ now: clock });
        assert.deepStrictEqual(threadReads(), [], 'once sent, it is not read again');
        assert.strictEqual(fresh.stats().retrying, 0);
    });

    await check('a paste whose document failed to send is read again by the next scan, also when its change is older than the overlap', async () => {
        await settle();
        const fresh = createSearchDocuments({ db: spy });
        const p = await pastes.insertPaste(db, { slug: 'retried-paste', owner_subject: USR, type: 'paste', title: 'Retried', content: 'a paste about lakes', visibility: 'public' });
        clock = Math.max(clock + 2000, Date.now() + 2000);
        const at = sqlTime(clock - 8 * 60 * 1000);
        await db.prepare('UPDATE pastes SET created_at = ?, updated_at = ? WHERE id = ?').run(at, at, p.id);
        failNext = /^SELECT hash, revision, deleted FROM search_doc_pushes/;
        await fresh.scan({ now: clock });
        assert.strictEqual(failNext, null, 'the send failed');
        assert.strictEqual(await held('paste', 'retried-paste'), undefined, 'nothing was sent');
        clock += 60 * 1000;
        await fresh.scan({ now: clock });
        assert.deepStrictEqual(await held('paste', 'retried-paste'), { deleted: 0, revision: 1 }, 'sent a minute later');
        assert.ok((await outbox()).at(-1).payload.body.includes('a paste about lakes'));
        assert.strictEqual(fresh.stats().retrying, 0);
    });

    await check('an Around thread hidden while Network could not be asked comes back at the next scan; one Network refused is not asked again', async () => {
        await settle();
        let network = 'public';
        const fetchImpl = async () => {
            if (network === 'down') throw new Error('Network is away');
            if (network === 'refused') return new Response('{"error":"No such public item"}', { status: 404, headers: { 'content-type': 'application/json' } });
            return new Response(JSON.stringify({ item: { id: 'f:news:story:sty_scan', title: 'The scan story', url: 'https://openvibe.news/s/scan' } }),
                { status: 200, headers: { 'content-type': 'application/json' } });
        };
        const around = await db.prepare("SELECT id FROM spaces WHERE slug = 'around'").get();
        assert.ok(around, 'the Around OpenVibe board is seeded');
        const { thread: c } = await forum.createThread(db, { space_id: around.id, title: '[News] The scan story', author_subject: USR, body_markdown: 'the story opening', external_key: 'news:story:sty_scan' });
        const fresh = createSearchDocuments({ db: spy, fetchImpl });
        const realNow = Date.now;
        let shift = 0;
        Date.now = () => realNow() + shift;   // Network's answer is kept a minute (forum-links.js)
        const minute = async () => { shift += 61 * 1000; clock = Date.now() + 2000; seen.length = 0; await fresh.scan({ now: clock }); };
        try {
            await minute();
            assert.deepStrictEqual(await held('thread', c.id), { deleted: 0, revision: 1 }, 'in Search while public');
            await settle();
            network = 'down';
            await minute();
            assert.deepStrictEqual(await held('thread', c.id), { deleted: 1, revision: 2 }, 'taken out while Network cannot be asked');
            network = 'public';
            await minute();
            assert.ok(threadReads().includes(Number(c.id)), 'read again although it changed nothing and Search no longer holds it');
            assert.deepStrictEqual(await held('thread', c.id), { deleted: 0, revision: 3 }, 'back in Search the next minute');
            network = 'refused';
            await minute();
            assert.deepStrictEqual(await held('thread', c.id), { deleted: 1, revision: 4 }, 'taken out when Network refuses');
            network = 'public';
            await minute();
            assert.ok(!threadReads().includes(Number(c.id)), 'a refused item is not asked about every minute');
            assert.strictEqual(fresh.stats().retrying, 0);
        } finally {
            Date.now = realNow;
        }
    });

    events._reset();
    await db.close();
    console.log(`search scan: ${n} checks passed`);
})().catch((err) => { console.error(err); process.exit(1); });
