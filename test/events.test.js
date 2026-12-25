'use strict';
/**
 * Community's events: every write queues its community.* event in the same transaction (a failed write
 * queues nothing), payloads validate against openvibe-contracts and never carry content, and items
 * that are not public travel as internal events without a URL.
 */
const assert = require('assert');
const contracts = require('openvibe-contracts');
const { testDb } = require('./helpers/db');
const events = require('../server/events');
const pastes = require('../server/pastes/store');
const forum = require('../server/forum/store');
const comments = require('../server/comments/store');

(async () => {
    const db = await testDb();
    // A relay that never publishes during the test: the rows stay in the outbox for inspection.
    events.init(db, { eventsUrl: 'http://127.0.0.1:9', clientSecret: 'test-secret', intervalMs: 3_600_000, fetchImpl: async () => { throw new Error('offline'); } });
    const queued = async () => (await db.prepare("SELECT envelope FROM event_outbox ORDER BY id").all()).map((r) => (typeof r.envelope === 'string' ? (typeof r.envelope === 'string' ? (typeof r.envelope === 'string' ? JSON.parse(r.envelope) : r.envelope) : r.envelope) : r.envelope));
    const USR = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
    const ok = (env) => { const r = contracts.validate(`${env.event_type}@1`, env.payload); assert.ok(r.valid, `${env.event_type}: ${JSON.stringify(r.errors)}`); };

    let n = 0;
    async function check(name, fn) { await fn(); n++; console.log(`  ✓ ${name}`); }

    await check('a paste create, edit, visibility change and delete each queue one event, never the content', async () => {
        const p = await pastes.insertPaste(db, { slug: 'amber-fox-42', owner_subject: USR, origin: 'user', type: 'paste', title: 'secret title', content: 'secret body', language: 'text', visibility: 'public' });
        await pastes.updatePaste(db, p.id, { content: 'edited body' }, USR);
        await pastes.setVisibility(db, p.id, 'unlisted');
        await pastes.softDelete(db, p.id);
        const evs = await queued();
        assert.deepStrictEqual(evs.map((e) => e.event_type), ['community.paste.created', 'community.paste.updated', 'community.paste.updated', 'community.paste.deleted']);
        evs.forEach(ok);
        assert.ok(!JSON.stringify(evs).includes('secret'), 'no title or content in any event');
        assert.strictEqual(evs[0].visibility, 'public');
        assert.strictEqual(evs[0].payload.url, `${require('../server/config').baseUrl}/p/${p.public_id}`, 'the event carries the bare id, never the title slug');
        assert.deepStrictEqual(evs[1].payload.changed, ['content']);
        assert.strictEqual(evs[2].visibility, 'internal', 'an unlisted paste is not a public event');
        assert.strictEqual(evs[2].payload.url, null);
        assert.deepStrictEqual(evs[0].actor, { type: 'user', id: USR });
        assert.strictEqual(evs[3].visibility, 'internal', 'the delete of a paste made unlisted is not a public event');
    });

    await check('community.paste.deleted is internal for a link-only or burn paste and public for a public one, Undo or not', async () => {
        const { createPasteService } = require('../server/pastes/service');
        const svc = createPasteService({ db });
        const owner = { kind: 'user', subject: USR };
        const mk = (slug, visibility, burn = 0) => pastes.insertPaste(db, { slug, owner_subject: USR, origin: 'user', type: 'paste', title: 't', content: 'x', language: 'text', visibility, burn_after_read: burn });
        await mk('link-only-delete-1', 'unlisted');
        await mk('public-delete-1', 'public');
        await mk('private-delete-1', 'private');
        const burn = await mk('burn-delete-1', 'public', 1);
        const before = (await queued()).length;
        const r = await svc.remove(owner, 'link-only-delete-1');   // the owner's delete, with Undo
        assert.ok(r.undo, 'the owner\'s delete can be undone');
        await svc.remove(owner, 'public-delete-1');
        await svc.remove(owner, 'private-delete-1');
        await pastes.softDelete(db, burn.id);
        await svc.restore(owner, 'link-only-delete-1');
        const evs = (await queued()).slice(before);
        evs.forEach(ok);
        const del = (slug) => evs.find((e) => e.event_type === 'community.paste.deleted' && e.payload.paste_id === slug);
        assert.strictEqual(del('link-only-delete-1').visibility, 'internal');
        assert.strictEqual(del('public-delete-1').visibility, 'public');
        assert.strictEqual(del('private-delete-1').visibility, 'internal');
        assert.strictEqual(del('burn-delete-1').visibility, 'internal', 'a public burn paste\'s slug is its key too');
        const back = evs.filter((e) => e.event_type === 'community.paste.created' && e.payload.paste_id === 'link-only-delete-1');
        assert.ok(back.length >= 1 && back.every((e) => e.visibility === 'internal' && e.payload.url === null), 'the paste back from Undo is not public either');
        const made = (await queued()).find((e) => e.event_type === 'community.paste.created' && e.payload.paste_id === 'burn-delete-1');
        assert.strictEqual(made.visibility, 'internal', 'creating a burn paste is not a public event');
        assert.strictEqual(made.payload.url, null);
    });

    await check('a write that fails queues nothing (the event is in its transaction)', async () => {
        const before = (await queued()).length;
        await assert.rejects(async () => await pastes.insertPaste(db, { slug: 'amber-fox-42', owner_subject: USR, type: 'paste', content: 'dup', visibility: 'public' }), /duplicate key/);
        assert.strictEqual((await queued()).length, before);
    });

    await check('threads and posts: public spaces only are public events; staff spaces are members-only', async () => {
        await db.prepare("INSERT INTO spaces (slug, name, visibility) VALUES ('general', 'General', 'public'), ('staff', 'Staff', 'staff') ON CONFLICT DO NOTHING").run();
        const general = (await db.prepare("SELECT id FROM spaces WHERE slug = 'general'").get()).id;
        const staff = (await db.prepare("SELECT id FROM spaces WHERE slug = 'staff'").get()).id;
        const before = (await queued()).length;
        const { thread } = await forum.createThread(db, { space_id: general, title: 'Hello there', author_subject: USR, body_markdown: 'first post body' });
        await forum.addPost(db, { thread_id: thread.id, author_subject: USR, body_markdown: 'a reply body' });
        await forum.createThread(db, { space_id: staff, title: 'Staff only', author_subject: USR, body_markdown: 'hidden body' });
        const evs = (await queued()).slice(before);
        assert.deepStrictEqual(evs.map((e) => e.event_type), ['community.thread.created', 'community.post.created', 'community.thread.created']);
        evs.forEach(ok);
        assert.strictEqual(evs[0].visibility, 'public');
        assert.ok(/\/forum\/general\//.test(evs[0].payload.url));
        assert.strictEqual(evs[2].visibility, 'internal');
        assert.strictEqual(evs[2].payload.visibility, 'members');
        assert.strictEqual(evs[2].payload.url, null);
        assert.ok(!JSON.stringify(evs).includes('body'), 'no post body');
    });

    await check('a comment on a Live VOD queues community.comment.created with its ref', async () => {
        const before = (await queued()).length;
        const t = (await comments.resolveThread(db, { service: 'live', type: 'vod', id: '906' })).thread;
        await comments.insertComment(db, { thread_id: t.id, author_subject: USR, message: 'nice stream' });
        const evs = (await queued()).slice(before);
        assert.deepStrictEqual(evs.map((e) => e.event_type), ['community.comment.created']);
        evs.forEach(ok);
        assert.deepStrictEqual(evs[0].payload.ref, { service: 'live', type: 'vod', id: '906' });
        assert.ok(!JSON.stringify(evs).includes('nice stream'));
    });

    await check('staff actions on someone else\'s content go to the moderation audit log (ADR-022); an owner\'s own do not', async () => {
        const { createPasteService } = require('../server/pastes/service');
        const svc = createPasteService({ db });
        const STAFF = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPR';
        await pastes.insertPaste(db, { slug: 'mod-target-1', owner_subject: USR, origin: 'user', type: 'paste', title: 't', content: 'secret words', language: 'text', visibility: 'public' });
        await pastes.insertPaste(db, { slug: 'own-paste-1', owner_subject: USR, origin: 'user', type: 'paste', title: 't', content: 'x', language: 'text', visibility: 'public' });
        const before = (await queued()).length;
        await svc.remove({ kind: 'user', subject: STAFF, staff: true }, 'mod-target-1');
        await svc.remove({ kind: 'user', subject: USR }, 'own-paste-1');
        const evs = (await queued()).slice(before);
        const mod = evs.filter((e) => e.event_type === 'community.moderation.action');
        assert.strictEqual(mod.length, 1, 'only the staff delete is audited');
        ok(mod[0]);
        assert.deepStrictEqual(mod[0].payload.target, { type: 'paste', id: 'mod-target-1', owner_subject: USR });
        assert.strictEqual(mod[0].payload.actor_subject, STAFF);
        assert.deepStrictEqual(mod[0].actor, { type: 'user', id: STAFF });
        assert.ok(!JSON.stringify(mod).includes('secret words'), 'never the content');
        await pastes.insertPaste(db, { slug: 'bulk-target-1', owner_subject: USR, origin: 'user', type: 'paste', title: 't', content: 'x', language: 'text', visibility: 'public' });
        const bulk = await svc.bulk({ slugs: ['bulk-target-1', 'nope'], action: 'private' }, { kind: 'user', subject: STAFF, staff: true });
        assert.deepStrictEqual([bulk.done, bulk.skipped], [1, 1]);
        const last = (await queued()).slice(-1)[0];
        assert.strictEqual(last.event_type, 'community.moderation.action');
        assert.deepStrictEqual(last.payload.details, { bulk_action: 'private', done: bulk.done, skipped: bulk.skipped });
        ok(last);
    });

    events._reset();
    console.log(`community events: ${n} checks passed`);
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
