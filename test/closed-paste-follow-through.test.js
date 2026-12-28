'use strict';
/**
 * A paste that stops being public takes what shows it publicly with it (the 12-24 audit):
 *   - a status with pictures made members-only (the thread, or the whole Status space) makes the paste it made
 *     private, its share row too: its page, picture and feed item are its owner's alone; a paste the post only
 *     attached keeps its audience;
 *   - a deleted account's paste that others commented on leaves the Pastes board, and its opening post no longer
 *     names the paste or shows its picture;
 *   - a picture the image review hides, or keeps pending when Vision is down, leaves Search on the next scan;
 *   - what the previous release left open (a status gated, an account erased before this change) is closed by
 *     migrations/0054_closed_paste_backfill.sql.
 */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');

const PNG = (() => {
    const zlib = require('zlib');
    const chunk = (type, data) => {
        const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
        const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
        const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(td));
        return Buffer.concat([len, td, crc]);
    };
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 6;
    return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.from([0, 0, 0, 0, 0]))), chunk('IEND', Buffer.alloc(0))]);
})();

/** VIP's evaluate, granting nobody (the owner and moderators pass without asking). */
function startVip() {
    const server = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ allow: false, reason: 'not_a_member', rule: null, fallback: true, entitlement: { status: 'inactive', active: false } }));
        });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) })));
}

(async () => {
    const vip = await startVip();
    process.env.OV_VIP_INTERNAL_URL = vip.url;
    process.env.OV_VIP_URL = 'https://openvibe.vip';
    // Vision, answered in-process: a token, then the category the next review is given (or a 503).
    const vision = { category: 'fine', fail: false };
    const visionFetch = async (url) => {
        const send = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
        if (String(url).endsWith('/oauth/token')) return send(200, { access_token: 'svc-vision', token_type: 'Bearer', expires_in: 300 });
        if (vision.fail) return send(503, { code: 'vision.review_unavailable' });
        return send(201, { category: vision.category, report: null });
    };
    const { createPasteReview } = require('../server/pastes/review');
    const review = createPasteReview({ config: { vision: { url: 'http://vision.test' }, oauth: { clientId: 'community', clientSecret: 'shh' }, networkInternalUrl: 'http://vision.test' },
        fetchImpl: visionFetch, log: { warn() {}, error() {} } });
    const media = { async upload({ mime }) { return { url: `https://openvibe.media/o/med_${crypto.randomBytes(10).toString('hex')}`, media_ref: 'med_x', size: PNG.length, mime }; } };
    const t = await boot({
        authority: 'community',
        pasteLimits: { cooldownSeconds: 0 },
        appOpts: {
            media, review,
            forumLimits: { threads: { cooldownSec: 0, perMinute: 1000 }, posts: { cooldownSec: 0, perMinute: 1000 }, threadsPerDay: 1000 },
            commentLimits: { comments: { cooldownSec: 0, perMinute: 1000 } },
        },
    });
    const mk = (id, username, role = 'user') => {
        const u = t.network.addUser({ network_user_id: id, username, display_name: username });
        return { ...u, jwt: t.network.sign({ id, subject_id: u.subject_id, username, display_name: username, role }) };
    };
    const cora = mk(71, 'gatecora');
    const sam = mk(72, 'gatesam');
    const boss = mk(73, 'gateboss', 'global_mod');
    const call = (path, { method = 'GET', who, json } = {}) => t.get(path, {
        method, headers: json === undefined ? {} : { 'content-type': 'application/json' },
        body: json === undefined ? undefined : JSON.stringify(json), cookies: who ? [`ov_token=${who.jwt}`] : [] });
    const picture = async (name, owner = cora.subject_id) => {
        const mediaId = ids.newId('media');
        await t.db.prepare('INSERT INTO attachments (media_id, owner_subject, filename, mime, size_bytes, url) VALUES (?, ?, ?, ?, ?, ?)')
            .run(mediaId, owner, name, 'image/png', 12, `https://openvibe.media/o/${mediaId}`);
        return mediaId;
    };
    const status = async (text) => {
        const r = await call('/api/v1/posts', { method: 'POST', who: cora, json: { text, pictures: [{ media_id: await picture(`${text}.png`), alt: 'A view of the hills' }] } });
        assert.strictEqual(r.status, 201, r.text);
        return { slug: r.json().paste.slug, thread: r.json().url.split('/').pop() };
    };
    /** A page's status as a reader gets it: a public paste's stored address 301s to its canonical one. */
    const page = async (path, who = null) => {
        let r = await call(path, { who });
        if (r.status === 301 && r.headers.get('location')) r = await call(new URL(r.headers.get('location'), 'https://openvibe.community').pathname, { who });
        return r.status;
    };
    const inFeed = async (slug) => (await t.get('/api/v1/activity?limit=100')).json().items.some((i) => i.type === 'paste' && i.id === slug);
    const audience = async (slug) => ((await t.db.prepare("SELECT audience FROM shares WHERE service = 'community' AND kind = 'paste' AND resource_id = ?").get(slug)) || {}).audience;
    const shows = async (slug) => {
        assert.strictEqual(await page(`/p/${slug}`), 200, 'its page is public');
        assert.ok(await inFeed(slug), 'and it is in the feed');
    };
    const closed = async (slug) => {
        assert.strictEqual((await t.db.prepare('SELECT visibility FROM pastes WHERE slug = ?').get(slug)).visibility, 'private');
        assert.notStrictEqual(await page(`/p/${slug}`), 200, 'its page is not public');
        assert.notStrictEqual(await page(`/p/${slug}/screenshot`), 200, 'nor its picture');
        assert.ok(!(await inFeed(slug)), 'nor its feed item');
        const share = await audience(slug);
        assert.ok(share === undefined || share === 'private', `its share row is closed: ${share}`);
        assert.strictEqual(await page(`/p/${slug}`, cora), 200, 'its owner still opens it');
    };

    await check('a status with pictures made members-only makes its paste private', async () => {
        const { slug, thread } = await status('Hills at dusk for members');
        await shows(slug);
        const gate = await call(`/api/v1/spaces/status/threads/${thread}/members-only`, { method: 'PUT', who: cora, json: { owner: true } });
        assert.strictEqual(gate.status, 200, gate.text);
        await closed(slug);
    });

    await check('a status thread that only attached a paste leaves that paste as it was', async () => {
        const made = await call('/api/pastes', { method: 'POST', who: cora, json: { title: 'Notes on the hills', content: 'just notes', visibility: 'public' } });
        assert.strictEqual(made.status, 201, made.text);
        const slug = made.json().paste.slug;
        const r = await call('/api/v1/spaces/status/threads', { method: 'POST', who: cora, json: { title: 'Status: notes', body: 'see the notes', pastes: [slug] } });
        assert.strictEqual(r.status, 201, r.text);
        const gate = await call(`/api/v1/spaces/status/threads/${r.json().thread.slug}/members-only`, { method: 'PUT', who: cora, json: { owner: true } });
        assert.strictEqual(gate.status, 200, gate.text);
        assert.strictEqual((await t.db.prepare('SELECT visibility FROM pastes WHERE slug = ?').get(slug)).visibility, 'public');
        assert.strictEqual(await page(`/p/${slug}`), 200);
    });

    await check('a Status space made members-only makes the pastes of its statuses private', async () => {
        const { slug } = await status('River in the morning');
        await shows(slug);
        const gate = await call('/api/v1/spaces/status/members-only', { method: 'PUT', who: boss, json: { owner: cora.subject_id } });
        assert.strictEqual(gate.status, 200, gate.text);
        await closed(slug);
        const open = await call('/api/v1/spaces/status/members-only', { method: 'PUT', who: boss, json: { owner: null } });
        assert.strictEqual(open.status, 200, open.text);
    });

    const upload = async (who, title) => {
        const fd = new FormData();
        fd.append('screenshot', new Blob([PNG], { type: 'image/png' }), 'shot.png');
        fd.append('keep_both', '1');
        fd.append('title', title);
        fd.append('visibility', 'public');
        const r = await t.get('/api/pastes/screenshot', { method: 'POST', body: fd, cookies: [`ov_token=${who.jwt}`] });
        assert.strictEqual(r.status, 201, r.text);
        return r.json().paste.slug;
    };
    const discuss = async (slug, who) => {
        const resolved = await call('/api/v1/comments/threads/resolve', { method: 'POST', who, json: { ref: { service: 'community', type: 'paste', id: slug } } });
        assert.ok([200, 201].includes(resolved.status), resolved.text);
        const access = resolved.json().thread.access_id;
        const said = await call(`/api/v1/comments/threads/${access}/comments`, { method: 'POST', who, json: { message: `What a nice place, ${slug}` } });
        assert.strictEqual(said.status, 201, said.text);
        const row = await t.db.prepare('SELECT id, forum_thread_id FROM comment_threads WHERE access_id = ?').get(access);
        return { item: `item-${row.id}`, forumId: row.forum_thread_id };
    };

    await check('a deleted account\'s paste that others commented on leaves the Pastes board', async () => {
        const dana = mk(74, 'gonedana');
        vision.fail = false; vision.category = 'fine';
        const slug = await upload(dana, 'Dana private garden');
        const { item, forumId } = await discuss(slug, sam);
        assert.strictEqual((await t.get(`/api/v1/spaces/pastes/threads/${item}`)).status, 200, 'the thread is public first');
        await require('../server/identity/account-data').erase(t.db, [dana.subject_id]);
        assert.strictEqual((await t.get(`/api/v1/spaces/pastes/threads/${item}`)).status, 404, 'the thread is off the board API');
        assert.strictEqual((await t.get(`/forum/pastes/${item}`)).status, 404, 'and off the board page');
        const list = await t.get('/api/v1/spaces/pastes/threads');
        assert.ok(!list.json().threads.some((x) => x.slug === item), 'and out of the board list');
        const opening = await t.db.prepare('SELECT body_markdown FROM posts WHERE thread_id = ? AND is_opening = 1').get(forumId);
        assert.ok(!opening.body_markdown.includes('Dana private garden') && !opening.body_markdown.includes(`/p/${slug}`), opening.body_markdown);
        const title = (await t.db.prepare('SELECT title FROM threads WHERE id = ?').get(forumId)).title;
        assert.ok(!title.includes('Dana private garden'), title);
        const comment = await t.db.prepare('SELECT message FROM comments c JOIN comment_threads ct ON ct.id = c.thread_id WHERE ct.ref_id = ?').get(slug);
        assert.strictEqual(comment.message, `What a nice place, ${slug}`, 'what someone else wrote stays');
    });

    // Search reads the pastes changed since its last scan: a hidden picture must be one of them.
    const events = require('../server/events');
    events.init(t.db, { eventsUrl: 'http://127.0.0.1:9', clientSecret: 'test-secret', intervalMs: 3_600_000, fetchImpl: async () => { throw new Error('offline'); } });
    const docs = require('../server/search/documents').createSearchDocuments({ db: t.db });
    const inSearch = async (slug) => {
        const r = await t.db.prepare("SELECT deleted FROM search_doc_pushes WHERE type = 'paste' AND id = ?").get(slug);
        return !!r && !Number(r.deleted);
    };
    for (const [name, hide] of [['sex_acts', () => { vision.fail = false; vision.category = 'sex_acts'; }], ['Vision down', () => { vision.fail = true; }]]) {
        await check(`a picture the review hides (${name}) leaves Search on the next scan`, async () => {
            vision.fail = false; vision.category = 'fine';
            const slug = await upload(cora, `Lake picture ${name}`);
            await discuss(slug, sam);
            // Sent to Search a while ago, as a picture people have already commented on is.
            await t.db.prepare("UPDATE pastes SET created_at = '2026-01-01 00:00:00', updated_at = '2026-01-01 00:00:00' WHERE slug = ?").run(slug);
            assert.strictEqual(await docs.publishPaste(await t.db.prepare('SELECT * FROM pastes WHERE slug = ?').get(slug)), 'sent');
            await docs.scan({ now: Date.now() });
            assert.ok(await inSearch(slug), 'it is in Search');
            hide();
            const row = await review.reviewPaste(t.db, await t.db.prepare('SELECT * FROM pastes WHERE slug = ?').get(slug), (await t.db.prepare('SELECT screenshot_url FROM pastes WHERE slug = ?').get(slug)).screenshot_url);
            assert.strictEqual(row.visibility, 'private');
            await docs.scan({ now: Date.now() + 2000 });
            assert.ok(!(await inSearch(slug)), 'the next scan takes it out of Search');
        });
    }

    // The previous release gated a status without touching its paste, and erased an account without touching its
    // pastes' board threads: the backfill closes what it left.
    await check('the backfill closes what the previous release left: gated statuses and erased accounts\' board threads', async () => {
        const sql = fs.readFileSync(path.join(__dirname, '../migrations/0054_closed_paste_backfill.sql'), 'utf8');
        const replay = async () => await t.db.asOwner((owner) => owner.exec(sql));
        const revision = async (slug) => Number((await t.db.prepare("SELECT revision FROM shares WHERE service = 'community' AND kind = 'paste' AND resource_id = ?").get(slug)).revision);
        // A status thread gated as the previous release did: the gate alone.
        const gated = await status('Old gate on the hills');
        const open = await status('Still open by the sea');
        await t.db.prepare('UPDATE threads SET members_only_owner = ? WHERE slug = ?').run(cora.subject_id, gated.thread);
        await shows(gated.slug);
        // A gated thread that only attached a paste.
        const made = await call('/api/pastes', { method: 'POST', who: cora, json: { title: 'Old attached notes', content: 'notes', visibility: 'public' } });
        assert.strictEqual(made.status, 201, made.text);
        const attached = made.json().paste.slug;
        const r = await call('/api/v1/spaces/status/threads', { method: 'POST', who: cora, json: { title: 'Status: old notes', body: 'see', pastes: [attached] } });
        assert.strictEqual(r.status, 201, r.text);
        await t.db.prepare('UPDATE threads SET members_only_owner = ? WHERE slug = ?').run(cora.subject_id, r.json().thread.slug);
        // Two accounts erased by the previous release: their board threads stayed up with the opening post as it was.
        const kept = mk(77, 'goneolive');
        const gone = mk(78, 'gonepaul');
        vision.fail = false; vision.category = 'fine';
        const keptSlug = await upload(kept, 'Olive secret orchard');
        const goneSlug = await upload(gone, 'Paul secret attic');
        const keptBoard = await discuss(keptSlug, sam);
        const goneBoard = await discuss(goneSlug, gone);
        const openings = new Map();
        for (const b of [keptBoard, goneBoard]) openings.set(b.forumId, (await t.db.prepare('SELECT body_markdown FROM posts WHERE thread_id = ? AND is_opening = 1').get(b.forumId)).body_markdown);
        const erase = require('../server/identity/account-data').erase;
        await erase(t.db, [kept.subject_id]);
        await erase(t.db, [gone.subject_id]);
        assert.ok(!(await t.db.prepare('SELECT 1 FROM pastes WHERE slug = ?').get(goneSlug)), "Paul's paste was deleted outright");
        for (const b of [keptBoard, goneBoard]) {
            await t.db.prepare('UPDATE threads SET deleted_at = NULL WHERE id = ?').run(b.forumId);
            await t.db.prepare('UPDATE posts SET body_markdown = ? WHERE thread_id = ? AND is_opening = 1').run(openings.get(b.forumId), b.forumId);
            assert.strictEqual((await t.get(`/api/v1/spaces/pastes/threads/${b.item}`)).status, 200, 'left public by the previous release');
        }
        const before = await revision(gated.slug);

        await replay();
        await closed(gated.slug);
        assert.strictEqual(await revision(gated.slug), before + 1, 'its share row moved on once');
        assert.strictEqual((await t.db.prepare('SELECT hand_audience FROM pastes WHERE slug = ?').get(gated.slug)).hand_audience, 'private');
        await shows(open.slug);
        assert.strictEqual((await t.db.prepare('SELECT visibility FROM pastes WHERE slug = ?').get(attached)).visibility, 'public', 'an attached paste keeps its audience');
        for (const [b, name] of [[keptBoard, 'Olive secret orchard'], [goneBoard, 'Paul secret attic']]) {
            assert.strictEqual((await t.get(`/api/v1/spaces/pastes/threads/${b.item}`)).status, 404, `${name}: off the board API`);
            assert.strictEqual((await t.get(`/forum/pastes/${b.item}`)).status, 404, `${name}: off the board page`);
            const row = await t.db.prepare('SELECT title FROM threads WHERE id = ?').get(b.forumId);
            const opening = await t.db.prepare('SELECT body_markdown FROM posts WHERE thread_id = ? AND is_opening = 1').get(b.forumId);
            assert.ok(!row.title.includes(name) && !opening.body_markdown.includes(name) && !opening.body_markdown.includes('/p/'), `${row.title} / ${opening.body_markdown}`);
        }
        const said = await t.db.prepare('SELECT message FROM comments c JOIN comment_threads ct ON ct.id = c.thread_id WHERE ct.ref_id = ?').get(keptSlug);
        assert.strictEqual(said.message, `What a nice place, ${keptSlug}`, 'what someone else wrote stays');

        // A Status space gated by the previous release: its statuses' pastes close too. A second run changes nothing.
        const inSpace = await status('Old space gate fields');
        await t.db.prepare("UPDATE spaces SET members_only_owner = ? WHERE slug = 'status'").run(cora.subject_id);
        await replay();
        await closed(inSpace.slug);
        assert.strictEqual(await revision(gated.slug), before + 1, 'a second run leaves a closed paste as it is');
        await t.db.prepare("UPDATE spaces SET members_only_owner = NULL WHERE slug = 'status'").run();
    });

    await t.close();
    await vip.close();
    done();
})().catch((err) => { console.error(err); process.exitCode = 1; });
