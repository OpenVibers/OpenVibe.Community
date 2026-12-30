'use strict';
/**
 * GET /api/v1/feed/public (openvibe-shared/feed-source): Community's newest public things for the one
 * feed, mapped from the same activity list GET /api/v1/activity serves (server/activity/service.js).
 * Only public rows leave; a private paste never appears.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

const SUBJECT = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W';

(async () => {
    const t = await boot({ appOpts: { startRelay: false, startSharingWorker: false } });
    const at = new Date().toISOString().replace('T', ' ').slice(0, 19);

    await check('feed/public: public paste and picture, site envelope, actor, kinds, ETag/304', async () => {
        await t.db.prepare(`INSERT INTO pastes (slug, owner_subject, origin, type, title, content, visibility, created_at)
            VALUES (?, ?, 'user', 'paste', ?, ?, 'public', ?)`).run('feed-paste', SUBJECT, 'A public paste', 'hello feed', at);
        await t.db.prepare(`INSERT INTO pastes (slug, owner_subject, origin, type, title, content, visibility, screenshot_url, created_at)
            VALUES (?, ?, 'user', 'screenshot', ?, ?, 'public', ?, ?)`).run('feed-picture', SUBJECT, 'Lentil Soup', 'a bowl',
            'https://openvibe.media/o/med_01M78B3X3FSAA9V8DRERBV4DTT', at);
        await t.db.prepare(`INSERT INTO pastes (slug, owner_subject, origin, type, title, content, visibility, created_at)
            VALUES (?, ?, 'user', 'paste', ?, ?, 'private', ?)`).run('feed-private', SUBJECT, 'Secret paste', 'not public', at);

        const r = await t.get('/api/v1/feed/public');
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.headers.get('access-control-allow-origin'), '*');
        assert.strictEqual(r.headers.get('cache-control'), 'public, max-age=60');
        const etag = r.headers.get('etag');
        assert.ok(etag, 'ETag');
        const body = r.json();
        assert.strictEqual(body.site, 'community');
        assert.strictEqual(body.site_name, 'Community');
        assert.ok(Array.isArray(body.items), 'items');
        assert.ok(Number.isFinite(Date.parse(body.generated_at)), 'generated_at');

        const paste = body.items.find((i) => i.id === 'feed-paste');
        assert.ok(paste, 'public paste is in the feed list');
        assert.strictEqual(paste.type, 'paste');
        assert.strictEqual(paste.kind, 'post');
        assert.strictEqual(paste.url, 'https://openvibe.community/p/feed-paste');
        assert.strictEqual(paste.title, 'A public paste');
        assert.deepStrictEqual(paste.actor, { subject: SUBJECT });
        assert.ok(Number.isFinite(Date.parse(paste.at)), 'at parses');

        const picture = body.items.find((i) => i.id === 'feed-picture');
        assert.ok(picture, 'public picture is in the feed list');
        assert.strictEqual(picture.kind, 'pic');
        assert.strictEqual(picture.picture, 'https://openvibe.media/o/med_01M78B3X3FSAA9V8DRERBV4DTT');

        assert.ok(!body.items.some((i) => i.id === 'feed-private'), 'private paste stays out');

        const again = await t.get('/api/v1/feed/public', { headers: { 'If-None-Match': etag } });
        assert.strictEqual(again.status, 304);
        const stale = await t.get('/api/v1/feed/public', { headers: { 'If-None-Match': '"stale"' } });
        assert.strictEqual(stale.status, 200);
    });

    await check('feed/public: ?limit= caps the list', async () => {
        const r = await t.get('/api/v1/feed/public?limit=1');
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.json().items.length, 1);
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
