'use strict';
/**
 * The pastes' filters in Chrome at 390 and 1280, dark and light (server/render/pages.js browsePage, community.js):
 *  - 390: the search on its own row with one Filters button (44 px) beside it, the first paste above 260 px; the button
 *    opens the kit's sheet with From, Show, Sort and Language, a change applies at once and the sheet stays open, the
 *    button counts what is set, and Back puts the controls and the count back;
 *  - 1280: one row, every control as tall as the search, each saying its own name ("From: People"), no Apply; a
 *    change applies at once; the first row's cards are as tall as the one with "12 more like this", and their preview
 *    fills the room (no hole between title and author);
 *  - without scripts: the filters stand in the page with Apply, and no Filters button.
 * No browser select is in sight with the script: the kit's buttons (ov-forms.js) stand for them.
 */
const assert = require('node:assert/strict');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { boot } = require('./helpers/app');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('pastes-filters-chrome: skipped (no Chrome)'); process.exit(0); }

// Thirteen invite codes stand as one card with "12 more like this" (pastes/alike.js), the newest, first in the grid.
const OFFERS = ['Muse invite code 4VVY5O — about 7 spots left', 'Muse invite code 8AKKY5 — free, 1B tokens both sides, redeem…',
    'Muse invite codes: DHMTI4, XLEN54, 0MNTQA', 'Muse invite code XXEPIX', 'Muse invite code JODYRC — 1B Muse tokens each, enter within…',
    'Muse invite code: ARUIAW — remaining uses unknown (27 Dec 20…', 'Muse invite code Q0XT9O — free, both sides 1B tokens (Dec 27…',
    'Muse invite code 9FQLN6 - LAST SPOT (1 use left, Dec 27 2026…', 'Muse invite code: SN3AXD, 10 uses left (27 Dec 2026)',
    'Muse invite code: BG00W4', 'Free Muse invite code KBHUAA — 10 uses left / 免费邀请码还剩10次', 'Muse invite code ZZ12AB', 'Muse invite code QQ34CD'];
const OTHERS = ['Build log', 'Deploy notes', 'Retry helper', 'Cozmo prompt', 'Shader sketch', 'Maticus Reply', 'SQL for views', 'Release script'];
const CODE = Array.from({ length: 40 }, (_, i) => `const line${i} = step(${i});`).join('\n');

(async () => {
    const t = await boot({ appOpts: { startPasteAlikeBackfill: false } });
    const store = require('../server/pastes/store');
    const rows = [...OFFERS.map((title) => ({ title, content: `${title}\nmore`, language: 'text' })), ...OTHERS.map((title) => ({ title, content: CODE, language: 'javascript' }))];
    for (const [i, r] of rows.entries()) {
        const row = await store.insertPaste(t.db, { slug: `filters-${i}`, owner_subject: null, origin: 'user', type: 'paste', title: r.title, content: r.content, language: r.language, visibility: 'public' });
        // The offers newest, then the others: the "12 more like this" card leads the first row.
        await t.db.prepare('UPDATE pastes SET created_at = ? WHERE id = ?').run(new Date(Date.now() - i * 60_000).toISOString().replace('T', ' ').slice(0, 19), row.id);
    }
    let browser;
    try {
        browser = await h.launch({});
        const ready = (page) => h.eventually(async () => assert.equal(await page.evaluate(`document.querySelectorAll('.filters .ov-sel').length`), 4), { timeout: 8000 });
        const address = (page) => page.evaluate('location.search');
        for (const scheme of ['dark', 'light']) {
            const theme = BUILTIN_THEMES.find((x) => x.id === (scheme === 'light' ? 'paper' : 'vibe'));
            const look = `localStorage.setItem('ov_theme',${JSON.stringify(JSON.stringify({ id: theme.id, variables: theme.variables }))});localStorage.setItem('ov_display',JSON.stringify({scheme:'manual',seasonal:'off',motion:'off'}));`;

            // ── 390: the search, one Filters button, then the pastes ──
            {
                const context = await browser.newContext(), page = await h.openPage(browser, context, { width: 390, height: 844 });
                await page.send('Page.addScriptToEvaluateOnNewDocument', { source: look });
                await page.goto(`${t.base}/pastes`, { maxMs: 8000 });
                await h.eventually(async () => assert.ok(await page.evaluate(`document.querySelector('.filters').hasAttribute('data-live')`)), { timeout: 8000 });
                const label = `390 ${scheme}`;
                const before = await page.evaluate(`(() => {
                    const box = (el) => { const r = el.getBoundingClientRect(); return { top: r.top + scrollY, bottom: r.bottom + scrollY, left: r.left, right: r.right, w: r.width, h: r.height }; };
                    const seen = (el) => !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
                    const btn = document.querySelector('.filters-open');
                    return { search: box(document.querySelector('.filters .search')), btn: seen(btn) ? box(btn) : null,
                        visible: [...document.querySelectorAll('.filters select, .filters .ov-sel, .filters .pick, .filters-apply')].filter(seen).length,
                        card: box(document.querySelector('#results .card')), scroll: document.documentElement.scrollWidth <= innerWidth + 1 };
                })()`);
                assert.ok(before.btn, `${label}: a Filters button`);
                assert.ok(before.btn.w >= 44 && before.btn.h >= 44, `${label}: the Filters button is 44 px, got ${before.btn.w}x${before.btn.h}`);
                assert.ok(Math.abs(before.btn.top - before.search.top) <= 2 && before.btn.left >= before.search.right, `${label}: the button beside the search`);
                assert.equal(before.visible, 0, `${label}: the filters wait in the sheet`);
                assert.ok(before.card.top < 260, `${label}: the first paste starts at ${before.card.top}, above 260 px`);
                assert.ok(before.scroll, `${label}: no sideways scroll`);

                await page.evaluate(`document.querySelector('.filters-open').click()`);
                await h.eventually(async () => assert.ok(await page.evaluate(`document.getElementById('pastes-filters').open`)), { timeout: 8000 });
                // The kit's buttons come with the sheet (ov-forms.js loads when a select is first drawn).
                await ready(page);
                const opened = await page.evaluate(`(() => {
                    const sheet = document.getElementById('pastes-filters');
                    const seen = (el) => el.getClientRects().length > 0;
                    return { picks: [...sheet.querySelectorAll('.pick')].filter(seen).map((p) => p.querySelector('.pick-name').textContent),
                        selects: [...sheet.querySelectorAll('select')].filter(((el) => { const r = el.getBoundingClientRect(), cs = getComputedStyle(el); return r.width > 2 && r.height > 2 && cs.visibility !== 'hidden' && cs.opacity !== '0'; })).length, apply: seen(sheet.querySelector('.filters-apply')),
                        tall: [...sheet.querySelectorAll('.pick')].every((p) => p.getBoundingClientRect().height >= 44) };
                })()`);
                assert.deepEqual(opened.picks, ['From:', 'Show:', 'Sort:', 'Language:'], `${label}: the four filters in the sheet`);
                assert.equal(opened.selects, 0, `${label}: no browser select in sight`);
                assert.equal(opened.apply, false, `${label}: no Apply with the script`);
                assert.ok(opened.tall, `${label}: 44 px rows`);

                const choose = (name, value) => page.evaluate(`(() => { const s = document.querySelector('.filters select[name="${name}"]'); s.value = '${value}'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
                await choose('from', 'all');
                await h.eventually(async () => assert.equal(await address(page), '?from=all'), { timeout: 8000 });
                await choose('sort', 'views');
                await h.eventually(async () => assert.equal(await address(page), '?from=all&sort=views'), { timeout: 8000 });
                const two = await page.evaluate(`({ open: document.getElementById('pastes-filters').open, badge: document.querySelector('.filters-open').getAttribute('data-badge'),
                    clear: !document.querySelector('.filters-clear').hidden, said: document.querySelector('.filters-open').getAttribute('aria-label') })`);
                assert.deepEqual(two, { open: true, badge: '2', clear: true, said: 'Filters, 2 set' }, `${label}: applied at once, the sheet still open, "2" on the button`);

                await page.evaluate('history.back()');
                await h.eventually(async () => assert.equal(await address(page), '?from=all'), { timeout: 8000 });
                await h.eventually(async () => assert.deepEqual(await page.evaluate(`({ sort: document.querySelector('.filters select[name="sort"]').value, from: document.querySelector('.filters select[name="from"]').value,
                    badge: document.querySelector('.filters-open').getAttribute('data-badge') })`), { sort: 'new', from: 'all', badge: '1' }), { timeout: 8000 });

                await page.evaluate(`document.querySelector('.filters-clear').click()`);
                await h.eventually(async () => assert.equal(await address(page), ''), { timeout: 8000 });
                assert.equal(await page.evaluate(`document.querySelector('.filters-open').getAttribute('data-badge')`), '', `${label}: Clear sets them back`);
                await page.close(); await context.dispose();
            }

            // ── 1280: one row; the first row's cards without a hole ──
            {
                const context = await browser.newContext(), page = await h.openPage(browser, context, { width: 1280, height: 900 });
                await page.send('Page.addScriptToEvaluateOnNewDocument', { source: look });
                await page.goto(`${t.base}/pastes`, { maxMs: 8000 });
                await ready(page);
                const label = `1280 ${scheme}`;
                const row = await page.evaluate(`(() => {
                    const seen = (el) => el.getClientRects().length > 0;
                    const parts = [document.querySelector('.filters .search'), ...document.querySelectorAll('.filters .pick')].map((el) => el.getBoundingClientRect());
                    return { tops: parts.map((r) => Math.round(r.top)), heights: parts.map((r) => Math.round(r.height)),
                        names: [...document.querySelectorAll('.filters .pick')].map((p) => p.querySelector('.pick-name').textContent + ' ' + p.querySelector('.ov-sel-value').textContent.trim()),
                        selects: [...document.querySelectorAll('.filters select')].filter(((el) => { const r = el.getBoundingClientRect(), cs = getComputedStyle(el); return r.width > 2 && r.height > 2 && cs.visibility !== 'hidden' && cs.opacity !== '0'; })).length, button: seen(document.querySelector('.filters-open')),
                        apply: seen(document.querySelector('.filters-apply')), scroll: document.documentElement.scrollWidth <= innerWidth + 1 };
                })()`);
                assert.equal(new Set(row.tops).size, 1, `${label}: one row, got tops ${row.tops}`);
                assert.equal(new Set(row.heights).size, 1, `${label}: one height, got ${row.heights}`);
                assert.deepEqual(row.names, ['From: People', 'Show: Pastes', 'Sort: Newest', 'Language: All'], `${label}: each says its own name`);
                assert.equal(row.selects, 0, `${label}: no browser select in sight`);
                assert.equal(row.button, false, `${label}: no Filters button where there is room`);
                assert.equal(row.apply, false, `${label}: no Apply with the script`);
                assert.ok(row.scroll, `${label}: no sideways scroll`);

                const cards = await page.evaluate(`(() => {
                    const all = [...document.querySelectorAll('#results .card')];
                    const top = Math.round(all[0].getBoundingClientRect().top);
                    return all.filter((c) => Math.round(c.getBoundingClientRect().top) === top).map((c) => ({
                        h: Math.round(c.getBoundingClientRect().height), more: !!c.querySelector('.cm-alike'),
                        hole: Math.round(c.querySelector('.card-meta').getBoundingClientRect().top - c.querySelector('.card-title').getBoundingClientRect().bottom),
                        lines: c.querySelector('.card-code') ? Math.round(c.querySelector('.card-code').getBoundingClientRect().height) : 0 }));
                })()`);
                assert.ok(cards.length >= 3 && cards[0].more, `${label}: the "more like this" card leads a row of ${cards.length}`);
                assert.equal(new Set(cards.map((c) => c.h)).size, 1, `${label}: the first row's cards are one height, got ${cards.map((c) => c.h)}`);
                for (const c of cards) assert.ok(c.hole <= 8, `${label}: no hole between title and author, got ${c.hole} px`);
                for (const c of cards.slice(1)) assert.ok(c.lines > cards[0].lines, `${label}: a neighbour's preview fills the room (${c.lines} vs ${cards[0].lines} px)`);

                const choose = (name, value) => page.evaluate(`(() => { const s = document.querySelector('.filters select[name="${name}"]'); s.value = '${value}'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
                await choose('type', 'all');
                await h.eventually(async () => assert.equal(await address(page), '?type=all'), { timeout: 8000 });
                await page.close(); await context.dispose();
            }
        }

        // ── Without scripts: the filters in the page, with Apply; no Filters button ──
        for (const width of [390, 1280]) {
            const context = await browser.newContext(), page = await h.openPage(browser, context, { width, height: 900, js: false });
            await page.goto(`${t.base}/pastes?from=all&lang=javascript`, { maxMs: 8000 });
            const plain = await page.evaluate(`(() => {
                const seen = (el) => !!el && el.getClientRects().length > 0;
                return { selects: [...document.querySelectorAll('.filters select')].filter(((el) => { const r = el.getBoundingClientRect(), cs = getComputedStyle(el); return r.width > 2 && r.height > 2 && cs.visibility !== 'hidden' && cs.opacity !== '0'; })).length, apply: seen(document.querySelector('.filters-apply')),
                    clear: seen(document.querySelector('.filters-clear')), button: seen(document.querySelector('.filters-open')),
                    badge: document.querySelector('.filters-open').getAttribute('data-badge'), scroll: document.documentElement.scrollWidth <= innerWidth + 1 };
            })()`);
            assert.deepEqual(plain, { selects: 4, apply: true, clear: true, button: false, badge: '2', scroll: true }, `${width} without scripts`);
            await page.close(); await context.dispose();
        }
        console.log('pastes-filters-chrome: one Filters button at 390, one row at 1280, applied at once, Back and no-script work, no card holes');
    } finally { if (browser) await browser.close(); await t.close(); }
})().catch((error) => { console.error(error); process.exitCode = 1; });
