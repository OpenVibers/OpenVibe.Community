'use strict';
/**
 * A recording's AI notes follow it as its AI pictures do (owner, 12-23; test/recording-ai-pictures.test.js has the
 * pictures). A text paste the AI made from a Live recording (origin ai, type paste, metadata.vod_id) is private
 * while the recording is private, people-only, taken down or deleted: a stranger gets 404 for it and its raw text,
 * and it is in no list. It comes back when the recording is public again, never more public than it was before.
 * A note the AI makes after the recording went private starts private, and the backfill puts old notes right.
 */
const assert = require('assert');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { boot, check, done } = require('./helpers/app');

const SECRET = `whsec_${'ef'.repeat(32)}`;

(async () => {
    const t = await boot({ pasteLimits: { cooldownSeconds: 0 }, env: { COMMUNITY_EVENTS_SECRET: SECRET }, appOpts: { startSharingWorker: false } });
    const alex = t.network.addUser({ network_user_id: 32, username: 'alex', display_name: 'Alex' });
    const ai = t.network.signService({ cap: ['community.paste.create'] });

    const note = async (vodId, extra = {}) => {
        const body = { title: `Notes on ${vodId}`, content: `What happened in recording ${vodId}.`, visibility: 'public',
            metadata: { ai_moment: true, vod_id: vodId, offset: 30 }, ...extra };
        const r = await t.get('/api/pastes', { method: 'POST', headers: { authorization: `Bearer ${ai}`, 'x-ov-origin': 'ai', 'x-ov-subject': alex.subject_id, 'content-type': 'application/json' }, body: JSON.stringify(body) });
        assert.strictEqual(r.status, 201, r.text);
        return r.json();
    };
    const state = async (slug) => {
        const p = await t.db.prepare('SELECT type, visibility FROM pastes WHERE slug = ?').get(slug);
        const s = await t.db.prepare("SELECT audience FROM shares WHERE service = 'community' AND kind = 'paste' AND resource_id = ?").get(slug);
        assert.strictEqual(p.type, 'paste', 'a note, not a picture');
        return `${p.visibility}/${s ? s.audience : '-'}`;
    };
    // What a signed-out stranger gets: the paste, its raw text, and whether the AI list names it.
    const stranger = async (slug) => {
        const list = (await t.get('/api/pastes?origin=ai&limit=200')).json().pastes.map((p) => p.slug);
        return [(await t.get(`/api/pastes/${slug}`)).status, (await t.get(`/p/${slug}/raw`)).status, list.includes(slug)];
    };
    let n = 0;
    const id = () => `evt_01JAB2C3D4E5F6G7H8J9K0N${String(++n).padStart(3, '0')}`;
    const at = (min) => new Date(Date.UTC(2026, 11, 23, 11, min)).toISOString();
    const send = async (event) => {
        const body = JSON.stringify({ event, seq: n });
        const r = await t.get('/internal/events', { method: 'POST', headers: { 'content-type': 'application/json', ...signDeliveryHeaders(body, SECRET) }, body });
        return { status: r.status, ...r.json() };
    };
    const object = { object_id: 'med_01J8Z3Q4R5S6T7V8W9X0Y1Z2E5', app_id: 'live', kind: 'vod' };
    const visibility = (vodId, vis, min) => ({ event_id: id(), event_type: 'media.object.visibility_changed', version: 1, source: 'media', visibility: 'internal',
        timestamp: new Date().toISOString(), subject: { type: 'object', id: object.object_id },
        payload: { ...object, legacy_ref: `legacy:live:vod:${vodId}`, visibility: vis, previous_visibility: 'public', changed_at: at(min) } });
    const deleted = (vodId, min) => ({ ...visibility(vodId, null, min), event_type: 'media.object.deleted',
        payload: { ...object, legacy_ref: `legacy:live:vod:${vodId}`, deleted_at: at(min) } });

    let a, older, other;
    await check('made private: the recording\'s AI notes are private, 404 to a stranger and in no list; another recording\'s stay', async () => {
        a = (await note(61)).slug;
        older = (await note(61, { visibility: 'unlisted' })).slug;
        other = (await note(62)).slug;
        // Born before this change: nothing remembered about how it got unlisted.
        await t.db.prepare('UPDATE pastes SET hand_audience = NULL, followed_audience = NULL WHERE slug = ?').run(older);
        assert.deepStrictEqual(await stranger(a), [200, 200, true]);
        const r = await send(visibility(61, 'private', 1));
        assert.deepStrictEqual([r.status, r.outcome], [200, 'pictures:2'], JSON.stringify(r));
        assert.deepStrictEqual([await state(a), await state(older), await state(other)], ['private/private', 'private/private', 'public/public']);
        assert.deepStrictEqual(await stranger(a), [404, 404, false]);
        assert.deepStrictEqual(await stranger(other), [200, 200, true]);
    });

    await check('public again: the notes come back, the one unlisted before only to unlisted', async () => {
        assert.strictEqual((await send(visibility(61, 'public', 2))).outcome, 'pictures:2');
        assert.strictEqual(await state(a), 'public/public');
        assert.deepStrictEqual(await stranger(a), [200, 200, true]);
        assert.strictEqual(await state(older), 'unlisted/link');
    });

    await check('people-only (a share list) and link-only: never public', async () => {
        const people = visibility(61, 'private', 3); people.payload.audience = 'people';
        await send(people);
        assert.strictEqual(await state(a), 'private/private');
        await send(visibility(61, 'unlisted', 4));
        assert.strictEqual(await state(a), 'unlisted/link');
        assert.strictEqual((await stranger(a))[2], false, 'link-only is in no list');
    });

    await check('taken down (deleted): private; a note the AI makes afterwards starts private, and says so', async () => {
        await send(deleted(61, 5));
        assert.strictEqual(await state(a), 'private/private');
        const late = await note(61);
        assert.strictEqual(late.paste.audience, 'private', JSON.stringify(late.paste));
        assert.strictEqual(await state(late.slug), 'private/private');
        assert.deepStrictEqual(await stranger(late.slug), [404, 404, false]);
    });

    await check('two at once: a note made while its recording goes private ends private', async () => {
        const [made, r] = await Promise.all([note(63), send(visibility(63, 'private', 10))]);
        assert.strictEqual(r.status, 200);
        assert.strictEqual(await state(made.slug), 'private/private');
        assert.deepStrictEqual(await stranger(made.slug), [404, 404, false]);
    });

    await check('the backfill puts a deleted recording\'s old notes right', async () => {
        const { run } = require('../scripts/recording-pictures-backfill');
        const fetchImpl = async (url) => (new URL(url).pathname.endsWith('/62')
            ? new Response(JSON.stringify({ error: 'VOD not found' }), { status: 404 })
            : new Response(JSON.stringify({ vod: { id: 61, visibility: 'private' } }), { status: 200 }));
        const out = await run({ db: t.db, liveUrl: 'https://openvibe.live', fetchImpl, apply: true, log: { log() {} } });
        assert.ok(out.recordings >= 2, JSON.stringify(out));
        assert.strictEqual(await state(other), 'private/private');
        assert.deepStrictEqual(await stranger(other), [404, 404, false]);
    });

    await check('a note made for a recording that is link-only gets a secret slug, not the guessable one Live named', async () => {
        await send(visibility(69, 'unlisted', 40));
        const slug = (await note(69, { slug: 'quiet-heron-6901' })).slug;
        assert.notStrictEqual(slug, 'quiet-heron-6901');
        assert.match(slug, /-[0-9A-Za-z]{16}$/, slug);
        assert.strictEqual(await state(slug), 'unlisted/link');
        assert.strictEqual((await t.get('/api/pastes/quiet-heron-6901')).status, 404, 'the guessable slug opens nothing');
        // A public recording's note keeps the slug Live named.
        assert.strictEqual((await note(68, { slug: 'quiet-heron-6801' })).slug, 'quiet-heron-6801');
    });

    await check('stream-only AI notes use the ready event association and known audience on create', async () => {
        const streamId = 880;
        const fields = { stream_id: streamId, metadata: { ai_moment: true } };
        const first = (await note(8801, fields)).slug;
        assert.strictEqual(await state(first), 'public/public');
        const ready = { event_id: id(), event_type: 'media.vod.ready', version: 1, source: 'media', visibility: 'internal',
            timestamp: at(50), subject: { type: 'vod', id: '881' }, payload: { id: 881, stream_id: streamId, app_id: 'live', visibility: 'public' } };
        assert.strictEqual((await send(ready)).status, 200);
        await send(visibility(881, 'unlisted', 51));
        assert.strictEqual(await state(first), 'unlisted/link');
        const next = (await note(8802, fields)).slug;
        assert.strictEqual(await state(next), 'unlisted/link');
        await send(visibility(881, 'public', 52));
        assert.strictEqual(await state(first), 'public/public');
        assert.strictEqual(await state(next), 'public/public');
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
