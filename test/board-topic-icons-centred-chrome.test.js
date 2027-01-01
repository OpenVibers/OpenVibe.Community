'use strict';
const assert = require('node:assert/strict');
const h = require('openvibe-shared/browser-harness');
const { start } = require('./helpers/board-topic-icons');

(async () => {
    const fixture = await start();
    let browser;
    try {
        browser = await h.launch({ args: ['--no-proxy-server', '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        for (const width of [390, 1280]) for (const theme of ['dark', 'light']) {
            const context = await browser.newContext();
            const page = await h.openPage(browser, context, { width, height: 900, block: ['https://openvibe.network/*'] });
            await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
            await page.goto(fixture.url);
            await page.settle({ minMs: 400, maxMs: 1000 });
            const geometry = await page.evaluate(`(() => {
                const rows = [...document.querySelectorAll('td.topic-icon')].map(cell => {
                    const glyph = cell.querySelector('svg'), box = cell.getBoundingClientRect();
                    const ink = glyph && glyph.getBoundingClientRect();
                    return { drawn: !!glyph, visible: box.width > 0, height: box.height, width: ink && ink.width,
                        dx: ink && ink.x + ink.width / 2 - box.x - box.width / 2,
                        dy: ink && ink.y + ink.height / 2 - box.y - box.height / 2 };
                });
                return { rows, overflow: document.documentElement.scrollWidth - innerWidth };
            })()`);
            assert.equal(geometry.rows.length, 4, 'pinned, locked, busy and ordinary topics are covered');
            assert(geometry.rows.every(row => row.drawn), 'every topic kind hydrates its registry glyph');
            if (width === 1280) assert(geometry.rows[1].height > geometry.rows[0].height + 10, 'a wrapped title makes a genuinely taller row');
            assert(geometry.overflow <= 1, `${width} ${theme}: the table fits the viewport`);
            for (const row of geometry.rows) {
                assert.equal(row.visible, width >= 640, 'phone cards omit the decorative icon column');
                if (row.visible) {
                    assert.equal(row.width, 20, 'each kind has the same glyph cell');
                    assert(Math.abs(row.dx) <= 1 && Math.abs(row.dy) <= 1,
                        `${width} ${theme}: glyph centre follows short and wrapped rows: ${JSON.stringify(row)}`);
                }
            }
            await page.close();
            await context.dispose();
        }
        console.log('forum topic glyph cells centre in short and wrapped rows; phone cards fit');
    } finally {
        if (browser) await browser.close();
        await fixture.close();
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
