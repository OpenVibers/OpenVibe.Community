'use strict';
/**
 * Community's request analytics wiring (openvibe-sdk analytics.forService; the SDK's own test covers the collector):
 * configured, the real app counts its requests labelled with the prefixes its routers are mounted at, under its own
 * service token scoped network.analytics.ingest, and server/index.js stops it last; a restore drill
 * (COMMUNITY_DRILL=1) mounts nothing.
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const batches = [];
    const ingest = await new Promise((resolve) => {
        const s = http.createServer((req, res) => {
            let raw = '';
            req.on('data', (c) => { raw += c; });
            req.on('end', () => { batches.push({ auth: req.headers.authorization, body: JSON.parse(raw) }); res.writeHead(202).end(); });
        });
        s.listen(0, '127.0.0.1', () => resolve(s));
    });
    const env = {
        ANALYTICS_INGEST_URL: `http://127.0.0.1:${ingest.address().port}/api/v1/analytics/ingest`,
        ANALYTICS_VISITOR_KEY: Buffer.alloc(32, 7).toString('base64url'), COMMUNITY_DRILL: '',
    };

    await check('configured: requests are counted with their mount prefixes, hashed visitors and the ingest token', async () => {
        const t = await boot({ env });
        try {
            const traffic = t.app.locals.traffic;
            assert.strictEqual(typeof traffic, 'function', 'the collector is mounted');
            const as = (ip) => ({ headers: { 'x-forwarded-for': ip } });
            await t.get('/api/v1/comments/threads/thr_nope', as('203.0.113.7'));
            await t.get('/api/v1/profiles/usr_nope/statuses', as('203.0.113.9'));
            await t.get('/api/v1/spaces/nope/threads', as('203.0.113.7'));
            await t.get('/p/no-such-paste', as('203.0.113.9'));
            await traffic.stop();
            const events = batches.flatMap((b) => b.body.events);
            const routes = events.map((e) => e.route).sort();
            assert.deepStrictEqual(routes, ['/api/v1/comments/threads/:id', '/api/v1/profiles/:subject/statuses', '/api/v1/spaces/:space/threads', '/p/:slug'], JSON.stringify(routes));
            assert.ok(events.every((e) => e.site === 'openvibe.community' && e.account === null && /^[0-9a-f]{64}$/.test(e.visitor)), JSON.stringify(events));
            assert.strictEqual(new Set(events.map((e) => e.visitor)).size, 2, 'two proxied addresses, two visitors');
            assert.ok(!JSON.stringify(batches).includes('203.0.113'), 'no raw address is sent');
            const [, payload] = batches[0].auth.split(' ')[1].split('.');
            const claims = JSON.parse(Buffer.from(payload, 'base64url'));
            assert.deepStrictEqual([claims.sub, claims.cap], ['svc:community', ['network.analytics.ingest']]);
        } finally { await t.close(); }
    });

    await check('a restore drill (COMMUNITY_DRILL=1) mounts nothing', async () => {
        const t = await boot({ env: { ...env, COMMUNITY_DRILL: '1' } });
        try { assert.strictEqual(t.app.locals.traffic, null); } finally { await t.close(); }
    });

    await check('server/index.js stops the analytics last, after the database closes', () => {
        const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
        assert.match(src, /const traffic = app\.locals\.traffic;/);
        assert.match(src, /closeDb\(\);\n\s*\},\n\s*\(\) => traffic\?\.stop\(\),\n\s*\],\n\s*\}\);/, 'the last close step is () => traffic?.stop()');
    });

    ingest.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
