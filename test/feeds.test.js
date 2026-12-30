'use strict';
/**
 * RSS, Atom and JSON feeds on OpenVibe.Community: the newest public pastes through openvibe-shared/seo.feedXml.
 * Private, unlisted and NSFW pastes stay out. Feeds send public max-age=300 with ETag/304 revalidation;
 * home and /pastes carry RSS, Atom and JSON head links via seo.feedLinkTags, and llms.txt names the feeds.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');
const { DEFAULT_DESCRIPTION } = require('../server/render/layout');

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
    await ins.run('code-note-77', alex.subject_id, 'paste', 'Literal code note', 'function add(a, b) {\n  return a + b;\n}', 'text', 'public', 0, null, 4, '2026-12-17 11:00:00', '2026-12-17 11:00:00');
    await ins.run('shot-note-66', sam.subject_id, 'screenshot', 'Screen shot', 'screenshot source words', 'text', 'public', 0, '/img/shot.png', 2, '2026-12-15 10:00:00', '2026-12-15 10:00:00');
    await ins.run('legacy-note-88', alex.subject_id, 'paste', 'Legacy public note', 'legacy body', 'text', 'public', 0, null, 1, '2026-12-14 10:00:00', '2026-12-14 10:00:00');
    await ins.run('hidden-link-33', alex.subject_id, 'paste', 'Link only secret', 'unlisted body', 'text', 'unlisted', 0, null, 1, '2026-12-17 12:00:00', '2026-12-17 12:00:00');
    await ins.run('hidden-priv-44', alex.subject_id, 'paste', 'Private secret', 'private body', 'text', 'private', 0, null, 0, '2026-12-17 13:00:00', '2026-12-17 13:00:00');
    await ins.run('adult-note-55', sam.subject_id, 'paste', 'NSFW note', 'adult body', 'text', 'public', 1, null, 3, '2026-12-17 14:00:00', '2026-12-17 14:00:00');
    const canon = async (slug) => await require('../server/pastes/store').canonicalForRef(t.db, slug);
    const newest = await canon('newest-note-11');
    const older = await canon('older-note-22');
    const codeSlug = await canon('code-note-77');
    const shotSlug = await canon('shot-note-66');
    const publicId = async (slug) => (await t.db.prepare('SELECT public_id FROM pastes WHERE slug = ?').get(slug)).public_id;
    const codePid = await publicId('code-note-77');
    const newestPid = await publicId('newest-note-11');
    const oldPid = await publicId('older-note-22');
    const shotPid = await publicId('shot-note-66');
    assert.ok(codePid && newestPid && oldPid && shotPid, 'the public paste ids are allocated for the non-legacy rows');
    const rowId = async (slug) => (await t.db.prepare('SELECT id FROM pastes WHERE slug = ?').get(slug)).id;
    const itemId = async (slug) => `urn:openvibe.community:paste:${await rowId(slug)}`;
    // The catalog keeps its window two seconds; a reset makes the next read see the change without waiting.
    const waitCache = () => require('../server/pastes/catalog').reset();
    const codeId = await itemId('code-note-77');
    const legacyId = await itemId('legacy-note-88');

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
            assert.ok(rss.text.includes('function add(a, b) { return a + b; }'), 'RSS keeps its collapsed whitespace excerpt');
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
            assert.strictEqual(feed.description, DEFAULT_DESCRIPTION, 'the JSON Feed describes itself with the site description');
            assert.deepStrictEqual(feed.authors, [{ name: 'OpenVibe.Community', url: 'https://openvibe.community/' }]);
            assert.ok(Array.isArray(feed.items) && feed.items.length === 5, 'only the five public pastes are listed');
            assert.strictEqual(feed.items[0].id, codeId);
            assert.strictEqual(feed.items[0].url, `https://openvibe.community/p/${codeSlug}`);
            assert.strictEqual(feed.items[0].title, 'Literal code note');
            assert.strictEqual(feed.items[0].content_text, 'function add(a, b) {\n  return a + b;\n}');
            assert.strictEqual(Object.hasOwn(feed.items[0], 'content_html'), false, 'literal code is plain text, never HTML');
            assert.deepStrictEqual(feed.items[0].authors, [{ name: 'Alex' }]);
            assert.strictEqual(feed.items[1].id, await itemId('newest-note-11'));
            assert.strictEqual(feed.items[1].url, `https://openvibe.community/p/${newest}`);
            assert.strictEqual(feed.items[1].title, 'Newest public note');
            assert.strictEqual(feed.items[1].content_text, 'newest body');
            assert.strictEqual(Object.hasOwn(feed.items[1], 'content_html'), false);
            assert.strictEqual(feed.items[2].id, await itemId('older-note-22'));
            assert.strictEqual(feed.items[2].url, `https://openvibe.community/p/${older}`);
            assert.strictEqual(feed.items[2].title, 'Older public note');
            assert.strictEqual(feed.items[3].id, await itemId('shot-note-66'));
            assert.strictEqual(feed.items[3].url, `https://openvibe.community/p/${shotSlug}`);
            assert.strictEqual(feed.items[3].title, 'Screen shot');
            assert.strictEqual(feed.items[3].content_text, 'A screenshot shared on OpenVibe.Community.');
            assert.strictEqual(Object.hasOwn(feed.items[3], 'content_html'), false);
            assert.strictEqual(feed.items[4].id, legacyId);
            assert.strictEqual(feed.items[4].url, 'https://openvibe.community/p/legacy-note-88');
            assert.strictEqual(feed.items[4].title, 'Legacy public note');
            assert.strictEqual(feed.items[4].content_text, 'legacy body');
            assert.ok(!json.text.includes('screenshot source words'), 'a screenshot placeholder replaces its source text');
            assert.ok(feed.items.every((it) => !Object.hasOwn(it, 'content_html')), 'every JSON excerpt is plain text');
            assert.ok(feed.items[0].date_published > feed.items[1].date_published && feed.items[1].date_published > feed.items[2].date_published && feed.items[2].date_published > feed.items[3].date_published && feed.items[3].date_published > feed.items[4].date_published, 'newest first');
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
            assert.ok(r.text.includes('<content type="html">latest body changed</content>') || r.text.includes('<content type="html">newest body</content>'), 'Atom still carries its content');
        });

        await check('JSON Feed ids stay stable across legacy public-id assignment, title and content edits while URLs and ETags update', async () => {
            const legacyBefore = await t.db.prepare('SELECT public_id FROM pastes WHERE slug = ?').get('legacy-note-88');
            assert.strictEqual(legacyBefore.public_id, null, 'the legacy paste starts without a public id');
            const legacyFeedBefore = await t.get('/feed.json');
            const legacyItemBefore = legacyFeedBefore.json().items.find((it) => it.id === legacyId);
            assert.ok(legacyItemBefore, 'the legacy paste keeps a readable stable id before public id assignment');
            assert.strictEqual(legacyItemBefore.url, 'https://openvibe.community/p/legacy-note-88');
            let legacyPage = await t.get('/p/legacy-note-88');
            if (legacyPage.status === 301) legacyPage = await t.get(legacyPage.headers.get('location'));
            assert.strictEqual(legacyPage.status, 200, 'the paste page reads normally');
            const legacyAfterRead = await t.db.prepare('SELECT public_id FROM pastes WHERE slug = ?').get('legacy-note-88');
            assert.ok(legacyAfterRead.public_id, 'a normal page read assigns the legacy paste its public id');
            waitCache();
            const legacyFeedAfter = await t.get('/feed.json');
            const legacyItemAfter = legacyFeedAfter.json().items.find((it) => it.id === legacyId);
            assert.ok(legacyItemAfter, 'the item id survives public id assignment');
            assert.strictEqual(legacyItemAfter.url, `https://openvibe.community/p/legacy-public-note-${legacyAfterRead.public_id}`, 'the canonical URL follows the assigned public id');
            assert.notStrictEqual(legacyItemAfter.url, legacyItemBefore.url);
            assert.notStrictEqual(legacyFeedAfter.headers.get('etag'), legacyFeedBefore.headers.get('etag'), 'the ETag changes with the canonical URL');

            const before = await t.get('/feed.json');
            const beforeFeed = before.json();
            const original = beforeFeed.items.find((it) => it.id === codeId);
            assert.ok(original, 'the literal code item is present');
            assert.strictEqual(original.url, `https://openvibe.community/p/${codeSlug}`);

            await t.db.prepare('UPDATE pastes SET title = ?, updated_at = ? WHERE slug = ?').run('Renamed code note', '2026-12-18 09:00:00', 'code-note-77');
            waitCache();
            const afterTitle = await t.get('/feed.json');
            const renamed = afterTitle.json().items.find((it) => it.id === codeId);
            assert.ok(renamed, 'the item id survives a title edit');
            assert.strictEqual(renamed.title, 'Renamed code note');
            assert.strictEqual(renamed.url, `https://openvibe.community/p/renamed-code-note-${codePid}`, 'the canonical URL follows the new title');
            assert.notStrictEqual(renamed.url, original.url);
            assert.notStrictEqual(afterTitle.headers.get('etag'), before.headers.get('etag'), 'the ETag changes with the title edit');

            const changedCode = 'const y = {\n\t"tag": "<tag> & changed",\n\tindent: true\n};';
            await t.db.prepare('UPDATE pastes SET content = ?, updated_at = ? WHERE slug = ?').run(changedCode, '2026-12-18 09:05:00', 'code-note-77');
            waitCache();
            const afterContent = await t.get('/feed.json');
            const edited = afterContent.json().items.find((it) => it.id === codeId);
            assert.ok(edited, 'the item id survives a content edit');
            assert.strictEqual(edited.url, renamed.url, 'the canonical URL stays the same on a content edit');
            assert.strictEqual(edited.content_text, changedCode, 'multiline code keeps its line breaks and indentation in JSON');
            assert.strictEqual(Object.hasOwn(edited, 'content_html'), false, 'edited literal code stays plain text');
            assert.notStrictEqual(afterContent.headers.get('etag'), afterTitle.headers.get('etag'), 'the ETag changes with the content edit');
            assert.strictEqual(afterContent.json().items.filter((it) => it.title === 'Renamed code note').length, 1, 'no duplicate at the new URL');
            assert.ok(!afterContent.text.includes(codeSlug), 'the old title-slug address is gone from the JSON Feed');
        });

        await check('a JSON Feed item id never carries the access slug a later link-only audience keeps', async () => {
            const alexJwt = t.network.sign({ id: alex.network_user_id, subject_id: alex.subject_id, username: alex.username, display_name: alex.display_name, role: 'user' });
            const call = (pathname, { method = 'GET', json, headers = {} } = {}) => t.get(pathname, { method,
                headers: { ...headers, ...(json !== undefined ? { 'content-type': 'application/json' } : {}) },
                body: json !== undefined ? JSON.stringify(json) : undefined, cookies: [`ov_token=${alexJwt}`] });
            const made = await call('/api/pastes', { method: 'POST', json: { title: 'Soon link only', content: 'first public words' } });
            assert.strictEqual(made.status, 201, made.text);
            const { slug } = made.json();
            waitCache();
            const published = (await t.get('/feed.json')).json().items.find((it) => it.title === 'Soon link only');
            assert.ok(published, 'the public paste is in the JSON Feed');
            assert.strictEqual(published.id, await itemId(slug), 'the item id is the immutable row id');
            assert.ok(!published.id.includes(slug), 'the item id does not publish the stored slug');
            for (const it of (await t.get('/feed.json')).json().items) {
                const stored = (await t.db.prepare('SELECT slug FROM pastes WHERE id = ?').get(Number(String(it.id).split(':').pop()))).slug;
                assert.ok(!it.id.includes(stored), `${it.id} carries no stored slug`);
            }

            const put = await call(`/api/v1/paste/${encodeURIComponent(slug)}/share`, { method: 'PUT', headers: { 'x-requested-with': 'ov-share' }, json: { audience: 'link' } });
            assert.strictEqual(put.status, 200, put.text);
            assert.strictEqual((await t.db.prepare('SELECT visibility FROM pastes WHERE slug = ?').get(slug)).visibility, 'unlisted', 'the paste is link-only and keeps its slug');
            const edit = await call(`/api/pastes/${encodeURIComponent(slug)}`, { method: 'PUT', json: { content: 'LINK-ONLY-EDIT words' } });
            assert.strictEqual(edit.status, 200, edit.text);
            assert.match((await t.get(`/p/${encodeURIComponent(slug)}/raw`)).text, /LINK-ONLY-EDIT/, 'the stored slug is now the link-only access key');

            waitCache();
            const after = await t.get('/feed.json');
            assert.ok(!after.text.includes('Soon link only') && !after.text.includes('LINK-ONLY-EDIT'), 'a link-only paste leaves the JSON Feed');
            const retained = String(published.id);
            assert.ok(!retained.includes(slug), 'a subscriber who kept the item id does not hold the link-only address');
            for (const part of [retained, retained.split(':').pop()]) {
                const r = await t.get(`/p/${encodeURIComponent(part)}/raw`);
                assert.strictEqual(r.status, 404, `${part} opens nothing`);
                assert.ok(!r.text.includes('LINK-ONLY-EDIT'), `${part} reads no edit`);
            }
        });
    } finally { await t.close(); }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
