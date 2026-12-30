'use strict';
/**
 * Offers stand as one card (server/pastes/alike.js offerOf; 12-28: seven of the newest twelve on /pastes were still
 * invite codes for one product, each worded its own way, so the wording fold left them apart). A paste whose title (or,
 * untitled, its first line) says invite, referral or promo code or link is alike with the others that name the same
 * thing or carry the same outside address. Each page of /pastes is a full page of cards after folding, and the pages
 * after it neither show a folded paste again nor lose one.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

// Seen live on 2026-12-28 11:45, newest first, all by signed-out people (the title is what a card shows).
const ADVERTS = [
    'Muse invite code 4VVY5O — about 7 spots left',
    'Pickle(피클) invite link CRCWRR6L — both sides get 1 reset tic…',
    '공장 사장님 소개 1억 원 드립니다 — RE100에너지',
    'Muse invite code 8AKKY5 — free, 1B tokens both sides, redeem…',
    'Muse invite codes: DHMTI4, XLEN54, 0MNTQA',
    'Muse invite code JODYRC — 1B Muse tokens each, enter within…',
    '내 공장 소개도 1억 원 드립니다 — RE100에너지',
    'Muse invite code XXEPIX',
    'Muse invite code: ARUIAW — remaining uses unknown (27 Dec 20…',
    'Muse invite code Q0XT9O — free, both sides 1B tokens (Dec 27…',
    'Muse invite code 9FQLN6 - LAST SPOT (1 use left, Dec 27 2026…',
    'Muse invite code: SN3AXD, 10 uses left (27 Dec 2026)',
    'Meta Muse 邀请码',
    'Muse invite code: BG00W4',
    'Pickle (Korea) invite link — 5 spots left, both sides get a…',
    'Free Muse invite code KBHUAA — 10 uses left / 免费邀请码还剩10次',
    'Codice invito Muse Italia - 1 miliardo di token, regola 48 o…',
];
const ALONE = ['Estimating Size, Price, and Color Without Rushing the First…', 'Calcula ValorHoy — calculadoras y conversores',
    'Diário de uma noite de desenho às cegas com amigos', 'Maticus Reply', '', 'Cozmo prompt', 'Cozmo Update', 'Best Cozmo Script EVARR'];

const at = (minutesAgo) => new Date(Date.now() - minutesAgo * 60_000).toISOString().replace('T', ' ').slice(0, 19);
const cards = (html) => (html.match(/class="card-link"/g) || []).length;
const mores = (html) => [...html.matchAll(/>(\d+) more like this</g)].map((m) => Number(m[1]));
const ids = (html) => [...html.matchAll(/data-ov-view="community:paste:([\w-]+)"/g)].map((m) => m[1]);
const pagesOf = (html) => Number((/Page \d+ of (\d+)/.exec(html) || [0, 1])[1]);

(async () => {
    const t = await boot({ appOpts: { startPasteAlikeBackfill: false } });
    const alike = require('../server/pastes/alike');
    const store = require('../server/pastes/store');
    const catalog = require('../server/pastes/catalog');
    const sam = t.network.addUser({ network_user_id: 9, username: 'sam', display_name: 'Sam' });
    const pat = t.network.addUser({ network_user_id: 11, username: 'pat', display_name: 'Pat' });

    let n = 0;
    const add = async (minutesAgo, title, content = 'see the title', owner = null, prefix = 'of') => {
        const row = await store.insertPaste(t.db, { slug: `${prefix}-${++n}`, owner_subject: owner, origin: 'user', type: 'paste', title, content, language: 'text', visibility: 'public' });
        await t.db.prepare('UPDATE pastes SET created_at = ? WHERE id = ?').run(at(minutesAgo), row.id);
        return row;
    };
    // A new list: every paste before it goes private, so each list below holds exactly its own rows.
    const fresh = async () => { await t.db.prepare("UPDATE pastes SET visibility = 'private'").run(); catalog.reset(); };

    const rows = [];
    for (const [i, title] of ADVERTS.entries()) rows.push(await add(i * 60, title));
    for (const [i, title] of ALONE.entries()) rows.push(await add(ADVERTS.length * 60 + i * 60, title, title ? `${title}: my own words ${i}` : 'a note to myself'));
    const muse = rows.filter((r) => /Muse/.test(r.title)).map((r) => r.slug);

    await check('the twelve-card list of 12-28: Muse, Pickle and RE100에너지 are the groups; the rest are no offers', async () => {
        const offers = rows.map((r) => ({ id: r.slug, offer: alike.offerOf(r) })).filter((x) => x.offer);
        assert.strictEqual(offers.length, ADVERTS.length, 'every advert is an offer, in English, Korean, Chinese and Italian');
        const named = alike.offerThings(offers);
        const groups = {};
        for (const [slug, thing] of named) (groups[thing] = groups[thing] || []).push(slug);
        assert.deepStrictEqual(Object.keys(groups).sort(), ['w:muse', 'w:pickle', 'w:re100에너지']);
        assert.deepStrictEqual(groups['w:muse'], muse);
        assert.strictEqual(muse.length, 13);
        assert.strictEqual(groups['w:pickle'].length, 2);
        assert.strictEqual(groups['w:re100에너지'].length, 2);
        assert.ok(rows.slice(ADVERTS.length).every((r) => alike.offerOf(r) === null), 'not adverts: never offers');
    });

    let key;
    await check('/pastes: the thirteen Muse codes are one card, "12 more like this"; two Pickle and two RE100 stay apart (under three)', async () => {
        const r = await t.get('/pastes');
        assert.strictEqual(r.status, 200);
        assert.ok(r.text.includes(`${rows.length} pastes by people`), 'the number under the title counts pastes');
        assert.deepStrictEqual(mores(r.text), [12]);
        assert.strictEqual(cards(r.text), rows.length - 12);
        assert.deepStrictEqual(ids(r.text).filter((s) => muse.includes(s)), [muse[0]], 'the newest stands for them');
        for (const title of ALONE.filter(Boolean)) assert.ok(r.text.includes(title.replace(/&/g, '&amp;')), title);
        assert.ok(!/spam|advert|junk/i.test(r.text.slice(r.text.indexOf('id="results"'))), 'no word judges them');
        key = /href="\/pastes\?open=([0-9a-f]{16})#alike-\1"[^>]*>12 more like this/.exec(r.text)[1];
        const open = await t.get(`/pastes?open=${key}`);
        assert.deepStrictEqual(ids(open.text).filter((s) => muse.includes(s)), muse, 'opened in place, newest first');
        const api = (await t.get('/api/pastes?limit=50&type=paste')).json();
        assert.ok(api.pastes.filter((p) => muse.includes(p.slug)).every((p) => p.alike && p.alike.count === 12 && p.alike.key === key));
        assert.ok(api.pastes.filter((p) => !muse.includes(p.slug)).every((p) => !p.alike));
    });

    await check('a hundred offers: four things in four languages, 25 each, fold to four cards; one address folds untitled ones', async () => {
        await fresh();
        const things = [(c) => `Kite invite code K${c}X`, (c) => `Loom 초대 코드 L${c}Z`, (c) => `Pebble 招待コード P${c}Q`, (c) => `Código de invitación Tango T${c}W`];
        for (let i = 0; i < 100; i++) await add(i, things[i % 4](i));
        for (let i = 0; i < 3; i++) await add(100 + i, '', `Join with my referral link https://www.ref.example/r/${i}abc\nthanks`);
        for (let i = 0; i < 6; i++) await add(110 + i, `A note about gardening, part ${i}`, `tomatoes ${i}`);
        const head = (await t.get('/api/pastes?limit=200&type=paste')).json().pastes;
        const t0 = Date.now();
        for (let i = 0; i < 20; i++) alike.groups(head.map((p) => ({ ...p, visibility: 'public' })));
        assert.ok(Date.now() - t0 < 1000, `grouping 109 rows twenty times took ${Date.now() - t0} ms`);
        const r = await t.get('/pastes');
        assert.deepStrictEqual(mores(r.text), [24, 24, 24, 24, 2]);
        assert.strictEqual(cards(r.text), 4 + 1 + 6);
        assert.ok(r.text.includes('109 pastes by people'));
    });

    await check('two people\'s "invite" pastes for different things, or two each of the same, never fold', async () => {
        await fresh();
        for (const [i, title] of ['Kite invite code K1A', 'Loom invite code L1B', 'Nova invite code N1C'].entries()) await add(i, title, 'x', sam.subject_id);
        for (let i = 0; i < 2; i++) await add(10 + i, `Kite invite code Q${i}R`, 'x', pat.subject_id);
        for (let i = 0; i < 2; i++) await add(20 + i, `Kite invite code Z${i}Y`);
        const r = await t.get('/pastes');
        assert.deepStrictEqual(mores(r.text), []);
        assert.strictEqual(cards(r.text), 7);
    });

    await check('dotted names: Alpha.ai, Beta.ai, Gamma.ai and Delta.ai codes are four things; Alpha.ai and Alpha are one', async () => {
        await fresh();
        for (const [i, name] of ['Alpha.ai', 'Beta.ai', 'Gamma.ai', 'Delta.ai'].entries()) await add(i, `${name} invite code X${i}Y${i}`);
        let r = await t.get('/pastes');
        assert.deepStrictEqual(mores(r.text), [], 'four products, four cards (the word "ai" names none of them)');
        assert.strictEqual(cards(r.text), 4);
        await fresh();
        for (const [i, name] of ['Alpha.ai', 'Alpha', 'app.alpha.ai'].entries()) await add(i, `${name} invite code Z${i}W${i}`);
        r = await t.get('/pastes');
        assert.deepStrictEqual(mores(r.text), [2], 'one product, however its name is written');
    });

    await check('dotted names in any form: "Invite code for Alpha.ai.", Alpha.Ai, Alpha.co.uk name each their own product, never the shared "ai" or "co"', async () => {
        const shapes = [(n) => `Invite code for ${n}.ai.`, (n) => `${n}.Ai invite code`, (n) => `${n}.co.uk invite code`, (n) => `Invite code for ${n}.com.au!`];
        for (const [s, shape] of shapes.entries()) {
            await fresh();
            for (const [i, name] of ['Alpha', 'Beta', 'Gamma'].entries()) await add(i, `${shape(name)} Q${s}${i}R${i}`);
            const r = await t.get('/pastes');
            assert.deepStrictEqual(mores(r.text), [], `shape ${s}: three products, three cards`);
            assert.strictEqual(cards(r.text), 3);
        }
        await fresh();
        for (const [i, title] of ['Invite code for Alpha.ai.', 'Alpha.Ai invite code', 'Alpha.co.uk invite code'].entries()) await add(i, `${title} Z${i}W${i}`);
        assert.deepStrictEqual(mores((await t.get('/pastes')).text), [2], 'one product, however its name is written');
    });

    await check('window-tail-after-insert: a paste saved while the window is cached never shows another twice or drops it, on any page', async () => {
        await fresh();
        const all = [];
        for (let i = 0; i < 230; i++) all.push((await add(i + 1, `Night notes ${i}`, `words ${i}`, null, 'wt')).slug);
        // The clock stands still: the cached window cannot lapse in the middle of the check, however slow this machine is.
        const real = Date.now, frozen = real();
        Date.now = () => frozen;
        try {
            catalog.reset();
            const first = await t.get('/pastes');
            assert.ok(first.text.includes('230 pastes by people'));
            await add(0, 'A newer paste saved through the API after the window was read', 'newest words', null, 'wt');   // no catalog.reset(): as the API create
            const pages = pagesOf(first.text);
            assert.strictEqual(pages, Math.ceil(230 / 24));
            const seen = [];
            for (let page = 1; page <= pages; page++) {
                const got = ids(page === 1 ? first.text : (await t.get(`/pastes?page=${page}`)).text);
                assert.strictEqual(got.length, page < pages ? 24 : 230 - 24 * (pages - 1), `page ${page} is a full page`);
                seen.push(...got);
            }
            assert.strictEqual(new Set(seen).size, seen.length, 'no paste on two pages');
            assert.deepStrictEqual(seen.slice().sort(), all.slice().sort(), 'none lost');
            const api = await t.get('/api/pastes?limit=5&type=paste&before=junk');
            assert.strictEqual(api.status, 400, 'a cursor that is not one is refused, not read as none');
        } finally { Date.now = real; }
    });

    await check('the pages after the first: full pages of cards, no paste twice, none lost, past the window too', async () => {
        await fresh();
        // 230 newest first: a Muse code at every 4th of the latest 200 (50), two more past them, the rest notes.
        const all = [];
        for (let i = 0; i < 230; i++) {
            const ad = (i < 200 && i % 4 === 0) || i === 210 || i === 220;
            all.push((await add(i, ad ? `Muse invite code M${i}K${i}` : `Night notes ${i}`, ad ? 'x' : `words ${i}`, null, 'pg')).slug);
        }
        const first = await t.get('/pastes');
        assert.ok(first.text.includes('230 pastes by people'));
        assert.deepStrictEqual(mores(first.text), [49]);
        const pages = pagesOf(first.text);
        assert.strictEqual(pages, Math.ceil((230 - 49) / 24), 'the pager counts cards');
        const seen = [];
        for (let page = 1; page <= pages; page++) {
            const html = page === 1 ? first.text : (await t.get(`/pastes?page=${page}`)).text;
            assert.strictEqual(cards(html), page < pages ? 24 : 181 - 24 * (pages - 1), `page ${page} is a full page`);
            seen.push(...ids(html));
        }
        assert.strictEqual(new Set(seen).size, seen.length, 'no paste on two pages');
        const behind = (await t.get(`/pastes?open=${/open=([0-9a-f]{16})/.exec(first.text)[1]}`)).text;
        const members = ids(behind).filter((s) => !ids(first.text).includes(s));
        assert.strictEqual(members.length, 49, 'the folded ones open on the first page');
        assert.deepStrictEqual([...seen, ...members].sort(), all.slice().sort(), 'every paste is on a page or behind its card');
        assert.ok(seen.includes(all[210]) && seen.includes(all[220]), 'past the window: shown, each its own card');
        const every = await t.get('/pastes?every=1&page=2');
        assert.deepStrictEqual(ids(every.text), all.slice(24, 48), '"Show every paste" pages as before');
        await t.get('/pastes?every=0');
    });

    await check('a store that fails answers an error page, never "0 pastes"; an empty one answers 200', async () => {
        await fresh();
        let r = await t.get('/pastes');
        assert.strictEqual(r.status, 200);
        assert.ok(r.text.includes('0 pastes by people'));
        catalog.reset();
        // The last check: the store stays down for the rest of this file.
        require('../server/pastes/source').use({ list: async () => { throw new Error('the store is down'); } });
        r = await t.get('/pastes');
        assert.ok(r.status >= 500, `answered ${r.status}`);
        assert.ok(!r.text.includes('0 pastes'), 'a failed read is not an empty list');
    });

    await t.close();
    done();
})().catch((err) => { console.error(err); process.exit(1); });
