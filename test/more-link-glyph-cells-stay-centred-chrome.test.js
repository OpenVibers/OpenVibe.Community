'use strict';
const assert = require('node:assert/strict');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { start } = require('./helpers/more-link-fixture');

(async () => {
    const fixture = await start();
    let browser;
    try {
        browser = await h.launch({ args: ['--no-proxy-server', '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        for (const width of [390, 1280]) for (const scheme of ['dark', 'light']) {
            const context = await browser.newContext(), page = await h.openPage(browser, context, { width, height: 900, block: ['https://openvibe.network/*'] });
            const theme = BUILTIN_THEMES.find(t => t.id === (scheme === 'light' ? 'paper' : 'vibe'));
            await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('ov_theme',${JSON.stringify(JSON.stringify({ id: theme.id, variables: theme.variables }))});localStorage.setItem('ov_display',JSON.stringify({scheme:'manual',seasonal:'off',motion:'full'}));` });
            for (const route of ['', 'paste']) {
                await page.goto(fixture.url + route);
                await page.evaluate('document.fonts.ready.then(()=>true)');
                const links = await page.evaluate(`Array.from(document.querySelectorAll('.ovk-rail-more,.section-head .more'), link => {
                    const label = link.querySelector('span'), glyph = link.querySelector('svg');
                    link.scrollIntoView({ block: 'center' });
                    const r = link.getBoundingClientRect(), g = glyph && glyph.getBoundingClientRect();
                    // The hit the finger gets: the box elementFromPoint still answers with this link (browse-touch-target).
                    const inside = (x, y) => link.contains(document.elementFromPoint(x, y));
                    const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
                    let up = 0, down = 0; while (inside(cx, cy - up - 1)) up++; while (inside(cx, cy + down + 1)) down++;
                    return { label: label && label.textContent, glyph: !!glyph, width: g && g.width, height: g && g.height, hit: up + down + 1,
                        dy: g && g.y + g.height/2 - r.y - r.height/2, raw: [...link.childNodes].some(n => n.nodeType === 3 && n.textContent.trim()) };
                })`);
                assert(links.length >= (route ? 1 : 3), 'home shelves and related-paste link render');
                for (const link of links) {
                    assert(link.label && link.glyph && !link.raw, 'the label has its own measurable text cell');
                    // The shared room.css release supplies the home rail label metrics.
                    if (route) {
                        assert.equal(link.width, 18); assert.equal(link.height, 18);
                        assert(Math.abs(link.dy) <= 1, 'the related-paste glyph cell is centred');
                        // Touch at a phone's width (the harness emulates touch below 700 px, so pointer: coarse).
                        if (width < 700) assert(link.hit >= 44, `${scheme}: Browse is a 44 px touch target, got ${link.hit}`);
                    }
                }
                assert(await page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), 'links fit at both widths');
            }
            await page.close(); await context.dispose();
        }
        console.log('Community shelf and paste links give labels and glyphs separate centred cells');
    } finally { if (browser) await browser.close(); await fixture.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
