'use strict';
/**
 * Pulse reads Network's one feed (feed.item@1): GET /api/v1/feed and /api/v1/pulse are the proxy, the
 * same ids as the menu; GET /api/v1/activity is Community's own public rows for Network's collector;
 * /feed renders those cards, and /pulse mounts the shared feed (test/pulse.test.js). No Pulse store is read
 * or written.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

const ITEM = {
    id: 'f:community:thread:1', kind: 'post', url: 'https://openvibe.community/forum/status/hello',
    title: 'Hello from the one feed', text: 'one line', at: new Date().toISOString(), site: 'community', site_name: 'Community',
    actor: { name: 'Alex', avatar: null }, subject: 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W', media: null, counts: { likes: 2 },
};

(async () => {
    const asked = [];
    let failWith = null;
    const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, async text() { return JSON.stringify(body); } });
    const feedFetch = async (url, opts = {}) => {
        const u = new URL(String(url));
        asked.push({ path: u.pathname, query: u.searchParams, auth: opts.headers && opts.headers.Authorization, xff: opts.headers && opts.headers['X-Forwarded-For'] });
        if (failWith) {
            if (failWith instanceof Error) throw failWith;
            return failWith(u);
        }
        const body = u.pathname === '/api/v1/feed/examples' ? { examples: [{ text: 'new photos', reason: 'kind' }] }
            : u.pathname === '/api/v1/feed/wall' ? { items: [{ ...ITEM, source: { service: 'community', type: 'thread', id: '1' }, origin: 'user', occurred_at: ITEM.at }], next_cursor: null }
                : { items: [ITEM], next_cursor: 'next' };
        return reply(200, body);
    };
    const t = await boot({ authority: 'community', appOpts: { feedFetch, startRelay: false, startSharingWorker: false } });

    await check('GET /api/v1/feed is Network\'s feed, filters and the person\'s token passed through', async () => {
        const r = await t.get('/api/v1/feed?kind=clip&limit=20', { headers: { authorization: 'Bearer user-token-123456' } });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.json().items[0].id, ITEM.id);
        const last = asked[asked.length - 1];
        assert.deepStrictEqual([last.path, last.query.get('kind'), last.query.get('limit')], ['/api/v1/feed', 'clip', '20']);
        assert.strictEqual(last.auth, 'Bearer user-token-123456');
        assert.strictEqual(r.headers.get('cache-control'), 'private, no-store');
        const anon = await t.get('/api/v1/feed');
        assert.strictEqual(anon.headers.get('cache-control'), 'public, max-age=30');
    });

    await check('the menu feed forwards the signed-out visitor address to Network, so Network counts them and not this server', async () => {
        const r = await t.get('/api/v1/feed?limit=21', { headers: { 'x-forwarded-for': '203.0.113.7' } });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(asked[asked.length - 1].xff, '203.0.113.7');
    });

    await check('GET /api/v1/feed/search passes the search chip and scope to Network', async () => {
        const r = await t.get('/api/v1/feed/search?q=night&kind=clip&site=live&kinds=post,clip&sites=community,live&following=1', { headers: { authorization: 'Bearer user-token-123456' } });
        assert.strictEqual(r.status, 200, r.text);
        const last = asked[asked.length - 1];
        assert.strictEqual(last.path, '/api/v1/feed/search');
        assert.deepStrictEqual(Object.fromEntries(last.query), { q: 'night', kind: 'clip', site: 'live', kinds: 'post,clip', sites: 'community,live', following: '1' });
        assert.strictEqual(last.auth, 'Bearer user-token-123456');
        assert.strictEqual(r.headers.get('cache-control'), 'private, no-store');
        const anon = await t.get('/api/v1/feed/search?q=night');
        assert.strictEqual(anon.headers.get('cache-control'), 'public, max-age=30');
        assert.deepStrictEqual(Object.fromEntries(asked[asked.length - 1].query), { q: 'night' }, 'a bare search sends only q');
        // The page's session cookie carries the person's token to Network too, so a shared cache must key on it as
        // Network does (Vary: Authorization, Cookie) and never keep the cookie-signed answer.
        assert.match(anon.headers.get('vary') || '', /\bCookie\b/);
        const cookied = await t.get('/api/v1/feed/search?q=night', { headers: { cookie: 'ov_token=cookie-token-123456' } });
        assert.strictEqual(asked[asked.length - 1].auth, 'Bearer cookie-token-123456');
        assert.strictEqual(cookied.headers.get('cache-control'), 'private, no-store');
        assert.match(cookied.headers.get('vary') || '', /\bAuthorization\b.*\bCookie\b/);
    });

    await check('GET /api/v1/feed/wall and the old /api/v1/pulse return the same rows and ids', async () => {
        const wall = await t.get('/api/v1/feed/wall?limit=5');
        const pulse = await t.get('/api/v1/pulse?limit=5&after=cursor-1');
        assert.strictEqual(wall.json().items[0].id, pulse.json().items[0].id);
        const last = asked[asked.length - 1];
        assert.deepStrictEqual([last.path, last.query.get('cursor')], ['/api/v1/feed/wall', 'cursor-1']);
    });

    await check('GET /api/v1/feed/search preserves scope shape and sign-in, outage and empty outcomes', async () => {
        // Absent, explicit empty and repeated/invalid values are distinct and forwarded untouched.
        asked.length = 0;
        const emptyScope = await t.get('/api/v1/feed/search?q=night&kind=&site=&kinds=&sites=&following=');
        assert.strictEqual(emptyScope.status, 200, emptyScope.text);
        const emptyAsked = asked[asked.length - 1];
        assert.deepStrictEqual(Object.fromEntries(emptyAsked.query), { q: 'night', kind: '', site: '', kinds: '', sites: '', following: '' });
        assert.strictEqual(emptyScope.headers.get('cache-control'), 'private, no-store', 'an explicit Following selector is never shared-cached');

        asked.length = 0;
        const repeated = await t.get('/api/v1/feed/search?q=night&kind=clip&kind=post&kinds=video,nope&sites=Not.A.Site&kind2=x');
        assert.strictEqual(repeated.status, 200, repeated.text);
        const repeatedAsked = asked[asked.length - 1];
        assert.deepStrictEqual(repeatedAsked.query.getAll('kind'), ['clip', 'post'], 'repeated singular values stay repeated');
        assert.strictEqual(repeatedAsked.query.get('kinds'), 'video,nope', 'invalid scope reaches Network for its validation');
        assert.strictEqual(repeatedAsked.query.get('sites'), 'Not.A.Site');
        assert.strictEqual(repeatedAsked.query.has('kind2'), false, 'unknown parameters are not forwarded');

        asked.length = 0;
        await t.get('/api/v1/feed/search?q=bare');
        assert.deepStrictEqual(Object.fromEntries(asked[asked.length - 1].query), { q: 'bare' }, 'absent scope stays absent');

        // Sign-in is preserved as 401 with Network's problem, never collapsed into an empty 200 or cached.
        failWith = () => reply(401, { type: 'https://openvibe.network/problems/feed.sign_in_required', title: 'Unauthorized', status: 401, code: 'feed.sign_in_required', detail: 'Sign in to see the people you follow' });
        asked.length = 0;
        const signIn = await t.get('/api/v1/feed/search?q=night&following=1');
        assert.strictEqual(signIn.status, 401);
        assert.strictEqual(signIn.json().code, 'feed.sign_in_required');
        assert.strictEqual(signIn.headers.get('cache-control'), 'private, no-store');
        await t.get('/api/v1/feed/search?q=night&following=1');
        assert.strictEqual(asked.length, 2, 'a sign-in refusal is not cached');

        // A Network outage is distinguished from a genuine empty answer and never cached.
        failWith = new Error('Network is down');
        asked.length = 0;
        const down = await t.get('/api/v1/feed/search?q=outage');
        assert.strictEqual(down.status, 200);
        assert.deepStrictEqual(down.json(), { items: [], next_cursor: null, unavailable: true });
        assert.strictEqual(down.headers.get('cache-control'), 'no-store');
        await t.get('/api/v1/feed/search?q=outage');
        assert.strictEqual(asked.length, 2, 'an outage placeholder is not cached');

        // Network's missing-term problem is an outcome too: 400 with its code, never cached.
        failWith = () => reply(400, { type: 'https://openvibe.network/problems/feed.search_required', title: 'Bad request', status: 400, code: 'feed.search_required', detail: 'Enter a search term' });
        const noTerm = await t.get('/api/v1/feed/search?q=');
        assert.strictEqual(noTerm.status, 400);
        assert.strictEqual(noTerm.json().code, 'feed.search_required');
        assert.strictEqual(noTerm.headers.get('cache-control'), 'no-store');

        // A 4xx that is not one of Network's feed problems (a route Network does not answer, a proxy's refusal,
        // a body that is not JSON) is an outage: an empty page marked unavailable, never Network's 404 relayed.
        for (const [status, body] of [[404, { error: 'not found' }], [403, { error: 'forbidden' }], [429, { code: 'rate_limited' }], [404, 'Not Found']]) {
            failWith = () => ({ ok: false, status, async text() { return typeof body === 'string' ? body : JSON.stringify(body); } });
            asked.length = 0;
            for (const path of ['/api/v1/feed/search?q=gone', '/api/v1/feed?kind=clip', '/api/v1/feed/wall?limit=1', '/api/v1/pulse?limit=1']) {
                const r = await t.get(path);
                assert.strictEqual(r.status, 200, `${path} on a Network ${status}: ${r.text}`);
                assert.deepStrictEqual(r.json(), { items: [], next_cursor: null, unavailable: true }, `${path} on a Network ${status}`);
                assert.strictEqual(r.headers.get('cache-control'), 'no-store');
            }
            const ex = await t.get('/api/v1/feed/examples');
            assert.deepStrictEqual([ex.status, ex.json()], [200, { examples: [], unavailable: true }]);
            await t.get('/api/v1/feed/search?q=gone');
            assert.strictEqual(asked.filter((a) => a.path === '/api/v1/feed/search').length, 2, 'a non-problem 4xx is not cached');
        }

        // A genuine empty 200 stays a plain empty page and is cached for the public.
        failWith = () => reply(200, { items: [], next_cursor: null });
        asked.length = 0;
        const empty = await t.get('/api/v1/feed/search?q=genuine-empty');
        assert.strictEqual(empty.status, 200);
        assert.deepStrictEqual(empty.json(), { items: [], next_cursor: null });
        assert.strictEqual(empty.headers.get('cache-control'), 'public, max-age=30');
        await t.get('/api/v1/feed/search?q=genuine-empty');
        assert.strictEqual(asked.length, 1, 'a public genuine empty answer is cached');
        failWith = null;
    });

    // A page render is a visitor's request, so Network must count that visitor (X-Forwarded-For), not
    // this server — otherwise every signed-out reader shares one server limit and the feed comes back
    // empty `unavailable` at it. Placed after the outage checks above: these reads fill the public
    // cache the outage answers must not be served from.
    await check('signed-out page renders forward the visitor address to Network, so Network counts them and not this server', async () => {
        asked.length = 0;
        const home = await t.get('/', { headers: { 'x-forwarded-for': '203.0.113.11' } });
        assert.strictEqual(home.status, 200, home.text.slice(0, 200));
        assert.strictEqual((asked.filter((a) => a.path === '/api/v1/feed/wall').at(-1) || {}).xff, '203.0.113.11');

        asked.length = 0;
        const pulse = await t.get('/pulse', { headers: { 'x-forwarded-for': '203.0.113.12' } });
        assert.strictEqual(pulse.status, 200, pulse.text.slice(0, 200));
        assert.strictEqual((asked.filter((a) => a.path === '/api/v1/feed').at(-1) || {}).xff, '203.0.113.12');

        asked.length = 0;
        const feed = await t.get('/feed?q=visitor-address', { headers: { 'x-forwarded-for': '203.0.113.13' } });
        assert.strictEqual(feed.status, 200, feed.text.slice(0, 200));
        assert.strictEqual((asked.find((a) => a.path === '/api/v1/feed') || {}).xff, '203.0.113.13');
        assert.strictEqual((asked.find((a) => a.path === '/api/v1/feed/examples') || {}).xff, '203.0.113.13');
    });

    await check('the /feed page draws the feed cards and its examples', async () => {
        const r = await t.get('/feed?kind=post');
        assert.strictEqual(r.status, 200);
        assert.match(r.text, /Hello from the one feed/);
        assert.match(r.text, /new photos/);
    });

    await check('GET /api/v1/activity is Community\'s public rows only', async () => {
        const at = new Date().toISOString().replace('T', ' ').slice(0, 19);
        await t.db.prepare(`INSERT INTO pastes (slug, owner_subject, origin, type, title, content, visibility, created_at)
            VALUES (?, ?, 'user', 'paste', ?, ?, ?, ?)`).run('public-one', ITEM.subject, 'A public paste', 'hello', 'public', at);
        await t.db.prepare(`INSERT INTO pastes (slug, owner_subject, origin, type, title, content, visibility, created_at)
            VALUES (?, ?, 'user', 'paste', ?, ?, ?, ?)`).run('private-one', ITEM.subject, 'A private paste', 'secret', 'private', at);
        const space = await t.db.prepare("SELECT id FROM spaces WHERE slug = 'general'").get();
        await t.db.prepare(`INSERT INTO threads (space_id, slug, title, author_subject, origin, created_at)
            VALUES (?, 'one-feed', 'A thread about one feed', ?, 'user', ?)`).run(space.id, ITEM.subject, at);
        const r = await t.get('/api/v1/activity?limit=50');
        assert.strictEqual(r.status, 200, r.text);
        const items = r.json().items;
        assert.ok(items.some((i) => i.id === 'public-one' && i.url === 'https://openvibe.community/p/public-one'));
        assert.ok(items.some((i) => i.title === 'A thread about one feed' && i.url === 'https://openvibe.community/forum/general/one-feed'), 'a thread links to its own slug');
        assert.ok(!items.some((i) => i.id === 'private-one'), 'a private paste never leaves Community');
        assert.ok(items.every((i) => i.service === 'community' && i.at && i.url));
    });
    await t.close();
    done();
})().catch((err) => { console.error(err); process.exitCode = 1; });
