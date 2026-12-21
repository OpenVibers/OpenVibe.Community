'use strict';
/**
 * RSS, Atom and JSON feeds on OpenVibe.Community: the newest public pastes through openvibe-shared/seo.feedXml.
 * Private, unlisted and NSFW pastes stay out. Feeds send public max-age=300 with ETag/304 revalidation;
 * home and /pastes carry RSS, Atom and JSON head links via seo.feedLinkTags, and llms.txt names the feeds.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

const assertAtomRfc4287 = (xml, name, url) => {
    assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<feed xmlns="http:\/\/www\.w3\.org\/2005\/Atom"/, 'Atom root');
    assert.ok(xml.includes(`<author><name>${name}</name><uri>${url}</uri></author>`), 'feed-level author');
    assert.match(xml, /<updated>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z<\/updated>/, 'feed updated');
    const entries = xml.match(/<entry>[\s\S]*?<\/entry>/g) || [];
    assert.ok(entries.length > 0, 'Atom entries');
    for (const e of entries) {
        assert.match(e, /<id>[^<]+<\/id>/, 'entry id');
        assert.match(e, /<title>[^<]+<\/title>/, 'entry title');
        assert.match(e, /<link href="https?:\/\/[^"]+"\/>/, 'entry link');
        assert.match(e, /<updated>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z<\/updated>/, 'entry updated');
    }
};

(async () => {
    const t = await boot();
    const alex = t.network.addUser({ network_user_id: 7, username: 'alex', display_name: 'Alex' });
    const sam = t.network.addUser({ network_user_id: 9, username: 'sam', display_name: 'Sam' });
    const ins = t.db.prepare(`INSERT INTO pastes (slug, owner_subject, type, title, content, language, visibility, is_nsfw, screenshot_url, views, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    await ins.run('newest-note-11', alex.subject_id, 'paste', 'Newest public note', 'newest body', 'text', 'public', 0, null, 10, '2026-12-17 10:00:00', '2026-12-17 10:00:00');
    await ins.run('older-note-22', sam.subject_id, 'paste', 'Older public note', 'older body', 'text', 'public', 0, null, 5, '2026-12-16 10:00:00', '2026-12-16 10:00:00');
    await ins.run('hidden-link-33', alex.subject_id, 'paste', 'Link only secret', 'unlisted body', 'text', 'unlisted', 0, null, 1, '2026-12-17 12:00:00', '2026-12-17 12:00:00');
    await ins.run('hidden-priv-44', alex.subject_id, 'paste', 'Private secret', 'private body', 'text', 'private', 0, null, 0, '2026-12-17 13:00:00', '2026-12-17 13:00:00');
    await ins.run('adult-note-55', sam.subject_id, 'paste', 'NSFW note', 'adult body', 'text', 'public', 1, null, 3, '2026-12-17 14:00:00', '2026-12-17 14:00:00');
    const canon = async (slug) => await require('../server/pastes/store').canonicalForRef(t.db, slug);
    const newest = await canon('newest-note-11');
    const older = await canon('older-note-22');

    try {
        await check('RSS and Atom feeds list only public pastes with validators, head links and llms line', async () => {
            const rss = await t.get('/feed.xml');
            assert.strictEqual(rss.status, 200, rss.text);
            assert.match(rss.headers.get('content-type'), /^application\/rss\+xml/);
            assert.strictEqual(rss.headers.get('cache-control'), 'public, max-age=300');
            assert.ok(rss.headers.get('etag'), 'RSS has an ETag');
            assert.match(rss.text, /^<\?xml version="1\.0" encoding="UTF-8"\?>\s*<rss version="2\.0"/);
            assert.ok(rss.text.includes('<title>Newest public note</title>'));
            assert.ok(rss.text.includes(`<link>https://openvibe.community/p/${newest}</link>`));
            assert.ok(rss.text.indexOf('Newest public note') < rss.text.indexOf('Older public note'), 'newest first');
            for (const gone of ['Link only secret', 'Private secret', 'NSFW note']) assert.ok(!rss.text.includes(gone), `${gone} stays out of RSS`);
            const rss304 = await t.get('/feed.xml', { headers: { 'if-none-match': rss.headers.get('etag') } });
            assert.strictEqual(rss304.status, 304, 'RSS If-None-Match revalidates with 304');

            const atom = await t.get('/feed.atom');
            assert.strictEqual(atom.status, 200, atom.text);
            assert.match(atom.headers.get('content-type'), /^application\/atom\+xml/);
            assert.strictEqual(atom.headers.get('cache-control'), 'public, max-age=300');
            assert.ok(atom.headers.get('etag'), 'Atom has an ETag');
            assert.match(atom.text, /^<\?xml version="1\.0" encoding="UTF-8"\?>\s*<feed xmlns="http:\/\/www\.w3\.org\/2005\/Atom"/);
            assert.match(atom.text, new RegExp(`<title>Newest public note</title><link href="https://openvibe\\.community/p/${newest}"`));
            assert.ok(atom.text.includes(`<link href="https://openvibe.community/p/${older}"`));
            for (const gone of ['Link only secret', 'Private secret', 'NSFW note']) assert.ok(!atom.text.includes(gone), `${gone} stays out of Atom`);
            const atom304 = await t.get('/feed.atom', { headers: { 'if-none-match': atom.headers.get('etag') } });
            assert.strictEqual(atom304.status, 304, 'Atom If-None-Match revalidates with 304');

            const json = await t.get('/feed.json');
            const jsonAgain = await t.get('/feed.json');
            assert.strictEqual(json.status, 200, json.text);
            assert.match(json.headers.get('content-type'), /^application\/feed\+json/);
            assert.strictEqual(json.headers.get('cache-control'), 'public, max-age=300');
            assert.ok(json.headers.get('etag'), 'JSON Feed has an ETag');
            assert.strictEqual(json.text, jsonAgain.text, 'the JSON Feed is byte-identical between calls');
            const feed = JSON.parse(json.text);
            assert.strictEqual(feed.version, 'https://jsonfeed.org/version/1.1');
            assert.strictEqual(feed.title, 'OpenVibe.Community — latest pastes');
            assert.strictEqual(feed.home_page_url, 'https://openvibe.community/pastes');
            assert.strictEqual(feed.feed_url, 'https://openvibe.community/feed.json');
            assert.strictEqual(feed.description, 'The people of OpenVibe — a community-run, open source home for pastes, forums and threads, and submissions. Free speech within the rules.');
            assert.deepStrictEqual(feed.authors, [{ name: 'OpenVibe.Community', url: 'https://openvibe.community/' }]);
            assert.ok(Array.isArray(feed.items) && feed.items.length === 2, 'only the two public pastes are listed');
            assert.strictEqual(feed.items[0].id, `https://openvibe.community/p/${newest}`);
            assert.strictEqual(feed.items[0].url, `https://openvibe.community/p/${newest}`);
            assert.strictEqual(feed.items[0].title, 'Newest public note');
            assert.strictEqual(feed.items[0].content_text, 'newest body');
            assert.deepStrictEqual(feed.items[0].authors, [{ name: 'Alex' }]);
            assert.ok(feed.items[0].date_published && feed.items[1].date_published && feed.items[0].date_published > feed.items[1].date_published, 'newest first');
            assert.strictEqual(feed.items[1].id, `https://openvibe.community/p/${older}`);
            for (const gone of ['Link only secret', 'Private secret', 'NSFW note']) assert.ok(!json.text.includes(gone), `${gone} stays out of the JSON Feed`);
            assert.strictEqual((await t.get('/feed.json', { headers: { 'if-none-match': json.headers.get('etag') } })).status, 304, 'JSON Feed If-None-Match revalidates with 304');
            assert.strictEqual((await t.get('/feed.json', { headers: { 'if-none-match': '"stale"' } })).status, 200);

            for (const p of ['/', '/pastes']) {
                const page = (await t.get(p)).text;
                assert.ok(page.includes('<link rel="alternate" type="application/rss+xml" title="OpenVibe.Community — latest pastes" href="/feed.xml">'), `${p}: RSS head link`);
                assert.ok(page.includes('<link rel="alternate" type="application/atom+xml" title="OpenVibe.Community — latest pastes" href="/feed.atom">'), `${p}: Atom head link`);
                assert.ok(page.includes('<link rel="alternate" type="application/feed+json" title="OpenVibe.Community — latest pastes" href="/feed.json">'), `${p}: JSON Feed head link`);
            }
            const llms = (await t.get('/llms.txt')).text;
            assert.ok(llms.includes('- [Feeds](https://openvibe.community/feed.xml): RSS, Atom (https://openvibe.community/feed.atom) and JSON Feed (https://openvibe.community/feed.json) for newest public posts'), llms);
        });
        await check('Atom output is valid RFC 4287 with a feed-level author and entry updates', async () => {
            const r = await t.get('/feed.atom');
            assert.strictEqual(r.status, 200, r.text);
            assertAtomRfc4287(r.text, 'OpenVibe.Community', 'https://openvibe.community/');
            const again = await t.get('/feed.atom');
            assert.strictEqual(r.text, again.text, 'Atom is stable between calls');
        });
    } finally { await t.close(); }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
