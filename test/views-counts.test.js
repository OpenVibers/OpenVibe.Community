'use strict';
// Community view numbers from OpenVibe.Media (views plan step 5, Task 21, 12-16): public counts are cached 60 s
// and override the shown view number when Media answers (falling back to Community's own); the creator's own items
// get real numbers with Community's service token, at most 12 refs and 4 calls in flight, never cached, never for
// anyone else's items.
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { createMediaViews } = require('../server/views/media-views');
const { pasteRef, threadRef, postRef } = require('../server/views/refs');

(async () => {
    const viewer = ids.newId('user'), other = ids.newId('user');
    const calls = { token: [], public: [], real: [], chat: [] };
    const viewsByKey = new Map(), peopleByKey = new Map();
    let realActive = 0, realMaxActive = 0;
    const fetchImpl = async (url, opts = {}) => {
        const u = new URL(String(url));
        if (u.href === 'https://network.test/oauth/token') {
            calls.token.push(String(opts.body || ''));
            return { ok: true, status: 200, json: async () => ({ access_token: 'svc_media_token', token_type: 'Bearer', expires_in: 3600 }) };
        }
        if (u.hostname === 'media.test' && u.pathname === '/api/v1/views' && (opts.method || 'GET') === 'POST') {
            calls.chat.push({ body: JSON.parse(String(opts.body || '{}')), auth: String((opts.headers || {}).Authorization || '') });
            return { ok: true, status: 200, json: async () => ({ results: [{ accepted: true, counted: true, engaged: true }] }) };
        }
        if (u.hostname === 'media.test' && u.pathname === '/api/v1/views/counts') {
            if (u.searchParams.get('real') === '1') {
                const key = `${u.searchParams.get('service')}:${u.searchParams.get('kind')}:${u.searchParams.get('id')}`;
                calls.real.push({ key, auth: String((opts.headers || {}).Authorization || '') });
                realActive++;
                if (realActive > realMaxActive) realMaxActive = realActive;
                await new Promise((r) => setTimeout(r, 12));
                realActive--;
                return {
                    ok: true, status: 200,
                    json: async () => ({ counts: { views: 10, real: { people: peopleByKey.get(key) ?? 5, watched: 4, engaged: 3, completed: 1, watch_seconds: 60, by_site: [{ site: 'community', views: 10 }] } } }),
                };
            }
            const refs = JSON.parse(u.searchParams.get('refs') || '[]');
            const keys = refs.map((r) => `${r.service}:${r.kind}:${r.id}`);
            calls.public.push(keys);
            const counts = {};
            for (const k of keys) if (viewsByKey.has(k)) counts[k] = { views: viewsByKey.get(k), peak_concurrent: null, real: { people: 999 } };
            return { ok: true, status: 200, json: async () => ({ counts }) };
        }
        return { ok: false, status: 404, json: async () => ({}) };
    };
    let clock = 1_800_000_000_000;
    const media = createMediaViews({
        config: { mediaInternalUrl: 'https://media.test', networkInternalUrl: 'https://network.test', oauth: { clientId: 'community', clientSecret: 'shh' } },
        fetchImpl, now: () => clock, ttlMs: 60_000,
    });

    // Public counts: Media views replace the shown number, missing refs keep Community's own; public answers never
    // leak a real object; cached 60 s per ref.
    viewsByKey.set('community:paste:p1', 111); viewsByKey.set('community:paste:p2', 222);
    const items = [
        { slug: 'p1', owner_subject: viewer, views: 5 },
        { slug: 'p2', owner_subject: other, views: 9 },
        { slug: 'p3', owner_subject: other, views: 7 },
    ];
    const d1 = await media.decorate(items, { refOf: pasteRef, ownerOf: (p) => p.owner_subject, viewerSubject: null });
    assert.deepStrictEqual(d1, { hasReal: false });
    assert.strictEqual(items[0].views, 111);
    assert.strictEqual(items[1].views, 222);
    assert.strictEqual(items[2].views, 7, 'no Media number: keep Community\'s own');
    assert.strictEqual('real' in items[0].counts, false, 'public counts never carry real');
    assert.strictEqual(calls.public.length, 1);
    await media.decorate(items, { refOf: pasteRef, ownerOf: (p) => p.owner_subject, viewerSubject: null });
    assert.strictEqual(calls.public.length, 1, 'second read inside 60 s is cached');
    clock += 61_000;
    const p4 = { slug: 'p4', owner_subject: other, views: 1 };
    await media.decorate([p4], { refOf: pasteRef, ownerOf: (p) => p.owner_subject, viewerSubject: null });
    assert.strictEqual(calls.public.length, 2, 'cache expires after 60 s');
    assert.deepStrictEqual(calls.public[1], ['community:paste:p4'], 'only the uncached ref is fetched');

    // The creator's own items: real numbers with the service token, at most 12 refs and 4 calls in flight.
    calls.public.length = 0; calls.real.length = 0; calls.token.length = 0;
    realMaxActive = 0;
    const owned = [];
    for (let i = 0; i < 15; i++) owned.push({ slug: `own${i}`, owner_subject: viewer, views: 1 });
    owned.push({ slug: 'notmine', owner_subject: other, views: 2 });
    for (let i = 0; i < 15; i++) peopleByKey.set(`community:paste:own${i}`, 100 + i);
    const ownDec = await media.decorate(owned, { refOf: pasteRef, ownerOf: (p) => p.owner_subject, viewerSubject: viewer });
    assert.deepStrictEqual(ownDec, { hasReal: true });
    assert.strictEqual(calls.real.length, 12, 'at most 12 own refs per page');
    assert.ok(realMaxActive <= 4, `at most 4 calls in flight (was ${realMaxActive})`);
    assert.ok(calls.real.every((c) => c.auth === 'Bearer svc_media_token'), 'real calls use Community\'s Media service token');
    assert.ok(calls.token[0].includes('audience=openvibe.media') && calls.token[0].includes('scope=media.object.read'), 'token is for audience openvibe.media');
    for (let i = 0; i < 12; i++) {
        assert.strictEqual(owned[i].views_real.people, 100 + i);
        assert.ok(Array.isArray(owned[i].views_real.by_site));
        assert.strictEqual(owned[i].counts.real.people, 100 + i);
    }
    for (let i = 12; i < 15; i++) assert.strictEqual('views_real' in owned[i], false, 'the 13th..15th own refs keep public only');
    assert.strictEqual('views_real' in owned[15], false, 'someone else\'s item never carries real');

    // A row another request decorated (a cached catalog row the owner was shown) keeps no real numbers for the next
    // reader: anonymous or someone else, they go; only the owner's own request puts them back.
    const shared = owned[0];
    assert.ok(shared.views_real && shared.counts.real, 'the owner\'s request set real numbers on the row');
    const publicBefore = shared.counts.views;
    await media.decorate([shared], { refOf: pasteRef, ownerOf: (p) => p.owner_subject, viewerSubject: null });
    assert.strictEqual('views_real' in shared, false, 'anonymous: the owner\'s real numbers are gone from the row');
    assert.strictEqual('real' in shared.counts, false, 'and from its counts');
    assert.strictEqual(shared.counts.views, publicBefore, 'the public number stays');
    await media.decorate([shared], { refOf: pasteRef, ownerOf: (p) => p.owner_subject, viewerSubject: viewer });
    assert.strictEqual(shared.views_real.people, 100, 'the owner gets them again');
    await media.decorate([shared], { refOf: pasteRef, ownerOf: (p) => p.owner_subject, viewerSubject: other });
    assert.strictEqual('views_real' in shared, false, 'someone else: gone again');

    // No service credentials: public still works, no real numbers.
    const noAuth = createMediaViews({ config: { mediaInternalUrl: 'https://media.test', networkInternalUrl: 'https://network.test', oauth: {} }, fetchImpl, now: () => clock, ttlMs: 60_000 });
    const solo = [{ slug: 'solo', owner_subject: viewer, views: 3 }];
    const nd = await noAuth.decorate(solo, { refOf: pasteRef, ownerOf: (p) => p.owner_subject, viewerSubject: viewer });
    assert.deepStrictEqual(nd, { hasReal: false });
    assert.strictEqual('views_real' in solo[0], false);

    // A reply is a chat for its author (12-17, M11): recordChat posts one chat event under the thread ref,
    // acting for the person (media.views.record scope), and is a quiet no-op without a subject or credentials.
    assert.strictEqual(await media.recordChat(threadRef({ id: 9 }), viewer), true);
    assert.strictEqual(calls.chat.length, 1);
    assert.deepStrictEqual(calls.chat[0].body, { events: [{ ref: { service: 'community', kind: 'thread', id: '9' }, how: 'chat', seconds: 0, subject: viewer }] });
    assert.strictEqual(calls.chat[0].auth, 'Bearer ' + 'svc_media_token', 'Community\'s Media service token');
    assert.ok(calls.token.some((b) => String(b).includes('media.views.record')), 'the token is scoped media.views.record');
    assert.strictEqual(await media.recordChat(threadRef({ id: 9 }), 'not-a-subject'), false, 'no subject, no event');
    assert.strictEqual(await media.recordChat(null, viewer), false, 'no ref, no event');
    assert.strictEqual(calls.chat.length, 1, 'the refusals above made no call');
    assert.strictEqual(await noAuth.recordChat(threadRef({ id: 9 }), viewer), false, 'no service credentials, no event');
    assert.strictEqual(calls.chat.length, 1);

    // The reply hook itself: both reply paths in the forum service record the chat, and app.js wires it.
    const fs = require('fs');
    const path = require('path');
    const serviceSrc = fs.readFileSync(path.join(__dirname, '..', 'server', 'forum', 'service.js'), 'utf8');
    assert.strictEqual((serviceSrc.match(/recordChat\(threadRef\(thread\), post\.author_subject\)/g) || []).length, 2, 'both reply paths (linked comment thread and local post) record the chat');
    const appSrc = fs.readFileSync(path.join(__dirname, '..', 'server', 'app.js'), 'utf8');
    assert.ok(appSrc.includes('follows, mediaViews }'), 'app.js hands the recorder to the forum service');

    // Ref shapes for the kinds.
    assert.strictEqual(pasteRef({ slug: 'a' }).id, 'a');
    assert.strictEqual(threadRef({ id: 7 }).id, '7');
    assert.strictEqual(postRef({ id: 9 }).id, '9');
    console.log('views-counts: ok');
})().catch((err) => { console.error(err); process.exit(1); });
