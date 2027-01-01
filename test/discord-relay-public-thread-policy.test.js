'use strict';
// Local PGlite, no Discord or Network calls. A listing can disappear between queueing and the worker's drain.
const assert = require('node:assert/strict');
const { testDb } = require('./helpers/db');
const forum = require('../server/forum/store');
const { createDiscordRelay } = require('../server/relay/discord');
const { ids } = require('openvibe-contracts');

(async () => {
    const db = await testDb();
    const author_subject = ids.newId('user');
    let shown = true, sent = 0;
    const fetchImpl = async (url) => {
        const u = new URL(url);
        if (u.hostname === 'fixture.invalid') return Response.json({ channel_id: '2000000000000000001', id: String(10000000000000000n + BigInt(++sent)) });
        if (!shown) return new Response(null, { status: 404 });
        if (u.pathname === '/api/v1/feed/items/ref') return Response.json({ item: { title: 'Sample', url: 'https://example.invalid/story' } });
        if (u.pathname === '/api/vods/11') return Response.json({ vod: { id: 11, visibility: 'public' } });
        if (u.pathname === '/api/clips/12') return Response.json({ clip: { id: 12, visibility: 'public' } });
        if (u.pathname.startsWith('/api/v1/pictures/')) return Response.json({ id: u.pathname.split('/').pop(), listed: true, state: 'active' });
        throw Error('Unexpected fixture URL');
    };
    const relay = createDiscordRelay({ db, enabled: true, kickMs: 300000, fetchImpl,
        config: { baseUrl: 'https://example.invalid' }, env: { DISCORD_WEBHOOK_TEST: 'https://fixture.invalid/sink' } });
    try {
        const picture = 'pics:picture:pic_' + '1'.repeat(26);
        for (const [slug, external_key] of [['around', 'news:story:sample'], ['videos', 'live:vod:11'], ['clips', 'live:clip:12'], ['pictures', picture]]) {
            const space = await forum.getSpace(db, slug);
            await relay.addMapping({ space_id: space.id, webhook_url_ref: 'DISCORD_WEBHOOK_TEST' });
            const { thread } = await forum.createThread(db, { space_id: space.id, title: 'Fixture', external_key, author_subject, body_markdown: 'Sample' });
            const reply = () => forum.addPost(db, { thread_id: thread.id, author_subject, body_markdown: 'Sample reply' });
            shown = true;
            assert.equal(await relay.enqueueThread(thread, space), 1);
            assert.equal((await relay.drain()).delivered, 1, slug + ': public thread');
            assert.equal(await relay.enqueuePost(await reply(), thread, space), 1);
            assert.equal((await relay.drain()).delivered, 1, slug + ': public reply');
            const before = sent;
            assert.equal(await relay.enqueuePost(await reply(), thread, space), 1);
            shown = false;
            const result = await relay.drain();
            assert.equal(sent, before, slug + ': withdrawal before drain stops the queued reply');
            assert.equal(result.failed, 1);
            assert.equal(await relay.enqueuePost(await reply(), thread, space), 0, slug + ': no new reply once withdrawn');
            const other = await forum.createThread(db, { space_id: space.id, title: 'Other', author_subject, body_markdown: 'Sample' });
            assert.equal(await relay.enqueueThread({ ...other.thread, external_key }, space), 0, slug + ': no new thread once withdrawn');
        }
        console.log('Discord relay: public controls and withdrawn replies/threads passed on all four boards');
    } finally {
        await relay.stop();
        await db.close();
    }
})().catch(e => { console.error(e); process.exitCode = 1; });
