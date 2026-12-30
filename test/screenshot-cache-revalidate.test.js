'use strict';
/**
 * A public screenshot at /p/<slug>/screenshot is kept by browsers and shared caches for five minutes and then asked
 * about again (audit 12-24): its tag is taken from the stored picture, so an unchanged one answers 304 and a picture
 * staff replaced is sent anew under the same address. Made private or deleted, the old tag gets nothing: the owner
 * gets a private, uncached answer, everyone else 404. A card variant follows the same rules.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

const jpeg = (word) => Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from([0xff, 0xda, 0x00, 0x04, 0x00, 0x00]), Buffer.from(word), Buffer.from([0xff, 0xd9])]);
const REVALIDATE = 'public, max-age=300, must-revalidate';

(async () => {
    const t = await boot({ pasteLimits: { cooldownSeconds: 0, commentCooldownSeconds: 0 }, appOpts: { startSharingWorker: false } });
    const net = t.network;
    const alex = net.addUser({ network_user_id: 51, username: 'alex', display_name: 'Alex' });
    const asAlex = [`ov_token=${net.sign({ id: 51, subject_id: alex.subject_id, username: 'alex', display_name: 'Alex', role: 'user' })}`];
    const asStaff = [`ov_token=${net.sign({ id: 1, subject_id: 'usr_01J0000000000000000000000B', username: 'boss', display_name: 'Boss', role: 'admin' })}`];
    const shot = async (title, word) => {
        const fd = new FormData();
        fd.append('title', title);
        fd.append('audience', 'public');
        fd.append('keep_both', '1');
        fd.append('screenshot', new Blob([jpeg(word)], { type: 'image/jpeg' }), 'p.jpg');
        const r = await t.get('/api/pastes/screenshot', { method: 'POST', cookies: asAlex, body: fd });
        assert.strictEqual(r.status, 201, r.text);
        return r.json().slug;
    };
    const pic = (path, { tag, cookies } = {}) => t.get(path, { headers: tag ? { 'if-none-match': tag } : {}, cookies });

    await check('a public screenshot is kept for five minutes with a tag; asked again with it, an unchanged picture answers 304', async () => {
        const slug = await shot('Kept a while', 'FIRST-PIXELS');
        const got = await pic(`/p/${slug}/screenshot`);
        assert.strictEqual(got.status, 200);
        assert.strictEqual(got.headers.get('cache-control'), REVALIDATE);
        assert.ok(!/immutable/.test(got.headers.get('cache-control')), 'never kept for a year');
        const tag = got.headers.get('etag');
        assert.match(tag || '', /^"s-[A-Za-z0-9_-]{27}"$/);
        const again = await pic(`/p/${slug}/screenshot`, { tag });
        assert.strictEqual(again.status, 304);
        assert.strictEqual(again.headers.get('etag'), tag);
        const card = await pic(`/p/${slug}/screenshot?w=320&fmt=webp`);
        assert.strictEqual(card.headers.get('cache-control'), REVALIDATE, 'a card variant too');
        assert.notStrictEqual(card.headers.get('etag'), tag, 'each variant has a tag of its own');
    });

    await check('a picture staff replaced is sent anew under the same address, never the old one from a cache', async () => {
        const slug = await shot('Replaced by staff', 'ORIGINAL-PIXELS');
        const before = await pic(`/p/${slug}/screenshot`);
        assert.ok(before.text.includes('ORIGINAL-PIXELS'));
        assert.strictEqual(before.headers.get('cache-control'), REVALIDATE, 'a cache that has the original asks again within five minutes');
        const tag = before.headers.get('etag');
        const fd = new FormData();
        fd.append('screenshot', new Blob([jpeg('NOTICE-PIXELS')], { type: 'image/jpeg' }), 'notice.jpg');
        const censored = await t.get(`/api/pastes/${slug}/censor`, { method: 'POST', body: fd, cookies: asStaff });
        assert.strictEqual(censored.status, 200, censored.text);
        const after = await pic(`/p/${slug}/screenshot`, { tag });
        assert.strictEqual(after.status, 200, 'the old tag no longer matches');
        assert.ok(after.text.includes('NOTICE-PIXELS') && !after.text.includes('ORIGINAL-PIXELS'), 'the new picture');
        assert.notStrictEqual(after.headers.get('etag'), tag);
    });

    await check('made private or deleted, the old tag gets nothing: private and uncached for the owner, 404 for others', async () => {
        const slug = await shot('Made private', 'PRIVATE-LATER');
        const first = await pic(`/p/${slug}/screenshot`);
        assert.strictEqual(first.headers.get('cache-control'), REVALIDATE, 'a cache that has it asks again within five minutes');
        const tag = first.headers.get('etag');
        const put = await t.get(`/api/pastes/${slug}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ visibility: 'private' }), cookies: asAlex });
        assert.strictEqual(put.status, 200, put.text);
        assert.strictEqual((await pic(`/p/${slug}/screenshot`, { tag })).status, 404, 'a stranger with the old tag');
        const owner = await pic(`/p/${slug}/screenshot`, { tag, cookies: asAlex });
        assert.strictEqual(owner.status, 200);
        assert.strictEqual(owner.headers.get('cache-control'), 'private, no-store');
        const gone = await shot('Deleted', 'DELETED-LATER');
        const goneTag = (await pic(`/p/${gone}/screenshot`)).headers.get('etag');
        assert.strictEqual((await t.get(`/api/pastes/${gone}`, { method: 'DELETE', cookies: asAlex })).status < 300, true);
        assert.strictEqual((await pic(`/p/${gone}/screenshot`, { tag: goneTag })).status, 404);
    });

    await done(t);
})();
