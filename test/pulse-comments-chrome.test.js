'use strict';
/**
 * /pulse in Chrome at 390 and 1280: the comments under a card open in place (openvibe-shared ov-home.js, frameBase
 * '/api/v1', server/feed/frame.js). Signed out, the sheet opens and reads the thread; signed in, it reads one, sends a
 * reply and the card's heart likes the item. The page never leaves /pulse and no request to this server answers 4xx.
 * Before the pass-on, POST /api/v1/comments/resolve answered 404 and the button left for the item's own page.
 *
 * Network is a stand-in here (the feed proxy's fetch): its feed answers one card, and its frame passes comments on to
 * this server's own comment API with the caller's token, as Network's server/frame/service.js does.
 */
const assert = require('node:assert/strict');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { boot } = require('./helpers/app');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('pulse-comments-chrome: skipped (no Chrome)'); process.exit(0); }

const CARD = {
    id: 'f:blog:post:hello-pulse', kind: 'post', url: 'https://openvibe.blog/posts/hello-pulse', title: 'Hello from the blog',
    text: 'A post to talk about.', at: new Date().toISOString(), site: 'blog', site_name: 'Blog',
    actor: { name: 'Sam', avatar: null }, media: null, counts: { comments: 1, likes: 0 },
};

(async () => {
    let t = null;
    const frameCalls = [];
    const send = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
    const network = async (url, opts = {}) => {
        const u = new URL(String(url));
        if (u.pathname === '/api/v1/feed' || u.pathname === '/api/v1/feed/search') return send(200, { items: [CARD], next_cursor: null });
        if (u.pathname === '/api/v1/feed/examples') return send(200, { examples: [] });
        if (u.pathname === '/api/v1/feed/wall') return send(200, { items: [], next_cursor: null });
        if (u.pathname === '/api/frame/comments/resolve') {
            frameCalls.push({ path: u.pathname, auth: (opts.headers || {}).Authorization || null, xff: (opts.headers || {})['X-Forwarded-For'] || null });
            const ref = JSON.parse(Buffer.from(opts.body).toString('utf8')).ref;
            const auth = (opts.headers || {}).Authorization;
            return fetch(`${t.base}/api/v1/comments/threads/resolve`, { method: 'POST', body: JSON.stringify({ ref }),
                headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...(auth ? { Authorization: auth } : {}) } });
        }
        return send(404, { error: 'not found' });
    };
    t = await boot({ appOpts: { feedFetch: network, startRelay: false, startSharingWorker: false, commentLimits: { comments: { cooldownSec: 0, perMinute: 1000 } } } });
    const net = t.network;
    const sam = net.addUser({ network_user_id: 9, username: 'sam', display_name: 'Sam' });
    const alex = net.addUser({ network_user_id: 7, username: 'alex', display_name: 'Alex' });
    const samJwt = net.sign({ id: 9, subject_id: sam.subject_id, username: 'sam', display_name: 'Sam', role: 'user' });
    const alexJwt = net.sign({ id: 7, subject_id: alex.subject_id, username: 'alex', display_name: 'Alex', role: 'user' });
    const api = async (path, { method = 'GET', token, json } = {}) => {
        const r = await t.get(path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(json ? { 'content-type': 'application/json' } : {}) }, body: json ? JSON.stringify(json) : undefined });
        return { status: r.status, body: r.text ? JSON.parse(r.text) : null };
    };
    // Sam's comment is already there to read.
    const opened = await api('/api/v1/comments/threads/resolve', { method: 'POST', token: samJwt, json: { ref: { service: 'blog', type: 'post', id: 'hello-pulse' } } });
    assert.ok([200, 201].includes(opened.status), JSON.stringify(opened));
    const threadId = opened.body.thread.id;
    assert.equal((await api(`/api/v1/comments/threads/${threadId}/comments`, { method: 'POST', token: samJwt, json: { message: 'First thoughts from Sam' } })).status, 201);

    let browser;
    try {
        browser = await h.launch({});
        const runs = [{ width: 390, height: 844, scheme: 'dark' }, { width: 1280, height: 900, scheme: 'light' }];
        for (const { width, height, scheme } of runs) {
            for (const signedIn of [false, true]) {
                const label = `${width} ${scheme} ${signedIn ? 'signed in' : 'signed out'}`;
                const theme = BUILTIN_THEMES.find((x) => x.id === (scheme === 'light' ? 'paper' : 'vibe'));
                const look = `localStorage.setItem('ov_theme',${JSON.stringify(JSON.stringify({ id: theme.id, variables: theme.variables }))});localStorage.setItem('ov_display',JSON.stringify({scheme:'manual',seasonal:'off',motion:'off'}));`;
                const context = await browser.newContext();
                // Nothing leaves for another site (the item's own page, Network, the navbar's neighbours).
                const page = await h.openPage(browser, context, { width, height, block: ['https://*', 'http://localhost*'] });
                const answers = [], documents = [];
                page.on('Network.responseReceived', (p) => { if (p.response.url.startsWith(t.base)) answers.push({ url: p.response.url.slice(t.base.length), status: p.response.status }); });
                page.on('Network.requestWillBeSent', (p) => { if (p.type === 'Document') documents.push(p.request.url); });
                await page.send('Page.addScriptToEvaluateOnNewDocument', { source: look });
                if (signedIn) await page.send('Network.setCookie', { name: 'ov_token', value: alexJwt, url: t.base, path: '/' });
                await page.goto(`${t.base}/pulse`, { maxMs: 10000 });
                const reply = '#ov-pulse-feed .ovfd-reply';
                await h.eventually(async () => assert.ok(await page.evaluate(`!!document.querySelector(${JSON.stringify(reply)})`), 'the card has its comment button'), { timeout: 10000 });
                if (signedIn) {
                    // The feed knows the person before it draws (pulse.js asks /auth/me): the box takes a reply.
                    await h.eventually(async () => assert.ok(answers.some((a) => a.url === '/auth/me' && a.status === 200), 'signed in'), { timeout: 5000 });
                }
                await page.evaluate(`document.querySelector(${JSON.stringify(reply)}).click()`);
                await h.eventually(async () => assert.match(await page.evaluate(`(document.querySelector('.ovfd-sheet-list') || {}).textContent || ''`), /First thoughts from Sam/), { timeout: 8000 });
                const sheet = await page.evaluate(`(() => { const s = document.querySelector('.ovfd-sheet'), r = s.getBoundingClientRect(), box = s.querySelector('textarea');
                    return { left: r.left, right: r.right, shown: r.width > 0 && r.height > 0, disabled: box.disabled, placeholder: box.placeholder,
                        noSideways: document.documentElement.scrollWidth <= innerWidth + 1, path: location.pathname }; })()`);
                assert.ok(sheet.shown && sheet.left >= -1 && sheet.right <= width + 1, `${label}: the sheet opens on the page, inside it`);
                assert.ok(sheet.noSideways, `${label}: no sideways scroll`);
                assert.equal(sheet.path, '/pulse', `${label}: still on Pulse`);
                assert.equal(sheet.disabled, !signedIn, `${label}: ${signedIn ? 'the box takes a reply' : 'signed out reads only'}`);
                if (!signedIn) assert.equal(sheet.placeholder, 'Sign in to reply');

                if (signedIn) {
                    const words = `Alex says hello at ${width}`;
                    await page.evaluate(`(() => { const box = document.querySelector('.ovfd-sheet textarea'); box.value = ${JSON.stringify(words)};
                        box.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('.ovfd-sheet-send').click(); })()`);
                    await h.eventually(async () => {
                        const read = await api(`/api/v1/comments/threads/${threadId}?sort=old&limit=50`);
                        assert.ok(read.body.comments.some((c) => c.message === words), `${label}: the reply is in the thread`);
                    }, { timeout: 8000 });
                    await h.eventually(async () => assert.match(await page.evaluate(`document.querySelector('.ovfd-sheet-list').textContent`), new RegExp(words)), { timeout: 5000 });
                    // Close the sheet, then like the item with the card's heart.
                    await page.evaluate(`document.querySelector('.ovfd-sheet-h button[aria-label="Close"]').click()`);
                    const before = await page.evaluate(`document.querySelector('#ov-pulse-feed .ovfd-like').getAttribute('aria-pressed')`);
                    await page.evaluate(`document.querySelector('#ov-pulse-feed .ovfd-like').click()`);
                    const want = before === 'true' ? 0 : 1;
                    await h.eventually(async () => {
                        const votes = await api(`/api/v1/comments/threads/${threadId}/section-reactions`, { token: alexJwt });
                        assert.equal(Number(((votes.body.sections || {}).item || {}).mine || 0), want, `${label}: the heart reached the thread`);
                    }, { timeout: 8000 });
                    await h.eventually(async () => assert.equal(await page.evaluate(`document.querySelector('#ov-pulse-feed .ovfd-like').getAttribute('aria-pressed')`), want ? 'true' : 'false'), { timeout: 5000 });
                }
                await page.settle({ quietMs: 400, maxMs: 5000 });
                assert.equal(await page.evaluate('location.pathname'), '/pulse', `${label}: nothing left the page`);
                assert.deepEqual(documents.map((u) => u.slice(t.base.length)), ['/pulse'], `${label}: one page load, no navigation`);
                const refused = answers.filter((a) => a.status >= 400);
                assert.deepEqual(refused, [], `${label}: no request here answers an error`);
                assert.ok(answers.some((a) => a.url === '/api/v1/comments/resolve' && a.status < 300), `${label}: the thread opened here`);
                await page.close(); await context.dispose();
            }
        }
        // Network's frame was asked with the person's own token (none signed out) and their address, never a cookie.
        assert.ok(frameCalls.some((c) => c.auth === null), 'signed out: no token goes to Network');
        assert.ok(frameCalls.some((c) => c.auth === `Bearer ${alexJwt}`), 'signed in: the person\'s own token goes to Network');
        assert.ok(frameCalls.every((c) => c.xff), 'the person\'s address goes along');
        console.log('pulse-comments-chrome: the comments under a Pulse card open in place, at 390 and 1280, signed out and in: passed');
    } finally {
        if (browser) await browser.close().catch(() => {});
        await t.close();
    }
})().catch((err) => { console.error(err); process.exit(1); });
