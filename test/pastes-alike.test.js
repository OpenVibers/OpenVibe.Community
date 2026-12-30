'use strict';
/**
 * Near-identical public pastes stand as one card with "N more like this" (server/pastes/alike.js; 12-28: nine to eleven
 * of the newest twelve on /pastes were one invite-code advert). Nothing is dropped: every paste keeps its place in the
 * count and in exactly one page, the link opens the rest in place without a script, a signed-in person's own pastes are
 * never folded away from them, and "Show every paste" is remembered.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

const ad = (code, url) => `Get your free invite code for the new beta today, code ${code} at ${url} — limited spots, join now and share it with your friends`;
const at = (minutesAgo) => new Date(Date.now() - minutesAgo * 60_000).toISOString().replace('T', ' ').slice(0, 19);
const cards = (html) => (html.match(/class="card-link"/g) || []).length;
const mores = (html) => [...html.matchAll(/>(\d+) more like this</g)].map((m) => Number(m[1]));

(async () => {
    const t = await boot({ appOpts: { startPasteAlikeBackfill: false } });
    const alike = require('../server/pastes/alike');
    const store = require('../server/pastes/store');
    const net = t.network;
    const alex = net.addUser({ network_user_id: 7, username: 'alex', display_name: 'Alex' });
    const sam = net.addUser({ network_user_id: 9, username: 'sam', display_name: 'Sam' });
    const pat = net.addUser({ network_user_id: 11, username: 'pat', display_name: 'Pat' });
    const alexJwt = net.sign({ id: 7, subject_id: alex.subject_id, username: 'alex', display_name: 'Alex', role: 'user' });

    let n = 0;
    const add = async (minutesAgo, content, owner = null, title = '') => {
        const row = await store.insertPaste(t.db, { slug: `alike-${++n}`, owner_subject: owner, origin: 'user', type: 'paste', title, content, language: 'text', visibility: 'public' });
        await t.db.prepare('UPDATE pastes SET created_at = ? WHERE id = ?').run(at(minutesAgo), row.id);
        return row;
    };
    // Page 1 (24, newest first): 11 adverts by signed-out people with a new code and link each, 3 of Sam's own between
    // them, Alex's 3 alike notes, a short line 4 times, then the same long text by Sam and by Pat (2 each, 3 on page 1).
    for (let i = 0; i < 11; i++) await add(i * 2, ad(`Xy${i}Q${i * 7}`, `https://invite${i}.example/r/${i}`));
    for (let i = 0; i < 3; i++) await add(i * 2 + 1, `Sam writes a different note number ${i}: ${['the build broke on the arm runner again after the cache moved', 'a recipe for bread with rye flour seeds and a long slow proof overnight', 'what I learned moving our queue from polling to listen and notify'][i]}`, sam.subject_id);
    for (let i = 0; i < 3; i++) await add(30 + i, 'My daily standup notes for the platform team: deploys went well, two reviews open, and the search index rebuild is next on the list', alex.subject_id);
    for (let i = 0; i < 4; i++) await add(33 + i, 'hello there friends');
    const shared = 'A quote I like a lot: the best way to predict the future is to build it yourself with friends who care about the same things';
    await add(37, shared, sam.subject_id); await add(38, shared, pat.subject_id); await add(39, shared, sam.subject_id); await add(40, shared, pat.subject_id);
    // Page 2: Korean and Chinese adverts (3 each, a new code each), and 3 alike adverts from 8 days ago.
    for (let i = 0; i < 3; i++) await add(41 + i, `무료 초대 코드를 받으세요 코드 K${i}Z${i}9 지금 가입하면 친구와 함께 사용할 수 있는 특별한 혜택이 있습니다 서두르세요 한정 수량입니다 https://k${i}.example`);
    for (let i = 0; i < 3; i++) await add(44 + i, `免费邀请码现在领取 Q${i}W${i}8，加入测试版并与朋友分享，名额有限先到先得 https://c${i}.example/x`);
    for (let i = 0; i < 3; i++) await add(8 * 24 * 60 + i, ad(`Old${i}9`, `https://old${i}.example`));
    const TOTAL = n;   // 34

    await check('the key ignores codes, numbers and links, in English, Korean and Chinese; a short line has none', async () => {
        assert.strictEqual(alike.keyOf({ type: 'paste', content: ad('AbX92k', 'https://x.io/1') }), alike.keyOf({ type: 'paste', content: ad('QQ77zz', 'mailto:a@b.co https://y.io/r/22') }));
        assert.strictEqual(alike.keyOf({ type: 'paste', content: 'hello there friends' }), '', 'below the minimum: never folded');
        assert.strictEqual(alike.keyOf({ type: 'screenshot', content: ad('A1', 'https://x.io') }), '', 'text pastes only');
        assert.strictEqual(alike.keyOf({ type: 'paste', locked: true, content: ad('A1', 'https://x.io') }), '', 'a locked paste is not ours to read');
        assert.deepStrictEqual(alike.words('免费邀请码 hello'), ['免', '费', '邀', '请', '码', 'hello'], 'Chinese: each character is a word');
        const other = alike.keyOf({ type: 'paste', content: 'npm ERR! code ERESOLVE unable to resolve dependency tree while resolving the project root package found peer dependency' });
        assert.ok(alike.distance(alike.keyOf({ type: 'paste', content: ad('A1', 'https://x.io') }), other) > 6, 'unrelated text is far apart');
        const ko = (c) => alike.keyOf({ type: 'paste', content: `무료 초대 코드를 받으세요 코드 ${c} 지금 가입하면 친구와 함께 사용할 수 있는 특별한 혜택이 있습니다 서두르세요 한정 수량입니다` });
        assert.ok(ko('AB12') && ko('AB12') === ko('ZZ99'), 'Korean');
    });

    await check('the list JSON carries the group on each member (alike: {count, key}); nothing is dropped', async () => {
        const r = await t.get('/api/pastes?limit=24&type=paste');
        const body = r.json();
        assert.strictEqual(body.pastes.length, 24);
        assert.strictEqual(body.total, TOTAL);
        const ads = body.pastes.filter((p) => /invite code/.test(p.content));
        assert.strictEqual(ads.length, 11);
        assert.ok(ads.every((p) => p.alike && p.alike.count === 10 && p.alike.key === ads[0].alike.key && /^[0-9a-f]{16}$/.test(p.alike.key)));
        assert.ok(body.pastes.filter((p) => /hello there/.test(p.content)).every((p) => !p.alike), 'the short line: never');
        assert.ok(body.pastes.filter((p) => /predict the future/.test(p.content)).every((p) => !p.alike), 'two people, two each: under three alike apiece');
        assert.ok(body.pastes.filter((p) => /standup/.test(p.content)).every((p) => p.alike && p.alike.count === 2), 'the same person, three alike');
    });

    let key;
    await check('folding: the adverts stand as one card, the newest, with "10 more like this"; the page fills up with the rest', async () => {
        const r = await t.get('/pastes');
        assert.strictEqual(r.status, 200);
        assert.ok(r.text.includes(`${TOTAL} pastes by people`), 'the count at the top counts every paste');
        assert.deepStrictEqual(mores(r.text).sort((a, b) => a - b), [2, 2, 2, 10], 'the adverts, Alex\'s notes, the Korean and the Chinese');
        assert.strictEqual(cards(r.text) + 10 + 2 + 2 + 2, TOTAL, 'every paste is a card or behind one: 18 cards, one page');
        assert.strictEqual((r.text.match(/invite code/g) || []).length, 1 + 3, 'one card, and the three from 8 days ago');
        assert.strictEqual((r.text.match(/hello there friends/g) || []).length, 4, 'the short line is never folded');
        key = /href="\/pastes\?open=([0-9a-f]{16})#alike-\1"[^>]*>10 more like this/.exec(r.text)[1];
        assert.ok(r.text.includes(`<article id="alike-${key}" class="card" data-ov-view="community:paste:alike-1">`), 'the newest stands for them');
        assert.ok(r.text.includes('>Show every paste</a>'));
    });

    await check('unfolding: the plain link opens the 11 in place, in time order; "Show less" folds them again', async () => {
        const r = await t.get(`/pastes?open=${key}`);
        assert.strictEqual((r.text.match(/invite code/g) || []).length, 11 + 3);
        assert.deepStrictEqual(mores(r.text), [2, 2, 2]);
        assert.ok(r.text.includes(`href="/pastes#alike-${key}" aria-expanded="true">Show less`));
        const order = [...r.text.matchAll(/data-ov-view="community:paste:alike-(\d+)"/g)].map((m) => Number(m[1]));
        assert.deepStrictEqual(order.slice(0, 14), [1, 12, 2, 13, 3, 14, 4, 5, 6, 7, 8, 9, 10, 11], 'newest first, Sam\'s notes in their places');
        assert.strictEqual(cards(r.text) + 6, TOTAL);
        const bad = await t.get(`/pastes?open=${encodeURIComponent('"><script>')}`);
        assert.deepStrictEqual(mores(bad.text).sort((x, y) => x - y), [2, 2, 2, 10], 'a malformed key opens nothing');
        assert.ok(!bad.text.includes('"><script>'));
    });

    await check('paging: the 34 fold to 18 cards, one page; Korean and Chinese fold, 8-day-old adverts do not', async () => {
        const r = await t.get('/pastes');
        assert.ok(!r.text.includes('rel="next"'), 'one page of cards');
        assert.strictEqual((r.text.match(/free invite code/g) || []).length, 1 + 3, 'older than 7 days: each its own card');
        assert.strictEqual((await t.get('/pastes?page=2')).text.match(/class="card-link"/g), null, 'nothing is left for page 2');
        const p1 = await t.get('/api/pastes?limit=24&offset=0&type=paste'), p2 = await t.get('/api/pastes?limit=24&offset=24&type=paste');
        const slugs = [...p1.json().pastes, ...p2.json().pastes].map((p) => p.slug);
        assert.strictEqual(new Set(slugs).size, TOTAL);
    });

    await check('the owner\'s view: Alex sees each of his own notes; the adverts stay folded for him', async () => {
        const r = await t.get('/pastes', { cookies: [`ov_token=${alexJwt}`] });
        assert.strictEqual((r.text.match(/daily standup/g) || []).length, 3);
        assert.deepStrictEqual(mores(r.text), [10, 2, 2]);
        const anon = await t.get('/pastes');
        assert.strictEqual((anon.text.match(/daily standup/g) || []).length, 1, 'to everyone else, one card');
    });

    await check('"Show every paste" is remembered, and can be switched back', async () => {
        const on = await t.get('/pastes?every=1');
        assert.ok(on.setCookies.some((c) => /^ov_pastes_every=1;/.test(c) && /HttpOnly/i.test(c)));
        const again = await t.get('/pastes');
        assert.strictEqual(cards(again.text), 24);
        assert.deepStrictEqual(mores(again.text), []);
        assert.ok(again.text.includes('every=0">Stack pastes that are alike'));
        await t.get('/pastes?every=0');
        assert.deepStrictEqual(mores((await t.get('/pastes')).text).sort((a, b) => a - b), [2, 2, 2, 10]);
    });

    await check('the home\'s Latest pastes: one advert card with "10 more like this", opening in place on /', async () => {
        const r = await t.get('/');
        const latest = r.text.slice(r.text.indexOf('id="latest"'), r.text.indexOf('id="from-streams"') > 0 ? r.text.indexOf('id="from-streams"') : undefined);
        assert.strictEqual((latest.match(/invite code/g) || []).length, 1);
        assert.ok(latest.includes(`href="/?open=${key}#alike-${key}">10 more like this`));
        const open = await t.get(`/?open=${key}`);
        assert.ok((open.text.match(/invite code/g) || []).length >= 11);
    });

    await check('older pastes get their key in batches; an edit keeps it current', async () => {
        await t.db.prepare('UPDATE pastes SET alike_key = NULL').run();
        while (await alike.backfillBatch(t.db, 10)) { /* a page at a time */ }
        const row = await store.getBySlug(t.db, 'alike-1');
        assert.strictEqual(row.alike_key, alike.keyOf(row));
        assert.strictEqual((await store.getBySlug(t.db, `alike-${11 + 3 + 3 + 1}`)).alike_key, '', 'the short line: computed, none');
        const next = await store.updatePaste(t.db, row.id, { content: 'Something else entirely now, a long note about gardening, tomatoes, compost and the rain this week' });
        assert.notStrictEqual(next.alike_key, row.alike_key);
    });

    await check('a long run without spaces is keyed in linear time: a signed-out paste cannot hold the server', async () => {
        // Before: the e-mail pattern was tried from every place inside one run, so 20,000 Han characters took 8 s on
        // the request's own thread (512 KB, the size limit, took minutes) and every other request waited behind it.
        const content = `${'a'.repeat(30000)} ${'码'.repeat(20000)}`;
        const t0 = Date.now();
        const r = await t.get('/api/pastes', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://openvibe.community' }, body: JSON.stringify({ content, visibility: 'public' }) });
        const took = Date.now() - t0;
        assert.strictEqual(r.status, 201, r.text.slice(0, 200));
        assert.ok(took < 1500, `the signed-out create took ${took} ms`);
        const row = await store.getBySlug(t.db, r.json().slug);
        assert.ok(/^[0-9a-f]{16}$/.test(row.alike_key), 'its key is kept');
        for (const s of ['a.'.repeat(100000), `a@${'b'.repeat(200000)}`, 'aB'.repeat(100000), `x.https://${'y'.repeat(200000)}`, '码'.repeat(60000)]) {
            const t1 = Date.now();
            alike.keyOf({ type: 'paste', content: s });
            assert.ok(Date.now() - t1 < 1000, `${JSON.stringify(s.slice(0, 12))}…: ${Date.now() - t1} ms`);
        }
        assert.strictEqual(alike.keyOf({ type: 'paste', content: ad('A1', 'see (https://x.io/a) or write to me.name+tag@mail.example.com') }), alike.keyOf({ type: 'paste', content: ad('B2', 'see (https://q.example/z) or write to other_person@x.co') }), 'links and addresses are still left out');
    });

    // From here on only these rows are public (the earlier ones go private), so each list below holds exactly them.
    const catalog = require('../server/pastes/catalog');
    const slugOf = (row) => row.slug;
    const ids = (html) => [...html.matchAll(/data-ov-view="community:paste:([\w-]+)"/g)].map((m) => m[1]);
    const railOf = (html) => html.slice(html.indexOf('id="latest"'), html.indexOf('id="from-streams"') > 0 ? html.indexOf('id="from-streams"') : undefined);

    await check('home-interleaved-group: a group at the 1st, 31st and 41st of the latest 48 opens all three, in time order, beside the same cards', async () => {
        await t.db.prepare("UPDATE pastes SET visibility = 'private'").run();
        const rows = [];
        for (let i = 0; i < 48; i++) {
            rows.push([0, 30, 40].includes(i)
                ? await add(i, ad(`Hm${i}X${i * 3}`, `https://home${i}.example/r/${i}`))
                : await add(i, `Other note ${i}`));
        }
        catalog.reset();
        const closed = await t.get('/');
        const rail = railOf(closed.text);
        assert.deepStrictEqual(mores(rail), [2], 'the three stand as one card with "2 more like this"');
        const groupKey = /href="\/\?open=([0-9a-f]{16})#alike-\1">2 more like this/.exec(rail)[1];
        const closedIds = ids(rail);
        assert.deepStrictEqual(closedIds, rows.slice(0, 12).map(slugOf), 'twelve cards: the newest advert and the next eleven');
        const open = railOf((await t.get(`/?open=${groupKey}`)).text);
        assert.strictEqual((open.match(/invite code/g) || []).length, 3, 'all three members, wherever they sit in the window');
        assert.ok(open.includes(`href="/#alike-${groupKey}" aria-expanded="true">Show less`));
        assert.deepStrictEqual(ids(open), [...closedIds, slugOf(rows[30]), slugOf(rows[40])], 'in time order, and no other card pushed out or added');
    });

    await check('streams-text-never-folds: OpenVibe.AI\'s text pastes from streams stand as their own cards; people\'s still fold', async () => {
        const moment = (i) => `Moment from the stream ${i}: the host walked through the new release, answered questions from chat and showed the deploy pipeline step by step`;
        for (let i = 0; i < 3; i++) {
            const row = await store.insertPaste(t.db, { slug: `alike-ai-${i}`, owner_subject: null, origin: 'ai', type: 'paste', title: '', content: moment(i), language: 'text', visibility: 'public' });
            await t.db.prepare('UPDATE pastes SET created_at = ? WHERE id = ?').run(at(0), row.id);
        }
        for (let i = 0; i < 3; i++) await add(0, moment(10 + i));   // the same text by signed-out people: these do fold
        catalog.reset();
        const count = (html) => (html.match(/Moment from the stream/g) || []).length;
        const streams = await t.get('/pastes?from=streams&type=pastes');
        assert.strictEqual(streams.status, 200);
        assert.strictEqual(count(streams.text), 3, 'three stream pastes, three cards');
        assert.deepStrictEqual(mores(streams.text), []);
        const all = await t.get('/pastes?from=all&type=pastes');
        assert.strictEqual(count(all.text), 3 + 1, 'in all: the three from streams apart, the people\'s three as one card');
        assert.deepStrictEqual(mores(all.text), [2, 2], 'and the home test\'s three adverts, one card on the whole list');
        const people = await t.get('/pastes');
        assert.strictEqual(count(people.text), 1, 'people\'s lens: still one card');
        assert.deepStrictEqual(mores(people.text), [2, 2]);
        const search = await t.get(`/pastes?from=streams&q=${encodeURIComponent('Moment from the stream')}`);
        assert.deepStrictEqual(ids(search.text).filter((id) => id.startsWith('alike-ai-')).sort(), ['alike-ai-0', 'alike-ai-1', 'alike-ai-2'], 'a search never folds');
        const api = (await t.get('/api/pastes?origin=ai&type=paste')).json();
        assert.strictEqual(api.pastes.length, 3);
        assert.ok(api.pastes.every((p) => !p.alike), 'the list JSON does not group them either');
    });

    await t.close();
    done();
})().catch((err) => { console.error(err); process.exit(1); });
