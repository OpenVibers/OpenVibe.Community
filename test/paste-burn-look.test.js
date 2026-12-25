'use strict';
// A burn-after-read paste is read once, by the person it is for (audit 12-24, the rest of it). The page already kept a
// link preview, a crawler and a HEAD request from spending the read; GET /api/pastes/:slug, the comment form (and its
// delete and undo), /new?fork= and a HEAD of /raw spent it while showing nobody the paste. Now none of them does.
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const BOTS = ['Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)', 'Mozilla/5.0 (compatible; Discordbot/2.0)', 'facebookexternalhit/1.1', 'Googlebot/2.1'];

(async () => {
    const t = await boot({ pasteLimits: { cooldownSeconds: 0, commentCooldownSeconds: 0 }, appOpts: { startSharingWorker: false, commentLimits: { comments: { cooldownSec: 0, perMinute: 1000 } } } });
    const net = t.network;
    const mk = (id, username) => {
        const u = net.addUser({ network_user_id: id, username, display_name: username });
        return { ...u, jwt: net.sign({ id, subject_id: u.subject_id, username, display_name: username, role: 'user' }) };
    };
    const alex = mk(51, 'alex'), sam = mk(52, 'sam'), kim = mk(53, 'kim');
    let ipN = 0;
    async function send(path, { who, method = 'GET', headers = {}, body } = {}) {
        const h = { 'x-forwarded-for': `203.0.113.${(ipN++ % 250) + 1}`, 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) Firefox/140.0', ...headers };
        if (who) h.cookie = `ov_token=${who.jwt}`;
        if (body instanceof URLSearchParams) h['content-type'] = 'application/x-www-form-urlencoded';
        const res = await fetch(t.base + path, { method, headers: h, body: body instanceof URLSearchParams ? body.toString() : body, redirect: 'manual' });
        const buf = Buffer.from(await res.arrayBuffer());
        return { status: res.status, headers: res.headers, buf, text: buf.toString('utf8'), json() { return JSON.parse(this.text); } };
    }
    let n = 0;
    async function burnShot(extra = {}) {
        const f = new FormData();
        f.append('keep_both', '1');
        f.append('title', `burning look ${++n}`);
        f.append('burn_after_read', '1');
        for (const [k, v] of Object.entries(extra)) f.append(k, v);
        f.append('screenshot', new Blob([PNG], { type: 'image/png' }), 'shot.png');
        const r = await send('/api/pastes/screenshot', { who: alex, method: 'POST', body: f });
        assert.strictEqual(r.status, 201, r.text);
        return r.json().paste;
    }
    async function burnText(content, extra = {}) {
        const r = await send('/api/pastes', { who: alex, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: `burning text ${++n}`, content, burn_after_read: true, ...extra }) });
        assert.strictEqual(r.status, 201, r.text);
        return r.json().paste;
    }
    const pageOf = (p) => `/p/${encodeURIComponent(p.canonical_slug)}`;
    const picOf = (html) => {
        const m = html.match(/<figure class="shot[^"]*">[\s\S]*?<img src="([^"]+)"/);
        assert.ok(m, 'the page shows the picture');
        return m[1].replace(/&amp;/g, '&');
    };
    const row = async (p) => await t.db.prepare('SELECT views, deleted_at FROM pastes WHERE slug = ?').get(p.slug);
    const unspent = async (p, what) => {
        const r = await row(p);
        assert.ok(r && !r.deleted_at && Number(r.views) === 0, `${what}: the read is still there (${JSON.stringify(r)})`);
    };
    // The person it is for still gets it: the page and its picture, then the next one finds it read.
    async function firstReaderGetsIt(p, between = async () => {}) {
        const page = await send(pageOf(p), { who: sam });
        assert.strictEqual(page.status, 200, page.text.slice(0, 200));
        await between();
        if (p.type === 'screenshot') {
            const pic = await send(picOf(page.text), { who: sam });
            assert.strictEqual(pic.status, 200);
            assert.ok(pic.buf.equals(PNG));
        }
        assert.strictEqual((await send(pageOf(p), { who: kim })).status, 410, 'a second reader: already read');
    }

    await check('GET /api/pastes/:slug for a link preview, a crawler or a HEAD request spends nothing and shows nothing', async () => {
        for (const p of [await burnShot(), await burnText('API-LOOK-SECRET')]) {
            for (const ua of BOTS) {
                const r = await send(`/api/pastes/${p.slug}`, { headers: { 'user-agent': ua } });
                assert.strictEqual(r.status, 409, `${ua}: ${r.status} ${r.text.slice(0, 120)}`);
                assert.strictEqual(r.json().code, 'paste.burns_after_reading');
                assert.ok(!r.text.includes('API-LOOK-SECRET') && !r.text.includes('/screenshot') && !r.text.includes(p.title), `${ua}: nothing of the paste`);
                assert.strictEqual((await send(`/api/pastes/${p.slug}?no_view=1`, { who: kim, headers: { 'user-agent': ua } })).status, 409, `${ua} signed in, no_view`);
            }
            assert.strictEqual((await send(`/api/pastes/${p.slug}`, { method: 'HEAD' })).status, 409, 'HEAD');
            const own = await send(`/api/pastes/${p.slug}`, { who: alex, headers: { 'user-agent': BOTS[0] } });
            assert.strictEqual(own.status, 200, 'the owner\'s own preview counts nothing and is answered');
            await unspent(p, p.type);
            // Once read, a preview is told so, and its picture stays held for the first reader.
            await firstReaderGetsIt(p, async () => {
                for (const ask of [{ headers: { 'user-agent': BOTS[1] } }, { who: kim, headers: { 'user-agent': BOTS[2] } }]) {
                    assert.strictEqual((await send(`/api/pastes/${p.slug}`, ask)).status, 410, `${p.type}: a preview after the read`);
                }
            });
        }
    });

    await check('a person through the API is still the read', async () => {
        const p = await burnText('API-READ-ONCE');
        const r = await send(`/api/pastes/${p.slug}`, { who: sam });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.json().paste.content, 'API-READ-ONCE');
        assert.strictEqual((await send(`/api/pastes/${p.slug}`, { who: kim })).status, 410);
    });

    await check('a preview of a private burn paste learns no more through the API than a person: not found', async () => {
        const p = await burnShot({ visibility: 'private' });
        for (const ask of [{ headers: { 'user-agent': BOTS[0] } }, { method: 'HEAD' }, { who: kim, headers: { 'user-agent': BOTS[1] } }]) {
            assert.strictEqual((await send(`/api/pastes/${p.slug}`, ask)).status, 404, JSON.stringify(ask));
        }
    });

    await check('the comment form, its delete and its undo never spend the read: a burn paste takes no comments', async () => {
        const p = await burnShot();
        const form = await send(`${pageOf(p)}/comments`, { who: sam, method: 'POST', body: new URLSearchParams({ message: 'first!' }) });
        assert.strictEqual(form.status, 409, `${form.status} ${form.text.slice(0, 200)}`);
        assert.match(form.text, /takes no comments/);
        assert.ok(!form.text.includes('/screenshot'), 'and shows nothing of it');
        const signedOut = await send(`${pageOf(p)}/comments`, { method: 'POST', body: new URLSearchParams({ message: 'hi' }) });
        assert.strictEqual(signedOut.status, 409, `signed out: ${signedOut.status}`);
        for (const action of ['delete', 'restore']) {
            const r = await send(`${pageOf(p)}/comments/${action}`, { who: sam, method: 'POST', body: new URLSearchParams({ comment_id: '1' }) });
            assert.strictEqual(r.status, 409, `${action}: ${r.status}`);
        }
        const n2 = await t.db.prepare("SELECT COUNT(*) AS n FROM comment_threads WHERE ref_service = 'community' AND ref_type = 'paste' AND ref_id = ?").get(p.slug);
        assert.strictEqual(Number(n2.n), 0, 'no thread was opened on it');
        await unspent(p, 'the comment form');
        await firstReaderGetsIt(p);
        const late = await send(`${pageOf(p)}/comments`, { who: sam, method: 'POST', body: new URLSearchParams({ message: 'late' }) });
        assert.strictEqual(late.status, 410, `after it burned: ${late.status}`);
    });

    await check('/new?fork= of somebody else\'s burn paste is the plain form and spends nothing; its owner\'s fork is filled in', async () => {
        const text = await burnText('FORK-LOOK-SECRET');
        const shot = await burnShot();
        for (const p of [text, shot]) {
            const r = await send(`/new?fork=${encodeURIComponent(p.slug)}`, { who: sam });
            assert.strictEqual(r.status, 200);
            assert.ok(!r.text.includes('FORK-LOOK-SECRET') && !r.text.includes(`Fork of ${p.title}`), 'nothing of the paste');
            assert.strictEqual((await send(`/new?fork=${encodeURIComponent(p.slug)}`, { headers: { 'user-agent': BOTS[3] } })).status, 200);
            await unspent(p, `/new?fork= of a ${p.type}`);
        }
        const own = await send(`/new?fork=${encodeURIComponent(text.slug)}`, { who: alex });
        assert.ok(own.text.includes('FORK-LOOK-SECRET'), 'the owner forks their own');
        await unspent(text, 'the owner\'s fork form');
        for (const p of [text, shot]) await firstReaderGetsIt(p);
    });

    await check('a HEAD of a burn paste\'s raw text spends nothing; the read is still there', async () => {
        const p = await burnText('RAW-LOOK-SECRET');
        assert.strictEqual((await send(`${pageOf(p)}/raw`, { method: 'HEAD' })).status, 404);
        await unspent(p, 'HEAD /raw');
        const raw = await send(`${pageOf(p)}/raw`, { who: sam });
        assert.strictEqual(raw.status, 200);
        assert.strictEqual(raw.text, 'RAW-LOOK-SECRET');
        assert.strictEqual((await send(`${pageOf(p)}/raw`, { who: kim })).status, 410);
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
