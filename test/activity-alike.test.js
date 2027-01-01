'use strict';
/**
 * GET /api/v1/activity marks pastes that are alike (server/activity/service.js markAlike): each paste entry carries
 * `alike` ({ key, count } from server/pastes/alike.js groups, or null when it stands alone), worked out over the newest
 * window /pastes folds (an entry older than it is null: its key would open nothing), so the feed (OpenVibe.Network collects this) can stand the thirteen
 * Muse invite codes of 12-28 as one card too. Private, unlisted, locked and 18+ pastes never count toward a public mark:
 * an 18+ paste never appears as a feed entry, so it must not make a feed-safe one look like one of a group it is part of.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

// #816's list (test/pastes-offers.test.js), seen live on 2026-12-28, newest first, all by signed-out people.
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

(async () => {
    const t = await boot({ appOpts: { startPasteAlikeBackfill: false, startRelay: false, startSharingWorker: false } });
    const store = require('../server/pastes/store');

    let n = 0;
    const add = async (minutesAgo, title, { content = 'see the title', visibility = 'public', prefix = 'aa', nsfw = false } = {}) => {
        const row = await store.insertPaste(t.db, { slug: `${prefix}-${++n}`, owner_subject: null, origin: 'user', type: 'paste', title, content, language: 'text', visibility, is_nsfw: nsfw ? 1 : 0 });
        await t.db.prepare('UPDATE pastes SET created_at = ? WHERE id = ?').run(at(minutesAgo), row.id);
        return row;
    };
    const activity = async (q = 'limit=200') => {
        const r = await t.get(`/api/v1/activity?${q}`);
        assert.strictEqual(r.status, 200);
        return r.json().items.filter((i) => i.type === 'paste');
    };

    const rows = [];
    for (const [i, title] of ADVERTS.entries()) rows.push(await add(10 + i * 60, title));
    for (const [i, title] of ALONE.entries()) rows.push(await add(10 + ADVERTS.length * 60 + i * 60, title, { content: title ? `${title}: my own words ${i}` : 'a note to myself' }));
    const muse = rows.filter((r) => /Muse/.test(r.title)).map((r) => r.slug);

    let key;
    await check('activity-alike-fixture: the thirteen Muse codes carry { key, count: 12 }, the key /pastes opens; the rest null', async () => {
        const html = (await t.get('/pastes')).text;
        key = /href="\/pastes\?open=([0-9a-f]{16})#alike-\1"[^>]*>12 more like this/.exec(html)[1];
        const items = await activity();
        const ours = items.filter((i) => rows.some((r) => r.slug === i.id));
        assert.strictEqual(ours.length, rows.length, 'every paste keeps its entry: nothing is dropped');
        assert.strictEqual(muse.length, 13);
        for (const i of ours) {
            if (muse.includes(i.id)) assert.deepStrictEqual(i.alike, { key, count: 12 }, i.title);
            else assert.strictEqual(i.alike, null, `${i.title}: two Pickle and two RE100 are under three, the rest no offers`);
        }
    });

    await check('activity-alike-alone: a paste that stands alone says alike: null', async () => {
        await add(5, 'Notes from the garden', { content: 'The tomatoes came up early this year, and the beans climbed the fence before anyone tied them.' });
        const item = (await activity()).find((i) => i.title === 'Notes from the garden');
        assert.ok(item, 'listed');
        assert.ok(Object.prototype.hasOwnProperty.call(item, 'alike'), 'the field is there');
        assert.strictEqual(item.alike, null);
    });

    await check('activity-alike-private: a private, an unlisted and a locked one beside two public ones make no group', async () => {
        await add(6, 'Zeta invite code QQ12AB — 3 uses left');
        await add(7, 'Zeta invite code WW34CD — free');
        await add(8, 'Zeta invite code PR56EF — private', { visibility: 'private' });
        await add(9, 'Zeta invite code UN78GH — unlisted', { visibility: 'unlisted' });
        const locked = await add(9, 'Zeta invite code LK90IJ — locked');
        await t.db.prepare('UPDATE pastes SET locked = TRUE WHERE id = ?').run(locked.id);
        const zeta = (await activity()).filter((i) => /^Zeta/.test(i.title));
        assert.ok(!zeta.some((i) => /private|unlisted/.test(i.title)), 'private and unlisted pastes never leave');
        assert.ok(zeta.filter((i) => !/locked/.test(i.title)).length === 2, 'the two public ones are listed');
        assert.ok(zeta.every((i) => i.alike === null), 'two public ones are under three: alone');
    });

    await check('activity-alike-nsfw: an 18+ paste beside feed-safe ones never counts toward their mark, in the feed or on /pastes', async () => {
        // Two feed-safe Omega codes and one 18+ Omega code: under three feed-safe alike, so no group at all.
        await add(12, 'Omega invite code OM12AB — 3 uses left');
        await add(13, 'Omega invite code OM34CD — free');
        const omegaAdult = await add(11, 'Omega invite code OM56EF — adults only', { nsfw: true });
        // Three feed-safe Sigma codes and one 18+ Sigma code: a group of the three alone, count 2, never 3.
        const sigma = [];
        for (const [i, code] of ['SG12AB', 'SG34CD', 'SG56EF'].entries()) sigma.push((await add(14 + i, `Sigma invite code ${code} — ${i} uses left`)).slug);
        const sigmaAdult = await add(10, 'Sigma invite code SG78GH — adults only', { nsfw: true });

        const items = await activity();
        const omega = items.filter((i) => /^Omega/.test(i.title));
        assert.strictEqual(omega.length, 2, 'the 18+ one is no feed entry');
        assert.ok(omega.every((i) => i.alike === null), 'two feed-safe ones beside an 18+ one: alone, not one of three');
        const sig = items.filter((i) => sigma.includes(i.id));
        assert.strictEqual(sig.length, 3);
        assert.ok(sig.every((i) => i.alike && i.alike.count === 2 && i.alike.key === sig[0].alike.key), 'three feed-safe ones: one group, count 2, the 18+ one uncounted');
        assert.ok(!items.some((i) => i.id === sigmaAdult.slug), 'the 18+ Sigma paste never appears as an entry');

        // The same exclusion on /pastes' own list (feed parity): the 18+ pastes are still listed there, standing alone.
        const list = (await t.get('/api/pastes?limit=200&type=paste')).json().pastes;
        const bySlug = new Map(list.map((p) => [p.slug, p]));
        assert.ok(bySlug.has(omegaAdult.slug) && bySlug.has(sigmaAdult.slug), 'still listed on /pastes, as their own cards');
        assert.ok(!bySlug.get(omegaAdult.slug).alike && !bySlug.get(sigmaAdult.slug).alike, 'the 18+ ones carry no alike mark');
        assert.ok(sigma.every((s) => bySlug.get(s).alike && bySlug.get(s).alike.count === 2 && bySlug.get(s).alike.key === sig[0].alike.key), '/pastes count and key are the feed ones');
        assert.ok(omega.every((i) => !bySlug.get(i.id).alike), 'the two Omega pastes stand alone there too');
    });

    await check('activity-alike-second-page: a poll since the last one marks a new code as one of the group, same key, hidden ones uncounted', async () => {
        const since = new Date(Date.now() - 2 * 60_000).toISOString();
        await add(1, 'Muse invite code ZX81QP — private one', { visibility: 'private' });
        await add(1, 'Muse invite code ZX81QR — unlisted one', { visibility: 'unlisted' });
        const fresh = await add(0, 'Muse invite code NEW123 — 5 spots');
        const page = await activity(`since=${encodeURIComponent(since)}&limit=50`);
        assert.deepStrictEqual(page.map((i) => i.id), [fresh.slug], 'the second page holds only what is new');
        assert.deepStrictEqual(page[0].alike, { key, count: 13 }, 'counted with the twelve before it, not the private or unlisted');
        const top = await activity('limit=1');
        assert.deepStrictEqual(top.map((i) => [i.id, i.alike]), [[fresh.slug, { key, count: 13 }]], 'a page of one still knows its group');
    });

    await check('activity-alike-older-group-link-resolves: a mark is only a group /pastes?open=<key> opens; three alike behind the 200-paste window are null', async () => {
        const catalog = require('../server/pastes/catalog');
        const ids = (html) => [...html.matchAll(/data-ov-view="community:paste:([\w-]+)"/g)].map((m) => m[1]);
        // Two days old: inside the 7 days groups() folds, older than everything above.
        const kappa = [];
        for (const [i, title] of ['Kappa invite code KP12AB — 3 uses left', 'Kappa invite code KP34CD — free', 'Kappa invite code KP56EF — last one'].entries()) {
            kappa.push((await add(2 * 1440 + i, title, { prefix: 'kp' })).slug);
        }
        const opens = async (items) => {
            for (const i of items.filter((x) => x.alike)) {
                catalog.reset();
                const shown = ids((await t.get(`/pastes?open=${i.alike.key}`)).text);
                const members = items.filter((x) => x.alike && x.alike.key === i.alike.key).map((x) => x.id);
                assert.strictEqual(members.length, i.alike.count + 1, `${i.title}: the page holds the whole group`);
                for (const id of members) assert.ok(shown.includes(id), `${i.title}: /pastes?open=${i.alike.key} shows ${id}`);
            }
        };

        // Control: all three inside the window carry { key, count: 2 }, and the key opens all three.
        let items = await activity('limit=1000');
        const inside = items.filter((i) => kappa.includes(i.id));
        assert.strictEqual(inside.length, 3);
        const k = inside[0].alike && inside[0].alike.key;
        assert.ok(k, 'inside the window they are a group');
        assert.ok(inside.every((i) => i.alike && i.alike.key === k && i.alike.count === 2));
        catalog.reset();
        const shown = ids((await t.get(`/pastes?open=${k}`)).text);
        assert.deepStrictEqual(shown.filter((s) => kappa.includes(s)), kappa, 'the key opens all three, newest first');
        await opens(items);

        // 200 newer unrelated pastes fill the window /pastes folds: the three are still listed, now with no mark.
        for (let i = 0; i < 200; i++) await add(0, `Filler note ${i}`, { content: `note ${i}`, prefix: 'fl' });
        items = await activity('limit=1000');
        const behind = items.filter((i) => kappa.includes(i.id));
        assert.strictEqual(behind.length, 3, 'every paste keeps its entry');
        assert.deepStrictEqual(behind.map((i) => i.alike), [null, null, null], 'older than the window: no group /pastes could open');
        catalog.reset();
        const page = ids((await t.get(`/pastes?open=${k}`)).text);
        assert.deepStrictEqual(page.filter((s) => kappa.includes(s)), [], '/pastes opens nothing for them now');
        await opens(items);
    });

    await t.close();
    done();
})().catch((err) => { console.error(err); process.exit(1); });
