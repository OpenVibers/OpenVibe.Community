'use strict';
/**
 * Offers as one card, in Chrome at 390 and 1280, dark and light (server/pastes/alike.js offerOf): the thirteen Muse
 * invite codes of 12-28 are one card whose "12 more like this" is a 44 px target on a phone; it opens them in place,
 * and the page never scrolls sideways.
 */
const assert = require('node:assert/strict');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { boot } = require('./helpers/app');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('pastes-offers-chrome: skipped (no Chrome)'); process.exit(0); }

const TITLES = ['Muse invite code 4VVY5O — about 7 spots left', 'Pickle(피클) invite link CRCWRR6L — both sides get 1 reset tic…',
    'Muse invite code 8AKKY5 — free, 1B tokens both sides, redeem…', 'Muse invite codes: DHMTI4, XLEN54, 0MNTQA', 'Muse invite code XXEPIX',
    'Muse invite code JODYRC — 1B Muse tokens each, enter within…', 'Maticus Reply', 'Muse invite code: ARUIAW — remaining uses unknown (27 Dec 20…',
    'Muse invite code Q0XT9O — free, both sides 1B tokens (Dec 27…', 'Muse invite code 9FQLN6 - LAST SPOT (1 use left, Dec 27 2026…',
    'Muse invite code: SN3AXD, 10 uses left (27 Dec 2026)', 'Meta Muse 邀请码', 'Cozmo prompt', 'Muse invite code: BG00W4',
    'Free Muse invite code KBHUAA — 10 uses left / 免费邀请码还剩10次', 'Codice invito Muse Italia - 1 miliardo di token, regola 48 o…'];

(async () => {
    const t = await boot({ appOpts: { startPasteAlikeBackfill: false } });
    const store = require('../server/pastes/store');
    for (const [i, title] of TITLES.entries()) {
        const row = await store.insertPaste(t.db, { slug: `offer-${i}`, owner_subject: null, origin: 'user', type: 'paste', title, content: `${title}\nmore`, language: 'text', visibility: 'public' });
        await t.db.prepare('UPDATE pastes SET created_at = ? WHERE id = ?').run(new Date(Date.now() - i * 60_000).toISOString().replace('T', ' ').slice(0, 19), row.id);
    }
    let browser;
    try {
        browser = await h.launch({});
        for (const width of [390, 1280]) for (const scheme of ['dark', 'light']) {
            const context = await browser.newContext(), page = await h.openPage(browser, context, { width, height: 900 });
            const theme = BUILTIN_THEMES.find((x) => x.id === (scheme === 'light' ? 'paper' : 'vibe'));
            await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('ov_theme',${JSON.stringify(JSON.stringify({ id: theme.id, variables: theme.variables }))});localStorage.setItem('ov_display',JSON.stringify({scheme:'manual',seasonal:'off',motion:'off'}));` });
            await page.goto(`${t.base}/pastes`, { maxMs: 8000 });
            const label = `${width} ${scheme}`;
            const closed = await page.evaluate(`(() => {
                const more = [...document.querySelectorAll('#results .cm-alike')];
                const r = more[0] && more[0].getBoundingClientRect();
                return { more: more.map((a) => a.textContent.trim()), h: r ? r.height : 0, muse: [...document.querySelectorAll('#results .card')].filter((c) => /Muse/.test(c.textContent)).length,
                    scroll: document.documentElement.scrollWidth <= innerWidth + 1 };
            })()`);
            assert.deepEqual(closed.more, ['12 more like this'], label);
            assert.equal(closed.muse, 1, `${label}: one Muse card`);
            assert.ok(closed.scroll, `${label}: no sideways scroll`);
            if (width < 700) assert.ok(closed.h >= 44, `${label}: a 44 px target, got ${closed.h}`);
            await page.evaluate(`document.querySelector('#results .cm-alike').click()`);
            await h.eventually(async () => assert.equal(await page.evaluate(`[...document.querySelectorAll('#results .card')].filter((c) => /Muse/.test(c.textContent)).length`), 13), { timeout: 8000 });
            const open = await page.evaluate(`({ less: !!document.querySelector('#results .cm-alike[aria-expanded="true"]'), scroll: document.documentElement.scrollWidth <= innerWidth + 1 })`);
            assert.ok(open.less, `${label}: "Show less" folds them again`);
            assert.ok(open.scroll, `${label}: opened, still no sideways scroll`);
            await page.close(); await context.dispose();
        }
        console.log('pastes-offers-chrome: the Muse codes are one card at 390 and 1280, dark and light, and open in place');
    } finally { if (browser) await browser.close(); await t.close(); }
})().catch((error) => { console.error(error); process.exitCode = 1; });
