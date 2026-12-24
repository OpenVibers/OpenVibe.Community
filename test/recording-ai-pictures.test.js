'use strict';
/**
 * A recording's AI pictures go private with it (owner, 12-23): Media's media.object.visibility_changed /
 * media.object.deleted / media.vod.ready reach POST /internal/events, and every AI picture of that recording gets
 * its audience (the column and the share row, so no read path disagrees). Private, back to public, deleted, a picture
 * hidden by hand stays hidden (before or while the recording is private, and one made before this change), an event
 * that comes twice or late, a picture made after the recording went private, and the backfill's dry run and apply.
 */
const assert = require('assert');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { boot, check, done } = require('./helpers/app');

const SECRET = `whsec_${'cd'.repeat(32)}`;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

(async () => {
    const t = await boot({ pasteLimits: { cooldownSeconds: 0 }, env: { COMMUNITY_EVENTS_SECRET: SECRET }, appOpts: { startSharingWorker: false } });
    const net = t.network;
    const alex = net.addUser({ network_user_id: 31, username: 'alex', display_name: 'Alex' });
    // AI output is never attributed to a person (server/identity/viewer.js): an AI picture is ownerless, staff set it by hand.
    const bossJwt = net.sign({ id: 1, subject_id: 'usr_01J0000000000000000000000A', username: 'boss', display_name: 'Boss', role: 'admin' });
    const ai = net.signService({ cap: ['community.paste.create'] });

    const shot = async (vodId, extra = {}) => {
        const f = new FormData();
        for (const [k, v] of Object.entries({ title: `Moment of ${vodId}`, visibility: 'public', metadata: JSON.stringify({ ai_moment: true, vod_id: vodId, offset: 12 }), ...extra })) f.append(k, v);
        f.append('screenshot', new Blob([PNG], { type: 'image/png' }), 'm.png');
        const r = await t.get('/api/pastes/screenshot', { method: 'POST', headers: { authorization: `Bearer ${ai}`, 'x-ov-origin': 'ai', 'x-ov-subject': alex.subject_id }, body: f });
        assert.strictEqual(r.status, 201, r.text);
        return r.json().slug;
    };
    const state = async (slug) => {
        const p = await t.db.prepare('SELECT visibility FROM pastes WHERE slug = ?').get(slug);
        const s = await t.db.prepare("SELECT audience FROM shares WHERE service = 'community' AND kind = 'paste' AND resource_id = ?").get(slug);
        return `${p.visibility}/${s ? s.audience : '-'}`;
    };
    const seen = async (slug) => (await t.get(`/api/pastes/${slug}`)).status;   // signed out
    const byHand = async (slug, visibility) => {
        const r = await t.get(`/api/pastes/${slug}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ visibility }), cookies: [`ov_token=${bossJwt}`] });
        assert.strictEqual(r.status, 200, r.text);
    };
    // Staff moderation's bulk action: the hand-set path that also works on a paste that is private already.
    const bulk = async (slug, action) => {
        const r = await t.get('/api/pastes/bulk', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ slugs: [slug], action }), cookies: [`ov_token=${bossJwt}`] });
        assert.strictEqual(r.status, 200, r.text);
    };
    let n = 0;
    const id = () => `evt_01JAB2C3D4E5F6G7H8J9K0M${String(++n).padStart(3, '0')}`;
    const at = (min) => new Date(Date.UTC(2026, 11, 23, 10, min)).toISOString();
    const send = async (event) => {
        const body = JSON.stringify({ event, seq: n });
        const r = await t.get('/internal/events', { method: 'POST', headers: { 'content-type': 'application/json', ...signDeliveryHeaders(body, SECRET) }, body });
        return { status: r.status, ...r.json() };
    };
    const visibility = (vodId, vis, min, over = {}) => ({ event_id: id(), event_type: 'media.object.visibility_changed', version: 1, source: 'media', visibility: 'internal',
        timestamp: new Date().toISOString(), subject: { type: 'object', id: 'med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D4' },
        payload: { object_id: 'med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D4', app_id: 'live', kind: 'vod', legacy_ref: `legacy:live:vod:${vodId}`, visibility: vis, previous_visibility: 'public', changed_at: at(min) }, ...over });
    const deleted = (vodId, min) => ({ ...visibility(vodId, null, min), event_type: 'media.object.deleted',
        payload: { object_id: 'med_01J8Z3Q4R5S6T7V8W9X0Y1Z2D4', app_id: 'live', kind: 'vod', legacy_ref: `legacy:live:vod:${vodId}`, deleted_at: at(min) } });

    let a, b, other, older;
    await check('made private: every AI picture of that recording is private (column and share row), another recording\'s stays public', async () => {
        a = await shot(41); b = await shot(41); other = await shot(42);
        older = await shot(41, { visibility: 'unlisted' });
        // Born before this change: nothing remembered about how it got unlisted.
        await t.db.prepare('UPDATE pastes SET hand_audience = NULL, followed_audience = NULL WHERE slug = ?').run(older);
        await byHand(b, 'private');
        assert.strictEqual(await seen(a), 200);
        const r = await send(visibility(41, 'private', 1));
        assert.deepStrictEqual([r.status, r.outcome], [200, 'pictures:2'], JSON.stringify(r));
        assert.deepStrictEqual([await state(a), await state(b), await state(older), await state(other)], ['private/private', 'private/private', 'private/private', 'public/public']);
        assert.strictEqual(await seen(a), 404, 'a signed-out reader no longer gets it');
    });

    await check('the same event twice changes nothing; an older one that comes late is ignored', async () => {
        const again = visibility(41, 'private', 1);
        assert.strictEqual((await send(again)).outcome, 'pictures:0');
        assert.strictEqual((await send(again)).duplicate, true);
        assert.strictEqual((await send(visibility(41, 'public', 0))).outcome, 'pictures:stale');
        assert.strictEqual(await state(a), 'private/private');
    });

    await check('back to public: the pictures come back, but never more public than set by hand', async () => {
        assert.strictEqual((await send(visibility(41, 'public', 2))).outcome, 'pictures:2');
        assert.strictEqual(await state(a), 'public/public');
        assert.strictEqual(await seen(a), 200);
        assert.strictEqual(await state(b), 'private/private', 'hidden by hand before: stays hidden');
        assert.strictEqual(await state(older), 'unlisted/link', 'unlisted before this change: back to unlisted, not public');
    });

    await check('hidden by hand while the recording was private stays hidden when it is public again', async () => {
        await send(visibility(41, 'private', 3));
        await bulk(a, 'private');
        await send(visibility(41, 'unlisted', 4));
        assert.strictEqual(await state(a), 'private/private');
        assert.strictEqual(await state(older), 'unlisted/link');
        await bulk(a, 'public');
        assert.strictEqual(await state(a), 'public/public', 'the owner may still make it public by hand');
    });

    await check('deleted: every picture private; one the AI makes afterwards starts private; a visibility change older than the delete is ignored', async () => {
        assert.strictEqual((await send(deleted(41, 5))).outcome, 'pictures:2');
        assert.deepStrictEqual([await state(a), await state(older)], ['private/private', 'private/private']);
        assert.strictEqual((await send(visibility(41, 'public', 4))).outcome, 'pictures:stale');
        const late = await shot(41);
        assert.strictEqual(await state(late), 'private/private');
        assert.strictEqual(await seen(late), 404);
    });

    await check('two events at once: the newer one wins, whichever is applied first', async () => {
        const pic = await shot(44);
        const r = await Promise.all([send(visibility(44, 'public', 21)), send(visibility(44, 'private', 20))]);
        assert.deepStrictEqual(r.map((x) => x.status), [200, 200]);
        assert.strictEqual(await state(pic), 'public/public');
        await Promise.all([send(visibility(44, 'private', 23)), send(visibility(44, 'public', 22))]);
        assert.strictEqual(await state(pic), 'private/private');
    });

    await check('media.vod.ready seeds a recording that was private from the start; a later ready does not overwrite it', async () => {
        const ready = (vis) => ({ event_id: id(), event_type: 'media.vod.ready', version: 1, source: 'media', visibility: 'internal', timestamp: new Date().toISOString(),
            subject: { type: 'vod', id: '50' }, payload: { id: 50, app_id: 'live', visibility: vis } });
        assert.strictEqual((await send(ready('private'))).outcome, 'pictures:0');
        assert.strictEqual((await send(ready('public'))).outcome, 'pictures:known');
        assert.strictEqual(await state(await shot(50)), 'private/private');
    });

    await check('only Media\'s events about a Live recording count', async () => {
        assert.strictEqual((await send(visibility(42, 'private', 1, { source: 'live' }))).outcome, 'ignored:source');
        const clip = visibility(42, 'private', 1); clip.payload.kind = 'clip';
        assert.strictEqual((await send(clip)).outcome, 'ignored:kind');
        const elsewhere = visibility(42, 'private', 1); elsewhere.payload.app_id = 'mediahub'; elsewhere.payload.legacy_ref = 'legacy:mediahub:vod:42';
        assert.strictEqual((await send(elsewhere)).outcome, 'ignored:kind');
        assert.strictEqual(await state(other), 'public/public');
        assert.ok(require('../server/pulse/consumer').TOPICS.includes('media.object.visibility_changed'));
    });

    await check('the backfill: a dry run writes nothing; apply makes a private recording\'s pictures private and leaves one Live did not answer', async () => {
        const unanswered = await shot(43);
        const { run } = require('../scripts/recording-pictures-backfill');
        const asked = [];
        const fetchImpl = async (url) => {
            asked.push(new URL(url).pathname);
            const vod = new URL(url).pathname.split('/').pop();
            if (vod === '42') return new Response(JSON.stringify({ error: 'VOD not found' }), { status: 404 });
            if (vod === '43') return new Response('busy', { status: 502 });
            return new Response(JSON.stringify({ vod: { id: Number(vod), visibility: 'private' }, clips: [] }), { status: 200 });
        };
        const quiet = { log() {} };
        let out = await run({ db: t.db, liveUrl: 'https://openvibe.live', fetchImpl, apply: false, log: quiet });
        assert.deepStrictEqual(out.unknown, ['43']);
        assert.ok(out.changed >= 1, JSON.stringify(out));
        assert.strictEqual(await state(other), 'public/public', 'the dry run wrote nothing');
        assert.ok(!await t.db.prepare("SELECT 1 FROM recording_audience WHERE vod_id = '42'").get());
        out = await run({ db: t.db, liveUrl: 'https://openvibe.live', fetchImpl, apply: true, log: quiet });
        assert.strictEqual(await state(other), 'private/private');
        assert.strictEqual(await state(unanswered), 'public/public', 'an error is not read as private or public: left alone');
        assert.ok(asked.includes('/api/vods/42'));
        out = await run({ db: t.db, liveUrl: 'https://openvibe.live', fetchImpl, apply: true, log: quiet });
        assert.strictEqual(out.changed, 0, 'safe to run twice');
    });

    await check('a picture made for a recording that is link-only gets a secret slug, not the guessable one Live named', async () => {
        await send(visibility(49, 'unlisted', 40));
        const slug = await shot(49, { slug: 'brave-otter-4901' });
        assert.notStrictEqual(slug, 'brave-otter-4901');
        assert.match(slug, /-[0-9A-Za-z]{16}$/, slug);
        assert.strictEqual(await state(slug), 'unlisted/link');
        assert.strictEqual(await seen('brave-otter-4901'), 404, 'the guessable slug opens nothing');
        // A public recording's picture keeps the slug Live named.
        assert.strictEqual(await shot(48, { slug: 'brave-otter-4801' }), 'brave-otter-4801');
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
