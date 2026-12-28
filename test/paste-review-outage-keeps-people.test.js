'use strict';
// A picture made for named people, or offered to somebody, while the image review cannot answer (audit 12-24): it is
// private and only its owner's while the review is pending, and it keeps the people it names and its pending transfer,
// so the retry that clears it gives it back to exactly them. A review that finds hidden content still removes them.
const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const { boot, check, done } = require('./helpers/app');
const { createPasteReview } = require('../server/pastes/review');
const { createReviewRetry } = require('../server/pastes/review-retry');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const quiet = { log() {}, warn() {}, error() {} };

(async () => {
    // Vision stand-in: a token, then the category asked for, or 503 while it is down.
    const state = { category: 'fine', fail: true };
    const vision = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
            const send = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
            if (req.url === '/oauth/token') return send(200, { access_token: 'svc-vision', token_type: 'Bearer', expires_in: 300 });
            if (req.url === '/api/v1/review') return state.fail ? send(503, { code: 'vision.review_unavailable' }) : send(201, { category: state.category, report: null });
            send(404, {});
        });
    });
    await new Promise((r) => vision.listen(0, '127.0.0.1', r));
    const visionBase = `http://127.0.0.1:${vision.address().port}`;
    const review = createPasteReview({
        config: { vision: { url: visionBase }, oauth: { clientId: 'community', clientSecret: 'shh' }, networkInternalUrl: visionBase },
        fetchImpl: fetch, log: quiet,
    });
    const media = { async upload({ mime }) { return { url: `https://openvibe.media/o/med_${crypto.randomBytes(10).toString('hex')}`, media_ref: 'med_x', size: PNG.length, mime }; } };
    const t = await boot({ pasteLimits: { cooldownSeconds: 0 }, appOpts: { media, review, startSharingWorker: false } });
    const net = t.network;
    const mk = (id, username) => {
        const u = net.addUser({ network_user_id: id, username, display_name: username });
        return { ...u, jwt: net.sign({ id, subject_id: u.subject_id, username, display_name: username, role: 'user' }) };
    };
    const alex = mk(71, 'alex'), sam = mk(72, 'sam'), kim = mk(73, 'kim');
    const as = (who, p, opts = {}) => t.get(p, { ...opts, cookies: who ? [`ov_token=${who.jwt}`] : [] });
    const upload = async (fields) => {
        const fd = new FormData();
        fd.append('keep_both', '1');
        for (const [k, v] of Object.entries(fields)) fd.append(k, String(v));
        fd.append('screenshot', new Blob([PNG], { type: 'image/png' }), 'shot.png');
        const r = await as(alex, '/api/pastes/screenshot', { method: 'POST', body: fd });
        assert.strictEqual(r.status, 201, r.text);
        return r.json();
    };
    const accept = (slug, id, who) => as(who, `/api/v1/paste/${encodeURIComponent(slug)}/share/transfer/accept`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-requested-with': 'ov-share' }, body: JSON.stringify({ transfer_id: id }),
    });
    const members = async (slug) => (await t.db.prepare("SELECT subject FROM share_members WHERE service = 'community' AND kind = 'paste' AND resource_id = ?").all(slug)).map((m) => m.subject.id);
    const transferState = async (id) => (await t.db.prepare('SELECT state FROM share_transfers WHERE id = ?').get(id)).state;
    const audience = async (slug) => (await t.db.prepare("SELECT audience FROM shares WHERE service = 'community' AND kind = 'paste' AND resource_id = ?").get(slug)).audience;
    const retry = () => createReviewRetry({ db: t.db, review, intervalMs: 0, log: quiet }).runOnce();
    const pageOf = async (slug) => `/p/${encodeURIComponent(await require('../server/pastes/store').canonicalForRef(t.db, slug))}`;

    try {
        let forSam, gift, giftTransfer;
        await check('while the review cannot answer, a picture for named people keeps them and is its owner\'s alone', async () => {
            state.fail = true;
            const made = await upload({ title: 'For Sam', audience: 'people', members: '@sam' });
            forSam = made.paste.slug;
            assert.strictEqual(made.paste.review_status, 'pending');
            assert.deepStrictEqual(await members(forSam), [sam.subject_id], 'Sam is still on its list');
            assert.strictEqual(await audience(forSam), 'private', 'the share row is private while it is pending');
            assert.strictEqual((await as(sam, await pageOf(forSam))).status, 404, 'Sam cannot open it yet');
            assert.strictEqual((await as(alex, await pageOf(forSam))).status, 200, 'its owner can');
        });

        await check('while the review cannot answer, a picture offered to somebody keeps the offer, and it cannot be taken yet', async () => {
            const made = await upload({ title: 'For Kim', visibility: 'private', transfer_to: '@kim' });
            gift = made.paste.slug; giftTransfer = made.transfer.id;
            assert.strictEqual(made.paste.review_status, 'pending');
            assert.strictEqual(await transferState(giftTransfer), 'pending', 'the offer is still there');
            const early = await accept(gift, giftTransfer, kim);
            assert.deepStrictEqual([early.status, early.json().code], [409, 'paste.review_hidden'], early.text);
            assert.strictEqual(await transferState(giftTransfer), 'pending', 'a refused accept leaves the offer');
            assert.strictEqual((await t.db.prepare('SELECT owner_subject FROM pastes WHERE slug = ?').get(gift)).owner_subject, alex.subject_id);
            assert.strictEqual((await as(kim, await pageOf(gift))).status, 404, 'Kim cannot open it yet');
        });

        await check('the retry that clears them gives each back to the same people', async () => {
            state.fail = false; state.category = 'fine';
            const out = await retry();
            assert.strictEqual(out.cleared, 2, JSON.stringify(out));
            assert.strictEqual(await audience(forSam), 'people');
            assert.deepStrictEqual(await members(forSam), [sam.subject_id]);
            assert.strictEqual((await as(sam, await pageOf(forSam))).status, 200, 'Sam opens it');
            assert.strictEqual((await as(kim, await pageOf(forSam))).status, 404, 'nobody else does');
            const took = await accept(gift, giftTransfer, kim);
            assert.strictEqual(took.status, 200, took.text);
            assert.strictEqual((await t.db.prepare('SELECT owner_subject FROM pastes WHERE slug = ?').get(gift)).owner_subject, kim.subject_id);
        });

        await check('a retry that finds hidden content still removes the people and the offer', async () => {
            state.fail = true;
            const made = await upload({ title: 'For Sam and Kim', audience: 'people', members: '@sam' });
            const offer = await as(alex, `/api/v1/paste/${encodeURIComponent(made.paste.slug)}/share/transfer`, {
                method: 'POST', headers: { 'content-type': 'application/json', 'x-requested-with': 'ov-share' }, body: JSON.stringify({ to: '@kim' }),
            });
            assert.strictEqual(offer.status, 201, offer.text);
            state.fail = false; state.category = 'sex_acts';
            const out = await retry();
            assert.strictEqual(out.closed, 1, JSON.stringify(out));
            assert.deepStrictEqual(await members(made.paste.slug), []);
            assert.strictEqual(await transferState(offer.json().transfer.id), 'cancelled');
            assert.strictEqual((await as(sam, await pageOf(made.paste.slug))).status, 404);
        });
    } finally {
        await t.close();
        await new Promise((r) => vision.close(r));
        done();
    }
})().catch((e) => { console.error(e); process.exit(1); });
