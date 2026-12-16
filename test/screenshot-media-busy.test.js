'use strict';
// Paste screenshots are private Media objects, so every card's picture needs a signed URL from Media. On 12-16, just
// after a restart, one person paging quickly through /pastes spent Community's Media read allowance (120 a minute,
// one caller for every visitor): Media answered 429, Community turned that into a 404, and 34 cards drew their alt
// text until a reload. These pin the fixes: a signed URL is kept until shortly before it expires and asked for once
// at a time, a busy Media is a 503 the card retries (never a 404), and the page retries a failed picture.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { boot, check, done } = require('./helpers/app');
const { createMediaObjects } = require('../server/media/objects');

const ID = 'med_' + '01J0000000000000000000000B';

/** A Media client over a fake fetch that counts /download calls and answers with the given expiry. */
function fakeClient(expiresInMs) {
    let downloads = 0;
    const fetchImpl = async (url) => {
        if (String(url).endsWith('/oauth/token')) return new Response(JSON.stringify({ access_token: 'tok', token_type: 'Bearer', expires_in: 300 }), { status: 200, headers: { 'content-type': 'application/json' } });
        downloads += 1;
        await new Promise((r) => setTimeout(r, 20));
        const expires = expiresInMs == null ? null : new Date(Date.now() + expiresInMs).toISOString();
        return new Response(JSON.stringify({ url: `https://media.test/o/${ID}?sig=${downloads}`, expires_at: expires, public: expires == null }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const mo = createMediaObjects({ config: { oauth: { clientId: 'community', clientSecret: 'x'.repeat(40) }, networkInternalUrl: 'https://network.test', mediaInternalUrl: 'https://media.test' }, fetchImpl });
    return { mo, downloads: () => downloads };
}

(async () => {
    await check('a signed URL is asked for once while it is good, and twice at once shares one call', async () => {
        const { mo, downloads } = fakeClient(3600 * 1000);
        const [a, b] = await Promise.all([mo.downloadUrl(ID), mo.downloadUrl(ID)]);
        assert.strictEqual(a, b);
        assert.strictEqual(downloads(), 1, 'two cards for one object at the same moment make one call');
        assert.strictEqual(await mo.downloadUrl(ID), a, 'kept while it is good');
        assert.strictEqual(downloads(), 1);
    });

    await check('a signed URL about to expire is not kept; a public one is kept', async () => {
        const soon = fakeClient(30 * 1000);
        await soon.mo.downloadUrl(ID);
        await soon.mo.downloadUrl(ID);
        assert.strictEqual(soon.downloads(), 2, 'under a minute left: asked for again');
        const open = fakeClient(null);
        await open.mo.downloadUrl(ID);
        await open.mo.downloadUrl(ID);
        assert.strictEqual(open.downloads(), 1);
    });

    const t = await boot({ pasteLimits: { cooldownSeconds: 0, commentCooldownSeconds: 0 }, appOpts: { startSharingWorker: false } });
    const alex = t.network.addUser({ network_user_id: 21, username: 'alex', display_name: 'Alex' });
    const alexJwt = t.network.sign({ id: alex.network_user_id, subject_id: alex.subject_id, username: alex.username, display_name: alex.display_name, role: 'user' });
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from([0xff, 0xda, 0x00, 0x04, 0x00, 0x00]), Buffer.from('BUSY-PIXELS'), Buffer.from([0xff, 0xd9])]);
    const fd = new FormData();
    fd.append('title', 'Shot while Media is busy');
    fd.append('audience', 'public');
    fd.append('keep_both', '1');
    fd.append('screenshot', new Blob([jpeg], { type: 'image/jpeg' }), 'b.jpg');
    const made = await t.get('/api/pastes/screenshot', { method: 'POST', cookies: [`ov_token=${alexJwt}`], body: fd });
    assert.strictEqual(made.status, 201, made.text);
    const slug = made.json().slug;

    await check('Media busy (429) is a 503 with Retry-After that is never cached, not a 404', async () => {
        t.media.busyDownloads(1);
        const got = await t.get(`/p/${slug}/screenshot?w=320&fmt=webp`);
        assert.strictEqual(got.status, 503, got.text);
        assert.strictEqual(got.headers.get('retry-after'), '7', "Media's own wait");
        assert.strictEqual(got.headers.get('cache-control'), 'no-store');
    });

    await check('the retry draws the picture, and the next card size reuses the signed URL', async () => {
        const again = await t.get(`/p/${slug}/screenshot?w=320&fmt=webp`);
        assert.strictEqual(again.status, 200, again.text);
        assert.ok(again.text.startsWith('WEBP-320'), 'the 320 variant');
        const before = t.media.downloadCalls();
        const wide = await t.get(`/p/${slug}/screenshot?w=640&fmt=webp`);
        assert.strictEqual(wide.status, 200);
        assert.strictEqual(t.media.downloadCalls(), before, 'no second signed URL for the same object');
    });

    await check('the page retries a failed paste picture twice, a few seconds apart', async () => {
        const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'community.js'), 'utf8');
        assert.match(js, /document\.addEventListener\('error', function \(e\) \{ if \(isShot\(e\.target\)\) retryShot\(e\.target\); \}, true\)/, 'listens for picture errors (they do not bubble)');
        assert.match(js, /if \(n >= 2\) return;/, 'twice at most');
        assert.match(js, /img\.complete && !img\.naturalWidth/, 'also a picture that failed before the script ran');
    });

    await t.close();
    done();
})().catch((err) => { console.error(err); process.exit(1); });
