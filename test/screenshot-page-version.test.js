'use strict';
// Public screenshot pages use their current image's opaque cache version, without changing the paste API address.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { boot, check, done } = require('./helpers/app');
const digest = (slug, ref) => crypto.createHash('sha256').update(JSON.stringify([slug, ref])).digest('hex').slice(0, 24);
const slug = 'fixture-screenshot-11', before = 'med_00000000000000000000000001', after = 'med_00000000000000000000000002';
const versionOf = ref => digest(slug, ref);
const urlsOf = html => [...html.matchAll(/(?:src|href|content)="([^"]+\/screenshot(?:\?[^"]*)?)"/g)]
    .map(m => m[1].replace(/&amp;/g, '&'))
    .concat([...html.matchAll(/srcset="([^"]+)"/g)].flatMap(m => m[1].replace(/&amp;/g,'&').split(', ').map(s => s.split(' ')[0]).filter(s => s.includes('/screenshot'))));
function assertVersions(html, address, expected, label) {
    const urls = urlsOf(html).filter(u => new URL(u, 'https://openvibe.community').pathname === address);
    assert.ok(urls.length, label + ': screenshot rendered');
    for (const src of urls) assert.equal(new URL(src, 'https://openvibe.community').searchParams.get('v'), expected, label + ': ' + src);
    return urls.map(u => new URL(u, 'https://openvibe.community'));
}
(async () => {
    const t = await boot({ appOpts: { startRelay: false, startSharingWorker: false, startPasteHashWorker: false,
        startPasteUndoSweep: false, startPastePreviewBackfill: false, startPasteAlikeBackfill: false, startCommentUndoSweep: false,
        forumLimits: { threads: { cooldownSec: 0, perMinute: 1000 }, posts: { cooldownSec: 0, perMinute: 1000 }, threadsPerDay: 1000 } } });
    try {
        await t.db.prepare("INSERT INTO pastes (slug, type, title, content, language, visibility, screenshot_url, media_ref, created_at, updated_at) VALUES (?, 'screenshot', 'Fixture shape', 'Fictional picture', 'text', 'public', ?, ?, '2026-12-30 00:00:00', '2026-12-30 00:00:00')").run(slug, 'https://example.invalid/fake.png', before);
        const canonical = await require('../server/pastes/store').canonicalForRef(t.db, slug);
        const address = '/p/' + canonical + '/screenshot';
        const read = async path => {
            const r = await t.get(path);
            assert.equal(r.status, 200, path);
            return r;
        };
        await check('public home and list: both width variants and detail link use the same version', async () => {
            for (const path of ['/', '/pastes?type=images']) {
                const { text } = await read(path);
                const urls = assertVersions(text, address, versionOf(before), path);
                assert.deepEqual([...new Set(urls.map(u => u.searchParams.get('w')))].sort(), ['320','640']);
                assert.ok(urls.every(u => u.searchParams.get('fmt') === 'webp'));
                assert.ok(!text.includes(before), 'rendered page contains only an opaque version, never the original media ref');
            }
        });
        await check('same pasted address: changed image yields a different version immediately on detail, API stays unchanged', async () => {
            const page = await read('/p/' + canonical);
            const original = assertVersions(page.text, address, versionOf(before), 'detail before');
            assert.ok(original.length >= 3, 'image, open image link, and Full image');
            assert.ok(page.text.includes('"contentUrl":"' + address + '?v=' + versionOf(before) + '"'), 'image metadata uses version too');
            const api = await read('/api/pastes/' + slug + '?no_view=1');
            const dto = api.json().paste;
            assert.equal(new URL(dto.screenshot_url).pathname, address);
            assert.equal(new URL(dto.screenshot_url).search, '');
            assert.ok(!('media_ref' in dto) && !('screenshotVersion' in dto));
            await t.db.prepare('UPDATE pastes SET media_ref = ? WHERE slug = ?').run(after, slug);
            require('../server/pastes/catalog').reset();
            assert.notEqual(versionOf(before), versionOf(after));
            assertVersions((await read('/p/' + canonical)).text, address, versionOf(after), 'detail after');
            assertVersions((await read('/pastes?type=images')).text, address, versionOf(after), 'list after');
            assert.equal((await read('/api/pastes/' + slug + '?no_view=1')).json().paste.screenshot_url, dto.screenshot_url);
        });
        await check('both forum styles carry the current version: attached card and linked card with opening picture', async () => {
            await t.db.prepare('UPDATE pastes SET media_ref = ? WHERE slug = ?').run(after, slug);
            const fixture = t.network.addUser({ network_user_id: 27, username: 'fixture', display_name: 'Fixture' });
            const who = { kind: 'user', subject: fixture.subject_id, origin: 'user', staff: false };
            const forum = t.app.locals.forum;
            const classic = (await forum.createThread(who, 'general', { title: 'Attached picture', body: 'A picture', pastes: [slug] })).thread;
            const feed = (await forum.createThread(who, 'feedback', { title: 'Linked picture', body: '[Picture](/p/' + slug + ')\n\n![Picture](/p/' + slug + '/screenshot)' })).thread;
            for (const [space, thread, count] of [['general', classic, 1], ['feedback', feed, 2]]) {
                const { text } = await read('/forum/' + space + '/' + thread.slug);
                const urls = assertVersions(text, '/p/' + slug + '/screenshot', versionOf(after), space);
                assert.equal(urls.length, count, space + ': all rendered images use the version');
                const api = (await read('/api/v1/spaces/' + space + '/threads/' + thread.slug)).json();
                const json = JSON.stringify(api);
                assert.ok(!json.includes(after) && !json.includes('?v=' + versionOf(after)), 'forum API stays unchanged');
            }
        });
        await check('old rows without a media reference use the unchanged address', async () => {
            await t.db.prepare('UPDATE pastes SET media_ref = NULL WHERE slug = ?').run(slug);
            require('../server/pastes/catalog').reset();
            assertVersions((await read('/p/' + canonical)).text, address, null, 'detail without ref');
            assertVersions((await read('/pastes?type=images')).text, address, null, 'list without ref');
        });
    } finally { await t.close(); }
    done();
})().catch(err => { console.error(err); process.exit(1); });
