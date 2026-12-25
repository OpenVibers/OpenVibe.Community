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
    async function burnShot(extra = {}) {
        const f = new FormData();
        f.append('keep_both', '1');
        f.append('title', `burning picture ${++n}`);
        f.append('burn_after_read', '1');
        for (const [k, v] of Object.entries(extra)) f.append(k, v);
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

    await check('the slower of two loads finds the picture taken after its own check: "already read", not "not found"', async () => {
        const at = await burnShot();
        const src = picOf((await send(at, { who: sam })).text);
        const pastes = t.app.locals.pastes, real = pastes.screenshotUrl;
        let first;
        pastes.screenshotUrl = async (...a) => {
            const read = await real.apply(pastes, a);
            pastes.screenshotUrl = real;
            first = await send(src, { who: sam });
            return read;
        };
        let slower;
        try { slower = await send(src, { who: sam }); } finally { pastes.screenshotUrl = real; }
        assert.strictEqual(first.status, 200);
        assert.strictEqual(slower.status, 410, slower.text.slice(0, 120));
        assert.ok(!slower.buf.equals(PNG));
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

    await check('two page opens at once: the later one, which read the paste before the first one held it, leaves the hold', async () => {
        const at = await burnShot();
        const title = `burning picture ${n}`;
        // The first open's count waits until the second open has read the paste; the second's count waits until the
        // first open has its page (and its hold). On PostgreSQL two requests interleave like this by themselves.
        // The second open is sent only once the first one's count has begun: sent together, the two raced to the count,
        // and when the second won it (now and then on a busy runner) each waited for the other and the file timed out.
        const realPrepare = t.db.prepare.bind(t.db);
        let firstCalled, secondCalled, firstPage;
        const firstCounting = new Promise((r) => { firstCalled = r; });
        const second = new Promise((r) => { secondCalled = r; });
        const pageDone = new Promise((r) => { firstPage = r; });
        let counts = 0;
        t.db.prepare = (sql) => {
            const st = realPrepare(sql);
            if (!/views = views \+ 1/.test(sql)) return st;
            const get = st.get.bind(st);
            return { ...st, get: async (...a) => {
                const k = ++counts;
                if (k === 1) { firstCalled(); await second; }
                if (k === 2) { secondCalled(); await pageDone; }
                return await get(...a);
            } };
        };
        let first, later;
        try {
            const a = send(at, { who: sam });
            await Promise.race([firstCounting, a]);
            assert.strictEqual(counts, 1, 'the first open is counting its read');
            const b = send(at, { who: kim });
            first = await a;
            firstPage();
            later = await b;
        } finally { t.db.prepare = realPrepare; }
        assert.strictEqual(counts, 2);
        assert.strictEqual(first.status, 200, first.text.slice(0, 200));
        assert.ok(isBurned(later), `the later open: already read (${later.status})`);
        const pic = await send(picOf(first.text), { who: sam });
        assert.strictEqual(pic.status, 200, `the first reader still gets the picture: ${pic.status} ${pic.text.slice(0, 80)}`);
        assert.ok(pic.buf.equals(PNG));
        assert.ok((await t.db.prepare('SELECT deleted_at FROM pastes WHERE title = ?').get(title)).deleted_at, 'and then it is gone');
    });

    await check('a link preview or a HEAD request learns no more than a person: a private or burned paste is not found', async () => {
        const missing = await send('/p/no-such-paste-1', { headers: { 'user-agent': 'Slackbot 1.0' } });
        assert.strictEqual(missing.status, 404);
        const priv = await burnShot({ visibility: 'private' });
        assert.strictEqual((await send(priv, {})).status, 404, 'a person signed out: not found');
        for (const ask of [{ headers: { 'user-agent': 'Slackbot-LinkExpanding 1.0' } }, { method: 'HEAD' }, { who: kim, headers: { 'user-agent': 'Discordbot/2.0' } }]) {
            const r = await send(priv, ask);
            assert.strictEqual(r.status, 404, `${JSON.stringify(ask.headers || ask.method)}: ${r.status}`);
            assert.ok(!r.text.includes('burns after reading'));
        }
        assert.strictEqual((await send(priv, { who: alex, headers: { 'user-agent': 'Slackbot 1.0' } })).status, 200, 'its owner\'s preview still gets the short page');
        const burned = await burnShot();
        assert.strictEqual((await send(`${burned}/screenshot`, { who: sam })).status, 200, 'read once');
        const late = await send(burned, { headers: { 'user-agent': 'Slackbot 1.0' } });
        assert.strictEqual(late.status, 410, `a preview of a burned paste: ${late.status}`);
        assert.ok(!late.text.includes('Open the link in your browser to read it'));
    });

    await check('the download link: a HEAD request or a link preview never spends the read', async () => {
        const at = await burnShot();
        for (const ask of [{ method: 'HEAD' }, { headers: { 'user-agent': 'Slackbot 1.0' } }]) {
            const r = await send(`${at}/download`, ask);
            assert.strictEqual(r.status, 404, `${JSON.stringify(ask)}: ${r.status} ${r.headers.get('location') || ''}`);
        }
        const page = await send(at, { who: sam });
        assert.strictEqual(page.status, 200, 'the person it is for is still the first reader');
        assert.strictEqual((await send(picOf(page.text), { who: sam })).status, 200);

        const make = await send('/api/pastes', { who: alex, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'burning text', content: 'BURN-TEXT-1', burn_after_read: true }) });
        assert.strictEqual(make.status, 201, make.text);
        const text = `/p/${encodeURIComponent(make.json().paste.canonical_slug)}`;
        assert.strictEqual((await send(`${text}/download`, { method: 'HEAD' })).status, 404, 'a HEAD of a burning text paste\'s download');
        const dl = await send(`${text}/download`, { who: sam });
        assert.strictEqual(dl.status, 200);
        assert.strictEqual(dl.text, 'BURN-TEXT-1', 'its one read is still there');
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
