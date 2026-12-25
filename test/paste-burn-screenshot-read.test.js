'use strict';
// A screenshot that burns after reading (audit 12-24): the first person to open its page sees the picture, and only
// after that is it gone. The page open was the read and the picture the page then loaded was a second read, so the
// picture was deleted before its first reader saw it. Now the page open hands that reader a one-time picture address
// that holds the picture for a short time; a second reader gets the "already read" page, and a link preview, a crawler
// or the owner never spends the read.
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

(async () => {
    const t = await boot({ pasteLimits: { cooldownSeconds: 0, commentCooldownSeconds: 0 }, appOpts: { startSharingWorker: false } });
    const net = t.network;
    const mk = (id, username) => {
        const u = net.addUser({ network_user_id: id, username, display_name: username });
        return { ...u, jwt: net.sign({ id, subject_id: u.subject_id, username, display_name: username, role: 'user' }) };
    };
    const alex = mk(41, 'alex'), sam = mk(42, 'sam'), kim = mk(43, 'kim');
    let ipN = 0;
    async function send(path, { who, method = 'GET', headers = {}, body } = {}) {
        const h = { 'x-forwarded-for': `198.51.100.${(ipN++ % 250) + 1}`, 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) Firefox/140.0', ...headers };
        if (who) h.cookie = `ov_token=${who.jwt}`;
        const res = await fetch(t.base + path, { method, headers: h, body, redirect: 'manual' });
        const buf = Buffer.from(await res.arrayBuffer());
        return { status: res.status, headers: res.headers, buf, text: buf.toString('utf8'), json() { return JSON.parse(this.text); } };
    }
    let n = 0;
    async function burnShot() {
        const f = new FormData();
        f.append('keep_both', '1');
        f.append('title', `burning picture ${++n}`);
        f.append('burn_after_read', '1');
        f.append('screenshot', new Blob([PNG], { type: 'image/png' }), 'shot.png');
        const r = await send('/api/pastes/screenshot', { who: alex, method: 'POST', body: f });
        assert.strictEqual(r.status, 201, r.text);
        return `/p/${encodeURIComponent(r.json().paste.canonical_slug)}`;
    }
    const picOf = (html) => {
        const m = html.match(/<figure class="shot[^"]*">[\s\S]*?<img src="([^"]+)"/);
        assert.ok(m, 'the page shows the picture');
        return m[1].replace(/&amp;/g, '&');
    };
    const isBurned = (r) => r.status === 410 && r.text.includes('This paste has burned');

    await check('the first reader gets the page and then the picture; only a second reader gets the "already read" page', async () => {
        const at = await burnShot();
        for (let i = 0; i < 2; i++) {
            const mine = await send(at, { who: alex });
            assert.strictEqual(mine.status, 200, 'the owner opens it as often as they like');
            assert.strictEqual((await send(picOf(mine.text), { who: alex })).status, 200, 'and sees the picture');
        }
        const page = await send(at, { who: sam });
        assert.strictEqual(page.status, 200, page.text.slice(0, 300));
        assert.ok(page.text.includes('burns after reading'));
        const pic = await send(picOf(page.text), { who: sam });
        assert.strictEqual(pic.status, 200, `the first reader's picture: ${pic.status} ${pic.text.slice(0, 120)}`);
        assert.ok(pic.buf.equals(PNG), 'the picture bytes');
        assert.match(pic.headers.get('cache-control') || '', /private|no-store/);
        assert.ok(isBurned(await send(at, { who: kim })), 'a second reader: already read');
        assert.ok([404, 410].includes((await send(picOf(page.text), { who: sam })).status), 'the picture went with its one read');
    });

    await check('a second reader who comes before the first reader\'s picture loaded does not take it away', async () => {
        const at = await burnShot();
        const page = await send(at, { who: sam });
        assert.strictEqual(page.status, 200);
        assert.ok(isBurned(await send(at, { who: kim })), 'the second reader: already read');
        assert.ok([404, 410].includes((await send(`${at}/screenshot`, { who: kim })).status), 'the plain picture address: already read');
        assert.strictEqual((await send(picOf(page.text), { who: sam })).status, 200, 'the first reader still gets the picture');
        assert.ok(isBurned(await send(at, { who: kim })));
    });

    await check('two loads of the first reader\'s picture at once: one gets it', async () => {
        const at = await burnShot();
        const src = picOf((await send(at, { who: sam })).text);
        const got = await Promise.all([send(src, { who: sam }), send(src, { who: sam })]);
        assert.deepStrictEqual(got.map((r) => r.status).sort(), [200, 410]);
    });

    await check('Media down when the picture loads: the read is not spent, and the next try gets it', async () => {
        const at = await burnShot();
        const src = picOf((await send(at, { who: sam })).text);
        const real = t.app.locals.pasteMedia.bytes;
        t.app.locals.pasteMedia.bytes = async () => { const e = new Error('busy'); e.status = 503; throw e; };
        try { assert.strictEqual((await send(src, { who: sam })).status, 503); } finally { t.app.locals.pasteMedia.bytes = real; }
        assert.strictEqual((await send(src, { who: sam })).status, 200);
    });

    await check('made private or deleted by its owner while the picture was being fetched: not sent', async () => {
        for (const change of ["UPDATE pastes SET visibility = 'private' WHERE title = ?", 'UPDATE pastes SET deleted_at = ov_now() WHERE title = ?']) {
            const at = await burnShot();
            const title = `burning picture ${n}`;
            const src = picOf((await send(at, { who: sam })).text);
            const real = t.app.locals.pasteMedia.bytes;
            t.app.locals.pasteMedia.bytes = async (...a) => { await t.db.prepare(change).run(title); return await real(...a); };
            let r;
            try { r = await send(src, { who: sam }); } finally { t.app.locals.pasteMedia.bytes = real; }
            assert.ok([404, 410].includes(r.status) && !r.buf.equals(PNG), `${change}: ${r.status}`);
        }
    });

    await check('the hold is short: ten minutes after the page opened, the picture is gone', async () => {
        const at = await burnShot();
        const src = picOf((await send(at, { who: sam })).text);
        const realNow = Date.now;
        Date.now = () => realNow() + 11 * 60_000;
        try {
            assert.ok([404, 410].includes((await send(src, { who: sam })).status), 'too late');
            assert.ok([404, 410].includes((await send(at, { who: kim })).status), 'and the paste burned');
        } finally { Date.now = realNow; }
    });

    await check('a link preview, a crawler or a HEAD request never spends the read, and learns nothing of it', async () => {
        const at = await burnShot();
        const title = `burning picture ${n}`;
        for (const ua of ['Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)', 'Mozilla/5.0 (compatible; Discordbot/2.0)', 'facebookexternalhit/1.1', 'Googlebot/2.1']) {
            const r = await send(at, { headers: { 'user-agent': ua } });
            assert.strictEqual(r.status, 200, ua);
            assert.ok(!r.text.includes(title) && !r.text.includes('/screenshot'), `${ua}: nothing of the paste`);
            assert.match(r.text, /noindex/);
            assert.strictEqual((await send(`${at}/screenshot`, { headers: { 'user-agent': ua } })).status, 404, `${ua}: no picture`);
        }
        assert.strictEqual((await send(at, { method: 'HEAD' })).status, 200);
        const page = await send(at, { who: sam });
        assert.strictEqual(page.status, 200, 'the person it is for is still the first reader');
        assert.ok(page.text.includes(title));
        assert.strictEqual((await send(picOf(page.text), { who: sam })).status, 200);
    });

    await check('the plain picture address opened first is still the one read', async () => {
        const at = await burnShot();
        const pic = await send(`${at}/screenshot`, { who: sam });
        assert.strictEqual(pic.status, 200);
        assert.ok([404, 410].includes((await send(at, { who: kim })).status));
    });

    await check('the same through the API and the download link: the first reader gets the picture, the next one "already read"', async () => {
        const viaApi = await burnShot();
        const api = await send(`/api/pastes/${viaApi.slice(3)}`, { who: sam });
        assert.strictEqual(api.status, 200);
        const src = new URL(api.json().paste.screenshot_url, t.base);
        assert.match(src.search, /^\?read=/, 'the API reader has the one-time picture address');
        assert.strictEqual((await send(src.pathname + src.search, { who: sam })).status, 200);
        assert.ok(isBurned(await send(viaApi, { who: kim })));

        const viaDownload = await burnShot();
        const dl = await send(`${viaDownload}/download`, { who: sam });
        assert.strictEqual(dl.status, 302);
        assert.strictEqual((await send(dl.headers.get('location'), { who: sam })).status, 200, 'the download goes to the held picture');
        assert.ok(isBurned(await send(viaDownload, { who: kim })));
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
