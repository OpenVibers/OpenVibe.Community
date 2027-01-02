'use strict';
/**
 * server/feed/frame.js: the shared feed's card actions that Community did not answer (frameBase '/api/v1' on Pulse
 * and the front page) go on to Network's frame, which keeps the rules. The person's own Bearer token goes along,
 * never a cookie, and is never logged. Their address goes as X-Forwarded-For. Network's status and body come back
 * unchanged. Routes Community already had stay its own. test/pulse-comments-chrome.test.js drives it in Chrome.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const asked = [];
    let answer = null;
    const network = async (url, opts = {}) => {
        const u = new URL(String(url));
        if (u.pathname.startsWith('/api/v1/feed')) return new Response('{"items":[],"next_cursor":null}', { status: 200, headers: { 'Content-Type': 'application/json' } });
        asked.push({ path: u.pathname, search: u.search, method: opts.method, headers: opts.headers || {}, body: opts.body ? Buffer.from(opts.body).toString('utf8') : null, redirect: opts.redirect, timeoutMs: opts.signal ? opts.signal.__passTimeoutMs : undefined });
        if (answer) return answer(u);
        return new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    const t = await boot({ appOpts: { feedFetch: network, startRelay: false, startSharingWorker: false } });
    const token = 'person-token-abcdef123456';
    const logged = [];
    const keep = {};
    for (const k of ['log', 'info', 'warn', 'error']) { keep[k] = console[k]; console[k] = (...a) => { logged.push(a.map(String).join(' ')); keep[k](...a); }; }
    const last = () => asked[asked.length - 1];

    await check('POST /api/v1/comments/resolve is Network\'s frame resolve: the body, the token, the address', async () => {
        const body = JSON.stringify({ ref: { service: 'news', type: 'story', id: 'abc' } });
        const r = await t.get('/api/v1/comments/resolve', { method: 'POST', body, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-forwarded-for': '203.0.113.7' } });
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual([last().path, last().method, last().body, last().redirect], ['/api/frame/comments/resolve', 'POST', body, 'error']);
        assert.strictEqual(last().headers.Authorization, `Bearer ${token}`);
        assert.strictEqual(last().headers['Content-Type'], 'application/json');
        assert.strictEqual(last().headers['X-Forwarded-For'], '203.0.113.7');
        assert.strictEqual(r.headers.get('cache-control'), 'private, no-store');
    });

    await check('a cookie is never turned into a token, nor sent on', async () => {
        const r = await t.get('/api/v1/comments/resolve', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' }, cookies: [`ov_token=${token}`] });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(last().headers.Authorization, undefined);
        assert.ok(!Object.keys(last().headers).some((k) => k.toLowerCase() === 'cookie'));
    });

    await check('Network\'s refusal comes back as it is (status, code)', async () => {
        answer = () => new Response('{"error":"ref must be { service, type, id }","code":"comments.ref_invalid"}', { status: 400 });
        const r = await t.get('/api/v1/comments/resolve', { method: 'POST', body: '{"ref":{}}', headers: { 'content-type': 'application/json' } });
        assert.strictEqual(r.status, 400);
        assert.strictEqual(r.json().code, 'comments.ref_invalid');
        answer = () => new Response('{"error":"sign in to post"}', { status: 401 });
        const s = await t.get('/api/v1/status', { method: 'POST', body: '{"text":"hi"}', headers: { 'content-type': 'application/json' } });
        assert.deepStrictEqual([s.status, s.json(), last().path], [401, { error: 'sign in to post' }, '/api/frame/status']);
        answer = null;
    });

    await check('the wall, Actor and a picture go to their frame addresses; a GET keeps its query', async () => {
        await t.get('/api/v1/wall?limit=20&for=me&after=c1', { headers: { authorization: `Bearer ${token}` } });
        assert.deepStrictEqual([last().path, last().search, last().method], ['/api/frame/wall', '?limit=20&for=me&cursor=c1', 'GET']);
        await t.get('/api/v1/actor', { headers: { authorization: `Bearer ${token}` } });
        assert.deepStrictEqual([last().path, last().headers.Authorization], ['/api/frame/actor', `Bearer ${token}`]);
        const form = '--b\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\nContent-Type: image/png\r\n\r\nPNG\r\n--b--\r\n';
        await t.get('/api/v1/attachments', { method: 'POST', body: form, headers: { 'content-type': 'multipart/form-data; boundary=b', authorization: `Bearer ${token}` } });
        assert.deepStrictEqual([last().path, last().headers['Content-Type'], last().body], ['/api/frame/attachments', 'multipart/form-data; boundary=b', form]);
    });

    await check('wall "Show more" reaches the next page, not page one again: the client\'s after arrives at Network as cursor', async () => {
        const sent = () => new URLSearchParams(last().search);
        await t.get('/api/v1/wall?limit=20&for=me&after=c1', { headers: { authorization: `Bearer ${token}` } });
        assert.deepStrictEqual([last().path, sent().get('cursor'), sent().has('after'), sent().get('limit'), sent().get('for')], ['/api/frame/wall', 'c1', false, '20', 'me']);
        // An explicit cursor already on the address wins over after, as in server/feed/proxy.js.
        await t.get('/api/v1/wall?after=old&cursor=new', { headers: { authorization: `Bearer ${token}` } });
        assert.deepStrictEqual([sent().get('cursor'), sent().has('after')], ['new', false]);
        await t.get('/api/v1/wall?cursor=&after=c2', { headers: { authorization: `Bearer ${token}` } });
        assert.strictEqual(sent().get('cursor'), 'c2');
        // A cursor value survives the rename exactly, special characters included.
        await t.get(`/api/v1/wall?after=${encodeURIComponent('a/b= c')}`, { headers: { authorization: `Bearer ${token}` } });
        assert.strictEqual(sent().get('cursor'), 'a/b= c');
        // No paging value: nothing is invented, and a non-wall GET keeps its query untouched.
        await t.get('/api/v1/wall?limit=20&for=me', { headers: { authorization: `Bearer ${token}` } });
        assert.deepStrictEqual([sent().has('cursor'), sent().has('after')], [false, false]);
        await t.get('/api/v1/actor?after=c1', { headers: { authorization: `Bearer ${token}` } });
        assert.deepStrictEqual([last().search, sent().get('after')], ['?after=c1', 'c1']);
    });

    await check('a body over Network\'s limit is refused here; Network down answers 502', async () => {
        const n = asked.length;
        const big = await t.get('/api/v1/comments/resolve', { method: 'POST', body: JSON.stringify({ ref: { id: 'x'.repeat(5000) } }), headers: { 'content-type': 'application/json' } });
        assert.deepStrictEqual([big.status, big.json().code, asked.length], [413, 'frame.too_large', n]);
        answer = () => { throw new Error('connect ECONNREFUSED'); };
        const down = await t.get('/api/v1/comments/resolve', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
        assert.deepStrictEqual([down.status, down.json().code], [502, 'frame.unavailable']);
        answer = null;
    });

    await check('pass-on timeouts do not exceed Network\'s 20s/8s limits, so a retry after a 502 cannot duplicate a landed post or staged picture', async () => {
        const real = AbortSignal.timeout;
        AbortSignal.timeout = (ms) => { const c = new AbortController(); c.signal.__passTimeoutMs = ms; return c.signal; };
        try {
            await t.get('/api/v1/status', { method: 'POST', body: '{"text":"hi"}', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` } });
            assert.deepStrictEqual([last().path, last().timeoutMs], ['/api/frame/status', 8000]);
            const form = '--b\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\nContent-Type: image/png\r\n\r\nPNG\r\n--b--\r\n';
            await t.get('/api/v1/attachments', { method: 'POST', body: form, headers: { 'content-type': 'multipart/form-data; boundary=b', authorization: `Bearer ${token}` } });
            assert.deepStrictEqual([last().path, last().timeoutMs], ['/api/frame/attachments', 20000]);
            await t.get('/api/v1/wall', { headers: { authorization: `Bearer ${token}` } });
            assert.deepStrictEqual([last().path, last().timeoutMs], ['/api/frame/wall', 8000]);
        } finally { AbortSignal.timeout = real; }
    });

    await check('Community\'s own routes at the feed\'s addresses stay its own', async () => {
        const n = asked.length;
        const thread = await t.get('/api/v1/comments/threads/cth_AAAAAAAAAAAAAAAAAAAAAA');
        assert.notStrictEqual(thread.status, 200);
        await t.get('/api/v1/posts', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
        assert.strictEqual(asked.length, n, 'nothing else goes to Network');
    });

    await check('the token is never logged', () => {
        assert.ok(!logged.some((line) => line.includes(token)));
    });

    for (const k of Object.keys(keep)) console[k] = keep[k];
    await t.close();
    done();
})().catch((err) => { console.error(err); process.exit(1); });
