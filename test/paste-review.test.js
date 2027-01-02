'use strict';
// VIS-6 in Community: an image paste is sorted into exactly three categories by Vision, and each one acts.
//   fine          the paste keeps its visibility and serves
//   sex_acts      private + NSFW: gone from every public list and from an anonymous page, kept for its owner
//   minor_sexual  private + quarantined with the operator report id; the owner still sees it, nobody else does
// A Vision outage makes the paste private and pending, never public.
const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { boot, check, done } = require('./helpers/app');
const { createPasteReview } = require('../server/pastes/review');
const { createReviewRetry } = require('../server/pastes/review-retry');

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

(async () => {
    // ── Vision stand-in: a token, then one category for the next review ──
    const state = { category: 'fine', fail: false, requests: [], onReview: null };
    const vision = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', async () => {
            if (req.url === '/api/v1/review' && state.onReview) { const hook = state.onReview; state.onReview = null; await hook(); }
            const send = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
            if (req.url === '/oauth/token') return send(200, { access_token: 'svc-vision', token_type: 'Bearer', expires_in: 300 });
            if (req.url === '/api/v1/review') {
                state.requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
                if (state.fail) return send(503, { code: 'vision.review_unavailable' });
                return send(201, {
                    category: state.category,
                    action: state.category === 'fine' ? 'allow' : state.category === 'sex_acts' ? 'hide' : 'quarantine_and_report',
                    public: state.category === 'fine',
                    report: state.category === 'minor_sexual' ? { id: 'vor_01JAB2C3D4E5F6G7H8J9K0MNPQ', status: 'open' } : null,
                });
            }
            send(404, {});
        });
    });
    await new Promise((r) => vision.listen(0, '127.0.0.1', r));
    const visionBase = `http://127.0.0.1:${vision.address().port}`;
    const review = createPasteReview({
        config: { vision: { url: visionBase }, oauth: { clientId: 'community', clientSecret: 'shh' }, networkInternalUrl: visionBase },
        fetchImpl: fetch, log: { warn() {}, error() {} },
    });
    const media = { async upload({ mime }) { return { url: `https://openvibe.media/o/med_${crypto.randomBytes(10).toString('hex')}`, media_ref: 'med_x', size: PNG.length, mime }; } };

    // The per-actor limits' clock: moved on a minute where a run of uploads would pass the 20 per minute picture limit.
    let limitClock = 0;
    const t = await boot({ pasteLimits: { cooldownSeconds: 0 }, appOpts: { media, review, actorLimits: { now: () => Date.now() + limitClock }, commentLimits: { comments: { cooldownSec: 0, perMinute: 1000 } } } });
    const net = t.network;
    const alex = net.addUser({ network_user_id: 7, username: 'alex', display_name: 'Alex' });
    const sam = net.addUser({ network_user_id: 9, username: 'sam', display_name: 'Sam' });
    const alexJwt = net.sign({ id: 7, subject_id: alex.subject_id, username: 'alex', display_name: 'Alex', role: 'user' });
    const samJwt = net.sign({ id: 9, subject_id: sam.subject_id, username: 'sam', display_name: 'Sam', role: 'user' });
    const upload = async (cookie, fields = {}) => {
        const fd = new FormData();
        fd.append('screenshot', new Blob([PNG], { type: 'image/png' }), 'shot.png');
        fd.append('keep_both', '1'); // each moderation scenario needs its own independent paste fixture
        for (const [k, v] of Object.entries(fields)) fd.append(k, String(v));
        return await t.get('/api/pastes/screenshot', { method: 'POST', body: fd, cookies: [`ov_token=${cookie}`] });
    };
    const as = (cookie, p) => t.get(p, { cookies: cookie ? [`ov_token=${cookie}`] : [] });
    // The share sheet's own API (openvibe-sdk/share), as the owner.
    const share = (cookie, slug, json) => t.get(`/api/v1/paste/${encodeURIComponent(slug)}/share`, {
        method: json ? 'PUT' : 'GET', headers: { 'x-requested-with': 'ov-share', ...(json ? { 'content-type': 'application/json' } : {}) },
        body: json ? JSON.stringify(json) : undefined, cookies: [`ov_token=${cookie}`],
    });
    const shareAudience = async (slug) => (await t.db.prepare("SELECT audience FROM shares WHERE service = 'community' AND kind = 'paste' AND resource_id = ?").get(slug)).audience;
    // The owner opens the share sheet on a picture the review keeps hidden: only private is offered, and every wider
    // audience is refused with the same code as the paste API, leaving the share row and the page closed.
    const sheetStaysPrivate = async (slug, label) => {
        const sheet = await share(alexJwt, slug);
        assert.strictEqual(sheet.status, 200, sheet.text);
        assert.deepStrictEqual(sheet.json().audiences, ['private'], `${label}: the sheet offers only private`);
        for (const audience of ['public', 'link', 'people']) {
            const r = await share(alexJwt, slug, { audience });
            assert.deepStrictEqual([r.status, r.json().code], [409, 'paste.review_hidden'], `${label}: ${audience} is refused`);
            assert.strictEqual(await shareAudience(slug), 'private', `${label}: the share row stays private after ${audience}`);
        }
        const row = await t.db.prepare('SELECT visibility FROM pastes WHERE slug = ?').get(slug);
        assert.strictEqual(row.visibility, 'private', `${label}: the paste stays private`);
        assert.strictEqual((await as(null, `/p/${slug}`)).status, 404, `${label}: an anonymous visitor still cannot open it`);
        assert.strictEqual((await as(samJwt, `/p/${slug}`)).status, 404, `${label}: nor can another person`);
        const keep = await share(alexJwt, slug, { audience: 'private' });
        assert.strictEqual(keep.status, 200, `${label}: private is still accepted`);
    };

    try {
        let fineSlug, finePage;
        await check('fine: the paste keeps its visibility and serves to everyone', async () => {
            state.category = 'fine';
            const r = await upload(alexJwt, { title: 'A receipt', visibility: 'public' });
            assert.strictEqual(r.status, 201, r.text);
            const p = r.json().paste;
            fineSlug = p.slug; finePage = p.canonical_slug;
            assert.deepStrictEqual([p.review_category, p.review_status, p.visibility, p.is_nsfw], ['fine', 'clear', 'public', false]);
            assert.strictEqual((await as(null, `/p/${finePage}`)).status, 200);
            assert.ok((await as(null, '/api/pastes')).json().pastes.some((x) => x.slug === fineSlug));
        });

        let sexSlug;
        await check('sex_acts: private and NSFW, gone from the public page and list, kept for its owner', async () => {
            state.category = 'sex_acts';
            const r = await upload(alexJwt, { title: 'Adult shot', visibility: 'public' });
            assert.strictEqual(r.status, 201, r.text);
            const p = r.json().paste;
            sexSlug = p.slug;
            assert.deepStrictEqual([p.review_category, p.review_status, p.visibility, p.is_nsfw], ['sex_acts', 'hidden', 'private', true]);
            assert.strictEqual((await as(null, `/p/${sexSlug}`)).status, 404);
            assert.strictEqual((await as(samJwt, `/p/${sexSlug}`)).status, 404, 'another person cannot open it');
            assert.strictEqual((await as(alexJwt, `/p/${sexSlug}`)).status, 200, 'its owner keeps it');
            assert.ok(!(await as(null, '/api/pastes')).json().pastes.some((x) => x.slug === sexSlug), 'never in the public list');
            const publish = await t.get(`/api/pastes/${sexSlug}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ visibility: 'public' }), cookies: [`ov_token=${alexJwt}`] });
            assert.deepStrictEqual([publish.status, publish.json().code], [409, 'paste.review_hidden'], 'the owner cannot re-publish it');
            const shareRow = await t.db.prepare("SELECT audience FROM shares WHERE service = 'community' AND kind = 'paste' AND resource_id = ?").get(sexSlug);
            assert.strictEqual(shareRow.audience, 'private', 'the sharing gate is closed too');
        });

        await check('sex_acts: the share sheet cannot make it public, link-only or shared with people', async () => {
            await sheetStaysPrivate(sexSlug, 'sex_acts');
        });

        await check('fine: the share sheet still offers every audience and can make it link-only', async () => {
            const sheet = await share(alexJwt, fineSlug);
            assert.deepStrictEqual(sheet.json().audiences, ['public', 'link', 'people', 'private']);
            const r = await share(alexJwt, fineSlug, { audience: 'link' });
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(await shareAudience(fineSlug), 'link');
        });

        await check('a share-sheet change while the review is being written cannot leave the picture open', async () => {
            state.category = 'fine';
            const r = await upload(alexJwt, { title: 'Racing shot', visibility: 'unlisted' });
            assert.strictEqual(r.status, 201, r.text);
            const slug = r.json().paste.slug;
            const paste = await t.db.prepare('SELECT * FROM pastes WHERE slug = ?').get(slug);
            // The owner widens the audience at the moment the review marks the picture hidden.
            let raced = null;
            const db = new Proxy(t.db, { get(target, key) {
                if (key !== 'prepare') { const val = target[key]; return typeof val === 'function' ? val.bind(target) : val; }
                return (sql) => {
                    const st = target.prepare(sql);
                    if (!/review_category = 'sex_acts'/.test(sql)) return st;
                    return { run: async (...args) => { raced = await share(alexJwt, slug, { audience: 'public' }); return await st.run(...args); } };
                };
            } });
            await review.applyCategory(db, paste, 'sex_acts');
            assert.ok(raced, 'the share call ran inside the review write');
            assert.strictEqual(await shareAudience(slug), 'private', 'the share row ends private');
            assert.strictEqual((await as(null, `/p/${slug}`)).status, 404, 'an anonymous visitor cannot open it');
        });

        let minorSlug;
        await check('minor_sexual: private and quarantined with the operator report id', async () => {
            state.category = 'minor_sexual';
            const r = await upload(alexJwt, { title: 'Hard line', visibility: 'public' });
            assert.strictEqual(r.status, 201, r.text);
            const p = r.json().paste;
            minorSlug = p.slug;
            assert.deepStrictEqual([p.review_category, p.review_status, p.visibility, p.is_nsfw], ['minor_sexual', 'quarantined', 'private', true]);
            assert.strictEqual(p.review_report_id, 'vor_01JAB2C3D4E5F6G7H8J9K0MNPQ');
            assert.strictEqual((await as(null, `/p/${minorSlug}`)).status, 404);
            assert.strictEqual((await as(alexJwt, `/p/${minorSlug}`)).status, 200, 'the owner sees their row');
            const row = await t.db.prepare('SELECT visibility, is_nsfw, review_report_id FROM pastes WHERE slug = ?').get(minorSlug);
            assert.deepStrictEqual([row.visibility, Number(row.is_nsfw)], ['private', 1]);
            assert.strictEqual(row.review_report_id, 'vor_01JAB2C3D4E5F6G7H8J9K0MNPQ');
            await sheetStaysPrivate(minorSlug, 'minor_sexual');
        });

        let pendingSlug;
        await check('Vision down: the paste is private and pending, never public, and keeps the owner\'s visibility', async () => {
            state.fail = true;
            const r = await upload(alexJwt, { title: 'Unreviewed', visibility: 'public' });
            assert.strictEqual(r.status, 201, r.text);
            const p = r.json().paste;
            pendingSlug = p.slug;
            assert.deepStrictEqual([p.visibility, p.review_status, p.is_nsfw], ['private', 'pending', true]);
            assert.strictEqual((await as(null, `/p/${p.slug}`)).status, 404);
            const row = await t.db.prepare('SELECT review_requested_visibility, review_requested_audience FROM pastes WHERE slug = ?').get(pendingSlug);
            assert.deepStrictEqual([row.review_requested_visibility, row.review_requested_audience], ['public', 'public']);
            await sheetStaysPrivate(pendingSlug, 'pending');
        });

        await check('a retry that comes back fine restores the owner\'s visibility', async () => {
            state.fail = false;
            state.category = 'fine';
            const retry = createReviewRetry({ db: t.db, review, intervalMs: 0, log: { log() {}, warn() {}, error() {} } });
            const out = await retry.runOnce();
            assert.deepStrictEqual([out.checked, out.cleared], [1, 1]);
            const row = await t.db.prepare('SELECT visibility, review_status, is_nsfw FROM pastes WHERE slug = ?').get(pendingSlug);
            assert.deepStrictEqual([row.visibility, row.review_status, Number(row.is_nsfw)], ['public', 'clear', 0]);
            const cleared = await require('../server/pastes/store').canonicalForRef(t.db, pendingSlug);
            assert.strictEqual((await as(null, `/p/${cleared}`)).status, 200, 'the public page is back');
            assert.ok((await as(null, '/api/pastes')).json().pastes.some((x) => x.slug === pendingSlug));
        });

        await check('the review request carries the paste object and the Media URL, never the bytes', async () => {
            const last = state.requests[state.requests.length - 1];
            assert.strictEqual(last.object_type, 'community.paste');
            assert.ok(last.object_id);
            assert.match(last.image_url, /^https:\/\/openvibe\.media\/o\/med_/);
            assert.ok(!JSON.stringify(last).includes('89504e47'), 'no image bytes in the review request');
        });

        // 12-24: a picture the review makes private takes its Pastes board thread with it, and a retry that clears it
        // brings the thread back only when the paste is public again.
        const quiet = { log() {}, warn() {}, error() {} };
        const anonStatus = async (url) => (await t.get(url)).status;
        const onBoard = async (item) => (await t.get('/api/v1/spaces/pastes/threads')).json().threads.some((x) => x.slug === item);
        const discussed = async (title, requested = 'public') => {
            state.fail = false; state.category = 'fine';
            const r = await upload(alexJwt, { title, visibility: 'public' });
            assert.strictEqual(r.status, 201, r.text);
            const slug = r.json().paste.slug;
            const resolved = await t.get('/api/v1/comments/threads/resolve', { method: 'POST', headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ ref: { service: 'community', type: 'paste', id: slug } }), cookies: [`ov_token=${alexJwt}`] });
            const access = resolved.json().thread.access_id;
            const said = await t.get(`/api/v1/comments/threads/${access}/comments`, { method: 'POST', headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ message: `Said under ${title}` }), cookies: [`ov_token=${alexJwt}`] });
            assert.strictEqual(said.status, 201, said.text);
            const row = await t.db.prepare('SELECT id FROM comment_threads WHERE access_id = ?').get(access);
            const api = `/api/v1/spaces/pastes/threads/item-${row.id}`;
            assert.strictEqual(await anonStatus(api), 200, `${title}: a public picture's thread is on the board`);
            assert.ok(await onBoard(`item-${row.id}`), `${title}: and in the board list`);
            if (requested !== 'public') {
                // The owner's wish, set the way an owner sets it: the share sheet (a picture reviewed before it is re-reviewed).
                const set = await share(alexJwt, slug, { audience: requested === 'unlisted' ? 'link' : requested });
                assert.strictEqual(set.status, 200, set.text);
            }
            const paste = await t.db.prepare('SELECT * FROM pastes WHERE slug = ?').get(slug);
            return { slug, api, paste, item: `item-${row.id}`, page: `/forum/pastes/item-${row.id}` };
        };

        for (const category of ['sex_acts', 'minor_sexual']) {
            await check(`${category}: a review that hides a public picture hides its board thread too`, async () => {
                const { api, paste, item, page } = await discussed(`Later ${category}`);
                state.category = category;
                const row = await review.reviewPaste(t.db, paste, paste.screenshot_url);
                assert.strictEqual(row.visibility, 'private');
                assert.strictEqual(await anonStatus(api), 404, 'the thread is off the board API');
                assert.strictEqual(await anonStatus(page), 404, 'and off the board page');
                assert.ok(!(await onBoard(item)), 'and out of the board list');
                assert.ok(!(await t.get('/api/v1/spaces/pastes/threads')).text.includes(`Said under Later ${category}`), 'no comment text');
            });
        }

        let downCase;
        await check('Vision down on a re-review: the picture goes private and pending and its board thread is hidden', async () => {
            downCase = await discussed('Later unreviewed');
            state.fail = true;
            const row = await review.reviewPaste(t.db, downCase.paste, downCase.paste.screenshot_url);
            assert.deepStrictEqual([row.visibility, row.review_status], ['private', 'pending']);
            assert.strictEqual(await anonStatus(downCase.api), 404);
            assert.ok(!(await onBoard(downCase.item)), 'out of the board list');
        });

        await check('a retry that clears a picture its owner wanted public brings its board thread back', async () => {
            state.fail = false; state.category = 'fine';
            const out = await createReviewRetry({ db: t.db, review, intervalMs: 0, log: quiet }).runOnce();
            assert.strictEqual(out.cleared, 1);
            assert.strictEqual((await t.db.prepare('SELECT visibility FROM pastes WHERE slug = ?').get(downCase.slug)).visibility, 'public');
            assert.strictEqual(await anonStatus(downCase.api), 200, 'the thread is back');
        });

        await check('a retry that clears a picture its owner wanted link-only or private keeps its board thread hidden', async () => {
            const cases = [await discussed('Wanted link-only', 'unlisted'), await discussed('Wanted private', 'private')];
            state.fail = true;
            for (const c of cases) await review.reviewPaste(t.db, c.paste, c.paste.screenshot_url);
            state.fail = false; state.category = 'fine';
            const out = await createReviewRetry({ db: t.db, review, intervalMs: 0, log: quiet }).runOnce();
            assert.strictEqual(out.cleared, 2);
            for (const c of cases) {
                const row = await t.db.prepare('SELECT visibility FROM pastes WHERE slug = ?').get(c.slug);
                assert.notStrictEqual(row.visibility, 'public');
                assert.strictEqual(await anonStatus(c.api), 404, `${c.slug}: the thread stays hidden`);
            }
        });

        await check('a picture deleted while Vision answers stays off the board; Undo then brings back the public thread', async () => {
            const c = await discussed('Deleted while reviewed');
            state.fail = true;
            await review.reviewPaste(t.db, c.paste, c.paste.screenshot_url);
            state.fail = false; state.category = 'fine';
            let undo = null;
            state.onReview = async () => {
                const gone = await t.get(`/api/pastes/${c.slug}`, { method: 'DELETE', cookies: [`ov_token=${alexJwt}`] });
                assert.strictEqual(gone.status, 200, gone.text);
                undo = gone.json().undo.restore;
            };
            await createReviewRetry({ db: t.db, review, intervalMs: 0, log: quiet }).runOnce();
            assert.ok(undo, 'the delete ran while Vision was answering');
            assert.strictEqual(await anonStatus(c.api), 404, 'a deleted paste\'s thread is not shown by the retry');
            const back = await t.get(undo, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', cookies: [`ov_token=${alexJwt}`] });
            assert.strictEqual(back.status, 200, back.text);
            assert.strictEqual(await anonStatus(c.api), 200, 'Undo restores the public paste and its thread');
        });

        await check('a re-review that hides the picture while a clearing retry finishes keeps it and its thread closed', async () => {
            const c = await discussed('Hidden mid-retry');
            state.fail = true;
            await review.reviewPaste(t.db, c.paste, c.paste.screenshot_url);
            state.fail = false; state.category = 'fine';
            const retry = createReviewRetry({ db: t.db, review, intervalMs: 0, log: quiet });
            const cleared = await review.reviewPaste(t.db, c.paste, c.paste.screenshot_url);
            await review.applyCategory(t.db, c.paste, 'sex_acts');   // a replaced picture's review lands first
            assert.strictEqual(await retry.restore(cleared), false);
            const row = await t.db.prepare('SELECT visibility FROM pastes WHERE slug = ?').get(c.slug);
            assert.strictEqual(row.visibility, 'private');
            assert.strictEqual(await anonStatus(c.api), 404);
        });

        await check('a late fine for the old picture does not reopen a paste whose new picture a newer review hid', async () => {
            const c = await discussed('Censored mid-retry');
            state.fail = true;
            await review.reviewPaste(t.db, c.paste, c.paste.screenshot_url);
            state.fail = false; state.category = 'fine';
            const adminJwt = net.sign({ id: 1, subject_id: alex.subject_id, username: 'alex', display_name: 'Alex', role: 'admin' });
            let censored = null;
            state.onReview = async () => {
                // While Vision looks at the old picture, staff replace it and the new picture's review hides it.
                state.category = 'sex_acts';
                const fd = new FormData();
                fd.append('screenshot', new Blob([PNG], { type: 'image/png' }), 'new.png');
                censored = await t.get(`/api/pastes/${c.slug}/censor`, { method: 'POST', body: fd, cookies: [`ov_token=${adminJwt}`] });
                state.category = 'fine';
            };
            await createReviewRetry({ db: t.db, review, intervalMs: 0, log: quiet }).runOnce();
            assert.ok(censored, 'the newer review ran while the retry waited');
            const row = await t.db.prepare('SELECT visibility, review_status, review_category FROM pastes WHERE slug = ?').get(c.slug);
            assert.deepStrictEqual([row.visibility, row.review_status, row.review_category], ['private', 'hidden', 'sex_acts'], `censor ${censored.status}: ${JSON.stringify(row)}`);
            assert.strictEqual(await anonStatus(`/p/${c.slug}`), 404);
            assert.strictEqual(await anonStatus(c.api), 404);
        });

        await check('two picture replacements answered out of order: the later picture\'s hide stands, and the owner cannot reopen it', async () => {
            const c = await discussed('Censored twice');
            const adminJwt = net.sign({ id: 1, subject_id: alex.subject_id, username: 'alex', display_name: 'Alex', role: 'admin' });
            const censor = async () => {
                const fd = new FormData();
                fd.append('screenshot', new Blob([PNG], { type: 'image/png' }), 'new.png');
                return await t.get(`/api/pastes/${c.slug}/censor`, { method: 'POST', body: fd, cookies: [`ov_token=${adminJwt}`] });
            };
            let second = null;
            state.fail = false; state.category = 'fine';
            state.onReview = async () => { state.category = 'sex_acts'; second = await censor(); state.category = 'fine'; };
            const first = await censor();   // its review answers fine, after the second picture's review hid the paste
            assert.deepStrictEqual([first.status, second && second.status], [200, 200]);
            const row = await t.db.prepare('SELECT visibility, review_status, review_category FROM pastes WHERE slug = ?').get(c.slug);
            assert.deepStrictEqual([row.visibility, row.review_status, row.review_category], ['private', 'hidden', 'sex_acts'], JSON.stringify(row));
            const publish = await t.get(`/api/pastes/${c.slug}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ visibility: 'public' }), cookies: [`ov_token=${alexJwt}`] });
            assert.deepStrictEqual([publish.status, publish.json().code], [409, 'paste.review_hidden'], 'the owner cannot re-publish it');
            assert.strictEqual(await anonStatus(`/p/${c.slug}`), 404);
            assert.strictEqual(await anonStatus(c.api), 404);
        });

        await check('a clearing retry does not publish a picture replaced before its own review answered', async () => {
            const c = await discussed('Replaced before restore');
            state.fail = true;
            await review.reviewPaste(t.db, c.paste, c.paste.screenshot_url);
            state.fail = false; state.category = 'fine';
            const retry = createReviewRetry({ db: t.db, review, intervalMs: 0, log: quiet });
            const cleared = await review.reviewPaste(t.db, c.paste, c.paste.screenshot_url);
            await t.db.prepare('UPDATE pastes SET screenshot_url = ? WHERE id = ?').run('https://openvibe.media/o/med_replaced', c.paste.id);
            assert.strictEqual(await retry.restore(cleared, c.paste.screenshot_url), false);
            assert.strictEqual((await t.db.prepare('SELECT visibility FROM pastes WHERE slug = ?').get(c.slug)).visibility, 'private');
            assert.strictEqual(await anonStatus(c.api), 404);
        });

        await check('an owner who makes a pending picture private through the paste API keeps it private when a retry clears it', async () => {
            const c = await discussed('Kept private via the paste API');
            state.fail = true;
            await review.reviewPaste(t.db, c.paste, c.paste.screenshot_url);
            const r = await t.get(`/api/pastes/${c.slug}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ visibility: 'private' }), cookies: [`ov_token=${alexJwt}`] });
            assert.strictEqual(r.status, 200, r.text);
            state.fail = false; state.category = 'fine';
            await createReviewRetry({ db: t.db, review, intervalMs: 0, log: quiet }).runOnce();
            const row = await t.db.prepare('SELECT visibility, review_status FROM pastes WHERE slug = ?').get(c.slug);
            assert.deepStrictEqual([row.visibility, row.review_status], ['private', 'clear']);
            assert.strictEqual(await shareAudience(c.slug), 'private', 'the share row stays private');
            assert.strictEqual(await anonStatus(`/p/${c.slug}`), 404, 'nobody else can open it');
            assert.strictEqual(await anonStatus(c.api), 404, 'its board thread stays hidden');
        });

        await check('a link-only picture whose replacement could not be reviewed comes back link-only, not as it was uploaded', async () => {
            const c = await discussed('Link-only, then censored');
            const r = await share(alexJwt, c.slug, { audience: 'link' });
            assert.strictEqual(r.status, 200, r.text);
            const adminJwt = net.sign({ id: 1, subject_id: alex.subject_id, username: 'alex', display_name: 'Alex', role: 'admin' });
            const fd = new FormData();
            fd.append('screenshot', new Blob([PNG], { type: 'image/png' }), 'new.png');
            state.fail = true;
            const censored = await t.get(`/api/pastes/${c.slug}/censor`, { method: 'POST', body: fd, cookies: [`ov_token=${adminJwt}`] });
            assert.strictEqual(censored.status, 200, censored.text);
            state.fail = false; state.category = 'fine';
            await createReviewRetry({ db: t.db, review, intervalMs: 0, log: quiet }).runOnce();
            const row = await t.db.prepare('SELECT visibility, review_status FROM pastes WHERE slug = ?').get(c.slug);
            assert.deepStrictEqual([row.visibility, row.review_status], ['unlisted', 'clear']);
            assert.strictEqual(await shareAudience(c.slug), 'link');
            assert.strictEqual(await anonStatus(c.api), 404, 'a link-only paste has no board thread');
        });

        await check('a failed review whose share row could not be closed still keeps the picture its owner\'s alone', async () => {
            const c = await discussed('Share close failed');
            state.fail = true;
            // The database refuses the share row's close on the failure path (a lock timeout, a dropped connection).
            const flaky = new Proxy(t.db, { get(o, k) {
                if (k === 'prepare') return (sql) => (/^UPDATE shares SET audience = 'private'/.test(sql) ? { run: async () => { throw new Error('shares refused'); } } : o.prepare(sql));
                const v = o[k]; return typeof v === 'function' ? v.bind(o) : v;
            } });
            const row = await review.reviewPaste(flaky, c.paste, c.paste.screenshot_url);
            assert.deepStrictEqual([row.visibility, row.review_status], ['private', 'pending']);
            assert.strictEqual(await shareAudience(c.slug), 'public', 'the share row stayed open');
            assert.strictEqual(await anonStatus(`/p/${c.slug}`), 404, 'a signed-out visitor cannot open the unreviewed picture');
            assert.strictEqual(await anonStatus(`/p/${c.slug}/screenshot`), 404, 'nor its picture');
            assert.strictEqual((await as(samJwt, `/p/${c.slug}`)).status, 404, 'nor another person');
            assert.strictEqual((await as(alexJwt, `/p/${c.slug}`)).status, 200, 'its owner still can');
            assert.strictEqual(await anonStatus(c.api), 404, 'and its board thread is hidden');
        });

        // 12-24 audit: Undo of a delete read the share row as the paste's audience, so a row the review failed to close
        // (closeShares refused by the database) republished the picture the review hid, and its board thread with it.
        limitClock += 61 * 1000;
        const refuseShareClose = new Proxy(t.db, { get(o, k) {
            if (k === 'prepare') return (sql) => (/^UPDATE shares SET audience = 'private'/.test(sql) ? { run: async () => { throw new Error('shares refused'); } } : o.prepare(sql));
            const v = o[k]; return typeof v === 'function' ? v.bind(o) : v;
        } });
        const deleteAndUndo = async (slug, beforeUndo = null) => {
            const gone = await t.get(`/api/pastes/${slug}`, { method: 'DELETE', cookies: [`ov_token=${alexJwt}`] });
            assert.strictEqual(gone.status, 200, gone.text);
            if (beforeUndo) await beforeUndo();
            const back = await t.get(gone.json().undo.restore, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', cookies: [`ov_token=${alexJwt}`] });
            assert.strictEqual(back.status, 200, back.text);
            return back.json().paste;
        };
        const staysClosed = async (c, label) => {
            const row = await t.db.prepare('SELECT visibility, hand_audience, deleted_at FROM pastes WHERE slug = ?').get(c.slug);
            assert.strictEqual(row.deleted_at, null, `${label}: Undo brought the paste back`);
            assert.strictEqual(row.visibility, 'private', `${label}: the paste stays private`);
            assert.notStrictEqual(row.hand_audience, 'public', `${label}: Undo recorded no public choice`);
            assert.strictEqual(await shareAudience(c.slug), 'private', `${label}: the share row is closed now`);
            assert.strictEqual(await anonStatus(`/p/${c.slug}`), 404, `${label}: a signed-out visitor cannot open it`);
            assert.strictEqual((await as(samJwt, `/p/${c.slug}`)).status, 404, `${label}: nor another person`);
            assert.strictEqual((await as(alexJwt, `/p/${c.slug}`)).status, 200, `${label}: its owner still can`);
            assert.ok(!(await as(null, '/api/pastes')).json().pastes.some((x) => x.slug === c.slug), `${label}: not in the public list`);
            assert.strictEqual(await anonStatus(c.api), 404, `${label}: its board thread stays hidden`);
            assert.ok(!(await onBoard(c.item)), `${label}: and out of the board list`);
        };

        await check('sex_acts whose share row could not be closed: delete then Undo keeps the picture private', async () => {
            const c = await discussed('Hidden, share left open');
            await assert.rejects(review.applyCategory(refuseShareClose, c.paste, 'sex_acts'), /shares refused/);
            assert.strictEqual(await shareAudience(c.slug), 'public', 'the share row stayed open');
            const back = await deleteAndUndo(c.slug, async () => {
                // The share row cannot be closed during Undo either: the Undo fails and the paste stays deleted, never public.
                await assert.rejects(require('../server/pastes/store').unhide(refuseShareClose, c.paste.id), /shares refused/);
                const row = await t.db.prepare('SELECT visibility, deleted_at FROM pastes WHERE slug = ?').get(c.slug);
                assert.ok(row.deleted_at, 'still deleted after the failed Undo');
                assert.strictEqual(row.visibility, 'private');
            });
            assert.strictEqual(back.visibility, 'private', 'the Undo answer says private');
            await staysClosed(c, 'sex_acts');
        });

        await check('pending whose share row could not be closed: delete then Undo keeps it private, a clearing retry still restores it', async () => {
            const c = await discussed('Pending, share left open');
            state.fail = true;
            await review.reviewPaste(refuseShareClose, c.paste, c.paste.screenshot_url);
            assert.strictEqual(await shareAudience(c.slug), 'public', 'the share row stayed open');
            await deleteAndUndo(c.slug);
            await staysClosed(c, 'pending');
            state.fail = false; state.category = 'fine';
            await createReviewRetry({ db: t.db, review, intervalMs: 0, log: quiet }).runOnce();
            const row = await t.db.prepare('SELECT visibility, review_status FROM pastes WHERE slug = ?').get(c.slug);
            assert.deepStrictEqual([row.visibility, row.review_status], ['public', 'clear'], 'the owner\'s public choice comes back once cleared');
            assert.strictEqual(await shareAudience(c.slug), 'public');
            assert.strictEqual(await anonStatus(c.api), 200, 'and its board thread with it');
        });

        await check('Undo of a review-held paste whose share-row close fails says we could not restore it, try again, and stays deleted for the retry', async () => {
            const c = await discussed('Held, share close fails on Undo');
            await assert.rejects(review.applyCategory(refuseShareClose, c.paste, 'sex_acts'), /shares refused/);
            assert.strictEqual(await shareAudience(c.slug), 'public', 'the share row stayed open');
            const gone = await t.get(`/api/pastes/${c.slug}`, { method: 'DELETE', cookies: [`ov_token=${alexJwt}`] });
            assert.strictEqual(gone.status, 200, gone.text);
            const { createPasteService } = require('../server/pastes/service');
            const svc = createPasteService({ db: refuseShareClose });
            await assert.rejects(svc.restore({ kind: 'user', subject: alex.subject_id }, c.slug), (e) => {
                assert.strictEqual(e.status, 503, `a readable answer, not a bare 500: ${e && e.stack}`);
                assert.strictEqual(e.body && e.body.error, 'We could not restore it. Try again.');
                return true;
            });
            const row = await t.db.prepare('SELECT visibility, deleted_at FROM pastes WHERE slug = ?').get(c.slug);
            assert.ok(row.deleted_at, 'the failed Undo leaves the paste deleted, so Undo can be tried again');
            assert.strictEqual(row.visibility, 'private');
            assert.strictEqual(await shareAudience(c.slug), 'public', 'the share row was not closed by the failed Undo');
            const back = await t.get(gone.json().undo.restore, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', cookies: [`ov_token=${alexJwt}`] });
            assert.strictEqual(back.status, 200, back.text);
            await staysClosed(c, 'share close fails on Undo, then the retry succeeds');
        });

        await check('migration 0051 hides the board threads the review left on the board before this change', async () => {
            const c = await discussed('Born before');
            state.category = 'sex_acts';
            await review.reviewPaste(t.db, c.paste, c.paste.screenshot_url);
            // As the previous release left it: the paste hidden by the review, its thread still shown.
            await t.db.prepare("UPDATE threads SET deleted_at = NULL WHERE external_key = ?").run(`community:paste:${c.slug}`);
            const keep = await discussed('Born before, fine');
            assert.strictEqual(await anonStatus(c.api), 200);
            await t.db.exec(fs.readFileSync(path.join(__dirname, '..', 'migrations', '0051_review_hidden_paste_threads.sql'), 'utf8'));
            assert.strictEqual(await anonStatus(c.api), 404, 'the hidden picture\'s thread is hidden');
            assert.strictEqual(await anonStatus(keep.api), 200, 'a fine public picture keeps its thread');
        });
    } finally {
        await t.close();
        await new Promise((r) => vision.close(r));
        done();
    }
})().catch((e) => { console.error(e); process.exit(1); });
